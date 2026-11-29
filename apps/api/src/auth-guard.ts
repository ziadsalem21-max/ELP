import { createHmac } from "node:crypto";
import { APIError, getSessionFromCtx, isAPIError, type createAuthMiddleware } from "better-auth/api";
import { symmetricDecrypt } from "better-auth/crypto";
import { config } from "./config.js";
import { db, transaction } from "./database.js";
import { consumeEnrollToken, enrollTokenValid, ensureEnrollTable } from "./enroll-token.js";
import { enqueueMessage } from "./mail.js";
import { nameSkeleton, normalizeName, reservedNameSkeletons } from "./name-policy.js";
import { passwordProblem } from "./password-policy.js";

/**
 * Authentication hardening that wraps Better Auth through its before/after hooks:
 *  - progressive slow-down (never a hard lock-out) per account and per IP for password, email-code and TOTP checks;
 *  - per-recipient and per-IP caps on verification/reset emails;
 *  - TOTP replay protection (the last accepted 30 s step is stored per user);
 *  - sign-up policy (name, password), replacement of unverified accounts (anti pre-hijack);
 *  - teacher alerts, student profile lock, admin 2FA rules.
 */
type Ctx = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];
type Kind = "password" | "otp" | "totp";
type Pending = { kind: Kind; account: string | null; ip: string; userId?: string };

/** Failures allowed before the first delay; the delay then doubles (1 s, 2 s, 4 s ...) up to the cap. */
const accountPolicy = { free: 3, capSeconds: 900, quietSeconds: 1800 };
/** Looser per IP: a school, a family or the Docker gateway can share one address. */
const ipPolicy = { free: 15, capSeconds: 300, quietSeconds: 1800 };

const pending = new WeakMap<object, Pending>();
const totpPeriod = 30;
const totpDigits = 6;

