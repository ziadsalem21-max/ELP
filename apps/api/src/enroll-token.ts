import { createHash, randomBytes } from "node:crypto";
import { db } from "./database.js";

/**
 * Production only: the teacher's first authenticator enrollment needs a one-time token issued from the server
 * console (`node dist/admin-enroll-token.js`). Only a hash is stored. The token expires and is shown once.
 */
const lifetimeMinutes = 30;
const digest = (token: string) => createHash("sha256").update("ziad-enroll-token\0").update(token).digest("hex");

export async function ensureEnrollTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS admin_enroll_token (
      user_id uuid PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
      token_hash text NOT NULL,
      expires_at timestamptz NOT NULL
    )`);
}

export async function issueEnrollToken(email?: string) {
  const { rows } = await db.query<{ id: string; email: string }>(
    `SELECT u.id, u.email FROM "user" u JOIN school_profile p ON p.user_id=u.id
     WHERE p.role='admin' AND ($1::text IS NULL OR u.email=lower($1)) ORDER BY u."createdAt" LIMIT 2`,
    [email ?? null],
  );
  if (!rows.length) throw new Error("No teacher account found. Pass the teacher's email address.");
  if (rows.length > 1) throw new Error("More than one teacher account exists. Pass the teacher's email address.");
  const token = randomBytes(24).toString("base64url");
  const { rows: [row] } = await db.query<{ expires_at: Date }>(
    `INSERT INTO admin_enroll_token (user_id, token_hash, expires_at)
     VALUES ($1, $2, clock_timestamp() + make_interval(mins => $3))
     ON CONFLICT (user_id) DO UPDATE SET token_hash=EXCLUDED.token_hash, expires_at=EXCLUDED.expires_at
     RETURNING expires_at`,
    [rows[0].id, digest(token), lifetimeMinutes],
  );
  return { token, email: rows[0].email, expiresAt: row.expires_at };
}

/** Whether this token is currently valid for the teacher (does not consume it). */
export async function enrollTokenValid(userId: string, token: unknown) {
  if (typeof token !== "string" || token.length < 16 || token.length > 128) return false;
  const { rowCount } = await db.query(
    "SELECT 1 FROM admin_enroll_token WHERE user_id=$1 AND token_hash=$2 AND expires_at > clock_timestamp()",
    [userId, digest(token)],
  );
  return Boolean(rowCount);
}

export async function consumeEnrollToken(userId: string) {
  await db.query("DELETE FROM admin_enroll_token WHERE user_id=$1", [userId]);
}
