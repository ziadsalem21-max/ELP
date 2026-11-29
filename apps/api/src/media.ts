import { randomUUID } from "node:crypto";
import { GetObjectCommand, HeadObjectCommand, S3ServiceException } from "@aws-sdk/client-s3";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { config } from "./config.js";
import { db, transaction } from "./database.js";
import { DomainError } from "./school.js";
import { limitKey, perHour } from "./user-rate-limit.js";
import { s3 } from "./storage.js";

export type LeaseOptions = { playerId?: string; renewLeaseId?: string };

export async function grantPlayback(userId: string, sessionId: string, lessonId?: string, options: LeaseOptions = {}) {
  // L4: 60 leases per hour per student (a refresh is one lease every ~10 minutes).
  await limitKey(`lease:u:${userId}`, perHour(60));
  // A teacher's revocation must finish before a subsequent lease can be minted.
  const { rows } = await transaction(async (tx) => {
    await tx.query("SELECT user_id FROM school_profile WHERE user_id=$1 FOR SHARE", [userId]);
    // Serialise one student's grants so "newest wins" is well defined.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,7))", [userId]);
    if (options.renewLeaseId) {
      const gone = await tx.query("SELECT 1 FROM lesson_lease_superseded WHERE lease_id=$1 AND user_id=$2", [options.renewLeaseId, userId]);
      // A refresh must never take playback back from a newer player: only the explicit "Play here" (no renewLeaseId) does.
      if (gone.rowCount) throw new DomainError(403, "lease_superseded");
    }
    const before = await tx.query<{ id: string }>(
      "SELECT id FROM lesson_playback_lease WHERE user_id=$1 AND expires_at > clock_timestamp()", [userId],
    );
    const granted = await tx.query<{ id: string; expires_at: Date; lesson_id: string }>(
    `INSERT INTO lesson_playback_lease (id,session_id,user_id,lesson_id,asset_id,expires_at,player_id)
     SELECT $1,$2,$3,x.id,a.id,least(clock_timestamp()+interval '10 minutes',e.expires_at,s."expiresAt"),$5::uuid
     FROM school_profile p
     JOIN course c ON c.id=p.course_id AND c.published
     JOIN lesson x ON x.course_id=c.id AND x.status='published'
     JOIN course_unit un ON un.id=x.unit_id AND un.published
     JOIN media_asset a ON a.id=x.current_asset_id AND a.status='ready'
     JOIN entitlement e ON e.user_id=p.user_id AND e.course_id=c.id AND e.revoked_at IS NULL
     JOIN "session" s ON s.id=$2 AND s."userId"=$3
     WHERE p.user_id=$3 AND p.status='active' AND p.role='student'
       AND e.expires_at > clock_timestamp() AND s."expiresAt" > clock_timestamp()
       AND ($4::uuid IS NULL OR x.id=$4)
     ORDER BY un.position,x.position,x.created_at,x.id LIMIT 1
     ON CONFLICT (session_id,lesson_id) DO UPDATE SET
       id=CASE WHEN lesson_playback_lease.asset_id=EXCLUDED.asset_id AND lesson_playback_lease.expires_at > clock_timestamp()
            AND lesson_playback_lease.player_id IS NOT DISTINCT FROM EXCLUDED.player_id
          THEN lesson_playback_lease.id ELSE EXCLUDED.id END,
       asset_id=EXCLUDED.asset_id,expires_at=EXCLUDED.expires_at,player_id=EXCLUDED.player_id
     RETURNING id,expires_at,lesson_id`,
      [randomUUID(), sessionId, userId, lessonId ?? null, options.playerId ?? null],
    );
    if (granted.rows.length) {
      // Decision 2: newest wins. Every other live lease of this student is revoked and remembered, so the older
      // player can be told "lease_superseded" instead of a generic failure.
      const keep = granted.rows[0].id;
      const older = before.rows.map((row) => row.id).filter((id) => id !== keep);
      if (older.length) {
        await tx.query(
          `INSERT INTO lesson_lease_superseded(lease_id,user_id) SELECT unnest($1::uuid[]),$2 ON CONFLICT DO NOTHING`, [older, userId],
        );
        await tx.query("DELETE FROM lesson_playback_lease WHERE user_id=$1 AND id<>$2", [userId, keep]);
      }
      await tx.query("DELETE FROM lesson_lease_superseded WHERE superseded_at < clock_timestamp() - interval '2 days'");
    }
    return granted;
  });
  if (!rows.length) throw new DomainError(403, "playback_not_available");
  return {
    url: `/api/v1/media/${rows[0].id}/master.m3u8`,
    leaseId: rows[0].id,
    lessonId: rows[0].lesson_id,
    expiresAt: rows[0].expires_at,
  };
}

export function permittedAsset(name: string) {
  return /^(?:master\.m3u8|(?:hi|low)(?:\.m3u8|_[0-9]{3,8}\.ts)|poster\.jpg)$/.test(name);
}

type Lease = { lessonId: string; assetId: string; prefix: string; durationMs: number };

