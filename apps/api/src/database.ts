import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { hashPassword } from "better-auth/crypto";
import { config } from "./config.js";

export const db = new Pool({ connectionString: config.DATABASE_URL, max: 12 });

const domainSchema = `
  CREATE SEQUENCE IF NOT EXISTS student_number;
  CREATE TABLE IF NOT EXISTS course (
    id uuid PRIMARY KEY,
    year integer NOT NULL UNIQUE CHECK (year BETWEEN 1 AND 3),
    title_en text NOT NULL,
    title_ar text NOT NULL,
    lesson_en text NOT NULL,
    lesson_ar text NOT NULL,
    price_minor integer NOT NULL CHECK (price_minor > 0),
    media_prefix text,
    published boolean NOT NULL DEFAULT true
  );
  CREATE TABLE IF NOT EXISTS school_profile (
    user_id uuid PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
    public_id text UNIQUE,
    role text NOT NULL DEFAULT 'student' CHECK (role IN ('student', 'admin')),
    course_id uuid REFERENCES course(id),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'banned')),
    CHECK ((role = 'student') = (public_id IS NOT NULL))
  );
  ALTER TABLE school_profile ADD COLUMN IF NOT EXISTS access_version bigint NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS access_audit (
    id uuid PRIMARY KEY,
    student_id uuid NOT NULL REFERENCES school_profile(user_id),
    actor_id uuid NOT NULL REFERENCES "user"(id),
    request_key text NOT NULL,
    request jsonb NOT NULL,
    before_state jsonb NOT NULL,
    after_state jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (student_id,actor_id,request_key)
  );
  CREATE INDEX IF NOT EXISTS access_audit_history ON access_audit(student_id,created_at DESC,id);

  CREATE OR REPLACE FUNCTION enforce_session_account_status() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE account_status text;
  BEGIN
    SELECT status INTO account_status FROM school_profile WHERE user_id=NEW."userId" FOR SHARE;
    IF account_status IS NOT NULL AND account_status <> 'active' THEN
      RAISE EXCEPTION 'Account access is restricted' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END;
  $$;
  CREATE OR REPLACE TRIGGER session_account_status BEFORE INSERT ON "session"
    FOR EACH ROW EXECUTE FUNCTION enforce_session_account_status();
  CREATE TABLE IF NOT EXISTS payment_claim (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES school_profile(user_id),
    course_id uuid NOT NULL REFERENCES course(id),
    method text NOT NULL CHECK (method IN ('instapay', 'vodafone_cash', 'in_person')),
    reference text,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'clarification_requested')),
    price_minor integer NOT NULL CHECK (price_minor > 0),
    currency char(3) NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
    idempotency_key text NOT NULL,
    created_at timestamptz NOT NULL,
    decided_at timestamptz,
    note text,
    UNIQUE (user_id, idempotency_key)
  );
  CREATE INDEX IF NOT EXISTS payment_claim_student_created ON payment_claim(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS payment_claim_review ON payment_claim(status, created_at DESC);
  ALTER TABLE payment_claim ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'student' CHECK (source IN ('student', 'teacher'));
  ALTER TABLE payment_claim ADD COLUMN IF NOT EXISTS clarification_id uuid;
  ALTER TABLE payment_claim ADD COLUMN IF NOT EXISTS response text;
  UPDATE payment_claim SET clarification_id=id WHERE status='clarification_requested' AND clarification_id IS NULL;
  CREATE TABLE IF NOT EXISTS payment_receipt (
    claim_id uuid PRIMARY KEY REFERENCES payment_claim(id),
    object_key text NOT NULL UNIQUE,
    media_type text NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/webp', 'application/pdf')),
    size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 4194304),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  ALTER TABLE payment_claim ADD COLUMN IF NOT EXISTS plan text NOT NULL DEFAULT 'monthly' CHECK (plan IN ('monthly', 'yearly'));
  ALTER TABLE payment_claim ADD COLUMN IF NOT EXISTS edited_at timestamptz;
  ALTER TABLE payment_claim ADD COLUMN IF NOT EXISTS decision_note text;
  ALTER TABLE course ADD COLUMN IF NOT EXISTS yearly_price_minor integer CHECK (yearly_price_minor > 0);
  UPDATE course SET yearly_price_minor=price_minor*10 WHERE yearly_price_minor IS NULL;
  CREATE TABLE IF NOT EXISTS payment_claim_edit (
    id uuid PRIMARY KEY,
    claim_id uuid NOT NULL REFERENCES payment_claim(id),
    actor_id uuid NOT NULL REFERENCES "user"(id),
    old_reference text,
    new_reference text,
    old_object_key text,
    new_object_key text,
    old_media_type text,
    new_media_type text,
    old_object_deleted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX IF NOT EXISTS payment_claim_edit_claim ON payment_claim_edit(claim_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS entitlement (
    user_id uuid NOT NULL REFERENCES school_profile(user_id),
    course_id uuid NOT NULL REFERENCES course(id),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    PRIMARY KEY (user_id, course_id)
  );
  CREATE TABLE IF NOT EXISTS payment_approval (
    claim_id uuid PRIMARY KEY REFERENCES payment_claim(id),
    approved_by uuid NOT NULL REFERENCES "user"(id),
    approved_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL
  );
  CREATE TABLE IF NOT EXISTS decision_audit (
    id uuid PRIMARY KEY,
    claim_id uuid NOT NULL REFERENCES payment_claim(id),
    actor_id uuid NOT NULL REFERENCES "user"(id),
    action text NOT NULL CHECK (action IN ('approve', 'reject', 'clarify', 'respond')),
    internal_note text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  ALTER TABLE decision_audit ADD COLUMN IF NOT EXISTS internal_note text;
  ALTER TABLE decision_audit ADD COLUMN IF NOT EXISTS public_message text;
  CREATE TABLE IF NOT EXISTS admin_factor_session (
    session_id uuid PRIMARY KEY REFERENCES "session"(id) ON DELETE CASCADE,
    last_used_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE TABLE IF NOT EXISTS playback_lease (
    id uuid PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES "session"(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES school_profile(user_id) ON DELETE CASCADE,
    course_id uuid NOT NULL REFERENCES course(id),
    expires_at timestamptz NOT NULL,
    UNIQUE (session_id, course_id)
  );
  CREATE INDEX IF NOT EXISTS playback_lease_expiry ON playback_lease(expires_at);
  CREATE INDEX IF NOT EXISTS playback_lease_student ON playback_lease(user_id);
  CREATE TABLE IF NOT EXISTS notification_outbox (
    id uuid PRIMARY KEY,
    dedupe_key text UNIQUE,
    recipient text NOT NULL,
    subject text NOT NULL,
    body text NOT NULL,
    protected_body boolean NOT NULL DEFAULT false,
    priority smallint NOT NULL,
    attempts smallint NOT NULL DEFAULT 0,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'failed', 'expired')),
    run_after timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz,
    lease_id uuid,
    lease_until timestamptz,
    last_error text
  );
  CREATE INDEX IF NOT EXISTS notification_outbox_ready ON notification_outbox(priority, run_after)
    WHERE state IN ('pending', 'sending');
  CREATE TABLE IF NOT EXISTS smtp_attempt (
    id uuid PRIMARY KEY,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX IF NOT EXISTS smtp_attempt_time ON smtp_attempt(started_at);
`;

