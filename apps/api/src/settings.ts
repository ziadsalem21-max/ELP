import { randomUUID } from "node:crypto";
import { db } from "./database.js";

/** Additive migration: small key/value school settings and a generic admin audit trail. */
export async function initializeSettings() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS school_setting (
      key text PRIMARY KEY,
      value jsonb NOT NULL,
      updated_by uuid REFERENCES "user"(id),
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TABLE IF NOT EXISTS admin_audit (
      id uuid PRIMARY KEY,
      actor_id uuid NOT NULL REFERENCES "user"(id),
      student_id uuid REFERENCES school_profile(user_id) ON DELETE SET NULL,
      action text NOT NULL,
      detail jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX IF NOT EXISTS admin_audit_student ON admin_audit(student_id, created_at DESC);
  `);
}

/** Students cannot reset their own password by email unless the teacher turns this on. Default off. */
export async function studentSelfResetEnabled() {
  const { rows } = await db.query<{ value: unknown }>("SELECT value FROM school_setting WHERE key='studentSelfReset'");
  return rows[0]?.value === true;
}

export async function setStudentSelfReset(actorId: string, enabled: boolean) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ value: unknown }>("SELECT value FROM school_setting WHERE key='studentSelfReset' FOR UPDATE");
    const before = rows[0]?.value === true;
    await client.query(
      `INSERT INTO school_setting(key,value,updated_by,updated_at) VALUES ('studentSelfReset',$1::jsonb,$2,clock_timestamp())
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=EXCLUDED.updated_at`,
      [JSON.stringify(enabled), actorId],
    );
    await client.query(
      "INSERT INTO admin_audit(id,actor_id,action,detail) VALUES ($1,$2,'set_student_self_reset',$3::jsonb)",
      [randomUUID(), actorId, JSON.stringify({ before, after: enabled })],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return enabled;
}
