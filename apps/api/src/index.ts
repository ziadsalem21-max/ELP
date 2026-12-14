import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { auth, ensureStudent, getIdentity } from "./auth.js";
import { cmsDraftInput, cmsPublishInput, cmsRollbackInput } from "./cms-content.js";
import { initializeCms, MissingTranslations, publishCmsDraft, readAdminCms, readPublishedCms, rollbackCms, saveCmsDraft } from "./cms.js";
import { approvedAdminHost, config, trustedOrigins } from "./config.js";
import { db, initialize } from "./database.js";
import { courseAdminRoutes, courseStudentRoutes } from "./course-routes.js";
import { studentLearningRoutes, teacherLearningRoutes } from "./learning-routes.js";
import { initializeLearning, startLearningSweeps } from "./learning.js";
import { initializeLessonMedia } from "./lesson-schema.js";
import { abortLessonUploads, abortUpload, cancelPendingVideo, archiveLessonVideo, completeUpload, createLesson, createUpload, createUploadInput, partUrlsInput, signUploadParts, uploadStatus, createLessonInput, deleteLesson, grantPreview, lessonMetadataInput, publishLessonVideo, retryLessonVideo, streamPreview, teacherLessons, updateLesson, uploadLesson } from "./lessons.js";
import { adminDeviceRoutes, bindNewSession, deviceCookieMiddleware, enforceSessionDevice, initializeDevices, studentDeviceRoutes } from "./devices.js";
import { startMailWorker } from "./mail.js";
import { initializeAuthGuard, startAuthSweeps } from "./auth-guard.js";
import { accessInput, changeStudentAccess, correctStudentName, resetStudentPassword, searchStudents, studentAccess, studentSearchInput } from "./student-access.js";
import { studentSummary } from "./student-summary.js";
import { initializeSettings, setStudentSelfReset, studentSelfResetEnabled } from "./settings.js";
import { getStudentLessons, grantPlayback, leaseStatus, progressInput, recordProgress, streamAsset } from "./media.js";
import { backfillReceiptFingerprints, initializeReceiptFingerprints, readPaymentReceipt, uploadPaymentReceipt, withDuplicateFlags } from "./payment-receipts.js";
import { initializeRateLimit, limit, perDay, perHour, startRateLimitSweep } from "./user-rate-limit.js";
import {
  claimInput, claimReferenceInput, chooseCourse, clarificationInput, confirmInPerson, courses, createClaim, decideClaim, decisionInput,
  DomainError, findPaymentStudent, inPersonInput, listClaims, profile, publicIdInput, respondToClarification, updateClaimReference,
} from "./school.js";

db.on("error", () => console.error("database_client_error"));
await initialize(async () => {
  const context = await auth.$context;
  await context.runMigrations();
}, async () => {
  await initializeSettings();
  await initializeAuthGuard();
  await initializeDevices();
  await initializeCms();
  await initializeLearning();
  await initializeLessonMedia();
  await initializeReceiptFingerprints();
  await initializeRateLimit();
});
startRateLimitSweep();
// Fingerprint receipts stored before duplicate detection existed (idempotent, runs in the background).
void backfillReceiptFingerprints().catch(() => console.error(JSON.stringify({ event: "receipt_backfill_failed" })));

type AuthSession = NonNullable<Awaited<ReturnType<typeof getIdentity>>>;

function replyError(c: Context, status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 503, code: string) {
  return c.json({ error: { code } }, status);
}

async function parseBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  const data: unknown = await c.req.json().catch(() => null);
  const result = schema.safeParse(data);
  if (!result.success) throw new DomainError(422, "invalid_input");
  return result.data;
}

function idempotencyKey(c: Context) {
  const key = c.req.header("idempotency-key");
  if (!key || !/^[a-z0-9_-]{8,128}$/i.test(key)) throw new DomainError(422, "invalid_idempotency_key");
  return key;
}

function requiredClaimId(value: string) {
  const id = z.uuid().safeParse(value);
  if (!id.success) throw new DomainError(404, "claim_not_found");
  return id.data;
}

