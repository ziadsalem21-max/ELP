import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { emailOTP, twoFactor } from "better-auth/plugins";
import { guardAfter, guardBefore } from "./auth-guard.js";
import { config, trustedOrigins } from "./config.js";
import { db } from "./database.js";
import { enqueueOtp } from "./mail.js";
import { studentSelfResetEnabled } from "./settings.js";

export const auth = betterAuth({
  appName: "ZIAD",
  baseURL: config.BETTER_AUTH_URL,
  secret: config.BETTER_AUTH_SECRET,
  trustedOrigins: [...trustedOrigins],
  database: db,
  telemetry: { enabled: false },
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    minPasswordLength: 12,
    maxPasswordLength: 128,
    revokeSessionsOnPasswordReset: true,
  },
  emailVerification: { autoSignInAfterVerification: false },
  // Students stay signed in for up to 30 days. Teacher sessions are cut off after 12 hours (enforced in the API, see signedIn).
  session: { expiresIn: 30 * 86400, updateAge: 86400 },
  advanced: {
    database: { generateId: "uuid" },
    cookiePrefix: "ziad",
    ipAddress: { ipAddressHeaders: ["x-forwarded-for"] },
  },
  // Better Auth keys this limiter on the client IP, and every client behind the Docker gateway (or one school network)
  // shares an IP. The strict defaults (3 sign-ins per 10 s per IP) let one noisy client lock everybody out, so the
  // per-IP limits are raised to a flood guard. The real brake on guessing is the per-account progressive slow-down in
  // auth-guard.ts, which is keyed on the account, not the address.
  rateLimit: {
    enabled: true, storage: "database", window: 60, max: 300,
    customRules: {
      "/sign-in/email": { window: 60, max: 120 },
      "/sign-up/email": { window: 60, max: 60 },
      "/email-otp/verify-email": { window: 60, max: 120 },
      "/email-otp/reset-password": { window: 60, max: 60 },
      "/two-factor/verify-totp": { window: 60, max: 120 },
      "/email-otp/send-verification-otp": { window: 60, max: 60 },
      "/email-otp/request-password-reset": { window: 60, max: 60 },
      "/forget-password/email-otp": { window: 60, max: 60 },
    },
  },
  databaseHooks: {
    user: { create: { after: async ({ id }) => { await ensureStudent(id); } } },
    session: { create: { before: async ({ userId }) => {
      const restricted = await db.query("SELECT 1 FROM school_profile WHERE user_id=$1 AND status<>'active'", [userId]);
      if (restricted.rowCount) throw new APIError("FORBIDDEN", { message: "Account access is restricted" });
    } } },
  },
  disabledPaths: [
    "/sign-in/email-otp",
    "/two-factor/verify-backup-code",
    "/two-factor/verify-otp",
    "/change-email",
    "/email-otp/change-email",
  ],
  plugins: [
    emailOTP({
      sendVerificationOTP: enqueueOtp,
      sendVerificationOnSignUp: true,
      expiresIn: 300,
      allowedAttempts: 4,
      storeOTP: "hashed",
      disableSignUp: true,
    }),
    twoFactor({ issuer: "ZIAD", skipVerificationOnEnable: false }),
  ],
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      const guarded = await guardBefore(ctx);
      if (guarded) return guarded;
      if (ctx.path === "/email-otp/send-verification-otp" && ctx.body?.type !== "email-verification") {
        throw new APIError("BAD_REQUEST", { message: "Use the appropriate account recovery endpoint" });
      }
      if (ctx.path === "/two-factor/verify-totp" && ctx.body?.trustDevice === true) {
        throw new APIError("BAD_REQUEST", { message: "Trusted-device bypass is disabled" });
      }
      // Students never choose their own password: the teacher issues a temporary one.
      if (ctx.path === "/change-password" || ctx.path === "/set-password") {
        const session = await getSessionFromCtx(ctx).catch(() => null);
        if (session) {
          const student = await db.query("SELECT 1 FROM school_profile WHERE user_id=$1 AND role='student'", [session.user.id]);
          if (student.rowCount) throw new APIError("FORBIDDEN", { message: "Ask your teacher to reset your password" });
        }
        return;
      }
      if (!["/email-otp/request-password-reset", "/email-otp/reset-password", "/forget-password/email-otp"].includes(ctx.path ?? "")) return;
      // Email self-service reset is off unless the teacher enables it. The answer is the same for every
      // address (student, teacher or unknown) so it cannot be used to discover accounts.
      if (!await studentSelfResetEnabled()) {
        throw new APIError("FORBIDDEN", { message: "Password reset by email is turned off. Ask your teacher." });
      }
      const email = ctx.body?.email;
      if (typeof email !== "string") return;
      const row = await db.query(
        `SELECT 1 FROM "user" u JOIN school_profile p ON p.user_id=u.id
         WHERE u.email=$1 AND p.role='admin'`,
        [email.trim().toLowerCase()],
      );
      if (row.rowCount) {
        if (ctx.path.endsWith("/reset-password")) {
          throw new APIError("BAD_REQUEST", { message: "Invalid verification code" });
        }
        return ctx.json({ success: true });
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      await guardAfter(ctx).catch(() => console.error("auth_guard_after_failed"));
      if (ctx.path !== "/two-factor/verify-totp") return;
      const verified = ctx.context.newSession;
      if (!verified?.user.twoFactorEnabled) return;
      await db.query(
        `INSERT INTO admin_factor_session (session_id)
         SELECT $1 FROM school_profile WHERE user_id=$2 AND role='admin'
         ON CONFLICT (session_id) DO UPDATE SET last_used_at=clock_timestamp()`,
        [verified.session.id, verified.user.id],
      );
    }),
  },
});

export async function getIdentity(headers: Headers) {
  return auth.api.getSession({ headers, query: { disableCookieCache: true, disableRefresh: true } });
}

export async function ensureStudent(userId: string) {
  await db.query(
    `INSERT INTO school_profile (user_id, public_id)
    SELECT $1, 'STU-' || extract(year FROM clock_timestamp() AT TIME ZONE 'UTC')::integer || '-' ||
       lpad(sequence.value, greatest(length(sequence.value), 6), '0')
     FROM (SELECT nextval('student_number')::text AS value) AS sequence
     WHERE NOT EXISTS (SELECT 1 FROM school_profile WHERE user_id=$1)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId],
  );
}
