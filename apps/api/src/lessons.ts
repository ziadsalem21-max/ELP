import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand,
  DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, ListPartsCommand, S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { config } from "./config.js";
import { db, transaction } from "./database.js";
import { DomainError } from "./school.js";
import { streamPrefix } from "./media.js";
import { appendSlot, compactUnit, lockYear } from "./units.js";
import { presigner, s3 } from "./storage.js";

const localized = (length: number, min: number) => z.strictObject({
  en: z.string().trim().min(min).max(length),
  ar: z.string().trim().min(min).max(length),
});
export const lessonMetadataInput = z.strictObject({
  title: localized(160, 1),
  description: localized(1800, 0),
  /** Ignored. Order changes go through the unit move API, which renumbers atomically. Kept so older forms still validate. */
  position: z.int().min(1).max(1000).optional(),
});
export const createLessonInput = lessonMetadataInput.extend({ year: z.int().min(1).max(3), unitId: z.uuid().optional() });
/** Largest resumable (multipart) upload: 2 GiB. */
export const uploadLimit = 2 * 1024 * 1024 * 1024;
/** The single-request upload endpoint is kept for small files and smoke tests. */
const singleUploadLimit = 200 * 1024 * 1024;
export const uploadPartSize = 32 * 1024 * 1024;
const uploadLifetimeHours = 24;

type Status = "uploading" | "queued" | "processing" | "ready" | "failed";
type LessonMetadata = z.infer<typeof lessonMetadataInput>;
type TeacherLesson = Omit<LessonMetadata, "position"> & {
  position: number; unitId: string; unitTitle: { en: string; ar: string }; unitPosition: number; materialCount: number;
  id: string; year: number; status: "draft" | "published" | "archived"; publishedAt: Date | null;
  currentAssetId: string | null; pendingAsset: {
    id: string; status: Status; errorCode: string | null; durationMs: number | null;
    sizeBytes: number | null; retryable: boolean; createdAt: string; progress: number | null;
  } | null;
  currentAsset: { id: string; durationMs: number | null; sizeBytes: number | null } | null;
  createdAt: Date; updatedAt: Date;
};
type LockedLesson = { id: string; status: TeacherLesson["status"]; current_asset_id: string | null; pending_asset_id: string | null };
type Db = Pool | PoolClient;

const teacherLessonSelect = `
  SELECT l.id,c.year,l.title,l.description,l.position,l.status,l.published_at AS "publishedAt",
    l.unit_id AS "unitId",u.title AS "unitTitle",u.position AS "unitPosition",
    (SELECT count(*)::integer FROM lesson_material m WHERE m.lesson_id=l.id) AS "materialCount",
    l.current_asset_id AS "currentAssetId",l.created_at AS "createdAt",l.updated_at AS "updatedAt",
    CASE WHEN a.id IS NOT NULL THEN jsonb_build_object(
      'id',a.id,'status',a.status,'errorCode',a.error_code,'durationMs',a.duration_ms,'sizeBytes',a.size_bytes,'createdAt',a.created_at,'progress',a.progress,
      'retryable',a.status='failed' AND a.size_bytes IS NOT NULL
        AND coalesce(a.error_code,'') NOT IN ('worker_invalid_media','worker_media_limit')
    ) END AS "pendingAsset",
    CASE WHEN ca.id IS NOT NULL THEN jsonb_build_object(
      'id',ca.id,'durationMs',ca.duration_ms,'sizeBytes',ca.size_bytes) END AS "currentAsset"
  FROM lesson l JOIN course c ON c.id=l.course_id JOIN course_unit u ON u.id=l.unit_id LEFT JOIN media_asset a ON a.id=l.pending_asset_id
  LEFT JOIN media_asset ca ON ca.id=l.current_asset_id`;

async function markAbandonedUploads(conn: Db, lessonId?: string) {
  await conn.query(
    `UPDATE media_asset SET status='failed',error_code='upload_interrupted',updated_at=clock_timestamp()
     WHERE status='uploading' AND updated_at < clock_timestamp()-interval '15 minutes'
     AND NOT EXISTS (SELECT 1 FROM media_upload u WHERE u.asset_id=media_asset.id)
     AND ($1::uuid IS NULL OR lesson_id=$1)`, [lessonId ?? null],
  );
}