export async function transaction<T>(work: (client: PoolClient) => Promise<T>) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const exampleCourses = [
  ["20260000-0000-4000-8000-000000000001", 1, "First Secondary Year", "الصف الأول الثانوي", "Present simple essentials", "أساسيات المضارع البسيط", 15000],
  ["20260000-0000-4000-8000-000000000002", 2, "Second Secondary Year", "الصف الثاني الثانوي", "Reading for meaning", "القراءة لفهم المعنى", 17500],
  ["20260000-0000-4000-8000-000000000003", 3, "Third Secondary Year", "الصف الثالث الثانوي", "Plan a clear paragraph", "خطط لفقرة واضحة", 20000],
] as const;

// Least privilege (audit M4). The owner role ("ziad") only ever runs in the one-shot migrate step; it creates the
// runtime roles every time (idempotent, so an existing database upgrades in place on the next start):
//   ziad_app    API runtime: data changes only (no DDL, no COPY PROGRAM, no CREATE, not a superuser)
//   ziad_worker media worker: read and update of the two queue tables only
async function ensureRuntimeRoles(client: PoolClient) {
  if (!config.DB_APP_PASSWORD || !config.DB_WORKER_PASSWORD) return;
  for (const [name, password] of [["ziad_app", config.DB_APP_PASSWORD], ["ziad_worker", config.DB_WORKER_PASSWORD]] as const) {
    const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [name]);
    if (!exists.rowCount) await client.query(`CREATE ROLE ${name} LOGIN`);
    await client.query(
      `ALTER ROLE ${name} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 40 PASSWORD ${client.escapeLiteral(password)}`,
    );
  }
  await client.query(`
    DO $$ BEGIN
      EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO ziad_app, ziad_worker', current_database());
    END $$;
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    GRANT USAGE ON SCHEMA public TO ziad_app, ziad_worker;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ziad_app;
    GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ziad_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ziad_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ziad_app;
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ziad_worker;
    GRANT SELECT, UPDATE ON media_job, media_asset TO ziad_worker;
    -- Audit trails are append-only for the runtime: a compromised API can add rows but never rewrite history.
    -- (Foreign-key actions such as admin_audit's ON DELETE SET NULL run as the table owner, so they still work.)
    DO $$ BEGIN
      IF to_regclass('admin_audit') IS NOT NULL THEN REVOKE UPDATE, DELETE, TRUNCATE ON admin_audit FROM ziad_app; END IF;
    END $$;
    REVOKE UPDATE, DELETE, TRUNCATE ON access_audit, decision_audit, payment_approval FROM ziad_app;
  `);
}

