import { randomUUID } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3ServiceException } from "@aws-sdk/client-s3";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { config } from "./config.js";
import { db, transaction } from "./database.js";
import {
  cachedStamp, inspectImage, inspectPdf, invalidateMaterialStamps, limited, limitedForUser, stampImage, stampPdf, stampText, teacherStampText,
  viewerEdge, type ImageType,
} from "./material-stamp.js";
import { DomainError } from "./school.js";
import { s3 } from "./storage.js";

const MiB = 1024 * 1024;
export const maxMaterialsPerLesson = 60;

const fileTypes = {
  "application/pdf": {
    kind: "pdf", extension: "pdf", limit: 25 * MiB,
    matches: (body: Buffer) => /^%PDF-[12]\.[0-9]/.test(body.toString("latin1", 0, 8)),
  },
  "image/png": {
    kind: "image", extension: "png", limit: 15 * MiB,
    matches: (body: Buffer) => body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  "image/jpeg": {
    kind: "image", extension: "jpg", limit: 15 * MiB,
    matches: (body: Buffer) => body.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  },
  "image/webp": {
    kind: "image", extension: "webp", limit: 15 * MiB,
    matches: (body: Buffer) => body.toString("latin1", 0, 4) === "RIFF" && body.toString("latin1", 8, 12) === "WEBP",
  },
} as const;
type FileType = keyof typeof fileTypes;
const isFileType = (value: string): value is FileType => Object.hasOwn(fileTypes, value);

// Plain text only: control characters (except tab and newline) are dropped. The client never renders HTML.
const clean = (value: string) => value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u2028\u2029]/g, "");
const title = z.string().trim().max(120).transform(clean);
const text = z.string().trim().max(8000).transform(clean);
export const materialTitleInput = z.strictObject({ en: title, ar: title })
  .refine((value) => value.en !== "" || value.ar !== "");
const noteBody = z.strictObject({ en: text, ar: text }).refine((value) => value.en !== "" || value.ar !== "");
export const noteInput = z.strictObject({ title: materialTitleInput, body: noteBody });
export const updateMaterialInput = z.strictObject({ title: materialTitleInput, body: noteBody.optional() });
export const reorderMaterialsInput = z.strictObject({ order: z.array(z.uuid()).min(1).max(maxMaterialsPerLesson) });
export const fileTitleQuery = z.strictObject({ titleEn: title.default(""), titleAr: title.default("") })
  .refine((value) => value.titleEn !== "" || value.titleAr !== "");

type Db = Pool | PoolClient;
export type Material = {
  id: string; kind: "note" | "pdf" | "image"; title: { en: string; ar: string }; body: { en: string; ar: string } | null;
  mediaType: string | null; sizeBytes: number | null; position: number; createdAt: Date;
};
type StoredMaterial = Material & { lessonId: string; objectKey: string | null; updatedAt: Date };

const columns = `m.id,m.kind,m.title,m.body,m.media_type AS "mediaType",m.size_bytes AS "sizeBytes",m.position,m.created_at AS "createdAt"`;

async function listMaterials(conn: Db, lessonId: string) {
  const { rows } = await conn.query<Material>(
    `SELECT ${columns} FROM lesson_material m WHERE m.lesson_id=$1 ORDER BY m.position,m.id`, [lessonId],
  );
  return rows;
}

async function lockLessonRow(tx: PoolClient, lessonId: string) {
  const { rows } = await tx.query("SELECT 1 FROM lesson WHERE id=$1 FOR UPDATE", [lessonId]);
  if (!rows.length) throw new DomainError(404, "lesson_not_found");
}

async function renumber(tx: PoolClient, lessonId: string, order?: string[]) {
  await tx.query(
    `UPDATE lesson_material m SET position=o.n
     FROM (SELECT id,row_number() OVER (ORDER BY ${order ? "array_position($2::uuid[],id)" : "position,id"})::integer AS n
           FROM lesson_material WHERE lesson_id=$1) o
     WHERE m.id=o.id AND m.position<>o.n`,
    order ? [lessonId, order] : [lessonId],
  );
}