async function signedIn(c: Context) {
  const identity = await getIdentity(c.req.raw.headers);
  if (!identity?.user.emailVerified) return null;
  await ensureStudent(identity.user.id);
  const account = await profile(identity.user.id);
  if (account?.status !== "active") return null;
  // Teacher sessions are absolute: 12 hours from sign-in, however active the teacher is.
  if (account.role === "admin" && Date.now() - new Date(identity.session.createdAt).getTime() > 12 * 3600_000) {
    await db.query(`DELETE FROM "session" WHERE id=$1`, [identity.session.id]).catch(() => {});
    return null;
  }
  return { identity, account };
}

async function requireFactor(c: Context, session: AuthSession) {
  const origin = c.req.header("host");
  if (origin !== approvedAdminHost || !session.user.twoFactorEnabled) return false;
  const result = await db.query(
    `UPDATE admin_factor_session SET last_used_at=clock_timestamp()
     WHERE session_id=$1 AND last_used_at > clock_timestamp()-interval '30 minutes'`,
    [session.session.id],
  );
  return Boolean(result.rowCount);
}

async function studentContext(c: Context) {
  const account = await signedIn(c);
  if (!account) return null;
  if (account.account.role !== "student") throw new DomainError(403, "student_required");
  return account;
}

async function adminContext(c: Context) {
  const account = await signedIn(c);
  if (!account) return null;
  if (account.account.role !== "admin") throw new DomainError(403, "admin_required");
  if (!await requireFactor(c, account.identity)) throw new DomainError(403, "admin_totp_required");
  return account;
}

function visibleUser(identity: AuthSession, account: NonNullable<Awaited<ReturnType<typeof profile>>>) {
  const { id, name, email, emailVerified, twoFactorEnabled } = identity.user;
  return {
    id, name, email, emailVerified,
    role: account.role,
    publicId: account.publicId,
    courseId: account.courseId,
    expiresAt: account.expiresAt,
    access: account.access,
    totpConfigured: Boolean(twoFactorEnabled),
  };
}

