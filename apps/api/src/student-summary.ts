import { db } from "./database.js";
import { adminDeviceView } from "./devices.js";
import { studentAssessmentHistory, type AssessmentHistoryRow } from "./learning.js";
import { DomainError } from "./school.js";

/**
 * Read-only "detailed summary" of one student for the teacher. Everything is gathered in one response so the page
 * (and a printout for a parent meeting) is consistent. Receipt bytes and payment references are never included.
 */

type Profile = {
  userId: string; publicId: string; name: string; email: string; emailVerified: boolean; joinedAt: Date;
  status: "active" | "suspended" | "banned"; courseId: string | null; year: number | null;
  courseTitleEn: string | null; courseTitleAr: string | null;
  expiresAt: Date | null; revokedAt: Date | null; lastSignIn: Date | null;
};

type AuditRow = {
  id: string; action: string; actorName: string; reason: string | null; days: number | null; createdAt: Date;
  afterExpiresAt: string | null;
};
type ApprovalRow = {
  claimId: string; approvedAt: Date; expiresAt: Date; method: string; plan: string; priceMinor: number; source: string; approvedBy: string;
};
type ClaimRow = {
  id: string; status: string; plan: string; priceMinor: number; method: string; source: string;
  createdAt: Date; decidedAt: Date | null; decisionNote: string | null; hasReceipt: boolean;
};
type VideoRow = {
  lessonId: string; unitId: string; unitTitle: { en: string; ar: string }; unitPosition: number;
  title: { en: string; ar: string }; position: number; durationMs: number | null;
  watchedMs: number | null; positionMs: number | null; completed: boolean | null; lastWatchedAt: Date | null;
};
type TicketRow = { id: string; subject: string; status: "open" | "closed"; createdAt: Date; updatedAt: Date };
type MessageRow = { id: string; ticketId: string; sender: "student" | "teacher"; body: string; createdAt: Date; authorName: string | null };

const day = 86_400_000;

async function loadProfile(publicId: string) {
  const { rows: [row] } = await db.query<Profile>(
    `SELECT p.user_id AS "userId", p.public_id AS "publicId", u.name, u.email, u."emailVerified", u."createdAt" AS "joinedAt",
       p.status, p.course_id AS "courseId", c.year, c.title_en AS "courseTitleEn", c.title_ar AS "courseTitleAr",
       e.expires_at AS "expiresAt", e.revoked_at AS "revokedAt",
       (SELECT max(s."createdAt") FROM "session" s WHERE s."userId"=p.user_id) AS "lastSignIn"
     FROM school_profile p JOIN "user" u ON u.id=p.user_id
     LEFT JOIN course c ON c.id=p.course_id
     LEFT JOIN entitlement e ON e.user_id=p.user_id AND e.course_id=p.course_id
     WHERE p.role='student' AND p.public_id=$1`, [publicId],
  );
  if (!row) throw new DomainError(404, "student_not_found");
  return row;
}

/** Walk grants, approvals and revocations in time order to find when the current access period began. */
function currentPeriodStart(audits: AuditRow[], approvals: ApprovalRow[], active: boolean) {
  if (!active) return null;
  type Event = { at: number; end: number | null; revoke?: boolean };
  const events: Event[] = [
    ...approvals.map((a): Event => ({ at: a.approvedAt.getTime(), end: a.expiresAt.getTime() })),
    ...audits.filter((a) => ["grant", "renew", "extend"].includes(a.action) && a.afterExpiresAt)
      .map((a): Event => ({ at: a.createdAt.getTime(), end: Date.parse(a.afterExpiresAt as string) })),
    ...audits.filter((a) => a.action === "revoke").map((a): Event => ({ at: a.createdAt.getTime(), end: null, revoke: true })),
  ].sort((a, b) => a.at - b.at);
  let start: number | null = null;
  let end = 0;
  for (const event of events) {
    if (event.revoke) { start = null; end = 0; continue; }
    if (start === null || event.at > end) start = event.at;
    end = Math.max(end, event.end ?? 0);
  }
  return start === null ? null : new Date(start);
}

