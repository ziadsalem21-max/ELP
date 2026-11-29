import { createHash, randomUUID } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3ServiceException } from "@aws-sdk/client-s3";
import type { PoolClient } from "pg";
import { PDFDocument, PDFName } from "pdf-lib";
import sharp, { type Sharp } from "sharp";
import { config } from "./config.js";
import { db, transaction } from "./database.js";
import { limited } from "./material-stamp.js";
import {
  CANDIDATE_DISTANCE, exactFingerprint, fingerprintImage, fingerprintPdf, hammingSql, sameThumbPicture, type Fingerprint,
} from "./receipt-fingerprint.js";
import { DomainError, lockPaymentClaim } from "./school.js";
import { s3 } from "./storage.js";

const maxReceiptBytes = 4 * 1024 * 1024;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegSignature = Buffer.from([0xff, 0xd8, 0xff]);
const receiptTypes = {
  "image/png": { extension: "png", matches: (body: Buffer) => body.subarray(0, 8).equals(pngSignature) },
  "image/jpeg": { extension: "jpg", matches: (body: Buffer) => body.subarray(0, 3).equals(jpegSignature) },
  "image/webp": { extension: "webp", matches: (body: Buffer) =>
    body.toString("latin1", 0, 4) === "RIFF" && body.toString("latin1", 8, 12) === "WEBP" },
  "application/pdf": { extension: "pdf", matches: (body: Buffer) => /^%PDF-[12]\.[0-9]/.test(body.toString("latin1", 0, 8)) },
} as const;
type ReceiptType = keyof typeof receiptTypes;
type Receipt = { object_key: string; media_type: ReceiptType; size_bytes: number };

function isReceiptType(value: string): value is ReceiptType {
  return Object.hasOwn(receiptTypes, value);
}

async function readReceipt(request: Request) {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() ?? "";
  if (!isReceiptType(contentType)) throw new DomainError(422, "invalid_receipt_type");
  const contentLength = request.headers.get("content-length");
  const expected = contentLength === null ? maxReceiptBytes : Number(contentLength);
  if (!Number.isSafeInteger(expected) || expected < 0) throw new DomainError(422, "invalid_receipt");
  if (expected > maxReceiptBytes) throw new DomainError(413, "payload_too_large");
  if (!request.body || expected === 0) throw new DomainError(422, "invalid_receipt");

  const bytes = Buffer.allocUnsafe(expected);
  const reader = request.body.getReader();
  let received = 0;
  let complete = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        complete = true;
        break;
      }
      if (received + chunk.value.byteLength > maxReceiptBytes) throw new DomainError(413, "payload_too_large");
      if (received + chunk.value.byteLength > expected) throw new DomainError(422, "invalid_receipt");
      bytes.set(chunk.value, received);
      received += chunk.value.byteLength;
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  if (contentLength !== null && received !== expected) throw new DomainError(422, "invalid_receipt");
  const body = bytes.subarray(0, received);
  if (!receiptTypes[contentType].matches(body)) throw new DomainError(422, "invalid_receipt_signature");
  return { body, contentType };
}

const maxReceiptEdge = 2400;
const maxReceiptPixels = 40_000_000;
const maxReceiptPdfPages = 20;
const decodedFormats: Record<string, ReceiptType> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };

type PreparedReceipt = { body: Buffer; contentType: ReceiptType; fingerprint: Fingerprint };

function encodeImage(pipeline: Sharp, type: ReceiptType) {
  if (type === "image/jpeg") return pipeline.jpeg({ quality: 88 }).toBuffer();
  if (type === "image/webp") return pipeline.webp({ quality: 88 }).toBuffer();
  return pipeline.png({ compressionLevel: 9 }).toBuffer();
}

/**
 * Decodes and re-encodes an image receipt: only PNG, JPEG or WebP that really decode are accepted, EXIF/GPS/ICC and any
 * trailing or embedded payload are dropped, orientation is applied, and the longest edge is capped. The stored bytes are
 * the re-encoded output. A PDF is parsed (unparseable or encrypted files are refused), its script and metadata entries
 * are removed, and it is saved again so nothing outside the parsed objects survives.
 */