async function playbackLease(conn: Pool | PoolClient, userId: string, sessionId: string, id: string) {
  const { rows } = await conn.query<Lease>(
    `SELECT x.id AS "lessonId",a.id AS "assetId",a.ready_prefix AS prefix,a.duration_ms::integer AS "durationMs"
     FROM lesson_playback_lease l
     JOIN lesson x ON x.id=l.lesson_id AND x.status='published'
     JOIN course_unit un ON un.id=x.unit_id AND un.published
     JOIN media_asset a ON a.id=l.asset_id AND a.lesson_id=x.id AND a.status='ready'
     JOIN course c ON c.id=x.course_id AND c.published
     JOIN school_profile p ON p.user_id=l.user_id AND p.course_id=c.id AND p.status='active' AND p.role='student'
     JOIN entitlement e ON e.user_id=l.user_id AND e.course_id=c.id AND e.revoked_at IS NULL
     WHERE l.id=$1 AND l.user_id=$2 AND l.session_id=$3
       AND l.expires_at > clock_timestamp() AND e.expires_at > clock_timestamp()`, [id, userId, sessionId],
  );
  return rows[0] as Lease | undefined;
}

/** 403 lease_superseded when a newer player took over this student's playback; otherwise the generic 403. */
async function unavailable(userId: string, leaseId: string) {
  const { rowCount } = await db.query("SELECT 1 FROM lesson_lease_superseded WHERE lease_id=$1 AND user_id=$2", [leaseId, userId]);
  return new DomainError(403, rowCount ? "lease_superseded" : "playback_not_available");
}

/** Cheap heartbeat for the player: is this lease still the student's live one? */
export async function leaseStatus(userId: string, sessionId: string, leaseId: string) {
  const { rows } = await db.query<{ expires_at: Date }>(
    `SELECT expires_at FROM lesson_playback_lease WHERE id=$1 AND user_id=$2 AND session_id=$3 AND expires_at > clock_timestamp()`,
    [leaseId, userId, sessionId],
  );
  if (!rows.length) throw await unavailable(userId, leaseId);
  return { active: true, expiresAt: rows[0].expires_at };
}

async function legacyPrefix(userId: string, sessionId: string, leaseId: string) {
  const { rows } = await db.query<{ prefix: string }>(
    `SELECT c.media_prefix AS prefix FROM playback_lease l
     JOIN school_profile p ON p.user_id=l.user_id AND p.course_id=l.course_id AND p.status='active' AND p.role='student'
     JOIN course c ON c.id=l.course_id AND c.published AND c.media_prefix IS NOT NULL
     JOIN lesson x ON x.course_id=c.id AND x.status='published'
     JOIN course_unit un ON un.id=x.unit_id AND un.published
     JOIN media_asset a ON a.id=x.current_asset_id AND a.ready_prefix=c.media_prefix AND a.status='ready'
     JOIN entitlement e ON e.user_id=l.user_id AND e.course_id=c.id AND e.revoked_at IS NULL
     WHERE l.id=$1 AND l.user_id=$2 AND l.session_id=$3
       AND l.expires_at > clock_timestamp() AND e.expires_at > clock_timestamp()`, [leaseId, userId, sessionId],
  );
  return rows[0]?.prefix;
}

export async function streamAsset(
  userId: string,
  sessionId: string,
  leaseId: string,
  asset: string,
  request: Request,
) {
  if (!permittedAsset(asset)) throw new DomainError(404, "asset_not_found");
  const lease = await playbackLease(db, userId, sessionId, leaseId);
  const prefix = lease?.prefix ?? await legacyPrefix(userId, sessionId, leaseId);
  if (!prefix) throw await unavailable(userId, leaseId);
  return streamPrefix(prefix, asset, request);
}

/** Streams one permitted object under an already-authorised prefix. Callers must authorise first. */
export async function streamPrefix(prefix: string, asset: string, request: Request) {
  if (!permittedAsset(asset)) throw new DomainError(404, "asset_not_found");

  const range = request.headers.get("range");
  if (range && !/^bytes=(?:\d{1,15}-\d{0,15}|-\d{1,15})$/.test(range)) {
    return new Response(null, { status: 416, headers: { "Cache-Control": "private, no-store" } });
  }
  const locator = { Bucket: config.S3_PRIVATE_BUCKET, Key: `${prefix}/${asset}`, Range: range ?? undefined };
  const abortSignal = request.signal;
  try {
    const object = request.method === "HEAD"
      ? await s3.send(new HeadObjectCommand(locator), { abortSignal })
      : await s3.send(new GetObjectCommand(locator), { abortSignal });
    const headers = new Headers({
      "Content-Type": asset.endsWith(".m3u8") ? "application/vnd.apple.mpegurl"
        : asset.endsWith(".jpg") ? "image/jpeg" : "video/mp2t",
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (object.ContentLength !== undefined) headers.set("Content-Length", String(object.ContentLength));
    if (object.ContentRange) headers.set("Content-Range", object.ContentRange);
    const body = "Body" in object ? (object as Awaited<ReturnType<typeof getObject>>).Body : undefined;
    return new Response(body?.transformToWebStream() ?? null, {
      status: range && object.ContentRange ? 206 : 200,
      headers,
    });
  } catch (error) {
    if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 416) {
      return new Response(null, { status: 416, headers: { "Cache-Control": "private, no-store" } });
    }
    if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) {
      throw new DomainError(404, "asset_not_found");
    }
    throw error;
  }
}