export async function studentSummary(publicId: string) {
  const profile = await loadProfile(publicId);
  const userId = profile.userId;
  const now = Date.now();

  const [audits, approvals, claims, videos, tickets, messages, devices, assessments] = await Promise.all([
    db.query<AuditRow>(
      `SELECT a.id, a.request->>'action' AS action, u.name AS "actorName", a.request->>'reason' AS reason,
         (a.request->>'days')::int AS days, a.created_at AS "createdAt", a.after_state->>'expiresAt' AS "afterExpiresAt"
       FROM access_audit a JOIN "user" u ON u.id=a.actor_id WHERE a.student_id=$1 ORDER BY a.created_at DESC, a.id DESC LIMIT 200`, [userId],
    ).then((r) => r.rows),
    db.query<ApprovalRow>(
      `SELECT ap.claim_id AS "claimId", ap.approved_at AS "approvedAt", ap.expires_at AS "expiresAt", c.method, c.plan,
         c.price_minor AS "priceMinor", c.source, u.name AS "approvedBy"
       FROM payment_approval ap JOIN payment_claim c ON c.id=ap.claim_id JOIN "user" u ON u.id=ap.approved_by
       WHERE c.user_id=$1 ORDER BY ap.approved_at DESC LIMIT 200`, [userId],
    ).then((r) => r.rows),
    db.query<ClaimRow>(
      `SELECT c.id, c.status, c.plan, c.price_minor AS "priceMinor", c.method, c.source, c.created_at AS "createdAt",
         c.decided_at AS "decidedAt", CASE WHEN c.status='rejected' THEN c.decision_note END AS "decisionNote",
         r.claim_id IS NOT NULL AS "hasReceipt"
       FROM payment_claim c LEFT JOIN payment_receipt r ON r.claim_id=c.id
       WHERE c.user_id=$1 ORDER BY c.created_at DESC LIMIT 200`, [userId],
    ).then((r) => r.rows),
    profile.courseId ? db.query<VideoRow>(
      `SELECT x.id AS "lessonId", un.id AS "unitId", un.title AS "unitTitle", un.position AS "unitPosition",
         x.title, x.position, a.duration_ms::integer AS "durationMs",
         p.watched_ms AS "watchedMs", p.position_ms AS "positionMs", p.completed, p.updated_at AS "lastWatchedAt"
       FROM lesson x JOIN course_unit un ON un.id=x.unit_id AND un.published
       JOIN media_asset a ON a.id=x.current_asset_id AND a.status='ready'
       LEFT JOIN lesson_playback_progress p ON p.lesson_id=x.id AND p.asset_id=a.id AND p.user_id=$1
       WHERE x.course_id=$2 AND x.status='published' ORDER BY un.position, x.position, x.created_at, x.id`, [userId, profile.courseId],
    ).then((r) => r.rows) : Promise.resolve([] as VideoRow[]),
    db.query<TicketRow>(
      `SELECT id, subject, status, created_at AS "createdAt", updated_at AS "updatedAt"
       FROM learning_ticket WHERE student_id=$1 ORDER BY updated_at DESC LIMIT 100`, [userId],
    ).then((r) => r.rows),
    db.query<MessageRow>(
      `SELECT m.id, m.ticket_id AS "ticketId", m.sender, m.body, m.created_at AS "createdAt",
         CASE WHEN m.sender='teacher' THEN u.name END AS "authorName"
       FROM learning_ticket_message m JOIN learning_ticket t ON t.id=m.ticket_id LEFT JOIN "user" u ON u.id=m.author_id
       WHERE t.student_id=$1 ORDER BY m.created_at, m.id LIMIT 2000`, [userId],
    ).then((r) => r.rows),
    adminDeviceView(userId),
    studentAssessmentHistory(userId),
  ]);

  // ---- access ----
  const active = Boolean(profile.expiresAt && !profile.revokedAt && profile.expiresAt.getTime() > now);
  const state = profile.revokedAt ? "revoked" : active ? "active" : profile.expiresAt ? "expired" : "none";
  const periodStart = currentPeriodStart(audits, approvals, active);
  const history = [
    ...audits.map((a) => ({
      kind: "access" as const, id: a.id, at: a.createdAt, action: a.action, actorName: a.actorName, reason: a.reason, days: a.days,
      endsAt: a.afterExpiresAt, method: null, plan: null, amountMinor: null,
    })),
    ...approvals.map((a) => ({
      kind: "payment" as const, id: a.claimId, at: a.approvedAt, action: "approved", actorName: a.approvedBy, reason: null, days: null,
      endsAt: a.expiresAt.toISOString(), method: a.method, plan: a.plan, amountMinor: a.priceMinor,
    })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());

  // ---- video progress ----
  const lessons = videos.map((v) => {
    const duration = v.durationMs ?? 0;
    const watchedPercent = duration > 0 && v.watchedMs ? Math.min(100, Math.round((v.watchedMs / duration) * 100)) : 0;
    return {
      lessonId: v.lessonId, unitId: v.unitId, unitTitle: v.unitTitle, title: v.title, durationSeconds: Math.round(duration / 1000),
      watchedPercent, completed: Boolean(v.completed), resumeSeconds: Math.round((v.positionMs ?? 0) / 1000),
      lastWatchedAt: v.lastWatchedAt, started: Boolean(v.watchedMs && v.watchedMs > 0),
    };
  });
  const units: { id: string; title: { en: string; ar: string }; lessons: typeof lessons }[] = [];
  for (const lesson of lessons) {
    let unit = units.find((u) => u.id === lesson.unitId);
    if (!unit) { unit = { id: lesson.unitId, title: lesson.unitTitle, lessons: [] }; units.push(unit); }
    unit.lessons.push(lesson);
  }
  const completedLessons = lessons.filter((l) => l.completed).length;

  // ---- assessments ----
  const rows = assessments.map((row: AssessmentHistoryRow) => ({
    ...row,
    timeTakenSeconds: row.startedAt && row.submittedAt
      ? Math.max(0, Math.round((Date.parse(row.submittedAt) - Date.parse(row.startedAt)) / 1000)) : null,
  }));
  const scored = rows.filter((r) => r.status === "graded" && r.score !== null);
  const averageScore = scored.length ? Math.round(scored.reduce((sum, r) => sum + (r.score as number), 0) / scored.length) : null;
  const awaitingMarking = rows.filter((r) => r.status === "awaiting_marking" || r.status === "submitted").length;
  // "Missed the last 3": the three most recent assessments whose deadline has passed were all left without a submission.
  const past = rows.filter((r) => r.status === "missed" || (r.dueAt && Date.parse(r.dueAt) < now))
    .sort((a, b) => Date.parse(b.dueAt ?? b.publishedAt ?? "") - Date.parse(a.dueAt ?? a.publishedAt ?? ""));
  const missedLastThree = past.length >= 3 && past.slice(0, 3).every((r) => r.status === "missed");

  // ---- support ----
  const thread = tickets.map((t) => ({
    id: t.id, subject: t.subject, status: t.status, createdAt: t.createdAt, updatedAt: t.updatedAt,
    messages: messages.filter((m) => m.ticketId === t.id).map((m) => ({
      id: m.id, sender: m.sender, body: m.body, createdAt: m.createdAt, authorName: m.authorName,
    })),
  }));

  // ---- signals ----
  const stamps = [
    profile.lastSignIn?.getTime(),
    ...videos.map((v) => v.lastWatchedAt?.getTime()),
    ...rows.map((r) => (r.submittedAt ? Date.parse(r.submittedAt) : undefined)),
    ...messages.filter((m) => m.sender === "student").map((m) => m.createdAt.getTime()),
  ].filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const lastActivity = stamps.length ? new Date(Math.max(...stamps)) : null;
  const inactiveDays = lastActivity ? Math.floor((now - lastActivity.getTime()) / day) : null;

  return {
    generatedAt: new Date(now),
    identity: {
      name: profile.name, publicId: profile.publicId, email: profile.email, emailVerified: profile.emailVerified,
      year: profile.year, courseTitleEn: profile.courseTitleEn, courseTitleAr: profile.courseTitleAr,
      joinedAt: profile.joinedAt, lastSignIn: profile.lastSignIn, status: profile.status,
    },
    access: {
      state, active, periodStart, endsAt: profile.expiresAt,
      daysLeft: active && profile.expiresAt ? Math.max(0, Math.ceil((profile.expiresAt.getTime() - now) / day)) : 0,
      revokedAt: profile.revokedAt, history,
    },
    payments: claims,
    devices,
    video: { units, totalLessons: lessons.length, completedLessons,
      completedPercent: lessons.length ? Math.round((completedLessons / lessons.length) * 100) : 0 },
    assessments: { rows, averageScore, gradedCount: scored.length },
    support: { tickets: thread, openCount: thread.filter((t) => t.status === "open").length },
    signals: {
      lastActivity, inactiveDays: inactiveDays !== null && inactiveDays >= 7 ? inactiveDays : null,
      missedLastThree, lessonsNotStarted: lessons.filter((l) => !l.started).length, awaitingMarking,
      neverActive: !lastActivity,
    },
  };
}