async function prepareReceipt(body: Buffer, declared: ReceiptType): Promise<PreparedReceipt> {
  if (declared === "application/pdf") {
    let saved: Buffer;
    try {
      const pdf = await PDFDocument.load(body, { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: true });
      const pages = pdf.getPageCount();
      if (pages < 1 || pages > maxReceiptPdfPages) throw new DomainError(422, "invalid_receipt");
      for (const key of ["OpenAction", "AA", "Names", "Metadata", "AcroForm"]) pdf.catalog.delete(PDFName.of(key));
      pdf.setTitle(""); pdf.setAuthor(""); pdf.setSubject(""); pdf.setKeywords([]); pdf.setCreator(""); pdf.setProducer("");
      saved = Buffer.from(await pdf.save({ useObjectStreams: false, updateFieldAppearances: false }));
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(422, "invalid_receipt");
    }
    if (saved.byteLength > maxReceiptBytes) throw new DomainError(413, "payload_too_large");
    const reloaded = await PDFDocument.load(saved, { updateMetadata: false }).catch(() => null);
    if (!reloaded) throw new DomainError(422, "invalid_receipt");
    return { body: saved, contentType: declared, fingerprint: await fingerprintPdf(saved, reloaded) };
  }
  let output: Buffer;
  let type: ReceiptType = declared;
  try {
    const options = { limitInputPixels: maxReceiptPixels, failOn: "error" as const };
    const meta = await sharp(body, options).metadata();
    if (!meta.width || !meta.height || (meta.pages ?? 1) > 1) throw new DomainError(422, "invalid_receipt");
    if (decodedFormats[meta.format ?? ""] !== declared) throw new DomainError(422, "invalid_receipt_signature");
    const source = (edge: number) => sharp(body, options).rotate().resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true });
    output = await encodeImage(source(maxReceiptEdge), declared);
    if (output.byteLength > maxReceiptBytes) {
      type = "image/jpeg";
      output = await encodeImage(source(maxReceiptEdge).flatten({ background: "#ffffff" }), type);
    }
    if (output.byteLength > maxReceiptBytes) output = await encodeImage(source(1600).flatten({ background: "#ffffff" }), "image/jpeg");
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(422, "invalid_receipt");
  }
  if (output.byteLength > maxReceiptBytes) throw new DomainError(413, "payload_too_large");
  return { body: output, contentType: type, fingerprint: await fingerprintImage(output) };
}

/* ---------- Duplicate-picture matches ---------- */

export const receiptFingerprintSchema = `
  ALTER TABLE payment_receipt ADD COLUMN IF NOT EXISTS phash bigint;
  ALTER TABLE payment_receipt ADD COLUMN IF NOT EXISTS phash_kind text CHECK (phash_kind IN ('dhash', 'exact', 'failed'));
  ALTER TABLE payment_receipt ADD COLUMN IF NOT EXISTS thumb bytea;
  CREATE INDEX IF NOT EXISTS payment_receipt_unhashed ON payment_receipt(created_at) WHERE phash_kind IS NULL;
  CREATE TABLE IF NOT EXISTS payment_receipt_match (
    claim_id uuid NOT NULL REFERENCES payment_claim(id),
    other_claim_id uuid NOT NULL REFERENCES payment_claim(id),
    distance smallint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (claim_id, other_claim_id),
    CHECK (claim_id <> other_claim_id)
  );
  CREATE INDEX IF NOT EXISTS payment_receipt_match_other ON payment_receipt_match(other_claim_id);
`;

export async function initializeReceiptFingerprints() {
  await db.query(receiptFingerprintSchema);
}

/**
 * Rebuilds the "same picture on another claim" rows for one claim from its current receipt. Warning data only: it never
 * blocks an upload or an approval. Serialized with an advisory lock so two simultaneous uploads of one picture see each other.
 */
async function recomputeMatches(tx: PoolClient, claimId: string) {
  await tx.query("SELECT pg_advisory_xact_lock(145211)");
  await tx.query("DELETE FROM payment_receipt_match WHERE claim_id=$1 OR other_claim_id=$1", [claimId]);
  const { rows: [own] } = await tx.query<{ phash: string | null; phash_kind: string | null; thumb: Buffer | null }>(
    "SELECT phash::text,phash_kind,thumb FROM payment_receipt WHERE claim_id=$1", [claimId],
  );
  if (!own?.phash || !own.phash_kind || own.phash_kind === "failed") return;
  const { rows } = await tx.query<{ claim_id: string; thumb: Buffer | null; distance: number }>(
    `SELECT r.claim_id, r.thumb, ${hammingSql("r.phash", "$2::bigint")} AS distance FROM payment_receipt r
     WHERE r.claim_id<>$1 AND r.phash_kind=$3 AND ${hammingSql("r.phash", "$2::bigint")} <= $4`,
    [claimId, own.phash, own.phash_kind, own.phash_kind === "exact" ? 0 : CANDIDATE_DISTANCE],
  );
  for (const row of rows) {
    if (own.phash_kind === "dhash" && !(own.thumb && row.thumb && sameThumbPicture(own.thumb, row.thumb))) continue;
    await tx.query(
      `INSERT INTO payment_receipt_match(claim_id,other_claim_id,distance) VALUES ($1,$2,$3),($2,$1,$3) ON CONFLICT DO NOTHING`,
      [claimId, row.claim_id, row.distance],
    );
  }
}