function getObject(command: GetObjectCommand) {
  return s3.send(command);
}

export async function getStudentLessons(userId: string) {
  return transaction(async (tx) => {
    const selected = await tx.query<{ course_id: string }>(
      `SELECT c.id AS course_id FROM school_profile p JOIN course c ON c.id=p.course_id AND c.published
       JOIN entitlement e ON e.user_id=p.user_id AND e.course_id=c.id AND e.revoked_at IS NULL
       WHERE p.user_id=$1 AND p.role='student' AND p.status='active' AND e.expires_at>clock_timestamp()`,
      [userId],
    );
    if (!selected.rows.length) throw new DomainError(403, "learning_access_required");
    const { rows } = await tx.query(
      `SELECT x.id,c.year,x.title,x.description,x.position,a.duration_ms::integer AS "durationMs",
         jsonb_build_object('id',un.id,'title',un.title,'position',un.position) AS unit,
         (SELECT count(*)::integer FROM lesson_material m WHERE m.lesson_id=x.id) AS "materialCount",
         CASE WHEN p.user_id IS NOT NULL THEN jsonb_build_object(
           'positionSeconds',p.position_ms/1000.0,'watchedSeconds',p.watched_ms/1000.0,'completed',p.completed
         ) END AS progress
       FROM lesson x JOIN course c ON c.id=x.course_id AND c.published
       JOIN course_unit un ON un.id=x.unit_id AND un.published
       JOIN media_asset a ON a.id=x.current_asset_id AND a.status='ready'
       LEFT JOIN lesson_playback_progress p ON p.lesson_id=x.id AND p.asset_id=a.id AND p.user_id=$1
       WHERE x.course_id=$2 AND x.status='published' ORDER BY un.position,x.position,x.created_at,x.id`,
      [userId, selected.rows[0].course_id],
    );
    return rows;
  });
}

// Sanity bound only (24 h). The real ceiling is the lesson's own duration, enforced in recordProgress; a lesson of
// up to 3 h must save and resume at any position. The size of one report is capped by the range count.
const seconds = z.number().min(0).max(86_400);
export const progressInput = z.strictObject({
  leaseId: z.uuid(), positionSeconds: seconds,
  ranges: z.array(z.strictObject({ start: seconds, end: seconds }).refine(({ start, end }) => end >= start)).max(120),
});
type Interval = [number, number];

function mergeIntervals(intervals: Interval[]) {
  const result: Interval[] = [];
  for (const [start, end] of intervals.sort((a, b) => a[0] - b[0])) {
    const last = result.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}

export async function recordProgress(userId: string, sessionId: string, lessonId: string, input: z.infer<typeof progressInput>) {
  // L4: about one report per 5 s per student (small burst for the pause/seek saves).
  await limitKey(`progress:u:${userId}`, { capacity: 6, refillPerSec: 0.2 });
  return transaction(async (tx) => {
    const lease = await playbackLease(tx, userId, sessionId, input.leaseId);
    if (lease?.lessonId !== lessonId) throw await unavailable(userId, input.leaseId);
    // Positions and ranges must lie inside the lesson (5 s tolerance for container/clock rounding).
    const limit = lease.durationMs / 1000 + 5;
    if (input.positionSeconds > limit || input.ranges.some(({ start, end }) => start > limit || end > limit)) {
      throw new DomainError(422, "invalid_input");
    }
    const identity = [userId, lessonId, lease.assetId];
    await tx.query(
      `INSERT INTO lesson_playback_progress(user_id,lesson_id,asset_id,position_ms,watched_ms,ranges)
       VALUES ($1,$2,$3,0,0,'[]') ON CONFLICT DO NOTHING`, identity,
    );
    const { rows } = await tx.query<{ ranges: Interval[] }>(
      `SELECT ranges FROM lesson_playback_progress WHERE user_id=$1 AND lesson_id=$2 AND asset_id=$3 FOR UPDATE`, identity,
    );
    const toMs = (value: number) => Math.min(Math.round(value * 1000), lease.durationMs);
    const played = input.ranges.map(({ start, end }): Interval => [toMs(start), toMs(end)]);
    const ranges = mergeIntervals([...rows[0].ranges, ...played]).filter(([start, end]) => end - start >= 150);
    const watchedMs = ranges.reduce((total, [start, end]) => total + end - start, 0);
    const positionMs = toMs(input.positionSeconds);
    const completed = watchedMs * 10 >= lease.durationMs * 9;
    await tx.query(
      `UPDATE lesson_playback_progress SET position_ms=$4,watched_ms=$5,ranges=$6,completed=$7,updated_at=clock_timestamp()
       WHERE user_id=$1 AND lesson_id=$2 AND asset_id=$3`,
      [...identity, positionMs, watchedMs, JSON.stringify(ranges), completed],
    );
    return { positionSeconds: positionMs / 1000, watchedSeconds: watchedMs / 1000, completed };
  });
}