const app = new Hono<{ Variables: { requestId: string } }>({ strict: true });
app.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
  const requestId = randomUUID();
  c.header("X-Request-Id", requestId);
  c.set("requestId", requestId);
  await next();
});
const regularBodyLimit = bodyLimit({
  maxSize: 16384,
  onError: (c) => replyError(c, 413, "payload_too_large"),
});
const editorialBodyLimit = bodyLimit({
  maxSize: 131072,
  onError: (c) => replyError(c, 413, "payload_too_large"),
});
const binaryUploadPath = /^\/api\/v1\/(?:admin\/media\/lessons\/[^/]+\/upload|admin\/course\/lessons\/[^/]+\/materials\/file|claims\/[^/]+\/receipt)$/;
const isBinaryUpload = (c: Context) => c.req.method === "PUT" && binaryUploadPath.test(c.req.path);
app.use("/api/*", (c, next) => {
  if (isBinaryUpload(c)) return next();
  const editorialBody =
    (c.req.method === "PUT" && c.req.path === "/api/v1/admin/cms/draft") ||
    (c.req.method === "POST" && (
      c.req.path === "/api/v1/admin/learning/assignments" ||
      /^\/api\/v1\/admin\/learning\/assignments\/[^/]+\/update$/.test(c.req.path) ||
      /^\/api\/v1\/learning\/assignments\/[^/]+\/submit$/.test(c.req.path)
    ));
  return editorialBody ? editorialBodyLimit(c, next) : regularBodyLimit(c, next);
});
app.use("/api/*", async (c, next) => {
  if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
    const origin = c.req.header("origin");
    if (!origin || !trustedOrigins.has(origin)) return replyError(c, 403, "untrusted_origin");
    if (!isBinaryUpload(c) && !/^application\/json(?:\s*;|$)/i.test(c.req.header("content-type") ?? "")) {
      return replyError(c, 400, "json_required");
    }
  }
  await next();
});
app.onError((error, c) => {
  if (error instanceof DomainError) {
    if (error.nextEligibleAt) {
      c.header("Retry-After", String(Math.max(1, Math.ceil((error.nextEligibleAt.getTime() - Date.now()) / 1000))));
    }
    return c.json({
      error: { code: error.code },
      ...(error.nextEligibleAt ? { nextEligibleAt: error.nextEligibleAt } : {}),
      ...(error instanceof MissingTranslations ? { fields: error.fields } : {}),
    }, error.status);
  }
  const code = (error as Error & { code?: string }).code;
  console.error(JSON.stringify({
    event: "request_failed",
    messageType: error.name,
    ...(typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? { code } : {}),
    requestId: c.get("requestId"),
  }));
  return replyError(c, 503, "service_unavailable");
});
app.use("/api/*", deviceCookieMiddleware);
// Devices: a removed device's sessions are deleted outright; this also registers pre-existing sessions and pins students to their browser.
app.use("/api/v1/*", async (c, next) => c.req.path.startsWith("/api/v1/media/") ? next() : (await enforceSessionDevice(c)) ?? next());
app.get("/api/auth/get-session", async (c, next) => (await enforceSessionDevice(c)) ? c.json(null) : next());
app.on(["POST", "GET"], "/api/auth/*", (c) => bindNewSession(c, () => auth.handler(c.req.raw)));
app.get("/api/v1/health", async (c) => {
  await db.query("SELECT 1");
  return c.json({ status: "ok" });
});
app.get("/api/v1/courses", async (c) => c.json({ courses: await courses() }));
app.get("/api/v1/cms", async (c) => c.json(await readPublishedCms()));
app.get("/api/v1/admin/cms", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  return c.json(await readAdminCms());
});
app.put("/api/v1/admin/cms/draft", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const { expectedVersion, content } = await parseBody(c, cmsDraftInput);
  return c.json(await saveCmsDraft(actor.identity.user.id, expectedVersion, content));
});
app.post("/api/v1/admin/cms/publish", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const { expectedVersion } = await parseBody(c, cmsPublishInput);
  return c.json(await publishCmsDraft(actor.identity.user.id, expectedVersion));
});
app.post("/api/v1/admin/cms/rollback", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const { expectedVersion, revisionId } = await parseBody(c, cmsRollbackInput);
  return c.json(await rollbackCms(actor.identity.user.id, expectedVersion, revisionId));
});
app.get("/api/v1/me", async (c) => {
  const actor = await signedIn(c);
  return c.json({ user: actor ? visibleUser(actor.identity, actor.account) : null });
});
app.post("/api/v1/profile", async (c) => {
  const actor = await studentContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const { courseId } = await parseBody(c, z.object({ courseId: z.uuid() }));
  await chooseCourse(actor.identity.user.id, courseId);
  const account = await profile(actor.identity.user.id);
  if (!account) return replyError(c, 403, "student_required");
  return c.json({ user: visibleUser(actor.identity, account) });
});
app.get("/api/v1/claims", async (c) => {
  const actor = await studentContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  return c.json({ claims: await listClaims(actor.identity.user.id) });
});
app.post("/api/v1/claims", async (c) => {
  const actor = await studentContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const key = idempotencyKey(c);
  const input = await parseBody(c, claimInput);
  const { claim, created } = await createClaim(actor.identity.user.id, key, input);
  return c.json({ claim }, created ? 201 : 200);
});
app.put("/api/v1/claims/:id/receipt", async (c) => {
  const actor = await studentContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  await limit(c, { key: "receipt-upload", ...perDay(10), subject: actor.identity.user.id });
  const outcome = await uploadPaymentReceipt(
    actor.identity.user.id, requiredClaimId(c.req.param("id")), c.req.raw, c.req.query("replace") === "1",
  );
  return c.json({ hasReceipt: true, ...(outcome === "replaced" ? { replaced: true } : {}) }, outcome === "created" ? 201 : 200);
});
app.patch("/api/v1/claims/:id", async (c) => {
  const actor = await studentContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  await limit(c, { key: "claim-edit", ...perDay(20), subject: actor.identity.user.id });
  const { reference } = await parseBody(c, claimReferenceInput);
  const { claim } = await updateClaimReference(actor.identity.user.id, requiredClaimId(c.req.param("id")), reference);
  return c.json({ claim });
});
app.get("/api/v1/claims/:id/receipt", async (c) => {
  const actor = await studentContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  return readPaymentReceipt(requiredClaimId(c.req.param("id")), c.req.raw, actor.identity.user.id);
});
app.post("/api/v1/claims/:id/clarification", async (c) => {
  const actor = await studentContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const claimId = requiredClaimId(c.req.param("id"));
  return c.json(await respondToClarification(actor.identity.user.id, claimId, await parseBody(c, clarificationInput)));
});
app.get("/api/v1/admin/claims", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  return c.json({ claims: await withDuplicateFlags(await listClaims()) });
});
app.post("/api/v1/admin/claims/:id/decision", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const claimId = requiredClaimId(c.req.param("id"));
  const input = await parseBody(c, decisionInput);
  return c.json(await decideClaim(actor.identity.user.id, claimId, input));
});
app.get("/api/v1/admin/claims/:id/receipt", async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  return readPaymentReceipt(requiredClaimId(c.req.param("id")), c.req.raw);
});
app.get("/api/v1/admin/payments/students", async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  const publicId = publicIdInput.safeParse(c.req.query("publicId"));
  if (!publicId.success) return replyError(c, 422, "invalid_input");
  return c.json({ student: await findPaymentStudent(publicId.data) });
});
app.post("/api/v1/admin/payments/in-person", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const key = idempotencyKey(c);
  const input = await parseBody(c, inPersonInput);
  const { claim, expiresAt, created } = await confirmInPerson(actor.identity.user.id, key, input);
  return c.json({ claim, expiresAt }, created ? 201 : 200);
});
app.get("/api/v1/admin/students", async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  const search = studentSearchInput.safeParse(c.req.query());
  if (!search.success) return replyError(c, 422, "invalid_input");
  return c.json({ students: await searchStudents(search.data) });
});
app.get("/api/v1/admin/students/:publicId/access", async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  const student = publicIdInput.safeParse(c.req.param("publicId"));
  if (!student.success) return replyError(c, 404, "student_not_found");
  return c.json(await studentAccess(student.data));
});
app.get("/api/v1/admin/students/:publicId/summary", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  await limit(c, { key: "student-summary", ...perHour(120), subject: actor.identity.user.id });
  const student = publicIdInput.safeParse(c.req.param("publicId"));
  if (!student.success) return replyError(c, 404, "student_not_found");
  return c.json(await studentSummary(student.data));
});
app.post("/api/v1/admin/students/:publicId/reset-password", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const student = publicIdInput.safeParse(c.req.param("publicId"));
  if (!student.success) return replyError(c, 404, "student_not_found");
  await parseBody(c, z.strictObject({}));
  return c.json(await resetStudentPassword(actor.identity.user.id, student.data));
});
app.post("/api/v1/admin/students/:publicId/name", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const student = publicIdInput.safeParse(c.req.param("publicId"));
  if (!student.success) return replyError(c, 404, "student_not_found");
  const { name } = await parseBody(c, z.strictObject({ name: z.string().max(400) }));
  return c.json(await correctStudentName(actor.identity.user.id, student.data, name));
});
app.get("/api/v1/auth-settings", async (c) => c.json({ studentSelfReset: await studentSelfResetEnabled() }));
app.get("/api/v1/admin/settings", async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  return c.json({ studentSelfReset: await studentSelfResetEnabled() });
});
app.put("/api/v1/admin/settings/student-self-reset", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const { enabled } = await parseBody(c, z.strictObject({ enabled: z.boolean() }));
  return c.json({ studentSelfReset: await setStudentSelfReset(actor.identity.user.id, enabled) });
});
app.post("/api/v1/admin/students/:publicId/access", async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const student = publicIdInput.safeParse(c.req.param("publicId"));
  if (!student.success) return replyError(c, 404, "student_not_found");
  const input = await parseBody(c, accessInput);
  const { created, ...detail } = await changeStudentAccess(actor.identity.user.id, student.data, idempotencyKey(c), input);
  return c.json(detail, created ? 201 : 200);
});
app.post("/api/v1/playback/lease", async (c) => {
  const actor = await studentContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const { lessonId, playerId, renewLeaseId } = await parseBody(c, z.strictObject({
    lessonId: z.uuid().optional(), playerId: z.uuid().optional(), renewLeaseId: z.uuid().optional(),
  }));
  return c.json(await grantPlayback(actor.identity.user.id, actor.identity.session.id, lessonId, { playerId, renewLeaseId }));
});
// Player heartbeat: 200 while this lease is the student's live one, 403 lease_superseded once a newer player took over.
app.get("/api/v1/playback/lease/:id", async (c) => {
  const actor = await studentContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const id = z.uuid().safeParse(c.req.param("id"));
  if (!id.success) return replyError(c, 404, "asset_not_found");
  c.header("Cache-Control", "private, no-store");
  return c.json(await leaseStatus(actor.identity.user.id, actor.identity.session.id, id.data));
});
app.get("/api/v1/lessons", async (c) => {
  const actor = await studentContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  return c.json({ lessons: await getStudentLessons(actor.identity.user.id) });
});
app.post("/api/v1/lessons/:id/progress", async (c) => {
  const actor = await studentContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const lessonId = requiredLessonId(c.req.param("id"));
  const input = await parseBody(c, progressInput);
  return c.json({ progress: await recordProgress(actor.identity.user.id, actor.identity.session.id, lessonId, input) });
});