export type DuplicateOf = { claimId: string; studentPublicId: string; studentName: string; status: string; createdAt: Date; distance: number };

/** Teacher side only: adds `duplicateOf` (other claims whose receipt is the same picture) to each claim. */
export async function withDuplicateFlags<T extends { id: string; hasReceipt: boolean }>(claims: T[]) {
  const ids = claims.filter((claim) => claim.hasReceipt).map((claim) => claim.id);
  const byClaim = new Map<string, DuplicateOf[]>();
  if (ids.length) {
    const { rows } = await db.query<DuplicateOf & { owner: string }>(
      `SELECT m.claim_id AS owner, m.other_claim_id AS "claimId", p.public_id AS "studentPublicId", u.name AS "studentName",
         o.status, o.created_at AS "createdAt", m.distance
       FROM payment_receipt_match m
       JOIN payment_claim o ON o.id=m.other_claim_id
       JOIN school_profile p ON p.user_id=o.user_id
       JOIN "user" u ON u.id=o.user_id
       WHERE m.claim_id = ANY($1::uuid[]) ORDER BY o.created_at`,
      [ids],
    );
    for (const { owner, ...match } of rows) byClaim.set(owner, [...(byClaim.get(owner) ?? []), match]);
  }
  return claims.map((claim) => ({ ...claim, duplicateOf: byClaim.get(claim.id) ?? [] }));
}

/**
 * Fingerprints receipts stored before this feature existed. Idempotent: only rows without a kind are touched, and a
 * receipt that cannot be read is marked "failed" so it is not retried at every start. Stored objects are left as they are.
 */
export async function backfillReceiptFingerprints() {
  const { rows } = await db.query<{ claim_id: string; object_key: string; media_type: ReceiptType }>(
    "SELECT claim_id,object_key,media_type FROM payment_receipt WHERE phash_kind IS NULL ORDER BY created_at",
  );
  for (const row of rows) {
    let fingerprint: Fingerprint | null = null;
    try {
      const object = await s3.send(new GetObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: row.object_key }), { abortSignal: AbortSignal.timeout(20_000) });
      const bytes = Buffer.from(await object.Body!.transformToByteArray());
      fingerprint = await limited(async () => {
        if (row.media_type !== "application/pdf") return fingerprintImage(bytes);
        try { return await fingerprintPdf(bytes, await PDFDocument.load(bytes, { updateMetadata: false })); } catch { return exactFingerprint(bytes); }
      });
    } catch {
      console.error(JSON.stringify({ event: "receipt_backfill_unreadable", claimId: row.claim_id }));
    }
    await transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_receipt SET phash=$2,phash_kind=$3,thumb=$4 WHERE claim_id=$1 AND phash_kind IS NULL",
        [row.claim_id, fingerprint?.phash.toString() ?? null, fingerprint?.kind ?? "failed", fingerprint?.thumb ?? null],
      );
      await recomputeMatches(tx, row.claim_id);
    }).catch(() => console.error(JSON.stringify({ event: "receipt_backfill_failed", claimId: row.claim_id })));
  }
  if (rows.length) console.log(JSON.stringify({ event: "receipt_backfill_done", receipts: rows.length }));
}

export type ReceiptOutcome = "created" | "replaced" | "unchanged";

/**
 * Attach a receipt, or (replace=true) swap the one on a claim that is still awaiting review.
 * Without replace an existing different receipt stays immutable (409 receipt_already_attached).
 */