export async function teacherMaterials(lessonId: string) {
  const { rows } = await db.query("SELECT 1 FROM lesson WHERE id=$1", [lessonId]);
  if (!rows.length) throw new DomainError(404, "lesson_not_found");
  return listMaterials(db, lessonId);
}

async function appendMaterial(
  tx: PoolClient, lessonId: string, actorId: string, id: string, kind: Material["kind"], input: {
    title: Material["title"]; body?: Material["body"]; objectKey?: string; mediaType?: string; sizeBytes?: number;
  },
) {
  await lockLessonRow(tx, lessonId);
  const { rows } = await tx.query<{ next: number; count: number }>(
    "SELECT coalesce(max(position),0)+1 AS next,count(*)::integer AS count FROM lesson_material WHERE lesson_id=$1", [lessonId],
  );
  if (rows[0].count >= maxMaterialsPerLesson) throw new DomainError(409, "materials_limit");
  await tx.query(
    `INSERT INTO lesson_material(id,lesson_id,kind,title,body,object_key,media_type,size_bytes,position,created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, lessonId, kind, input.title, input.body ?? null, input.objectKey ?? null, input.mediaType ?? null, input.sizeBytes ?? null, rows[0].next, actorId],
  );
}

async function oneMaterial(conn: Db, id: string) {
  const { rows } = await conn.query<Material>(`SELECT ${columns} FROM lesson_material m WHERE m.id=$1`, [id]);
  return rows[0];
}

export async function createNote(actorId: string, lessonId: string, input: z.infer<typeof noteInput>) {
  return transaction(async (tx) => {
    const id = randomUUID();
    await appendMaterial(tx, lessonId, actorId, id, "note", { title: input.title, body: input.body });
    return oneMaterial(tx, id);
  });
}

export async function updateMaterial(id: string, input: z.infer<typeof updateMaterialInput>) {
  return transaction(async (tx) => {
    const { rows } = await tx.query<{ lesson_id: string; kind: string }>("SELECT lesson_id,kind FROM lesson_material WHERE id=$1", [id]);
    if (!rows.length) throw new DomainError(404, "material_not_found");
    if ((rows[0].kind === "note") !== (input.body !== undefined)) throw new DomainError(422, "invalid_input");
    await tx.query(
      "UPDATE lesson_material SET title=$2,body=coalesce($3,body),updated_at=clock_timestamp() WHERE id=$1",
      [id, input.title, input.body ?? null],
    );
    return oneMaterial(tx, id);
  }).then(async (material) => { await invalidateMaterialStamps(id).catch(() => {}); return material; });
}

export async function deleteMaterial(id: string) {
  const removed = await transaction(async (tx) => {
    const { rows } = await tx.query<{ lesson_id: string; object_key: string | null }>(
      "SELECT lesson_id,object_key FROM lesson_material WHERE id=$1", [id],
    );
    if (!rows.length) throw new DomainError(404, "material_not_found");
    await lockLessonRow(tx, rows[0].lesson_id);
    await tx.query("DELETE FROM lesson_material WHERE id=$1", [id]);
    await renumber(tx, rows[0].lesson_id);
    return rows[0];
  });
  await invalidateMaterialStamps(id).catch(() => {});
  if (removed.object_key) {
    // Best effort. A file that stays behind sits under lessons/<id>/materials/ and goes with the lesson's prefix purge.
    await s3.send(new DeleteObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: removed.object_key }), { abortSignal: AbortSignal.timeout(10_000) })
      .catch(() => console.error("material_object_cleanup_failed"));
  }
  return { id, lessonId: removed.lesson_id };
}

export async function reorderMaterials(lessonId: string, order: string[]) {
  return transaction(async (tx) => {
    await lockLessonRow(tx, lessonId);
    const { rows } = await tx.query<{ id: string }>("SELECT id FROM lesson_material WHERE lesson_id=$1", [lessonId]);
    const current = new Set(rows.map((row) => row.id));
    if (new Set(order).size !== order.length || order.length !== current.size || order.some((id) => !current.has(id))) {
      throw new DomainError(409, "order_stale");
    }
    await renumber(tx, lessonId, order);
    return listMaterials(tx, lessonId);
  });
}

async function readBounded(request: Request, limit: number) {
  const contentLength = request.headers.get("content-length");
  const expected = contentLength === null ? null : Number(contentLength);
  if (expected !== null && (!Number.isSafeInteger(expected) || expected < 0)) throw new DomainError(422, "invalid_material_file");
  if (expected !== null && expected > limit) throw new DomainError(413, "payload_too_large");
  if (!request.body || expected === 0) throw new DomainError(422, "invalid_material_file");
  const chunks: Buffer[] = [];
  let received = 0;
  const reader = request.body.getReader();
  let complete = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) { complete = true; break; }
      received += chunk.value.byteLength;
      if (received > limit) throw new DomainError(413, "payload_too_large");
      chunks.push(Buffer.from(chunk.value.buffer, chunk.value.byteOffset, chunk.value.byteLength));
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (expected !== null && received !== expected) throw new DomainError(422, "invalid_material_file");
  if (!received) throw new DomainError(422, "invalid_material_file");
  return Buffer.concat(chunks, received);
}

export async function uploadMaterialFile(actorId: string, lessonId: string, request: Request, titles: { titleEn: string; titleAr: string }) {
  const declared = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() ?? "";
  if (!isFileType(declared)) throw new DomainError(422, "invalid_material_type");
  const spec = fileTypes[declared];
  const exists = await db.query("SELECT 1 FROM lesson WHERE id=$1", [lessonId]);
  if (!exists.rowCount) throw new DomainError(404, "lesson_not_found");
  const body = await readBounded(request, spec.limit);
  // The extension and the declared type are never trusted: the bytes must match, then decode as that format.
  if (!spec.matches(body)) throw new DomainError(422, "invalid_material_signature");
  await limited(async () => {
    if (spec.kind === "pdf") await inspectPdf(body);
    else await inspectImage(body, declared as ImageType);
  });
  const id = randomUUID();
  const key = `lessons/${lessonId}/materials/${id}.${spec.extension}`;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]);
  let stored = false;
  try {
    return await transaction(async (tx) => {
      // Locking the lesson first means a concurrent lesson delete either finishes before we write or waits for us,
      // so a file can never land under a prefix that has already been purged.
      await lockLessonRow(tx, lessonId);
      await s3.send(new PutObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: key, Body: body, ContentType: declared }), { abortSignal: signal });
      stored = true;
      await appendMaterial(tx, lessonId, actorId, id, spec.kind, {
        title: { en: titles.titleEn, ar: titles.titleAr }, objectKey: key, mediaType: declared, sizeBytes: body.byteLength,
      });
      return oneMaterial(tx, id);
    });
  } catch (error) {
    if (stored) {
      await s3.send(new DeleteObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: key }), { abortSignal: AbortSignal.timeout(10_000) })
        .catch(() => console.error("material_upload_cleanup_failed"));
    }
    throw error;
  }
}

/** The same entitlement a video needs: active student, active access to the course, published lesson with ready video, published unit. */
export async function studentLessonAccess(userId: string, lessonId: string) {
  const { rows } = await db.query<{ publicId: string }>(
    `SELECT p.public_id AS "publicId" FROM lesson x
     JOIN course c ON c.id=x.course_id AND c.published
     JOIN course_unit un ON un.id=x.unit_id AND un.published
     JOIN media_asset a ON a.id=x.current_asset_id AND a.status='ready'
     JOIN school_profile p ON p.course_id=c.id AND p.user_id=$1 AND p.role='student' AND p.status='active'
     JOIN entitlement e ON e.user_id=p.user_id AND e.course_id=c.id AND e.revoked_at IS NULL AND e.expires_at>clock_timestamp()
     WHERE x.id=$2 AND x.status='published'`, [userId, lessonId],
  );
  if (!rows.length) throw new DomainError(403, "learning_access_required");
  return rows[0];
}

export async function studentMaterials(userId: string, lessonId: string) {
  await studentLessonAccess(userId, lessonId);
  return listMaterials(db, lessonId);
}

const disposition = (kind: "inline" | "attachment", material: StoredMaterial, extension: string) => {
  const base = (material.title.en || material.title.ar).replace(/[\\/:*?"<>|\u0000-\u001F]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || `material-${material.position}`;
  const ascii = base.replace(/[^\x20-\x7E]/g, "").trim() || `material-${material.position}`;
  return `${kind}; filename="${ascii}.${extension}"; filename*=UTF-8''${encodeURIComponent(`${base}.${extension}`)}`;
};

async function storedMaterial(lessonId: string | null, materialId: string) {
  const { rows } = await db.query<StoredMaterial>(
    `SELECT ${columns},m.lesson_id AS "lessonId",m.object_key AS "objectKey",m.updated_at AS "updatedAt" FROM lesson_material m
     WHERE m.id=$1 AND ($2::uuid IS NULL OR m.lesson_id=$2)`, [materialId, lessonId],
  );
  if (!rows.length || !rows[0].objectKey || !rows[0].mediaType) throw new DomainError(404, "material_not_found");
  return rows[0];
}

type FileOptions = {
  download: boolean; viewer: boolean; stamp: string | null;
  /** Student copies are cached per (student, material, version, variant) and stamped one at a time per student. */
  cache?: { userId: string; version: string };
};

async function sendFile(material: StoredMaterial, request: Request, options: FileOptions) {
  const type = material.mediaType as FileType;
  const spec = fileTypes[type];
  const fetchOriginal = async () => {
    try {
      const object = await s3.send(new GetObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: material.objectKey! }),
        { abortSignal: AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]) });
      if (!object.Body) throw new DomainError(404, "material_not_found");
      return await object.Body.transformToByteArray();
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) throw new DomainError(404, "material_not_found");
      throw error;
    }
  };
  const stampedCopy = async (stamp: string) => {
    const original = await fetchOriginal();
    return Buffer.from(spec.kind === "pdf"
      ? await stampPdf(original, stamp)
      : await stampImage(original, type as ImageType, stamp, options.viewer ? viewerEdge : undefined));
  };
  let output: Uint8Array;
  if (!options.stamp) output = await fetchOriginal();
  else if (options.cache) {
    const { userId, version } = options.cache;
    const stamp = options.stamp;
    output = (await cachedStamp(
      { userId, materialId: material.id, version, variant: options.viewer ? "viewer" : "full" },
      () => limitedForUser(userId, () => stampedCopy(stamp)),
    )).bytes;
  } else {
    const stamp = options.stamp;
    output = await limited(() => stampedCopy(stamp));
  }
  return new Response(Buffer.from(output), { headers: {
    "Content-Type": type,
    "Content-Length": String(output.byteLength),
    "Content-Disposition": disposition(options.download ? "attachment" : "inline", material, spec.extension),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": spec.kind === "image" ? "default-src 'none'; img-src 'self'; sandbox" : "default-src 'none'",
  } });
}

export async function studentMaterialFile(
  userId: string, email: string, lessonId: string, materialId: string, request: Request, options: { download: boolean; viewer: boolean },
) {
  const { publicId } = await studentLessonAccess(userId, lessonId);
  const material = await storedMaterial(lessonId, materialId);
  const version = `${material.updatedAt.toISOString()}|${material.objectKey}|${publicId}`;
  return sendFile(material, request, { ...options, stamp: stampText(publicId), cache: { userId, version } });
}

export async function teacherMaterialFile(
  materialId: string, request: Request, options: { download: boolean; viewer: boolean; stamped: boolean },
) {
  const material = await storedMaterial(null, materialId);
  return sendFile(material, request, { download: options.download, viewer: options.viewer, stamp: options.download && !options.stamped ? null : teacherStampText() });
}