function requiredLessonId(value: string) {
  const id = z.uuid().safeParse(value);
  if (!id.success) throw new DomainError(404, "lesson_not_found");
  return id.data;
}

const lessonAdminPath = "/api/v1/admin/media/lessons";
app.get(lessonAdminPath, async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  return c.json({ lessons: await teacherLessons() });
});
app.post(lessonAdminPath, async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  return c.json({ lesson: await createLesson(actor.identity.user.id, await parseBody(c, createLessonInput)) }, 201);
});
app.put(`${lessonAdminPath}/:id`, async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  return c.json({ lesson: await updateLesson(requiredLessonId(c.req.param("id")), await parseBody(c, lessonMetadataInput)) });
});
app.put(`${lessonAdminPath}/:id/upload`, async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  return c.json({ lesson: await uploadLesson(requiredLessonId(c.req.param("id")), c.req.raw) }, 202);
});
function requiredUploadId(value: string) {
  const id = z.uuid().safeParse(value);
  if (!id.success) throw new DomainError(404, "upload_not_found");
  return id.data;
}
app.post(`${lessonAdminPath}/:id/uploads`, async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  return c.json(await createUpload(requiredLessonId(c.req.param("id")), await parseBody(c, createUploadInput)), 201);
});
app.get(`${lessonAdminPath}/:id/uploads/:uploadId`, async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  return c.json(await uploadStatus(requiredLessonId(c.req.param("id")), requiredUploadId(c.req.param("uploadId"))));
});
app.post(`${lessonAdminPath}/:id/uploads/:uploadId/urls`, async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  const { partNumbers } = await parseBody(c, partUrlsInput);
  return c.json(await signUploadParts(requiredLessonId(c.req.param("id")), requiredUploadId(c.req.param("uploadId")), partNumbers));
});
app.post(`${lessonAdminPath}/:id/uploads/:uploadId/complete`, async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  await parseBody(c, z.strictObject({}));
  return c.json({ lesson: await completeUpload(requiredLessonId(c.req.param("id")), requiredUploadId(c.req.param("uploadId"))) }, 202);
});
app.delete(`${lessonAdminPath}/:id/uploads`, async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  return c.json(await abortLessonUploads(requiredLessonId(c.req.param("id"))));
});
app.delete(`${lessonAdminPath}/:id/uploads/:uploadId`, async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  return c.json(await abortUpload(requiredLessonId(c.req.param("id")), requiredUploadId(c.req.param("uploadId"))));
});
// Decision 7: cancel the pending video at any stage (uploading, queued, processing, failed) and remove everything it stored.
app.post(`${lessonAdminPath}/:id/cancel-upload`, async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  await limit(c, { key: "video-cancel", ...perHour(60), subject: actor.identity.user.id });
  await parseBody(c, z.strictObject({}));
  return c.json(await cancelPendingVideo(requiredLessonId(c.req.param("id"))));
});
app.delete(`${lessonAdminPath}/:id`, async (c) => {
  if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
  return c.json(await deleteLesson(requiredLessonId(c.req.param("id"))));
});
app.post(`${lessonAdminPath}/:id/preview`, async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  return c.json(await grantPreview(actor.identity.user.id, actor.identity.session.id, requiredLessonId(c.req.param("id"))));
});
app.on(["GET", "HEAD"], `${lessonAdminPath}/preview/:lease/:asset`, async (c) => {
  const actor = await adminContext(c);
  if (!actor) return replyError(c, 401, "sign_in_required");
  const lease = z.uuid().safeParse(c.req.param("lease"));
  if (!lease.success) return replyError(c, 404, "asset_not_found");
  return streamPreview(actor.identity.user.id, actor.identity.session.id, lease.data, c.req.param("asset"), c.req.raw);
});
const lessonActions = { publish: publishLessonVideo, archive: archiveLessonVideo, retry: retryLessonVideo };
for (const action of ["publish", "archive", "retry"] as const) {
  app.post(`${lessonAdminPath}/:id/${action}`, async (c) => {
    if (!await adminContext(c)) return replyError(c, 401, "sign_in_required");
    return c.json({ lesson: await lessonActions[action](requiredLessonId(c.req.param("id"))) });
  });
}
app.on(["GET", "HEAD"], "/api/v1/media/:lease/:asset", async (c) => {
  const lease = z.uuid().safeParse(c.req.param("lease"));
  if (!lease.success) return replyError(c, 404, "asset_not_found");
  const identity = await getIdentity(c.req.raw.headers);
  if (!identity?.user.emailVerified) return replyError(c, 401, "sign_in_required");
  return streamAsset(identity.user.id, identity.session.id, lease.data, c.req.param("asset"), c.req.raw);
});
app.route("/api/v1/admin/course", courseAdminRoutes(async (c) => {
  const actor = await adminContext(c);
  return actor ? { userId: actor.identity.user.id } : undefined;
}, parseBody));
app.route("/api/v1/course", courseStudentRoutes(async (c) => {
  const actor = await studentContext(c);
  return actor ? { userId: actor.identity.user.id, email: actor.identity.user.email } : undefined;
}));
app.route("/api/v1/devices", studentDeviceRoutes(async (c) => {
  const actor = await studentContext(c);
  return actor ? { userId: actor.identity.user.id } : undefined;
}));
app.route("/api/v1/admin/devices", adminDeviceRoutes(async (c) => {
  const actor = await adminContext(c);
  return actor ? { userId: actor.identity.user.id } : undefined;
}));
app.route("/api/v1/learning", studentLearningRoutes(async (c) => (await studentContext(c))?.identity.user.id, parseBody));
app.route("/api/v1/admin/learning", teacherLearningRoutes(async (c) => (await adminContext(c))?.identity.user.id, parseBody));
app.notFound((c) => replyError(c, 404, "not_found"));

const worker = startMailWorker();
const authSweeps = startAuthSweeps();
const learningSweeps = startLearningSweeps();
const server = serve({ fetch: app.fetch, port: config.PORT, hostname: "0.0.0.0" }, () => {
  console.log(JSON.stringify({ event: "api_listening", port: config.PORT }));
});
function shutdown() {
  clearInterval(worker);
  clearInterval(authSweeps);
  clearInterval(learningSweeps);
  server.close(() => { void db.end(); });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