export async function uploadPaymentReceipt(ownerId: string, claimId: string, request: Request, replace = false): Promise<ReceiptOutcome> {
  const raw = await readReceipt(request);
  const { body, contentType, fingerprint } = await limited(() => prepareReceipt(raw.body, raw.contentType));
  const digest = createHash("sha256").update(body).digest("hex");
  const result = await transaction(async (tx): Promise<{ outcome: ReceiptOutcome; replaced?: { editId: string; oldKey: string } }> => {
    const { claim } = await lockPaymentClaim(tx, claimId, ownerId);
    const key = `payment-evidence/${claim.id}/${digest}`;
    if (claim.hasReceipt) {
      const { rows: [receipt] } = await tx.query<Receipt>(
        "SELECT object_key,media_type,size_bytes FROM payment_receipt WHERE claim_id=$1", [claim.id],
      );
      if (receipt.object_key === key && receipt.media_type === contentType && receipt.size_bytes === body.byteLength) {
        return { outcome: "unchanged" };
      }
      if (!replace) throw new DomainError(409, "receipt_already_attached");
      if (claim.status !== "pending" && claim.status !== "clarification_requested") {
        throw new DomainError(409, "claim_already_decided");
      }
      await s3.send(new PutObjectCommand({
        Bucket: config.S3_PRIVATE_BUCKET, Key: key, Body: body, ContentType: contentType,
      }), { abortSignal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]) });
      // The new object is written first and referenced in the same commit as the audit row; the old object is
      // only removed after that commit, so a failure at any point never leaves the claim without a receipt.
      const editId = randomUUID();
      await tx.query(
        `UPDATE payment_receipt SET object_key=$2, media_type=$3, size_bytes=$4, created_at=clock_timestamp(),
           phash=$5, phash_kind=$6, thumb=$7 WHERE claim_id=$1`,
        [claim.id, key, contentType, body.byteLength, fingerprint.phash.toString(), fingerprint.kind, fingerprint.thumb],
      );
      await recomputeMatches(tx, claim.id);
      await tx.query("UPDATE payment_claim SET edited_at=clock_timestamp() WHERE id=$1", [claim.id]);
      await tx.query(
        `INSERT INTO payment_claim_edit (id,claim_id,actor_id,old_reference,new_reference,old_object_key,new_object_key,old_media_type,new_media_type)
         VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8)`,
        [editId, claim.id, ownerId, claim.reference, receipt.object_key, key, receipt.media_type, contentType],
      );
      return { outcome: "replaced", replaced: { editId, oldKey: receipt.object_key } };
    }
    if (claim.status !== "pending" && claim.status !== "clarification_requested") {
      throw new DomainError(409, "claim_already_decided");
    }

    await s3.send(new PutObjectCommand({
      Bucket: config.S3_PRIVATE_BUCKET, Key: key, Body: body, ContentType: contentType,
    }), { abortSignal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]) });
    // A lost commit response must not cause deletion of an object that the database may already reference.
    await tx.query(
      "INSERT INTO payment_receipt(claim_id,object_key,media_type,size_bytes,phash,phash_kind,thumb) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [claim.id, key, contentType, body.byteLength, fingerprint.phash.toString(), fingerprint.kind, fingerprint.thumb],
    );
    await recomputeMatches(tx, claim.id);
    return { outcome: "created" };
  });
  if (result.replaced) await removeReplacedObject(claimId, result.replaced.editId, result.replaced.oldKey);
  return result.outcome;
}

/** Best effort. An object that could not be removed stays listed by payment_claim_edit.old_object_deleted_at IS NULL. */
async function removeReplacedObject(claimId: string, editId: string, oldKey: string) {
  try {
    const { rowCount } = await db.query("SELECT 1 FROM payment_receipt WHERE object_key=$1", [oldKey]);
    if (rowCount) return;
    await s3.send(new DeleteObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: oldKey }), { abortSignal: AbortSignal.timeout(10_000) });
    await db.query("UPDATE payment_claim_edit SET old_object_deleted_at=clock_timestamp() WHERE id=$1 AND claim_id=$2", [editId, claimId]);
  } catch {
    console.error(JSON.stringify({ event: "receipt_cleanup_failed", claimId }));
  }
}

export async function readPaymentReceipt(claimId: string, request: Request, ownerId?: string) {
  const { rows: [receipt] } = await db.query<Receipt>(
    `SELECT r.object_key,r.media_type,r.size_bytes FROM payment_receipt r
     JOIN payment_claim c ON c.id=r.claim_id WHERE c.id=$1 AND ($2::uuid IS NULL OR c.user_id=$2)`,
    [claimId, ownerId ?? null],
  );
  if (!receipt) throw new DomainError(404, "receipt_not_found");
  try {
    const result = await s3.send(new GetObjectCommand({ Bucket: config.S3_PRIVATE_BUCKET, Key: receipt.object_key }),
      { abortSignal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]) });
    if (!result.Body) throw new DomainError(404, "receipt_not_found");
    const disposition = receipt.media_type === "application/pdf" ? "attachment" : "inline";
    return new Response(result.Body.transformToWebStream(), { headers: {
      "Content-Type": receipt.media_type,
      "Content-Length": String(receipt.size_bytes),
      "Content-Disposition": `${disposition}; filename="payment-receipt.${receiptTypes[receipt.media_type].extension}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; sandbox; frame-ancestors 'none'",
    } });
  } catch (error) {
    if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) {
      throw new DomainError(404, "receipt_not_found");
    }
    throw error;
  }
}