export async function teacherLessons() {
  await markAbandonedUploads(db);
  if (Date.now() - lastSweep > 60_000) void sweepMediaCleanup().catch(() => console.warn("media_cleanup_sweep_failed"));
  const { rows } = await db.query<TeacherLesson>(`${teacherLessonSelect} ORDER BY c.year,u.position,l.position,l.id`);
  return rows;
}

async function teacherLesson(conn: Db, id: string) {
  const { rows } = await conn.query<TeacherLesson>(`${teacherLessonSelect} WHERE l.id=$1`, [id]);
  if (!rows.length) throw new DomainError(404, "lesson_not_found");
  return rows[0];
}

export async function createLesson(actorId: string, content: z.infer<typeof createLessonInput>) {
  return transaction(async (tx) => {
    const courseId = await lockYear(tx, content.year).catch((error) => {
      throw error instanceof DomainError ? new DomainError(422, "learning_year_unavailable") : error;
    });
    const slot = await appendSlot(tx, courseId, content.unitId);
    const id = randomUUID();
    await tx.query(
      `INSERT INTO lesson(id,course_id,unit_id,title,description,position,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, courseId, slot.unitId, content.title, content.description, slot.position, actorId],
    );
    return teacherLesson(tx, id);
  });
}

export async function updateLesson(id: string, content: LessonMetadata) {
  return transaction(async (tx) => {
    const result = await tx.query(
      `UPDATE lesson SET title=$2,description=$3,updated_at=clock_timestamp() WHERE id=$1`,
      [id, content.title, content.description],
    );
    if (!result.rowCount) throw new DomainError(404, "lesson_not_found");
    return teacherLesson(tx, id);
  });
}

async function lockLesson(tx: PoolClient, id: string) {
  const { rows } = await tx.query<LockedLesson>(
    "SELECT id,status,current_asset_id,pending_asset_id FROM lesson WHERE id=$1 FOR UPDATE", [id],
  );
  if (!rows.length) throw new DomainError(404, "lesson_not_found");
  return rows[0];
}

async function reserveUpload(id: string, mime: string) {
  return transaction(async (tx) => {
    const lesson = await lockLesson(tx, id);
    await markAbandonedUploads(tx, id);
    if (lesson.pending_asset_id) {
      const { rows } = await tx.query<{ status: Status }>("SELECT status FROM media_asset WHERE id=$1 FOR UPDATE", [lesson.pending_asset_id]);
      if (["uploading", "queued", "processing"].includes(rows[0].status)) throw new DomainError(409, "lesson_media_busy");
    }
    const assetId = randomUUID();
    const base = `lessons/${id}/${assetId}`;
    const key = `${base}/original`;
    await tx.query(
      `INSERT INTO media_asset(id,lesson_id,original_key,output_prefix,mime_type,status)
       VALUES ($1,$2,$3,$4,$5,'uploading')`, [assetId, id, key, `${base}/hls`, mime],
    );
    await tx.query("UPDATE lesson SET pending_asset_id=$2,updated_at=clock_timestamp() WHERE id=$1", [id, assetId]);
    return { assetId, key };
  });
}

const supportedMime = new Set(["video/mp4", "video/quicktime", "video/webm", "video/x-matroska", "application/octet-stream"]);

function detectContainer(header: Buffer, declaredMime: string) {
  if (header.length >= 12 && header.toString("ascii", 4, 8) === "ftyp") {
    const brand = header.toString("ascii", 8, 12);
    if (["video/mp4", "video/quicktime", "application/octet-stream"].includes(declaredMime)) {
      return brand === "qt  " ? "video/quicktime" : "video/mp4";
    }
  }
  if (header.length >= 4 && header.readUInt32BE(0) === 0x1a45dfa3) {
    if (["video/webm", "video/x-matroska", "application/octet-stream"].includes(declaredMime)) {
      return declaredMime === "video/webm" ? "video/webm" : "video/x-matroska";
    }
  }
  throw new DomainError(422, "upload_invalid_container");
}

async function* boundedVideo(
  body: ReadableStream<Uint8Array<ArrayBufferLike>>,
  length: number | null,
  mime: string,
  stats: { total: number; mime: string },
) {
  let head = Buffer.alloc(0);
  let sniffed = false;
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      stats.total += value.byteLength;
      if (stats.total > singleUploadLimit) throw new DomainError(413, "upload_too_large");
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (sniffed) {
        yield chunk;
        continue;
      }
      head = Buffer.concat([head, chunk]);
      if (head.length >= 12) {
        stats.mime = detectContainer(head.subarray(0, 12), mime);
        sniffed = true;
        yield head;
        head = Buffer.alloc(0);
      }
    }
    if (!sniffed) throw new DomainError(422, "upload_invalid_container");
    if (length !== null && stats.total !== length) throw new DomainError(422, "upload_incomplete");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function uploadLesson(id: string, request: Request) {
  const mime = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() || "application/octet-stream";
  if (!supportedMime.has(mime)) throw new DomainError(422, "upload_invalid_mime");
  if (!request.body) throw new DomainError(422, "upload_missing_file");
  const contentLength = request.headers.get("content-length");
  const length = contentLength === null ? null : Number(contentLength);
  if (length !== null && (!Number.isSafeInteger(length) || length < 12)) throw new DomainError(422, "upload_missing_file");
  if (length !== null && length > singleUploadLimit) throw new DomainError(413, "upload_too_large");
  const { assetId, key } = await reserveUpload(id, mime);
  const stats = { total: 0, mime };
  const body = Readable.from(boundedVideo(request.body, length, mime, stats), { objectMode: false });
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10 * 60 * 1000)]);
  const upload = new Upload({
    client: s3,
    params: { Bucket: config.S3_PRIVATE_BUCKET, Key: key, Body: body, ContentType: mime },
    queueSize: 2,
    partSize: 8 * 1024 * 1024,
    leavePartsOnError: false,
  });
  const abort = () => {
    void upload.abort();
    body.destroy();
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) abort();
    await upload.done();
    const stored = await s3.send(new HeadObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: key }), { abortSignal: signal });
    if (stored.ContentLength !== stats.total) throw new DomainError(422, "upload_incomplete");
    return await transaction(async (tx) => {
      const result = await tx.query(
        `UPDATE media_asset SET status='queued',size_bytes=$2,mime_type=$3,updated_at=clock_timestamp()
         WHERE id=$1 AND status='uploading'`, [assetId, stats.total, stats.mime],
      );
      if (!result.rowCount) throw new DomainError(409, "lesson_upload_replaced");
      await tx.query("INSERT INTO media_job(id,asset_id,status) VALUES ($1,$2,'queued')", [randomUUID(), assetId]);
      return teacherLesson(tx, id);
    });
  } catch (error) {
    const failure = error instanceof DomainError ? error.code : signal.aborted ? "upload_interrupted" : "upload_failed";
    const changed = await db.query(
      `UPDATE media_asset SET status='failed',error_code=$2,updated_at=clock_timestamp()
       WHERE id=$1 AND status='uploading'`, [assetId, failure],
    ).catch(() => null);
    if (changed?.rowCount) {
      await s3.send(new DeleteObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: key }),
        { abortSignal: AbortSignal.timeout(5000) }).catch(() => console.error("media_upload_cleanup_failed"));
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// ---- Resumable multipart uploads: the browser sends parts straight to object storage with signed URLs. ----

export const createUploadInput = z.strictObject({
  size: z.int().min(12).max(uploadLimit),
  mime: z.string().trim().toLowerCase().max(100).default("application/octet-stream"),
});
export const partUrlsInput = z.strictObject({ partNumbers: z.array(z.int().min(1).max(10000)).min(1).max(16) });

type UploadRow = {
  id: string; s3_upload_id: string; lesson_id: string; asset_id: string; object_key: string;
  size_bytes: string; part_size: number; mime_type: string; expires_at: Date;
};
const uploadColumns = "id,s3_upload_id,lesson_id,asset_id,object_key,size_bytes,part_size,mime_type,expires_at";
const partCountOf = (upload: Pick<UploadRow, "size_bytes" | "part_size">) => Math.ceil(Number(upload.size_bytes) / upload.part_size);

async function findUpload(lessonId: string, uploadId: string) {
  const { rows } = await db.query<UploadRow>(
    `SELECT ${uploadColumns} FROM media_upload WHERE id=$1 AND lesson_id=$2`, [uploadId, lessonId],
  );
  if (!rows.length) throw new DomainError(404, "upload_not_found");
  if (rows[0].expires_at.getTime() <= Date.now()) throw new DomainError(404, "upload_expired");
  return rows[0];
}

const gone = (error: unknown) => error instanceof S3ServiceException && (error.name === "NoSuchUpload" || error.$metadata.httpStatusCode === 404);

async function abortMultipart(upload: Pick<UploadRow, "object_key" | "s3_upload_id">) {
  try {
    await s3.send(new AbortMultipartUploadCommand({
      Bucket: config.S3_PRIVATE_BUCKET, Key: upload.object_key, UploadId: upload.s3_upload_id,
    }), { abortSignal: AbortSignal.timeout(10_000) });
  } catch (error) {
    if (!gone(error)) console.error("media_multipart_abort_failed");
  }
}

type UploadedPart = { partNumber: number; size: number; etag: string };

async function listUploadedParts(upload: UploadRow) {
  const parts: UploadedPart[] = [];
  let marker: string | undefined;
  do {
    const page = await s3.send(new ListPartsCommand({
      Bucket: config.S3_PRIVATE_BUCKET, Key: upload.object_key, UploadId: upload.s3_upload_id, PartNumberMarker: marker,
    }), { abortSignal: AbortSignal.timeout(15_000) });
    for (const part of page.Parts ?? []) {
      if (part.PartNumber && part.ETag && part.Size !== undefined) parts.push({ partNumber: part.PartNumber, size: part.Size, etag: part.ETag });
    }
    marker = page.IsTruncated ? String(page.NextPartNumberMarker) : undefined;
  } while (marker);
  return parts;
}

const describeUpload = (upload: UploadRow, parts?: UploadedPart[]) => ({
  uploadId: upload.id, size: Number(upload.size_bytes), partSize: upload.part_size, partCount: partCountOf(upload),
  expiresAt: upload.expires_at, ...(parts ? { parts } : {}),
});

/** Ends an upload that never completed: storage forgets the parts and the asset row goes away (or is marked failed). */
async function discardUpload(upload: UploadRow, remove: boolean) {
  await abortMultipart(upload);
  await transaction(async (tx) => {
    await tx.query("DELETE FROM media_upload WHERE id=$1", [upload.id]);
    if (remove) {
      await tx.query("UPDATE lesson SET pending_asset_id=NULL,updated_at=clock_timestamp() WHERE id=$1 AND pending_asset_id=$2", [upload.lesson_id, upload.asset_id]);
      await tx.query("DELETE FROM media_asset WHERE id=$1 AND status='uploading'", [upload.asset_id]);
    } else {
      await tx.query(
        `UPDATE media_asset SET status='failed',error_code='upload_interrupted',updated_at=clock_timestamp()
         WHERE id=$1 AND status='uploading'`, [upload.asset_id],
      );
    }
  });
}

export async function createUpload(lessonId: string, input: z.infer<typeof createUploadInput>) {
  if (!supportedMime.has(input.mime)) throw new DomainError(422, "upload_invalid_mime");
  // A teacher starting again replaces their own unfinished upload of this lesson.
  const previous = await db.query<UploadRow>(`SELECT ${uploadColumns} FROM media_upload WHERE lesson_id=$1`, [lessonId]);
  for (const upload of previous.rows) await discardUpload(upload, true);
  const { assetId, key } = await reserveUpload(lessonId, input.mime);
  try {
    const created = await s3.send(new CreateMultipartUploadCommand({
      Bucket: config.S3_PRIVATE_BUCKET, Key: key, ContentType: input.mime,
    }), { abortSignal: AbortSignal.timeout(15_000) });
    if (!created.UploadId) throw new Error("missing_upload_id");
    const { rows } = await db.query<UploadRow>(
      `INSERT INTO media_upload(id,s3_upload_id,lesson_id,asset_id,object_key,size_bytes,part_size,mime_type,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+make_interval(hours => $9))
       RETURNING ${uploadColumns}`,
      [randomUUID(), created.UploadId, lessonId, assetId, key, input.size, uploadPartSize, input.mime, uploadLifetimeHours],
    );
    return describeUpload(rows[0]);
  } catch (error) {
    await db.query(
      "UPDATE media_asset SET status='failed',error_code='upload_failed',updated_at=clock_timestamp() WHERE id=$1 AND status='uploading'", [assetId],
    ).catch(() => null);
    throw error;
  }
}

export async function uploadStatus(lessonId: string, uploadId: string) {
  const upload = await findUpload(lessonId, uploadId);
  return describeUpload(upload, await listUploadedParts(upload));
}

/** Signed for the internal storage host. Caddy forwards /media-upload/* with that same Host, so the signature holds. */
export async function signUploadParts(lessonId: string, uploadId: string, partNumbers: number[]) {
  const upload = await findUpload(lessonId, uploadId);
  const count = partCountOf(upload);
  if (partNumbers.some((n) => n > count)) throw new DomainError(422, "upload_part_out_of_range");
  const urls: Record<number, string> = {};
  for (const partNumber of new Set(partNumbers)) {
    const signed = new URL(await getSignedUrl(presigner, new UploadPartCommand({
      Bucket: config.S3_PRIVATE_BUCKET, Key: upload.object_key, UploadId: upload.s3_upload_id, PartNumber: partNumber,
    }), { expiresIn: 3600 }));
    urls[partNumber] = `/media-upload${signed.pathname}${signed.search}`;
  }
  await db.query("UPDATE media_asset SET updated_at=clock_timestamp() WHERE id=$1 AND status='uploading'", [upload.asset_id]);
  return { urls };
}

export async function abortUpload(lessonId: string, uploadId: string) {
  const { rows } = await db.query<UploadRow>(
    `SELECT ${uploadColumns} FROM media_upload WHERE id=$1 AND lesson_id=$2`, [uploadId, lessonId],
  );
  if (rows.length) await discardUpload(rows[0], true);
  return { uploadId, aborted: true };
}

/** Discards every unfinished upload of a lesson, for a teacher who has lost the browser that started it. */
export async function abortLessonUploads(lessonId: string) {
  const { rows } = await db.query<UploadRow>(`SELECT ${uploadColumns} FROM media_upload WHERE lesson_id=$1`, [lessonId]);
  for (const upload of rows) await discardUpload(upload, true);
  return { aborted: rows.length };
}

export async function completeUpload(lessonId: string, uploadId: string) {
  const upload = await findUpload(lessonId, uploadId);
  const total = Number(upload.size_bytes);
  const count = partCountOf(upload);
  const parts = (await listUploadedParts(upload)).sort((a, b) => a.partNumber - b.partNumber);
  const whole = parts.length === count && parts.every((part, index) => {
    const expected = index === count - 1 ? total - upload.part_size * (count - 1) : upload.part_size;
    return part.partNumber === index + 1 && part.size === expected;
  });
  if (!whole) throw new DomainError(422, "upload_incomplete");
  const reject = async (code: string): Promise<never> => {
    await db.query(
      "UPDATE media_asset SET status='failed',error_code=$2,updated_at=clock_timestamp() WHERE id=$1 AND status='uploading'",
      [upload.asset_id, code],
    ).catch(() => null);
    await db.query("DELETE FROM media_upload WHERE id=$1", [upload.id]).catch(() => null);
    await s3.send(new DeleteObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: upload.object_key }),
      { abortSignal: AbortSignal.timeout(5000) }).catch(() => console.error("media_upload_cleanup_failed"));
    throw new DomainError(422, code);
  };
  try {
    await s3.send(new CompleteMultipartUploadCommand({
      Bucket: config.S3_PRIVATE_BUCKET, Key: upload.object_key, UploadId: upload.s3_upload_id,
      MultipartUpload: { Parts: parts.map(({ partNumber, etag }) => ({ PartNumber: partNumber, ETag: etag })) },
    }), { abortSignal: AbortSignal.timeout(5 * 60_000) });
  } catch (error) {
    // A retried completion can find the upload already assembled; the HEAD below decides.
    if (!gone(error)) throw error;
  }
  const stored = await s3.send(new HeadObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: upload.object_key }),
    { abortSignal: AbortSignal.timeout(15_000) });
  if (stored.ContentLength !== total) return reject("upload_incomplete");
  const head = await s3.send(new GetObjectCommand({
    Bucket: config.S3_PRIVATE_BUCKET, Key: upload.object_key, Range: "bytes=0-11",
  }), { abortSignal: AbortSignal.timeout(15_000) });
  const header = Buffer.from(await head.Body!.transformToByteArray());
  let mime: string;
  try {
    mime = detectContainer(header, upload.mime_type);
  } catch (error) {
    return reject(error instanceof DomainError ? error.code : "upload_invalid_container");
  }
  return transaction(async (tx) => {
    const result = await tx.query(
      `UPDATE media_asset SET status='queued',size_bytes=$2,mime_type=$3,progress=NULL,updated_at=clock_timestamp()
       WHERE id=$1 AND status='uploading'`, [upload.asset_id, total, mime],
    );
    if (!result.rowCount) throw new DomainError(409, "lesson_upload_replaced");
    await tx.query("INSERT INTO media_job(id,asset_id,status) VALUES ($1,$2,'queued')", [randomUUID(), upload.asset_id]);
    await tx.query("DELETE FROM media_upload WHERE id=$1", [upload.id]);
    return teacherLesson(tx, lessonId);
  });
}

/** Aborts multipart uploads left unfinished for 24 h and marks their assets failed. */
export async function sweepExpiredUploads() {
  const { rows } = await db.query<UploadRow>(
    `SELECT ${uploadColumns} FROM media_upload WHERE expires_at < clock_timestamp() ORDER BY expires_at LIMIT 20`,
  );
  for (const upload of rows) await discardUpload(upload, false).catch(() => console.warn("media_upload_sweep_failed"));
}

export async function publishLessonVideo(id: string) {
  return transaction(async (tx) => {
    const lesson = await lockLesson(tx, id);
    const preferred = await tx.query<{ id: string }>(
      `SELECT a.id FROM media_asset a JOIN course c ON c.id=(SELECT course_id FROM lesson WHERE id=$1)
       WHERE c.published AND a.lesson_id=$1 AND a.status='ready'
         AND (a.id=$2 OR (a.id=$3 AND ($2::uuid IS NULL OR $4='archived')))
       ORDER BY (a.id=$2) DESC LIMIT 1`,
      [id, lesson.pending_asset_id, lesson.current_asset_id, lesson.status],
    );
    const ready = preferred.rows[0]?.id;
    if (!ready) throw new DomainError(409, "lesson_media_not_ready");
    if (lesson.status === "published" && ready === lesson.current_asset_id) return teacherLesson(tx, id);
    await tx.query(
      `UPDATE lesson SET status='published',current_asset_id=$2,
         pending_asset_id=CASE WHEN pending_asset_id=$2 THEN NULL ELSE pending_asset_id END,
         published_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`, [id, ready],
    );
    return teacherLesson(tx, id);
  });
}

export async function archiveLessonVideo(id: string) {
  return transaction(async (tx) => {
    const lesson = await lockLesson(tx, id);
    if (lesson.status !== "archived") {
      await tx.query("UPDATE lesson SET status='archived',updated_at=clock_timestamp() WHERE id=$1", [id]);
      await tx.query("DELETE FROM lesson_playback_lease WHERE lesson_id=$1", [id]);
      await tx.query(
        `DELETE FROM playback_lease l USING lesson x JOIN media_asset a ON a.id=x.current_asset_id
         JOIN course c ON c.id=x.course_id AND c.media_prefix=a.ready_prefix
         WHERE x.id=$1 AND l.course_id=x.course_id`, [id],
      );
    }
    return teacherLesson(tx, id);
  });
}

export async function retryLessonVideo(id: string) {
  return transaction(async (tx) => {
    const lesson = await lockLesson(tx, id);
    const job = await tx.query(
      `UPDATE media_job j SET status='queued',attempts=0,available_at=clock_timestamp(),
         lease_id=NULL,lease_until=NULL,error_code=NULL,updated_at=clock_timestamp()
       FROM media_asset a WHERE a.id=j.asset_id AND a.id=$1 AND a.status='failed'
         AND a.size_bytes IS NOT NULL AND j.status='failed'
         AND coalesce(a.error_code,'') NOT IN ('worker_invalid_media','worker_media_limit')`, [lesson.pending_asset_id],
    );
    if (!job.rowCount) throw new DomainError(409, "lesson_media_not_retryable");
    await tx.query(
      "UPDATE media_asset SET status='queued',error_code=NULL,updated_at=clock_timestamp() WHERE id=$1", [lesson.pending_asset_id],
    );
    return teacherLesson(tx, id);
  });
}

const objectDeadline = () => ({ abortSignal: AbortSignal.timeout(20_000) });
let lastSweep = 0;

/** Removes every object under a lesson's storage prefix (uploads and HLS renditions). */
async function purgePrefix(prefix: string) {
  // A lesson prefix, or one asset's prefix inside it (a canceled upload).
  if (!/^lessons\/[0-9a-f-]{36}\/(?:[0-9a-f-]{36}\/)?$/.test(prefix)) throw new Error("unsafe_cleanup_prefix");
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: config.S3_PRIVATE_BUCKET, Prefix: prefix, ContinuationToken: token }), objectDeadline());
    const keys = (page.Contents ?? []).flatMap(({ Key }) => Key ? [{ Key }] : []);
    if (keys.length) {
      const result = await s3.send(
        new DeleteObjectsCommand({ Bucket: config.S3_PRIVATE_BUCKET, Delete: { Objects: keys, Quiet: true } }), objectDeadline());
      if (result.Errors?.length) throw new Error(`object_delete_failed:${result.Errors[0].Code ?? "unknown"}`);
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
}

/** Retries storage deletions recorded by deleteLesson whose first attempt did not finish. */
export async function sweepMediaCleanup() {
  lastSweep = Date.now();
  await sweepExpiredUploads().catch(() => console.warn("media_upload_sweep_failed"));
  const { rows } = await db.query<{ prefix: string }>("SELECT prefix FROM media_cleanup ORDER BY created_at LIMIT 20");
  for (const { prefix } of rows) {
    try {
      await purgePrefix(prefix);
      await db.query("DELETE FROM media_cleanup WHERE prefix=$1", [prefix]);
    } catch (error) {
      await db.query(
        "UPDATE media_cleanup SET attempts=attempts+1,last_error=$2,updated_at=clock_timestamp() WHERE prefix=$1",
        [prefix, error instanceof Error ? error.message.slice(0, 200) : "unknown"],
      ).catch(() => {});
    }
  }
}

/**
 * Decision 7: cancel the lesson's pending video at any stage (uploading, paused, queued, processing, or failed).
 * The asset, its job and its upload row are deleted in one transaction. A worker that is mid-job finds its job gone
 * at the next lease renewal (at most ~5 s), kills FFmpeg and deletes what it already wrote. The stored original and
 * any partial HLS output are purged right away and once more after the worker had time to notice. The published
 * video (current_asset_id) is never touched.
 */
export async function cancelPendingVideo(id: string) {
  const removed = await transaction(async (tx) => {
    const lesson = await lockLesson(tx, id);
    if (!lesson.pending_asset_id) throw new DomainError(409, "lesson_no_pending_upload");
    const { rows } = await tx.query<{ id: string; status: Status }>(
      "SELECT id,status FROM media_asset WHERE id=$1 AND lesson_id=$2 FOR UPDATE", [lesson.pending_asset_id, id],
    );
    // A finished replacement is not an upload in progress: it is published through its own button.
    if (!rows.length || rows[0].status === "ready") throw new DomainError(409, "lesson_no_pending_upload");
    const assetId = rows[0].id;
    const uploads = (await tx.query<UploadRow>(`SELECT ${uploadColumns} FROM media_upload WHERE asset_id=$1`, [assetId])).rows;
    await tx.query("UPDATE lesson SET pending_asset_id=NULL,updated_at=clock_timestamp() WHERE id=$1", [id]);
    await tx.query("DELETE FROM media_upload WHERE asset_id=$1", [assetId]);
    await tx.query("DELETE FROM media_job WHERE asset_id=$1", [assetId]);
    await tx.query("DELETE FROM media_asset WHERE id=$1", [assetId]);
    const prefix = `lessons/${id}/${assetId}/`;
    await tx.query("INSERT INTO media_cleanup(prefix,reason) VALUES ($1,'upload_canceled') ON CONFLICT DO NOTHING", [prefix]);
    return { uploads, prefix, previous: rows[0].status };
  });
  for (const upload of removed.uploads) await abortMultipart(upload);
  const purge = async () => {
    await purgePrefix(removed.prefix);
    await db.query("DELETE FROM media_cleanup WHERE prefix=$1", [removed.prefix]);
  };
  let storage: "removed" | "pending_cleanup" = "removed";
  try {
    await purge();
  } catch {
    console.error("media_cancel_cleanup_deferred");
    storage = "pending_cleanup";
  }
  // The worker notices within one lease renewal (5 s) and then deletes its own partial uploads; sweep again after that.
  setTimeout(() => void purge().catch(() => console.warn("media_cancel_cleanup_deferred")), 20_000).unref();
  const lesson = await teacherLesson(db, id);
  return { lesson, stage: removed.previous, storage, hasVideo: Boolean(lesson.currentAssetId) };
}

export async function deleteLesson(id: string) {
  const prefix = `lessons/${id}/`;
  let unitId: string | undefined;
  await transaction(async (tx) => {
    await lockLesson(tx, id);
    unitId = (await tx.query<{ unit_id: string }>("SELECT unit_id FROM lesson WHERE id=$1", [id])).rows[0]?.unit_id;
    await markAbandonedUploads(tx, id);
    // A running conversion or upload still writes under this prefix, so refuse instead of racing it.
    const busy = await tx.query(
      `SELECT 1 FROM media_asset WHERE lesson_id=$1 AND status IN ('uploading','queued','processing') FOR UPDATE`, [id],
    );
    if (busy.rowCount) throw new DomainError(409, "lesson_media_busy");
    await tx.query("DELETE FROM lesson_playback_lease WHERE lesson_id=$1", [id]);
    await tx.query("DELETE FROM lesson_preview_lease WHERE lesson_id=$1", [id]);
    await tx.query(
      `DELETE FROM playback_lease l USING lesson x JOIN media_asset a ON a.id=x.current_asset_id
       JOIN course c ON c.id=x.course_id AND c.media_prefix=a.ready_prefix
       WHERE x.id=$1 AND l.course_id=x.course_id`, [id],
    );
    await tx.query("DELETE FROM lesson_playback_progress WHERE lesson_id=$1", [id]);
    await tx.query("UPDATE lesson SET status='draft',current_asset_id=NULL,pending_asset_id=NULL WHERE id=$1", [id]);
    await tx.query("DELETE FROM media_job WHERE asset_id IN (SELECT id FROM media_asset WHERE lesson_id=$1)", [id]);
    await tx.query("DELETE FROM media_asset WHERE lesson_id=$1", [id]);
    await tx.query("DELETE FROM lesson WHERE id=$1", [id]);
    // Recorded in the same transaction so a crash after commit cannot orphan the objects unnoticed.
    await tx.query("INSERT INTO media_cleanup(prefix,reason) VALUES ($1,'lesson_deleted') ON CONFLICT DO NOTHING", [prefix]);
  });
  // lesson_material rows went with the lesson (ON DELETE CASCADE). Their files live under lessons/<id>/materials/,
  // which the prefix purge below removes along with the videos.
  if (unitId) await compactUnit(unitId);
  try {
    await purgePrefix(prefix);
    await db.query("DELETE FROM media_cleanup WHERE prefix=$1", [prefix]);
    return { id, storage: "removed" as const };
  } catch {
    console.error("lesson_media_cleanup_deferred");
    return { id, storage: "pending_cleanup" as const };
  }
}

const previewMinutes = 30;

/** Teacher-only lease for the newest ready video of a lesson, whatever the lesson's publication state. */
export async function grantPreview(userId: string, sessionId: string, lessonId: string) {
  const { rows } = await db.query<{ id: string; expires_at: Date }>(
    `INSERT INTO lesson_preview_lease(id,session_id,user_id,lesson_id,asset_id,expires_at)
     SELECT $1,$2,$3,l.id,a.id,least(clock_timestamp()+make_interval(mins => $5),s."expiresAt")
     FROM lesson l
     JOIN LATERAL (SELECT m.id FROM media_asset m WHERE m.lesson_id=l.id AND m.status='ready'
       AND m.id IN (l.pending_asset_id,l.current_asset_id)
       ORDER BY (m.id=l.pending_asset_id) DESC LIMIT 1) a ON true
     JOIN "session" s ON s.id=$2 AND s."userId"=$3 AND s."expiresAt" > clock_timestamp()
     WHERE l.id=$4
     ON CONFLICT (session_id,lesson_id) DO UPDATE SET
       id=CASE WHEN lesson_preview_lease.asset_id=EXCLUDED.asset_id AND lesson_preview_lease.expires_at > clock_timestamp()
          THEN lesson_preview_lease.id ELSE EXCLUDED.id END,
       asset_id=EXCLUDED.asset_id,expires_at=EXCLUDED.expires_at
     RETURNING id,expires_at`,
    [randomUUID(), sessionId, userId, lessonId, previewMinutes],
  );
  if (!rows.length) {
    await teacherLesson(db, lessonId);
    throw new DomainError(409, "lesson_media_not_ready");
  }
  return { url: `/api/v1/admin/media/lessons/preview/${rows[0].id}/master.m3u8`, leaseId: rows[0].id, lessonId, expiresAt: rows[0].expires_at };
}

export async function streamPreview(userId: string, sessionId: string, leaseId: string, asset: string, request: Request) {
  const { rows } = await db.query<{ prefix: string }>(
    `SELECT a.ready_prefix AS prefix FROM lesson_preview_lease l
     JOIN media_asset a ON a.id=l.asset_id AND a.lesson_id=l.lesson_id AND a.status='ready' AND a.ready_prefix IS NOT NULL
     WHERE l.id=$1 AND l.user_id=$2 AND l.session_id=$3 AND l.expires_at > clock_timestamp()`, [leaseId, userId, sessionId],
  );
  if (!rows.length) throw new DomainError(403, "playback_not_available");
  return streamPrefix(rows[0].prefix, asset, request);
}
