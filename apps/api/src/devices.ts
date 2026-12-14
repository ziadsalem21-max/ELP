import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { Hono, type Context } from "hono";
import { config } from "./config.js";
import { db, transaction } from "./database.js";
import { getIdentity } from "./auth.js";
import { enqueueMessage } from "./mail.js";
import { DomainError, publicIdInput } from "./school.js";

/**
 * Student device limits. A "device" is a browser holding a long-lived random HttpOnly cookie. The server stores only
 * a SHA-256 hash of it. Sessions are mapped to the device that created them in a side table, so Better Auth's own
 * tables are untouched.
 */
export const deviceLimit = 2;
const removalCooldownDays = 30;
const cookieName = "ziad_device";
const secureCookie = new URL(config.BETTER_AUTH_URL).protocol === "https:";
const maxAge = 400 * 24 * 3600;

export async function initializeDevices() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_device (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      device_hash text NOT NULL,
      label text NOT NULL,
      first_seen timestamptz NOT NULL DEFAULT clock_timestamp(),
      last_seen timestamptz NOT NULL DEFAULT clock_timestamp(),
      removed_at timestamptz,
      removed_by text CHECK (removed_by IN ('student', 'teacher'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS user_device_active ON user_device(user_id, device_hash) WHERE removed_at IS NULL;
    CREATE INDEX IF NOT EXISTS user_device_removals ON user_device(user_id, removed_at) WHERE removed_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS session_device (
      session_id uuid PRIMARY KEY REFERENCES "session"(id) ON DELETE CASCADE,
      device_id uuid NOT NULL REFERENCES user_device(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS session_device_device ON session_device(device_id);
  `);
}

// ---- device cookie ----

const known = new WeakMap<Request, { id: string; fresh: boolean }>();
const sha = (value: string) => createHash("sha256").update("ziad-device\0").update(value).digest("hex");

function readCookie(header: string | null | undefined, name: string) {
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

function deviceCookie(value: string) {
  return `${cookieName}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secureCookie ? "; Secure" : ""}`;
}

/** The request's device id, minting one when the browser has none yet. */
export function requestDevice(request: Request) {
  const cached = known.get(request);
  if (cached) return cached;
  const sent = readCookie(request.headers.get("cookie"), cookieName);
  const valid = sent && /^[A-Za-z0-9_-]{43}$/.test(sent);
  const device = { id: valid ? sent : randomBytes(32).toString("base64url"), fresh: !valid };
  known.set(request, device);
  return device;
}

/** Hono middleware: make sure every browser that talks to /api carries a device cookie. */
export async function deviceCookieMiddleware(c: Context, next: () => Promise<void>) {
  const device = requestDevice(c.req.raw);
  await next();
  if (device.fresh) c.header("Set-Cookie", deviceCookie(device.id), { append: true });
}

// ---- labels, IP ----

export function deviceLabel(agent: string | null | undefined) {
  const ua = agent ?? "";
  const browser = /Edg(?:e|A|iOS)?\//.test(ua) ? "Edge"
    : /OPR\/|Opera/.test(ua) ? "Opera"
    : /SamsungBrowser/.test(ua) ? "Samsung Internet"
    : /Firefox\/|FxiOS/.test(ua) ? "Firefox"
    : /Chrome\/|CriOS/.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari"
    : "Browser";
  const system = /Android/.test(ua) ? "Android"
    : /iPhone|iPad|iPod/.test(ua) ? "iOS"
    : /Windows/.test(ua) ? "Windows"
    : /Mac OS X|Macintosh/.test(ua) ? "macOS"
    : /CrOS/.test(ua) ? "ChromeOS"
    : /Linux/.test(ua) ? "Linux"
    : "unknown system";
  return `${browser} on ${system}`;
}

function clientIp(request: Request) {
  const first = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  return isIP(first) ? first : "unknown";
}

// ---- binding a session to a device ----

type Bound = { ok: true; fresh: boolean; label: string; deviceId: string } | { ok: false };

/** Register (or recognise) the request's device for this session. Students are refused past the limit. */
async function bindSession(request: Request, userId: string, sessionId: string, alert: boolean): Promise<Bound> {
  const hash = sha(requestDevice(request).id);
  const label = deviceLabel(request.headers.get("user-agent"));
  return transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 145300))", [userId]);
    const { rows: [account] } = await tx.query<{ role: string }>("SELECT role FROM school_profile WHERE user_id=$1", [userId]);
    const { rows: [existing] } = await tx.query<{ id: string }>(
      "SELECT id FROM user_device WHERE user_id=$1 AND device_hash=$2 AND removed_at IS NULL", [userId, hash],
    );
    let deviceId = existing?.id;
    let fresh = false;
    if (!deviceId) {
      if (account?.role !== "admin") {
        const { rows: [{ total }] } = await tx.query<{ total: number }>(
          "SELECT count(*)::integer AS total FROM user_device WHERE user_id=$1 AND removed_at IS NULL", [userId],
        );
        if (total >= deviceLimit) return { ok: false };
      }
      deviceId = randomUUID();
      fresh = true;
      await tx.query("INSERT INTO user_device (id, user_id, device_hash, label) VALUES ($1,$2,$3,$4)", [deviceId, userId, hash, label]);
    } else {
      await tx.query("UPDATE user_device SET last_seen=clock_timestamp() WHERE id=$1", [deviceId]);
    }
    await tx.query(
      "INSERT INTO session_device (session_id, device_id) VALUES ($1,$2) ON CONFLICT (session_id) DO NOTHING", [sessionId, deviceId],
    );
    if (fresh && alert && account?.role === "admin") {
      const { rows: [user] } = await tx.query<{ email: string }>(`SELECT email FROM "user" WHERE id=$1`, [userId]);
      const when = new Date();
      await enqueueMessage(tx, {
        key: `admin-new-device:${deviceId}`,
        recipient: user.email,
        subject: "New teacher sign-in from a new device | دخول جديد للمدرّس من جهاز جديد",
        body: [
          "Your teacher account was just signed in from a device not seen before.",
          `Time: ${when.toISOString()} (UTC)`,
          `Device: ${label}`,
          `Approximate IP address: ${clientIp(request)}`,
          "If this was you, no action is needed. If not, change your password and review your sessions.",
          "",
          "تم تسجيل الدخول إلى حساب المدرّس من جهاز لم يُستخدم من قبل.",
          `الوقت: ${when.toISOString()} (UTC)`,
          `الجهاز: ${label}`,
          `عنوان IP التقريبي: ${clientIp(request)}`,
          "لو كنت أنت فلا يلزم أي إجراء. لو لم تكن أنت فغيّر كلمة المرور فوراً.",
        ].join("\n"),
      });
    }
    return { ok: true, fresh, label, deviceId };
  });
}

function sessionTokenFrom(response: Response) {
  for (const cookie of response.headers.getSetCookie()) {
    const match = /^(?:__Secure-)?ziad\.session_token=([^;]*)/.exec(cookie);
    if (!match || !match[1]) continue;
    const value = decodeURIComponent(match[1]);
    const token = value.split(".")[0];
    if (token) return token;
  }
  return undefined;
}

const limitMessage = {
  en: "You are already signed in on 2 devices. Ask Mr. Salem to reset your devices, or remove an old device from your Account page.",
  ar: "أنت مسجّل الدخول بالفعل على جهازين. اطلب من الأستاذ سالم إعادة ضبط أجهزتك، أو احذف جهازاً قديماً من صفحة حسابك.",
};

export function deviceLimitResponse(status: 401 | 403) {
  return Response.json({ error: { code: "device_limit", message: limitMessage } }, { status });
}

/** Wrap the Better Auth handler: a session it just created is bound to its device or revoked. */
export async function bindNewSession(c: Context, handle: () => Promise<Response>) {
  const response = await handle();
  const token = sessionTokenFrom(response);
  if (!token) return response;
  const { rows: [session] } = await db.query<{ id: string; userId: string }>(
    `SELECT id, "userId" FROM "session" WHERE token=$1`, [token],
  );
  if (!session) return response;
  const bound = await bindSession(c.req.raw, session.userId, session.id, true);
  if (bound.ok) return response;
  await db.query(`DELETE FROM "session" WHERE id=$1`, [session.id]);
  return deviceLimitResponse(403);
}

/**
 * Per-request check for an existing session: its device must still be active, and a student's session only works from
 * the browser that created it. Sessions that pre-date this feature are registered on their first request.
 * Returns a response to send instead of continuing, or undefined to carry on.
 */
export async function enforceSessionDevice(c: Context): Promise<Response | undefined> {
  if (!(c.req.header("cookie") ?? "").includes("session_token")) return undefined;
  const identity = await getIdentity(c.req.raw.headers);
  if (!identity) return undefined;
  const hash = sha(requestDevice(c.req.raw).id);
  const { rows: [row] } = await db.query<{ role: string | null; hash: string | null; last_seen: Date | null }>(
    `SELECT p.role, d.device_hash AS hash, d.last_seen
     FROM school_profile p
     LEFT JOIN session_device sd ON sd.session_id=$2
     LEFT JOIN user_device d ON d.id=sd.device_id AND d.removed_at IS NULL
     WHERE p.user_id=$1`, [identity.user.id, identity.session.id],
  );
  if (!row) return undefined;
  if (row.hash === null) {
    const bound = await bindSession(c.req.raw, identity.user.id, identity.session.id, false);
    if (bound.ok) return undefined;
    await db.query(`DELETE FROM "session" WHERE id=$1`, [identity.session.id]);
    return deviceLimitResponse(401);
  }
  if (row.role === "admin") return undefined;
  if (row.hash !== hash) return c.json({ error: { code: "sign_in_required" } }, 401);
  if (!row.last_seen || Date.now() - row.last_seen.getTime() > 300_000) {
    await db.query("UPDATE user_device SET last_seen=clock_timestamp() WHERE user_id=$1 AND device_hash=$2 AND removed_at IS NULL", [identity.user.id, hash]);
  }
  return undefined;
}

// ---- listing, removal, reset ----

type DeviceRow = { id: string; label: string; first_seen: Date; last_seen: Date; hash: string };

async function activeDevices(userId: string) {
  const { rows } = await db.query<DeviceRow>(
    `SELECT id, label, first_seen, last_seen, device_hash AS hash FROM user_device
     WHERE user_id=$1 AND removed_at IS NULL ORDER BY first_seen`, [userId],
  );
  return rows;
}

async function nextRemovalAt(userId: string) {
  const { rows: [row] } = await db.query<{ at: Date | null }>(
    `SELECT max(removed_at) + make_interval(days => $2) AS at FROM user_device WHERE user_id=$1 AND removed_by='student'`,
    [userId, removalCooldownDays],
  );
  return row.at && row.at.getTime() > Date.now() ? row.at : null;
}

async function studentView(userId: string, request: Request) {
  const current = sha(requestDevice(request).id);
  const devices = await activeDevices(userId);
  return {
    limit: deviceLimit,
    devices: devices.map((d) => ({ id: d.id, label: d.label, firstSeen: d.first_seen, lastSeen: d.last_seen, current: d.hash === current })),
    nextRemovalAt: await nextRemovalAt(userId),
  };
}

async function removeDevices(client: { query: typeof db.query }, userId: string, by: "student" | "teacher", only?: string) {
  const { rows } = await client.query<{ id: string }>(
    `UPDATE user_device SET removed_at=clock_timestamp(), removed_by=$2
     WHERE user_id=$1 AND removed_at IS NULL AND ($3::uuid IS NULL OR id=$3) RETURNING id`, [userId, by, only ?? null],
  );
  const ids = rows.map((row) => row.id);
  if (ids.length) {
    await client.query(`DELETE FROM "session" WHERE id IN (SELECT session_id FROM session_device WHERE device_id = ANY($1::uuid[]))`, [ids]);
  }
  return ids.length;
}

const buckets = new Map<string, number[]>();
function allow(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const hits = (buckets.get(key) ?? []).filter((at) => now - at < windowMs);
  if (hits.length >= max) { buckets.set(key, hits); return false; }
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 5000) for (const [k, v] of buckets) if (!v.some((at) => now - at < windowMs)) buckets.delete(k);
  return true;
}

type Actor = { userId: string } | undefined;

/** Student routes under /api/v1/devices. */
export function studentDeviceRoutes(authorize: (c: Context) => Promise<Actor>) {
  const routes = new Hono<{ Variables: { userId: string } }>();
  routes.use("*", async (c, next) => {
    const actor = await authorize(c);
    if (!actor) return c.json({ error: { code: "sign_in_required" } }, 401);
    c.set("userId", actor.userId);
    await next();
  });
  routes.get("/", async (c) => c.json(await studentView(c.get("userId"), c.req.raw)));
  routes.post("/:id/remove", async (c) => {
    const userId: string = c.get("userId");
    if (!allow(`remove:${userId}`, 10, 3_600_000)) throw new DomainError(429, "rate_limited");
    const target = c.req.param("id");
    if (!/^[0-9a-f-]{36}$/i.test(target)) throw new DomainError(404, "device_not_found");
    const current = sha(requestDevice(c.req.raw).id);
    await transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 145300))", [userId]);
      const { rows: [device] } = await tx.query<{ hash: string }>(
        "SELECT device_hash AS hash FROM user_device WHERE id=$1 AND user_id=$2 AND removed_at IS NULL", [target, userId],
      );
      if (!device) throw new DomainError(404, "device_not_found");
      if (device.hash === current) throw new DomainError(409, "device_is_current");
      const { rows: [last] } = await tx.query<{ at: Date | null }>(
        `SELECT max(removed_at) + make_interval(days => $2) AS at FROM user_device WHERE user_id=$1 AND removed_by='student'`,
        [userId, removalCooldownDays],
      );
      if (last.at && last.at.getTime() > Date.now()) throw new DomainError(429, "device_removal_cooldown", last.at);
      await removeDevices(tx as never, userId, "student", target);
      await tx.query(
        "INSERT INTO admin_audit(id,actor_id,student_id,action,detail) VALUES ($1,$2,$2,'student_removed_device',$3::jsonb)",
        [randomUUID(), userId, JSON.stringify({ deviceId: target })],
      );
    });
    return c.json(await studentView(userId, c.req.raw));
  });
  return routes;
}

/** The teacher's view of a student's devices (also used by the detailed student summary). */
export async function adminDeviceView(userId: string) {
  const devices = await activeDevices(userId);
  return {
    limit: deviceLimit,
    devices: devices.map((d) => ({ id: d.id, label: d.label, firstSeen: d.first_seen, lastSeen: d.last_seen })),
  };
}

/** Teacher routes under /api/v1/admin/devices. */
export function adminDeviceRoutes(authorize: (c: Context) => Promise<Actor>) {
  const routes = new Hono<{ Variables: { userId: string } }>();
  routes.use("*", async (c, next) => {
    const actor = await authorize(c);
    if (!actor) return c.json({ error: { code: "sign_in_required" } }, 401);
    c.set("userId", actor.userId);
    await next();
  });
  async function studentId(c: Context) {
    const publicId = publicIdInput.safeParse(c.req.param("publicId"));
    if (!publicId.success) throw new DomainError(404, "student_not_found");
    const { rows: [student] } = await db.query<{ user_id: string }>(
      "SELECT user_id FROM school_profile WHERE public_id=$1 AND role='student'", [publicId.data],
    );
    if (!student) throw new DomainError(404, "student_not_found");
    return student.user_id;
  }
  routes.get("/:publicId", async (c) => {
    return c.json(await adminDeviceView(await studentId(c)));
  });
  routes.post("/:publicId/reset", async (c) => {
    const adminId: string = c.get("userId");
    if (!allow(`reset:${adminId}`, 30, 3_600_000)) throw new DomainError(429, "rate_limited");
    const student = await studentId(c);
    const removed = await transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 145300))", [student]);
      const count = await removeDevices(tx as never, student, "teacher");
      await tx.query(
        "INSERT INTO admin_audit(id,actor_id,student_id,action,detail) VALUES ($1,$2,$3,'reset_devices',$4::jsonb)",
        [randomUUID(), adminId, student, JSON.stringify({ removed: count })],
      );
      return count;
    });
    return c.json({ limit: deviceLimit, devices: [], removed });
  });
  return routes;
}