export async function initializeAuthGuard() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS auth_throttle (
      key text PRIMARY KEY,
      failures integer NOT NULL,
      last_failure_at timestamptz NOT NULL,
      blocked_until timestamptz
    );
    CREATE TABLE IF NOT EXISTS auth_event (
      id bigserial PRIMARY KEY,
      kind text NOT NULL,
      subject text NOT NULL,
      at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX IF NOT EXISTS auth_event_lookup ON auth_event(kind, subject, at);
    CREATE TABLE IF NOT EXISTS totp_step (
      user_id uuid PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
      last_step bigint NOT NULL
    );
  `);
  await ensureEnrollTable();
}

// ---- request helpers ----

function clientIp(ctx: Ctx) {
  const raw = ctx.headers?.get("x-forwarded-for") ?? ctx.request?.headers.get("x-forwarded-for") ?? "";
  return raw.split(",")[0]?.trim().slice(0, 64) || "unknown";
}

function bodyOf(ctx: Ctx) {
  return (ctx.body && typeof ctx.body === "object" ? ctx.body : {}) as Record<string, unknown>;
}

function normalizedEmail(value: unknown) {
  return typeof value === "string" ? value.trim().toLowerCase().slice(0, 254) : null;
}

function tooMany(code: string, retryAfter: number, message: string) {
  return new APIError("TOO_MANY_REQUESTS", { code, message, retryAfter }, { "Retry-After": String(retryAfter) });
}

// ---- progressive slow-down ----

type Policy = typeof accountPolicy;

/**
 * Count this attempt against `key` unless the key is waiting out a delay. Counting happens before the check of the
 * secret so parallel guesses cannot all slip through; a success resets the counter. Returns 0 when allowed, else the
 * seconds to wait. Delays double: after `free` failures the next wait is 1 s, then 2 s, 4 s ... up to the cap.
 */
async function countAttempt(key: string, policy: Policy) {
  const quiet = policy.quietSeconds;
  const count = `(CASE WHEN a.last_failure_at < clock_timestamp() - make_interval(secs => $4) THEN 1 ELSE a.failures + 1 END)`;
  const { rowCount } = await db.query(
    `INSERT INTO auth_throttle AS a (key, failures, last_failure_at, blocked_until)
     VALUES ($1, 1, clock_timestamp(), NULL)
     ON CONFLICT (key) DO UPDATE SET
       failures = ${count},
       last_failure_at = clock_timestamp(),
       blocked_until = CASE WHEN ${count} > $2
         THEN clock_timestamp() + make_interval(secs => least($3::float8, power(2, ${count} - $2 - 1)))
         ELSE NULL END
     WHERE a.blocked_until IS NULL OR a.blocked_until <= clock_timestamp()`,
    [key, policy.free, policy.capSeconds, quiet],
  );
  if (rowCount) return 0;
  return waitFor([key]);
}

async function waitFor(keys: string[]) {
  const { rows } = await db.query<{ wait: number }>(
    `SELECT coalesce(max(ceil(extract(epoch FROM blocked_until - clock_timestamp()))), 0)::integer AS wait
     FROM auth_throttle WHERE key = ANY($1::text[]) AND blocked_until > clock_timestamp()`,
    [keys],
  );
  return rows[0]?.wait ?? 0;
}

async function gate(kind: Kind, account: string | null, ip: string) {
  const keys = [`i:${kind}:${ip}`, ...(account ? [`a:${kind}:${account}`] : [])];
  const waiting = await waitFor(keys);
  if (waiting > 0) throw slowDown(waiting);
  const ipWait = await countAttempt(keys[0], ipPolicy);
  const accountWait = account ? await countAttempt(keys[1], accountPolicy) : 0;
  const wait = Math.max(ipWait, accountWait);
  if (wait > 0) throw slowDown(wait);
}

function slowDown(seconds: number) {
  const wait = Math.max(1, Math.min(seconds, 900));
  return tooMany("AUTH_SLOW_DOWN", wait, `Too many attempts. Try again in ${wait} seconds.`);
}

async function clearAttempts(kind: Kind, account: string | null, ip: string) {
  if (account) await db.query("DELETE FROM auth_throttle WHERE key=$1", [`a:${kind}:${account}`]);
  // A success does not erase an IP's history (an attacker could interleave a login of their own); it only gives back
  // the attempt that was counted for it.
  await db.query(
    `UPDATE auth_throttle SET failures=greatest(failures-1, 0),
       blocked_until=CASE WHEN failures-1 <= $2 THEN NULL ELSE blocked_until END
     WHERE key=$1`,
    [`i:${kind}:${ip}`, ipPolicy.free],
  );
}

// ---- email send caps ----

/** Sliding-window caps. Every request counts, whether or not the address has an account, so the answer is uniform. */
async function consumeEvents(kind: string, subject: string, limits: Array<[seconds: number, max: number]>) {
  return transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 145221))", [`${kind}:${subject}`]);
    const longest = Math.max(...limits.map(([seconds]) => seconds));
    const { rows } = await tx.query<{ age: number }>(
      `SELECT extract(epoch FROM clock_timestamp() - at)::float8 AS age FROM auth_event
       WHERE kind=$1 AND subject=$2 AND at > clock_timestamp() - make_interval(secs => $3) ORDER BY at`,
      [kind, subject, longest],
    );
    let retry = 0;
    for (const [seconds, max] of limits) {
      const inWindow = rows.filter(({ age }) => age < seconds);
      if (inWindow.length >= max) {
        // The window frees a slot when its (count - max + 1)-th oldest event ages out.
        const oldest = inWindow[inWindow.length - max].age;
        retry = Math.max(retry, Math.ceil(seconds - oldest));
      }
    }
    if (retry > 0) return retry;
    await tx.query("INSERT INTO auth_event (kind, subject) VALUES ($1, $2)", [kind, subject]);
    return 0;
  });
}

async function capEmailSends(ctx: Ctx, email: string | null) {
  const ip = clientIp(ctx);
  if (email) {
    const retry = await consumeEvents("otp_send_rcpt", email, [[900, 3], [3600, 5]]);
    if (retry) throw tooMany("OTP_SEND_LIMIT", retry, `A code was sent recently. Try again in ${retry} seconds.`);
  }
  const retry = await consumeEvents("otp_send_ip", ip, [[900, 10], [3600, 20]]);
  if (retry) throw tooMany("OTP_SEND_LIMIT", retry, `Too many codes requested. Try again in ${retry} seconds.`);
}

// ---- TOTP replay ----

function hotp(secret: string, counter: number) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", Buffer.from(secret, "utf8")).update(message).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** totpDigits).padStart(totpDigits, "0");
}

async function totpUser(ctx: Ctx) {
  const session = await getSessionFromCtx(ctx).catch(() => null);
  if (session) return session.user.id;
  const cookie = ctx.context.createAuthCookie("two_factor");
  const signed = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  if (!signed) return null;
  const challenge = await ctx.context.internalAdapter.findVerificationValue(signed);
  return challenge?.value ?? null;
}

/** Claim the time step the submitted code belongs to. False when that step (or a later one) was already accepted. */
async function claimTotpStep(ctx: Ctx, userId: string, code: unknown) {
  if (typeof code !== "string") return true;
  const row = await ctx.context.adapter.findOne<{ secret: string }>({ model: "twoFactor", where: [{ field: "userId", value: userId }] });
  if (!row) return true;
  const secret = await symmetricDecrypt({ key: ctx.context.secretConfig, data: row.secret });
  if (secret.startsWith("base32:")) return true;
  const now = Math.floor(Date.now() / 1000 / totpPeriod);
  let step: number | null = null;
  for (const candidate of [now + 1, now, now - 1]) {
    if (hotp(secret, candidate) === code.trim()) { step = candidate; break; }
  }
  // A code that matches no step is left for Better Auth to refuse (and to count).
  if (step === null) return true;
  const { rowCount } = await db.query(
    `INSERT INTO totp_step AS t (user_id, last_step) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET last_step=EXCLUDED.last_step WHERE t.last_step < EXCLUDED.last_step`,
    [userId, step],
  );
  return Boolean(rowCount);
}

// ---- teacher alert ----

/** Count a failed teacher check and email the teacher once per burst (5+ failures within 15 minutes). */
async function noteTeacherFailure(where: { email?: string | null; userId?: string | null }, ip: string) {
  try {
    const { rows: [teacher] } = await db.query<{ id: string; email: string }>(
      `SELECT u.id, u.email FROM "user" u JOIN school_profile p ON p.user_id=u.id
       WHERE p.role='admin' AND (u.id = $1::uuid OR ($1::uuid IS NULL AND u.email = $2))`,
      [where.userId ?? null, where.email ?? null],
    );
    if (!teacher) return;
    await db.query("INSERT INTO auth_event (kind, subject) VALUES ('teacher_fail', $1)", [teacher.id]);
    await transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 145222))", [teacher.id]);
      const { rows: [state] } = await tx.query<{ failed: number; alerted: boolean }>(
        `SELECT
           (SELECT count(*) FROM auth_event WHERE kind='teacher_fail' AND subject=$1 AND at > clock_timestamp() - interval '15 minutes')::integer AS failed,
           EXISTS (SELECT 1 FROM auth_event WHERE kind='teacher_alert' AND subject=$1 AND at > clock_timestamp() - interval '30 minutes') AS alerted`,
        [teacher.id],
      );
      if (state.failed < 5 || state.alerted) return;
      await tx.query("INSERT INTO auth_event (kind, subject) VALUES ('teacher_alert', $1)", [teacher.id]);
      const when = new Date().toISOString().replace("T", " ").slice(0, 19);
      await enqueueMessage(tx, {
        key: `teacher-failed-signins:${teacher.id}:${Math.floor(Date.now() / 1_800_000)}`,
        recipient: teacher.email,
        subject: "Security alert: repeated failed teacher sign-ins | تنبيه أمني: محاولات دخول فاشلة متكررة",
        body: `There were ${state.failed} failed sign-in attempts on the teacher account in the last 15 minutes (latest ${when} UTC, from ${ip}). If this was not you, someone may be guessing your password or code. Sign-in is being slowed down automatically. You will not get another alert for this burst.\n\n`
          + `حصل ${state.failed} محاولات دخول فاشلة على حساب المدرّس في آخر 15 دقيقة (آخر محاولة ${when} بتوقيت UTC، من ${ip}). لو مش انت، ممكن حد بيحاول يخمّن كلمة المرور أو الكود. التطبيق بيبطّأ المحاولات تلقائياً. مش هيوصلك تنبيه تاني لنفس الموجة.`,
      });
    });
  } catch {
    console.error("teacher_alert_failed");
  }
}

// ---- hooks ----

/** Runs first in Better Auth's before hook. May return `{ context }` to replace parts of the request. */
export async function guardBefore(ctx: Ctx) {
  const path = ctx.path ?? "";
  const body = bodyOf(ctx);
  const ip = clientIp(ctx);
  switch (path) {
    case "/sign-up/email":
      return signUp(ctx, body);
    case "/sign-in/email": {
      const account = normalizedEmail(body.email);
      await gate("password", account, ip);
      pending.set(ctx.context, { kind: "password", account, ip });
      return;
    }
    case "/email-otp/verify-email": {
      const account = normalizedEmail(body.email);
      await gate("otp", account, ip);
      pending.set(ctx.context, { kind: "otp", account, ip });
      return;
    }
    case "/email-otp/reset-password": {
      const account = normalizedEmail(body.email);
      const problem = typeof body.password === "string" ? passwordProblem(body.password, { email: account ?? "" }) : "PASSWORD_TOO_SHORT";
      if (problem) throw new APIError("BAD_REQUEST", { code: problem, message: "This password is not allowed" });
      await gate("otp", account, ip);
      pending.set(ctx.context, { kind: "otp", account, ip });
      return;
    }
    case "/email-otp/send-verification-otp":
    case "/email-otp/request-password-reset":
    case "/forget-password/email-otp":
      await capEmailSends(ctx, normalizedEmail(body.email));
      return;
    case "/two-factor/verify-totp": {
      const userId = await totpUser(ctx);
      await gate("totp", userId, ip);
      pending.set(ctx.context, { kind: "totp", account: userId, ip, userId: userId ?? undefined });
      if (userId && !await claimTotpStep(ctx, userId, body.code)) {
        void noteTeacherFailure({ userId }, ip);
        throw new APIError("UNAUTHORIZED", { code: "INVALID_CODE", message: "Invalid code" });
      }
      return;
    }
    case "/two-factor/disable":
    case "/two-factor/enable":
      return adminTwoFactorRules(ctx, path, body);
    case "/update-user":
      return lockStudentProfile(ctx, body);
  }
}

async function signUp(ctx: Ctx, body: Record<string, unknown>) {
  const name = normalizeName(body.name);
  if (!name) throw new APIError("BAD_REQUEST", { code: "NAME_INVALID", message: "Use 1 to 60 letters, spaces, dots, apostrophes or hyphens" });
  // A student cannot register as the teacher: the account name of any teacher and the role names in name-policy.ts are reserved.
  const skeleton = nameSkeleton(name);
  const { rows: teachers } = await db.query<{ name: string }>(
    `SELECT u.name FROM "user" u JOIN school_profile p ON p.user_id=u.id WHERE p.role='admin'`,
  );
  if (reservedNameSkeletons.has(skeleton) || teachers.some((row) => nameSkeleton(row.name) === skeleton)) {
    throw new APIError("BAD_REQUEST", { code: "NAME_INVALID", message: "This name is not available. Use your own name" });
  }
  if (body.image !== undefined && body.image !== null && body.image !== "") {
    throw new APIError("BAD_REQUEST", { code: "IMAGE_NOT_ALLOWED", message: "Profile images are not supported" });
  }
  const email = normalizedEmail(body.email);
  const password = body.password;
  if (typeof password !== "string") throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_SHORT", message: "A password is required" });
  const problem = passwordProblem(password, { email: email ?? "", name });
  if (problem) throw new APIError("BAD_REQUEST", { code: problem, message: "This password is not allowed" });
  if (email) {
    await capEmailSends(ctx, email);
    // Anti pre-hijack: an account that never verified its email belongs to nobody yet. The newest sign-up replaces it,
    // so the password that survives is the one chosen by whoever then proves control of the mailbox.
    // Verified accounts are untouched and Better Auth keeps answering the same way for them.
    await db.query(
      `DELETE FROM "user" u WHERE u.email=$1 AND NOT u."emailVerified"
       AND NOT EXISTS (SELECT 1 FROM school_profile p WHERE p.user_id=u.id AND p.role='admin')`,
      [email],
    ).catch(() => console.error("unverified_replace_failed"));
  }
  return { context: { body: { name } } };
}

async function adminTwoFactorRules(ctx: Ctx, path: string, body: Record<string, unknown>) {
  const session = await getSessionFromCtx(ctx).catch(() => null);
  if (!session) return;
  const { rowCount } = await db.query("SELECT 1 FROM school_profile WHERE user_id=$1 AND role='admin'", [session.user.id]);
  if (!rowCount) return;
  if (path === "/two-factor/disable") {
    throw new APIError("FORBIDDEN", { code: "TWO_FACTOR_DISABLE_FORBIDDEN", message: "The teacher authenticator cannot be turned off here" });
  }
  // Production: authenticator enrollment is not trust-on-first-use. A one-time token from the server console is needed.
  if (config.DEMO_MODE === "true") return;
  const token = ctx.headers?.get("x-enrollment-token") ?? ctx.request?.headers.get("x-enrollment-token") ?? body.enrollmentToken;
  if (!await enrollTokenValid(session.user.id, token)) {
    throw new APIError("FORBIDDEN", { code: "ENROLLMENT_TOKEN_REQUIRED", message: "An enrollment token from the server administrator is required" });
  }
}

async function lockStudentProfile(ctx: Ctx, body: Record<string, unknown>) {
  if (body.name === undefined && body.image === undefined) return;
  const session = await getSessionFromCtx(ctx).catch(() => null);
  if (!session) return;
  const { rowCount } = await db.query("SELECT 1 FROM school_profile WHERE user_id=$1 AND role='student'", [session.user.id]);
  if (rowCount) throw new APIError("FORBIDDEN", { code: "PROFILE_LOCKED", message: "Ask your teacher to correct your name" });
}

/** Runs first in Better Auth's after hook (also on errors, which arrive as `context.returned`). */
export async function guardAfter(ctx: Ctx) {
  const path = ctx.path ?? "";
  const returned: unknown = ctx.context.returned;
  const error = isAPIError(returned) ? returned : null;
  if (path === "/two-factor/verify-totp" && !error) {
    // Whoever finished enrollment has used the token.
    const userId = ctx.context.newSession?.user.id ?? pending.get(ctx.context)?.userId;
    if (userId) await consumeEnrollToken(userId).catch(() => {});
  }
  const state = pending.get(ctx.context);
  if (!state) return;
  pending.delete(ctx.context);
  // A 403 on password sign-in (unverified email, restricted account, device limit) is only reached with the right password.
  if (!error || (state.kind === "password" && error.statusCode === 403)) {
    await clearAttempts(state.kind, state.account, state.ip).catch(() => {});
    return;
  }
  if (error.statusCode === 429) return;
  if (state.kind === "password") {
    if (error.statusCode === 401) await noteTeacherFailure({ email: state.account }, state.ip);
  } else if (state.kind === "totp") {
    await noteTeacherFailure({ userId: state.userId }, state.ip);
  }
}

// ---- sweeps ----

async function sweep() {
  // Accounts that never confirmed their email are not kept: this is also what frees an address that was squatted.
  await db.query(
    `DELETE FROM "user" u WHERE NOT u."emailVerified" AND u."createdAt" < clock_timestamp() - interval '24 hours'
     AND NOT EXISTS (SELECT 1 FROM school_profile p WHERE p.user_id=u.id AND p.role='admin')`,
  );
  await db.query("DELETE FROM auth_event WHERE at < clock_timestamp() - interval '2 days'");
  await db.query(
    `DELETE FROM auth_throttle WHERE last_failure_at < clock_timestamp() - interval '2 hours'
     AND (blocked_until IS NULL OR blocked_until < clock_timestamp())`,
  );
  await db.query("DELETE FROM admin_enroll_token WHERE expires_at < clock_timestamp() - interval '1 day'");
}

export function startAuthSweeps() {
  const run = () => { sweep().catch(() => console.error("auth_sweep_failed")); };
  run();
  const timer = setInterval(run, 10 * 60_000);
  timer.unref();
  return timer;
}
