import type { Context, MiddlewareHandler } from "hono";
import { db } from "./database.js";
import { DomainError } from "./school.js";

/**
 * Generic token-bucket limiter for authenticated writes (and guests, keyed by IP).
 *
 * Usage (other modules may import this):
 *
 *   await limit(c, { key: "ticket-create", capacity: 5, refillPerSec: 5 / 3600, subject: userId });
 *   app.post("/x", rateLimit({ key: "x", capacity: 30, refillPerSec: 30 / 3600 }, (c) => userIdOf(c)), handler);
 *   await limitKey("lease:" + userId, { capacity: 20, refillPerSec: 1 });      // no Hono context needed
 *   const wait = await tryConsume("k", { capacity: 5, refillPerSec: 0.01 });   // returns 0 when allowed, else seconds to wait
 *
 * - `key` names the action ("ticket-create"). `subject` is the user id; when it is missing the client IP is used,
 *   so guests are limited per IP. The stored bucket key is `<key>:<subject or ip:...>`.
 * - A bucket starts full (`capacity` tokens) and refills at `refillPerSec`. `cost` (default 1) tokens are taken per call.
 *   `capacity: 5, refillPerSec: 5/3600` means "5 per hour, burst of 5". A denied call consumes nothing.
 * - On denial a DomainError(429, "rate_limited") is thrown. The shared error handler in index.ts turns
 *   `nextEligibleAt` into a Retry-After header, and the JSON body carries error.code = "rate_limited".
 * - State lives in Postgres (table rate_bucket, one atomic upsert per check), so it survives restarts and works for
 *   more than one API instance. If Postgres fails the check falls back to an in-memory bucket of the same shape
 *   (per process, so effectively per-instance); the limiter never turns a database blip into an outage.
 * - Idle buckets are deleted after two days (they would be full again anyway).
 */

export type LimitOptions = { key: string; capacity: number; refillPerSec: number; cost?: number; subject?: string };
export type BucketShape = { capacity: number; refillPerSec: number; cost?: number };

export const rateLimitSchema = `
  CREATE UNLOGGED TABLE IF NOT EXISTS rate_bucket (
    key text PRIMARY KEY,
    tokens double precision NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    allowed boolean NOT NULL DEFAULT true
  );
  CREATE INDEX IF NOT EXISTS rate_bucket_updated ON rate_bucket(updated_at);
`;

const memory = new Map<string, { tokens: number; at: number }>();

function consumeInMemory(key: string, { capacity, refillPerSec, cost = 1 }: BucketShape) {
  const now = Date.now();
  const current = memory.get(key);
  const tokens = Math.min(capacity, current ? current.tokens + ((now - current.at) / 1000) * refillPerSec : capacity);
  if (tokens >= cost) {
    memory.set(key, { tokens: tokens - cost, at: now });
    return 0;
  }
  memory.set(key, { tokens, at: now });
  return (cost - tokens) / refillPerSec;
}

/** Takes `cost` tokens. Returns 0 when allowed, otherwise the seconds until enough tokens exist. */
export async function tryConsume(key: string, bucket: BucketShape): Promise<number> {
  const { capacity, refillPerSec, cost = 1 } = bucket;
  if (!(capacity >= cost) || !(refillPerSec > 0)) throw new Error("invalid_rate_limit");
  try {
    const { rows: [row] } = await db.query<{ tokens: number; allowed: boolean }>(
      `INSERT INTO rate_bucket AS b (key,tokens,updated_at,allowed) VALUES ($1,$2::float8-$4::float8,clock_timestamp(),true)
       ON CONFLICT (key) DO UPDATE SET
         tokens = CASE WHEN LEAST($2::float8, b.tokens + EXTRACT(EPOCH FROM (clock_timestamp()-b.updated_at))*$3::float8) >= $4::float8
                       THEN LEAST($2::float8, b.tokens + EXTRACT(EPOCH FROM (clock_timestamp()-b.updated_at))*$3::float8) - $4::float8
                       ELSE LEAST($2::float8, b.tokens + EXTRACT(EPOCH FROM (clock_timestamp()-b.updated_at))*$3::float8) END,
         allowed = LEAST($2::float8, b.tokens + EXTRACT(EPOCH FROM (clock_timestamp()-b.updated_at))*$3::float8) >= $4::float8,
         updated_at = clock_timestamp()
       RETURNING tokens, allowed`,
      [key, capacity, refillPerSec, cost],
    );
    if (row.allowed) return 0;
    return Math.max(1, (cost - row.tokens) / refillPerSec);
  } catch {
    return consumeInMemory(key, bucket);
  }
}

export function clientIp(c: Context) {
  // Caddy replaces X-Forwarded-For with the connecting address, so its first entry is the client.
  const forwarded = c.req.header("x-forwarded-for")?.split(",")[0].trim();
  return (forwarded || c.req.header("x-real-ip") || "unknown").slice(0, 64);
}

export async function limitKey(key: string, bucket: BucketShape) {
  const wait = await tryConsume(key, bucket);
  if (wait > 0) throw new DomainError(429, "rate_limited", new Date(Date.now() + Math.ceil(wait) * 1000));
}

export async function limit(c: Context, options: LimitOptions) {
  const { key, subject, ...bucket } = options;
  await limitKey(`${key}:${subject ? `u:${subject}` : `ip:${clientIp(c)}`}`, bucket);
}

export function rateLimit(
  options: Omit<LimitOptions, "subject">, subject?: (c: Context) => string | undefined | Promise<string | undefined>,
): MiddlewareHandler {
  return async (c, next) => {
    await limit(c, { ...options, subject: subject ? await subject(c) : undefined });
    await next();
  };
}

export const perHour = (count: number): BucketShape => ({ capacity: count, refillPerSec: count / 3600 });
export const perDay = (count: number): BucketShape => ({ capacity: count, refillPerSec: count / 86400 });

/** Schema only (runs in the migration step). */
export async function initializeRateLimit() {
  await db.query(rateLimitSchema);
}

/** Runtime housekeeping: drop idle buckets. Call once after startup. */
export function startRateLimitSweep() {
  const sweep = () => {
    db.query("DELETE FROM rate_bucket WHERE updated_at < clock_timestamp() - interval '2 days'").catch(() => {});
    const cutoff = Date.now() - 2 * 86_400_000;
    for (const [key, bucket] of memory) if (bucket.at < cutoff) memory.delete(key);
  };
  sweep();
  setInterval(sweep, 3_600_000).unref();
}