// The serve-only process refuses to run with a privileged database role.
async function assertUnprivilegedRuntime() {
  const { rows } = await db.query(
    `SELECT current_user AS name,
            r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls AS privileged,
            has_schema_privilege(current_user, 'public', 'CREATE') AS can_create
     FROM pg_roles r WHERE r.rolname=current_user`,
  );
  if (!rows[0] || rows[0].privileged || rows[0].can_create) {
    throw new Error(`Database role ${rows[0]?.name} has more privileges than the runtime needs; use the least-privilege DATABASE_URL`);
  }
}

export async function initialize(migrateAuth: () => Promise<void>, migrateCms: () => Promise<void>) {
  if (config.DB_MIGRATE === "off") {
    await assertUnprivilegedRuntime();
    return;
  }
  // One deployment step may migrate/provision while another process is waiting to start.
  const client = await db.connect();
  try {
    await client.query("SELECT pg_advisory_lock(145210)");
    await migrateAuth();
    await client.query(domainSchema);
    if (config.DEMO_MODE === "true") {
      for (const course of exampleCourses) {
        await client.query(
          `INSERT INTO course (id, year, title_en, title_ar, lesson_en, lesson_ar, price_minor, media_prefix, yearly_price_minor)
           VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $2::integer = 1 THEN $8 END, $7::integer * 10)
           ON CONFLICT (id) DO NOTHING`,
          [...course, config.DEMO_MEDIA_PREFIX],
        );
      }
    }
    await migrateCms();
    if (config.ADMIN_PASSWORD && config.ADMIN_EMAIL) {
      const email = config.ADMIN_EMAIL.toLowerCase();
      const present = await client.query(
        `SELECT p.role FROM "user" u LEFT JOIN school_profile p ON p.user_id=u.id WHERE u.email=$1`, [email],
      );
      if (present.rowCount && present.rows[0].role !== "admin") {
        throw new Error("Demo admin email belongs to an existing account. Use a distinct admin email.");
      }
      if (!present.rowCount) {
        const passwordHash = await hashPassword(config.ADMIN_PASSWORD);
        const userId = randomUUID();
        await transaction(async (tx) => {
          await tx.query(
            `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt", "twoFactorEnabled")
             VALUES ($1, 'Demo teacher', $2, true, now(), now(), false)`, [userId, email],
          );
          await tx.query(
            `INSERT INTO account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
             VALUES ($1, ($2::uuid)::text, 'credential', $2::uuid, $3, now(), now())`, [randomUUID(), userId, passwordHash],
          );
          await tx.query("INSERT INTO school_profile (user_id, role) VALUES ($1, 'admin')", [userId]);
        });
      }
    }
    await ensureRuntimeRoles(client);
  } finally {
    await client.query("SELECT pg_advisory_unlock(145210)").catch(() => {});
    client.release();
  }
  if (config.DB_MIGRATE === "only") {
    // The migrate service is done; the API container starts afterwards with the unprivileged role only.
    console.log(JSON.stringify({ event: "migrations_complete" }));
    await db.end();
    process.exit(0);
  }
}
