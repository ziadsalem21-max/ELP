import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { config } from "./config.js";
import { db, transaction } from "./database.js";
import { DomainError } from "./school.js";
import {
  answerValue, applyOverrides, autoSlots, canonical, collapse, containsWord, foldRewrite, manualSlots, marksInput, question,
  questionMarks, rewriteCorrect, scoreAnswers, studentQuestion, translated,
  type Answer, type Overrides, type Question,
} from "./learning-questions.js";

/** Extra time after the countdown reaches zero, to absorb network latency on auto-submit. */
const GRACE_MS = 30_000;

const year = z.int().min(1).max(3);
export const announcementInput = z.strictObject({
  year: year.nullable(),
  title: translated(140),
  body: translated(2400),
  pinned: z.boolean().default(false),
  publish: z.boolean().default(false),
});
export const assignmentInput = z.strictObject({
  year,
  kind: z.enum(["assignment", "quiz", "exam"]),
  title: translated(140),
  instructions: translated(1600),
  dueAt: z.iso.datetime({ offset: true }).nullable().optional(),
  /** Optional time limit. Enforced by the server from the moment the student presses Start. */
  durationMinutes: z.int().min(1).max(600).nullable().optional(),
  questions: z.array(question).min(1).max(60),
  publish: z.boolean().default(false),
});
export const submissionInput = z.strictObject({
  answers: z.array(answerValue).min(1).max(60),
  /** Blocked paste attempts per question (parallel to answers). A deterrent signal for the teacher, not proof. */
  pasteAttempts: z.array(z.int().min(0).max(1000)).max(60).default([]),
});
export const gradeInput = z.strictObject({
  /** Legacy: direct percentage. Ignored when `marks` is present. */
  score: z.int().min(0).max(100).optional(),
  /** Manual marks per teacher-graded slot: "i" for a question, "i.j" for a short item inside a reading passage. */
  marks: marksInput.optional(),
  feedback: z.string().trim().max(1200),
}).refine((value) => value.score !== undefined || value.marks !== undefined, { message: "A score or marks are required" });
export const overrideInput = z.strictObject({
  /** "i" for a question, "i.j" for an MCQ item inside a reading passage. */
  key: z.string().regex(/^\d{1,2}(\.\d{1,2})?$/),
  /** Marks 0..max in 0.5 steps; null removes the override and goes back to the automatic mark. */
  marks: z.number().min(0).max(100).multipleOf(0.5).nullable(),
});
export const acceptInput = z.strictObject({ submissionId: z.uuid(), index: z.int().min(0).max(59) });
export const newTicketInput = z.strictObject({ subject: z.string().trim().min(1).max(180), body: z.string().trim().min(1).max(1800) });
export const messageInput = newTicketInput.pick({ body: true });
export const ticketStatusInput = z.strictObject({ status: z.enum(["open", "closed"]) });
type Translated = { en: string; ar: string };
type TicketStatus = "open" | "closed";

const schema = `
  CREATE TABLE IF NOT EXISTS learning_announcement (
    id uuid PRIMARY KEY,
    year integer REFERENCES course(year),
    title jsonb NOT NULL,
    body jsonb NOT NULL,
    pinned boolean NOT NULL DEFAULT false,
    creator_id uuid REFERENCES "user"(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    published_by uuid REFERENCES "user"(id) ON DELETE SET NULL,
    published_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS learning_announcement_visibility ON learning_announcement(year,published_at);
  CREATE TABLE IF NOT EXISTS learning_assignment (
    id uuid PRIMARY KEY,
    year integer NOT NULL REFERENCES course(year),
    kind text NOT NULL CHECK (kind IN ('assignment','quiz','exam')),
    title jsonb NOT NULL,
    instructions jsonb NOT NULL,
    questions jsonb NOT NULL CHECK (jsonb_typeof(questions)='array'),
    due_at timestamptz,
    creator_id uuid REFERENCES "user"(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    published_by uuid REFERENCES "user"(id) ON DELETE SET NULL,
    published_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS learning_assignment_visibility ON learning_assignment(year,published_at);
  CREATE TABLE IF NOT EXISTS learning_submission (
    id uuid PRIMARY KEY,
    assignment_id uuid NOT NULL REFERENCES learning_assignment(id),
    student_id uuid NOT NULL REFERENCES school_profile(user_id),
    answers jsonb NOT NULL CHECK (jsonb_typeof(answers)='array'),
    submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    auto_score integer CHECK (auto_score BETWEEN 0 AND 100),
    base_score integer CHECK (base_score BETWEEN 0 AND 100),
    UNIQUE (assignment_id,student_id)
  );
  CREATE INDEX IF NOT EXISTS learning_submission_student ON learning_submission(student_id,submitted_at DESC);
  CREATE TABLE IF NOT EXISTS learning_grade (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    submission_id uuid NOT NULL REFERENCES learning_submission(id),
    graded_by uuid REFERENCES "user"(id) ON DELETE SET NULL,
    score integer NOT NULL CHECK (score BETWEEN 0 AND 100),
    feedback text NOT NULL,
    graded_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX IF NOT EXISTS learning_grade_latest ON learning_grade(submission_id,id DESC);
  ALTER TABLE learning_assignment ADD COLUMN IF NOT EXISTS duration_minutes integer CHECK (duration_minutes BETWEEN 1 AND 600);
  ALTER TABLE learning_submission ADD COLUMN IF NOT EXISTS auto_marks double precision;
  ALTER TABLE learning_submission ADD COLUMN IF NOT EXISTS auto_max double precision;
  ALTER TABLE learning_submission ADD COLUMN IF NOT EXISTS total_marks double precision;
  ALTER TABLE learning_submission ADD COLUMN IF NOT EXISTS auto_detail jsonb;
  ALTER TABLE learning_submission ADD COLUMN IF NOT EXISTS paste_attempts jsonb;
  ALTER TABLE learning_grade ADD COLUMN IF NOT EXISTS marks jsonb;
  ALTER TABLE learning_grade ADD COLUMN IF NOT EXISTS earned_marks double precision;
  ALTER TABLE learning_grade ADD COLUMN IF NOT EXISTS overrides jsonb;
  -- A row that only records an override on work still waiting for the teacher has no score yet.
  ALTER TABLE learning_grade ALTER COLUMN score DROP NOT NULL;
  ALTER TABLE learning_assignment ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
  ALTER TABLE learning_assignment ADD COLUMN IF NOT EXISTS deleted_by uuid REFERENCES "user"(id) ON DELETE SET NULL;
  ALTER TABLE learning_assignment ADD COLUMN IF NOT EXISTS idempotency_key text;
  CREATE UNIQUE INDEX IF NOT EXISTS learning_assignment_idempotency ON learning_assignment(creator_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS learning_assignment_deleted ON learning_assignment(deleted_at) WHERE deleted_at IS NOT NULL;
  CREATE TABLE IF NOT EXISTS learning_attempt (
    assignment_id uuid NOT NULL REFERENCES learning_assignment(id) ON DELETE CASCADE,
    student_id uuid NOT NULL REFERENCES school_profile(user_id),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (assignment_id,student_id)
  );
  CREATE TABLE IF NOT EXISTS learning_ticket (
    id uuid PRIMARY KEY,
    student_id uuid NOT NULL REFERENCES school_profile(user_id),
    subject text NOT NULL,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
    status_changed_by uuid REFERENCES "user"(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX IF NOT EXISTS learning_ticket_inbox ON learning_ticket(student_id,updated_at DESC);
  CREATE TABLE IF NOT EXISTS learning_ticket_message (
    id uuid PRIMARY KEY,
    ticket_id uuid NOT NULL REFERENCES learning_ticket(id) ON DELETE CASCADE,
    author_id uuid REFERENCES "user"(id) ON DELETE SET NULL,
    sender text NOT NULL CHECK (sender IN ('student','teacher')),
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX IF NOT EXISTS learning_ticket_message_thread ON learning_ticket_message(ticket_id,created_at,id);
`;

export async function initializeLearning() {
  await transaction(async (tx) => {
    await tx.query(schema);
    if (config.DEMO_MODE !== "true") return;
    await tx.query(
      `INSERT INTO learning_announcement(id,title,body,pinned,published_at)
       VALUES ('20260000-0000-4000-8100-000000000001',$1,$2,true,clock_timestamp())
       ON CONFLICT (id) DO NOTHING`,
      [
        {en: "Welcome to the English Room", ar: "أهلاً بيك في ذا إنجلش روم"},
        {en: "Start with the lesson video and try the first practice question.", ar: "ابدأ بفيديو الدرس وجرّب أول سؤال تدريبي."},
      ],
    );
    await tx.query(
      `INSERT INTO learning_assignment(id,year,kind,title,instructions,questions,published_at)
       SELECT '20260000-0000-4000-8100-000000000002',year,'quiz',$1,$2,$3,clock_timestamp()
       FROM course WHERE year=1 ON CONFLICT (id) DO NOTHING`,
      [
        {en: "Present simple practice", ar: "تدريب المضارع البسيط"},
        {en: "Choose the verb that completes the sentence.", ar: "اختار الفعل اللي يكمّل الجملة."},
        JSON.stringify([{ kind: "choice", prompt: { en: "Mona ___ English every day.", ar: "Mona ___ English every day." },
          options: [{ en: "study", ar: "study" }, { en: "studies", ar: "studies" }], correctOption: 1 } satisfies Question]),
      ],
    );
  });
}

type Connection = Pool | PoolClient;
type Announcement = {
  id: string; year: number | null; title: Translated; body: Translated; pinned: boolean;
  createdAt: Date; publishedAt: Date | null;
};
type Assessment = {
  id: string; year: number; kind: "assignment" | "quiz" | "exam"; title: Translated;
  instructions: Translated; questions: Question[]; dueAt: Date | null; durationMinutes: number | null;
  createdAt: Date; publishedAt: Date | null;
};
type TeacherAssessment = Assessment & {
  deletedAt: Date | null; purgeAt: Date | null; submissionCount: number; attemptCount: number;
};
type OverrideChange = { key: string; from: number | null; to: number | null; by: string | null; at: Date };
type Submission = {
  id: string; assignmentId: string; studentId: string; studentName: string; studentPublicId: string;
  answers: Answer[]; submittedAt: Date; autoScore: number | null; score: number | null;
  feedback: string | null; gradedAt: Date | null;
  /** Null on submissions made before marks-based scoring existed. */
  autoMarks: number | null; autoMax: number | null; totalMarks: number | null;
  /** Per question: marks earned, null while waiting for the teacher; reading passages give one entry per item. */
  autoDetail: (number | null | (number | null)[])[] | null;
  pasteAttempts: number[] | null;
  manualMarks: Record<string, number> | null; earnedMarks: number | null; startedAt: Date | null;
  /** Teacher overrides of auto-marked parts (the latest grade row). Removed from the student projection. */
  overrides?: Overrides | null;
  /** Teacher-only: the automatic detail before overrides, and who changed what. */
  rawAutoDetail?: Submission["autoDetail"];
  overrideLog?: OverrideChange[];
  /** Internal: removed before a row leaves this module. */
  questions?: Question[];
};
type Attempt = { assignmentId: string; startedAt: Date };

const announcementColumns = `id,year,title,body,pinned,created_at AS "createdAt",published_at AS "publishedAt"`;
const assignmentColumns = `id,year,kind,title,instructions,questions,due_at AS "dueAt",duration_minutes AS "durationMinutes",created_at AS "createdAt",published_at AS "publishedAt"`;
const PURGE_DAYS = 30;
const teacherColumns = `${assignmentColumns},deleted_at AS "deletedAt",
  CASE WHEN deleted_at IS NOT NULL THEN deleted_at + interval '${PURGE_DAYS} days' END AS "purgeAt",
  (SELECT count(*)::int FROM learning_submission WHERE assignment_id=learning_assignment.id) AS "submissionCount",
  (SELECT count(*)::int FROM learning_attempt WHERE assignment_id=learning_assignment.id) AS "attemptCount"`;
const submissionsSelect = `
  SELECT s.id,s.assignment_id AS "assignmentId",s.student_id AS "studentId",u.name AS "studentName",
    p.public_id AS "studentPublicId",s.answers,s.submitted_at AS "submittedAt",
    s.auto_score AS "autoScore",coalesce(g.score,s.base_score) AS score,g.feedback,
    CASE WHEN g.score IS NOT NULL THEN g.graded_at WHEN g.id IS NULL AND s.base_score IS NOT NULL THEN s.submitted_at END AS "gradedAt",
    s.auto_marks AS "autoMarks",s.auto_max AS "autoMax",s.total_marks AS "totalMarks",
    s.auto_detail AS "autoDetail",s.paste_attempts AS "pasteAttempts",g.marks AS "manualMarks",
    coalesce(g.earned_marks,CASE WHEN s.base_score IS NOT NULL THEN s.auto_marks END) AS "earnedMarks",
    att.started_at AS "startedAt",g.overrides AS "overrides",a.questions AS "questions"
  FROM learning_submission s JOIN learning_assignment a ON a.id=s.assignment_id
  JOIN school_profile p ON p.user_id=s.student_id JOIN "user" u ON u.id=s.student_id
  LEFT JOIN learning_attempt att ON att.assignment_id=s.assignment_id AND att.student_id=s.student_id
  LEFT JOIN LATERAL (SELECT id,score,feedback,graded_at,marks,earned_marks,overrides FROM learning_grade WHERE submission_id=s.id ORDER BY id DESC LIMIT 1) g ON true`;

async function studentYear(tx: PoolClient, userId: string) {
  const { rows } = await tx.query<{ year: number }>(
    `SELECT c.year FROM school_profile p JOIN course c ON c.id=p.course_id AND c.published
     JOIN entitlement e ON e.user_id=p.user_id AND e.course_id=c.id
     WHERE p.user_id=$1 AND p.role='student' AND p.status='active'
       AND e.revoked_at IS NULL AND e.expires_at > clock_timestamp()
     FOR SHARE OF p,c,e`, [userId],
  );
  if (!rows.length) throw new DomainError(403, "learning_access_required");
  return rows[0].year;
}

/** The moment the countdown ends: the earlier of start+duration and the due date. */
function attemptDeadline(assessment: Assessment, startedAt: Date) {
  const ends = [
    assessment.durationMinutes ? startedAt.getTime() + assessment.durationMinutes * 60_000 : null,
    assessment.dueAt ? assessment.dueAt.getTime() : null,
  ].filter((value): value is number => value !== null);
  return ends.length ? new Date(Math.min(...ends)) : null;
}

/**
 * What a student may see. The question projection is a whitelist (studentQuestion), so answer keys,
 * accepted answers and model answers never leave the server. A timed assessment hides its questions
 * until the student has pressed Start (or has already submitted).
 */
function studentAssessment(assessment: Assessment, attempt: Attempt | undefined, submitted: boolean) {
  const hidden = assessment.durationMinutes !== null && !attempt && !submitted;
  return {
    ...assessment,
    questions: hidden ? [] : assessment.questions.map(studentQuestion),
    questionsHidden: hidden,
    questionCount: assessment.questions.length,
    totalMarks: assessment.questions.reduce((sum, item) => sum + questionMarks(item), 0),
    attempt: attempt ? { startedAt: attempt.startedAt, deadlineAt: attemptDeadline(assessment, attempt.startedAt) } : null,
  };
}

async function serverNow(conn: Connection) {
  const { rows } = await conn.query<{ now: Date }>("SELECT clock_timestamp() AS now");
  return rows[0].now;
}

export async function getStudentLearning(userId: string) {
  return transaction(async (tx) => {
    const year = await studentYear(tx, userId);
    const announcements = await tx.query<Announcement>(
      `SELECT ${announcementColumns} FROM learning_announcement
       WHERE published_at IS NOT NULL AND (year=$1 OR year IS NULL)
       ORDER BY pinned DESC,published_at DESC,id`, [year],
    );
    const assignments = await tx.query<Assessment>(
      `SELECT ${assignmentColumns} FROM learning_assignment
       WHERE published_at IS NOT NULL AND deleted_at IS NULL AND year=$1 ORDER BY due_at NULLS LAST,published_at DESC,id`, [year],
    );
    const submissions = await tx.query<Submission>(
      `${submissionsSelect} WHERE s.student_id=$1 AND a.year=$2 AND a.deleted_at IS NULL ORDER BY s.submitted_at DESC,s.id`, [userId, year],
    );
    const attempts = await tx.query<Attempt>(
      `SELECT assignment_id AS "assignmentId",started_at AS "startedAt" FROM learning_attempt WHERE student_id=$1`, [userId],
    );
    const started = new Map(attempts.rows.map((row) => [row.assignmentId, row]));
    const submitted = new Set(submissions.rows.map((row) => row.assignmentId));
    return {
      serverNow: await serverNow(tx),
      announcements: announcements.rows,
      assignments: assignments.rows.map((item) => studentAssessment(item, started.get(item.id), submitted.has(item.id))),
      submissions: submissions.rows.map((row) => shapeSubmission(row, "student")),
    };
  });
}

/** Applies the teacher's overrides to the automatic detail and strips everything a student must not see. */
function shapeSubmission(row: Submission, audience: "student" | "teacher"): Submission {
  const { questions: _questions, ...rest } = row;
  const out: Submission = { ...rest };
  if (row.autoDetail) {
    const merged = applyOverrides(row.autoDetail, row.overrides);
    out.autoDetail = merged.detail;
    if (row.autoMarks !== null) out.autoMarks = merged.earned;
    if (audience === "teacher") out.rawAutoDetail = row.autoDetail;
  }
  if (audience === "student") delete out.overrides;
  else out.overrides = row.overrides ?? {};
  return out;
}

export async function getTeacherLearning() {
  const [announcements, assignments] = await Promise.all([
    db.query<Announcement>(`SELECT ${announcementColumns} FROM learning_announcement ORDER BY created_at DESC,id`),
    db.query<TeacherAssessment>(`SELECT ${teacherColumns} FROM learning_assignment ORDER BY created_at DESC,id`),
  ]);
  return { announcements: announcements.rows, assignments: assignments.rows };
}

async function requireCourse(conn: Connection, year: number | null) {
  if (year === null) return;
  const result = await conn.query("SELECT 1 FROM course WHERE year=$1", [year]);
  if (!result.rowCount) throw new DomainError(422, "learning_year_unavailable");
}

export async function createAnnouncement(actorId: string, content: z.infer<typeof announcementInput>) {
  await requireCourse(db, content.year);
  const { rows } = await db.query<Announcement>(
    `INSERT INTO learning_announcement (id,year,title,body,pinned,creator_id,published_by,published_at)
     VALUES ($1,$2,$3,$4,$5,$6::uuid,CASE WHEN $7 THEN $6::uuid END,CASE WHEN $7 THEN clock_timestamp() END)
     RETURNING ${announcementColumns}`,
    [randomUUID(), content.year, content.title, content.body, content.pinned, actorId, content.publish],
  );
  return rows[0];
}

export async function publishAnnouncement(actorId: string, id: string) {
  const { rows } = await db.query<Announcement>(
    `UPDATE learning_announcement SET published_at=coalesce(published_at,clock_timestamp()),
       published_by=CASE WHEN published_at IS NULL THEN $2 ELSE published_by END
     WHERE id=$1 RETURNING ${announcementColumns}`, [id, actorId],
  );
  if (!rows.length) throw new DomainError(404, "announcement_not_found");
  return rows[0];
}

async function requireFutureDeadline(conn: Connection, dueAt: Date | null) {
  const { rows } = await conn.query<{ valid: boolean }>(
    "SELECT ($1::timestamptz IS NULL OR $1::timestamptz > clock_timestamp()) AS valid", [dueAt],
  );
  if (!rows[0].valid) throw new DomainError(422, "learning_due_in_past");
}

async function audit(tx: PoolClient, actorId: string, studentId: string | null, action: string, detail: Record<string, unknown>) {
  await tx.query(
    "INSERT INTO admin_audit(id,actor_id,student_id,action,detail) VALUES ($1,$2,$3,$4,$5::jsonb)",
    [randomUUID(), actorId, studentId, action, JSON.stringify(detail)],
  );
}

async function readTeacherAssignment(conn: Connection, id: string) {
  const { rows } = await conn.query<TeacherAssessment>(`SELECT ${teacherColumns} FROM learning_assignment WHERE id=$1`, [id]);
  return rows[0];
}

/**
 * Create an assessment. With an Idempotency-Key the same key from the same teacher returns the first result
 * instead of a duplicate (double click, retry after a slow network).
 */
export async function createAssignment(actorId: string, content: z.infer<typeof assignmentInput>, idempotencyKey?: string) {
  return transaction(async (tx) => {
    if (idempotencyKey) {
      const previous = await tx.query<TeacherAssessment>(
        `SELECT ${teacherColumns} FROM learning_assignment WHERE creator_id=$1 AND idempotency_key=$2`, [actorId, idempotencyKey],
      );
      if (previous.rowCount) return { assignment: previous.rows[0], replayed: true };
    }
    await requireCourse(tx, content.year);
    const dueAt = content.dueAt ? new Date(content.dueAt) : null;
    await requireFutureDeadline(tx, dueAt);
    const id = randomUUID();
    const { rowCount } = await tx.query(
      `INSERT INTO learning_assignment (id,year,kind,title,instructions,questions,due_at,duration_minutes,creator_id,published_by,published_at,idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::uuid,CASE WHEN $10 THEN $9::uuid END,CASE WHEN $10 THEN clock_timestamp() END,$11)
       ON CONFLICT (creator_id,idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
      [id, content.year, content.kind, content.title, content.instructions, JSON.stringify(content.questions),
        dueAt, content.durationMinutes ?? null, actorId, content.publish, idempotencyKey ?? null],
    );
    if (!rowCount) {
      const winner = await tx.query<TeacherAssessment>(
        `SELECT ${teacherColumns} FROM learning_assignment WHERE creator_id=$1 AND idempotency_key=$2`, [actorId, idempotencyKey],
      );
      return { assignment: winner.rows[0], replayed: true };
    }
    if (content.publish) await audit(tx, actorId, null, "learning_publish", { assignmentId: id, via: "create" });
    return { assignment: await readTeacherAssignment(tx, id), replayed: false };
  });
}

async function readAssignment(conn: Connection, id: string, lock: false | "update" | "share" = false, withDeleted = false) {
  const { rows } = await conn.query<Assessment>(
    `SELECT ${assignmentColumns} FROM learning_assignment WHERE id=$1${withDeleted ? "" : " AND deleted_at IS NULL"}${
      lock === "update" ? " FOR UPDATE" : lock === "share" ? " FOR SHARE" : ""}`, [id],
  );
  if (!rows.length) throw new DomainError(404, "assignment_not_found");
  return rows[0];
}

/** Edit an assessment. Refused once any student has submitted, so graded work never changes under a student. */
export async function updateAssignment(actorId: string, id: string, content: z.infer<typeof assignmentInput>) {
  return transaction(async (tx) => {
    const current = await readAssignment(tx, id, "update");
    const submitted = await tx.query("SELECT 1 FROM learning_submission WHERE assignment_id=$1 LIMIT 1", [id]);
    if (submitted.rowCount) throw new DomainError(409, "assignment_has_submissions");
    await requireCourse(tx, content.year);
    const dueAt = content.dueAt ? new Date(content.dueAt) : null;
    if (dueAt?.getTime() !== current.dueAt?.getTime()) await requireFutureDeadline(tx, dueAt);
    await tx.query(
      `UPDATE learning_assignment SET year=$2,kind=$3,title=$4,instructions=$5,questions=$6,due_at=$7,duration_minutes=$8,
         published_by=CASE WHEN $9 AND published_at IS NULL THEN $10::uuid ELSE published_by END,
         published_at=CASE WHEN $9 AND published_at IS NULL THEN clock_timestamp() ELSE published_at END
       WHERE id=$1`,
      [id, content.year, content.kind, content.title, content.instructions, JSON.stringify(content.questions),
        dueAt, content.durationMinutes ?? null, content.publish, actorId],
    );
    if (content.publish && !current.publishedAt) await audit(tx, actorId, null, "learning_publish", { assignmentId: id, via: "update" });
    return readTeacherAssignment(tx, id);
  });
}

export async function publishAssignment(actorId: string, id: string) {
  return transaction(async (tx) => {
    const item = await readAssignment(tx, id, "update");
    if (item.publishedAt) return readTeacherAssignment(tx, id);
    await requireFutureDeadline(tx, item.dueAt);
    await tx.query("UPDATE learning_assignment SET published_at=clock_timestamp(),published_by=$2 WHERE id=$1", [id, actorId]);
    await audit(tx, actorId, null, "learning_publish", { assignmentId: id, via: "publish" });
    return readTeacherAssignment(tx, id);
  });
}

/** Take a published assessment back to draft. Only possible while no student has started or submitted it. */
export async function unpublishAssignment(actorId: string, id: string) {
  return transaction(async (tx) => {
    const item = await readAssignment(tx, id, "update");
    if (!item.publishedAt) return readTeacherAssignment(tx, id);
    const activity = await tx.query(
      "SELECT 1 FROM learning_attempt WHERE assignment_id=$1 UNION ALL SELECT 1 FROM learning_submission WHERE assignment_id=$1 LIMIT 1", [id],
    );
    if (activity.rowCount) throw new DomainError(409, "assignment_has_activity");
    await tx.query("UPDATE learning_assignment SET published_at=NULL,published_by=NULL WHERE id=$1", [id]);
    await audit(tx, actorId, null, "learning_unpublish", { assignmentId: id });
    return readTeacherAssignment(tx, id);
  });
}

/** Soft delete: students stop seeing it at once; submissions are kept until the purge job removes it. */
export async function deleteAssignment(actorId: string, id: string) {
  return transaction(async (tx) => {
    const item = await readAssignment(tx, id, "update", true);
    const { rows } = await tx.query<{ deleted: boolean }>("SELECT deleted_at IS NOT NULL AS deleted FROM learning_assignment WHERE id=$1", [id]);
    if (!rows[0].deleted) {
      await tx.query("UPDATE learning_assignment SET deleted_at=clock_timestamp(),deleted_by=$2 WHERE id=$1", [id, actorId]);
      await audit(tx, actorId, null, "learning_delete", { assignmentId: id, title: item.title.en, published: !!item.publishedAt });
    }
    return readTeacherAssignment(tx, id);
  });
}

export async function restoreAssignment(actorId: string, id: string) {
  return transaction(async (tx) => {
    await readAssignment(tx, id, "update", true);
    const { rowCount } = await tx.query(
      `UPDATE learning_assignment SET deleted_at=NULL,deleted_by=NULL
       WHERE id=$1 AND deleted_at IS NOT NULL AND deleted_at > clock_timestamp() - interval '${PURGE_DAYS} days'`, [id],
    );
    if (rowCount) await audit(tx, actorId, null, "learning_restore", { assignmentId: id });
    const restored = await readTeacherAssignment(tx, id);
    if (restored.deletedAt) throw new DomainError(409, "assignment_purge_due");
    return restored;
  });
}

/** Hard-deletes assessments that sat in the Deleted list for 30 days, with their attempts, submissions and grades. */
export async function purgeDeletedAssignments() {
  return transaction(async (tx) => {
    const due = await tx.query<{ id: string; title: Translated; submissions: number; deletedBy: string | null }>(
      `SELECT id,title,deleted_by AS "deletedBy",(SELECT count(*)::int FROM learning_submission WHERE assignment_id=a.id) AS submissions
       FROM learning_assignment a WHERE deleted_at IS NOT NULL AND deleted_at <= clock_timestamp() - interval '${PURGE_DAYS} days'
       ORDER BY deleted_at LIMIT 50 FOR UPDATE`,
    );
    for (const item of due.rows) {
      await tx.query("DELETE FROM learning_grade WHERE submission_id IN (SELECT id FROM learning_submission WHERE assignment_id=$1)", [item.id]);
      await tx.query("DELETE FROM learning_submission WHERE assignment_id=$1", [item.id]);
      await tx.query("DELETE FROM learning_attempt WHERE assignment_id=$1", [item.id]);
      await tx.query("DELETE FROM learning_assignment WHERE id=$1", [item.id]);
      if (item.deletedBy) await audit(tx, item.deletedBy, null, "learning_purge", { assignmentId: item.id, title: item.title.en, submissions: item.submissions });
    }
    return due.rowCount ?? 0;
  });
}

/** Runs the 30-day purge in the API process, like the other sweeps. */
export function startLearningSweeps() {
  const run = () => { purgeDeletedAssignments().catch(() => console.error("learning_purge_failed")); };
  setTimeout(run, 15_000).unref();
  const timer = setInterval(run, 60 * 60_000);
  timer.unref();
  return timer;
}

async function readAttempt(tx: PoolClient, assignmentId: string, userId: string) {
  const { rows } = await tx.query<Attempt>(
    `SELECT assignment_id AS "assignmentId",started_at AS "startedAt" FROM learning_attempt
     WHERE assignment_id=$1 AND student_id=$2`, [assignmentId, userId],
  );
  return rows[0];
}

/**
 * Press "Start": records the attempt start time once (idempotent, so a refresh resumes the same countdown)
 * and releases the question paper of a timed assessment.
 */
export async function startAssignment(userId: string, id: string) {
  return transaction(async (tx) => {
    const year = await studentYear(tx, userId);
    const assignment = await readAssignment(tx, id);
    if (assignment.year !== year || !assignment.publishedAt) throw new DomainError(404, "assignment_not_found");
    const done = await tx.query("SELECT 1 FROM learning_submission WHERE assignment_id=$1 AND student_id=$2", [id, userId]);
    if (done.rowCount) throw new DomainError(409, "submission_already_received");
    const late = await tx.query<{ late: boolean }>(
      "SELECT ($1::timestamptz IS NOT NULL AND $1::timestamptz <= clock_timestamp()) AS late", [assignment.dueAt],
    );
    if (late.rows[0].late) throw new DomainError(409, "submission_deadline_passed");
    await tx.query(
      "INSERT INTO learning_attempt(assignment_id,student_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [id, userId],
    );
    const attempt = await readAttempt(tx, id, userId);
    return { serverNow: await serverNow(tx), assignment: studentAssessment(assignment, attempt, false) };
  });
}

export async function submitAssignment(userId: string, id: string, input: z.infer<typeof submissionInput>) {
  const { answers } = input;
  return transaction(async (tx) => {
    const year = await studentYear(tx, userId);
    const assignment = await readAssignment(tx, id, "share");
    if (assignment.year !== year || !assignment.publishedAt) throw new DomainError(404, "assignment_not_found");
    const current = await tx.query<Submission>(
      `${submissionsSelect} WHERE s.assignment_id=$1 AND s.student_id=$2`, [id, userId],
    );
    if (!current.rowCount) {
      // Cut-off: due date for untimed work; for timed work the earlier of start+duration and the due date, plus a short grace.
      let cutoff = assignment.dueAt;
      if (assignment.durationMinutes) {
        const attempt = await readAttempt(tx, id, userId);
        if (!attempt) throw new DomainError(409, "attempt_not_started");
        const end = attemptDeadline(assignment, attempt.startedAt);
        cutoff = end ? new Date(end.getTime() + GRACE_MS) : null;
        if (cutoff && cutoff.getTime() <= (await serverNow(tx)).getTime()) throw new DomainError(409, "attempt_time_expired");
      }
      const deadline = await tx.query<{ late: boolean }>(
        "SELECT ($1::timestamptz IS NOT NULL AND $1::timestamptz <= clock_timestamp()) AS late", [cutoff],
      );
      if (deadline.rows[0].late) throw new DomainError(409, "submission_deadline_passed");
      if (answers.length !== assignment.questions.length) throw new DomainError(422, "learning_answers_incomplete");
      const scored = scoreAnswers(assignment.questions, answers);
      const autoScore = scored.autoMax ? Math.round(scored.earned / scored.autoMax * 100) : null;
      const score = scored.manualMax === 0 ? autoScore : null;
      const paste = assignment.questions.map((_, index) => input.pasteAttempts[index] ?? 0);
      await tx.query(
        `INSERT INTO learning_submission(id,assignment_id,student_id,answers,auto_score,base_score,auto_marks,auto_max,total_marks,auto_detail,paste_attempts)
         SELECT $1,$2,$3,$4,$5,$6,$8,$9,$10,$11,$12 WHERE $7::timestamptz IS NULL OR $7::timestamptz > clock_timestamp()
         ON CONFLICT (assignment_id,student_id) DO NOTHING`,
        [randomUUID(), id, userId, JSON.stringify(answers), autoScore, score, cutoff, scored.earned, scored.autoMax,
          scored.autoMax + scored.manualMax, JSON.stringify(scored.detail), JSON.stringify(paste)],
      );
    }
    const submission = current.rows[0] ?? (await tx.query<Submission>(
      `${submissionsSelect} WHERE s.assignment_id=$1 AND s.student_id=$2`, [id, userId],
    )).rows[0];
    if (!submission) throw new DomainError(409, "submission_deadline_passed");
    if (canonical(submission.answers) !== canonical(answers)) throw new DomainError(409, "submission_already_received");
    return shapeSubmission(submission, "student");
  });
}

/** Teacher view of submissions: raw auto detail, overrides, and the "Changed by teacher" log (old -> new, who, when). */
async function teacherSubmissions(conn: Connection, where: string, params: unknown[]) {
  const { rows } = await conn.query<Submission>(`${submissionsSelect} ${where}`, params);
  const logs = rows.length ? await conn.query<{ submissionId: string; overrides: Overrides | null; at: Date; by: string | null }>(
    `SELECT g.submission_id AS "submissionId",g.overrides,g.graded_at AS at,u.name AS by
     FROM learning_grade g LEFT JOIN "user" u ON u.id=g.graded_by
     WHERE g.submission_id = ANY($1::uuid[]) ORDER BY g.id`, [rows.map((row) => row.id)],
  ) : { rows: [] };
  const grouped = new Map<string, typeof logs.rows>();
  for (const entry of logs.rows) grouped.set(entry.submissionId, [...(grouped.get(entry.submissionId) ?? []), entry]);
  return rows.map((row) => {
    const shaped = shapeSubmission(row, "teacher");
    const log: OverrideChange[] = [];
    let previous: Overrides = {};
    const rawAt = (key: string) => {
      const [i, j] = key.split(".").map(Number);
      const slot = row.autoDetail?.[i];
      const value = j === undefined ? slot : Array.isArray(slot) ? slot[j] : null;
      return typeof value === "number" ? value : null;
    };
    for (const entry of grouped.get(row.id) ?? []) {
      const next = entry.overrides ?? {};
      for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
        if (previous[key] === next[key]) continue;
        log.push({ key, from: previous[key] ?? rawAt(key), to: next[key] ?? rawAt(key), by: entry.by, at: entry.at });
      }
      previous = next;
    }
    shaped.overrideLog = log;
    return shaped;
  });
}

export async function getAssignmentSubmissions(id: string) {
  await readAssignment(db, id);
  return teacherSubmissions(db, "WHERE s.assignment_id=$1 ORDER BY s.submitted_at DESC,s.id", [id]);
}

type GradeBasis = {
  autoMarks: number | null; totalMarks: number | null; autoDetail: Submission["autoDetail"]; questions: Question[];
  latest?: { score: number | null; feedback: string; marks: Record<string, number> | null; overrides: Overrides | null };
};
const scoreOf = (earned: number, total: number) => (total > 0 ? Math.min(100, Math.round(earned / total * 100)) : 0);
const sumValues = (value: Record<string, number> | null | undefined) => Object.values(value ?? {}).reduce((sum, item) => sum + item, 0);

async function readGradeBasis(tx: PoolClient, id: string): Promise<GradeBasis & { studentId: string }> {
  const current = await tx.query<GradeBasis & { studentId: string }>(
    `SELECT s.auto_marks AS "autoMarks",s.total_marks AS "totalMarks",s.auto_detail AS "autoDetail",s.student_id AS "studentId",a.questions
     FROM learning_submission s JOIN learning_assignment a ON a.id=s.assignment_id WHERE s.id=$1 FOR UPDATE OF s`, [id],
  );
  if (!current.rowCount) throw new DomainError(404, "submission_not_found");
  const latest = await tx.query<NonNullable<GradeBasis["latest"]>>(
    "SELECT score,feedback,marks,overrides FROM learning_grade WHERE submission_id=$1 ORDER BY id DESC LIMIT 1", [id],
  );
  return { ...current.rows[0], latest: latest.rows[0] };
}

export async function gradeSubmission(actorId: string, id: string, content: z.infer<typeof gradeInput>) {
  return transaction(async (tx) => {
    const row = await readGradeBasis(tx, id);
    const before = row.latest;
    const overrides = before?.overrides ?? null;
    let score = content.score ?? 0;
    let marks: Record<string, number> | null = null;
    let earned: number | null = null;
    if (content.marks) {
      if (row.autoMarks === null || row.totalMarks === null) throw new DomainError(422, "learning_marks_unavailable");
      const slots = manualSlots(row.questions);
      for (const [key, value] of Object.entries(content.marks)) {
        const max = slots.get(key);
        if (max === undefined || value > max) throw new DomainError(422, "learning_marks_invalid");
      }
      marks = content.marks;
      const auto = row.autoDetail ? applyOverrides(row.autoDetail, overrides).earned : row.autoMarks;
      earned = auto + sumValues(marks);
      score = scoreOf(earned, row.totalMarks);
    }
    if (before?.score !== score || before?.feedback !== content.feedback || canonical(before?.marks ?? null) !== canonical(marks)) {
      await tx.query(
        "INSERT INTO learning_grade(submission_id,graded_by,score,feedback,marks,earned_marks,overrides) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [id, actorId, score, content.feedback, marks ? JSON.stringify(marks) : null, earned, overrides ? JSON.stringify(overrides) : null],
      );
    }
    return (await teacherSubmissions(tx, "WHERE s.id=$1", [id]))[0];
  });
}

/** Set (or clear, with null) the teacher's mark for one auto-marked part of one student's submission. */
export async function overrideSubmission(actorId: string, id: string, content: z.infer<typeof overrideInput>) {
  return transaction(async (tx) => {
    const row = await readGradeBasis(tx, id);
    if (!row.autoDetail || row.autoMarks === null || row.totalMarks === null) throw new DomainError(422, "learning_marks_unavailable");
    const max = autoSlots(row.questions).get(content.key);
    if (max === undefined) throw new DomainError(422, "learning_marks_invalid");
    if (content.marks !== null && content.marks > max) throw new DomainError(422, "learning_marks_invalid");
    const before = row.latest;
    const overrides: Overrides = { ...(before?.overrides ?? {}) };
    if (content.marks === null) delete overrides[content.key];
    else overrides[content.key] = content.marks;
    if (canonical(overrides) !== canonical(before?.overrides ?? {})) {
      const manualMax = manualSlots(row.questions).size;
      // Work that still waits for the teacher stays "awaiting marking"; the override is kept without a score.
      const graded = manualMax === 0 ? true : before?.score !== null && before?.score !== undefined;
      if (graded && before?.score != null && before.marks === null && manualMax > 0) throw new DomainError(422, "learning_marks_unavailable");
      const earned = graded ? applyOverrides(row.autoDetail, overrides).earned + sumValues(before?.marks) : null;
      await tx.query(
        "INSERT INTO learning_grade(submission_id,graded_by,score,feedback,marks,earned_marks,overrides) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [id, actorId, earned === null ? null : scoreOf(earned, row.totalMarks), before?.feedback ?? "",
          before?.marks ? JSON.stringify(before.marks) : null, earned, JSON.stringify(overrides)],
      );
      await audit(tx, actorId, row.studentId, "learning_override", { submissionId: id, key: content.key, marks: content.marks });
    }
    return (await teacherSubmissions(tx, "WHERE s.id=$1", [id]))[0];
  });
}

/** Re-scores every submission of an assessment against `questions`, keeping overrides and teacher marks. Returns how many changed. */
async function rescoreAll(tx: PoolClient, actorId: string, assignmentId: string, questions: Question[]) {
  const { rows } = await tx.query<{
    id: string; answers: Answer[]; autoDetail: Submission["autoDetail"]; hasGrade: boolean; score: number | null;
    feedback: string | null; marks: Record<string, number> | null; overrides: Overrides | null;
  }>(
    `SELECT s.id,s.answers,s.auto_detail AS "autoDetail",g.id IS NOT NULL AS "hasGrade",g.score,g.feedback,g.marks,g.overrides
     FROM learning_submission s
     LEFT JOIN LATERAL (SELECT id,score,feedback,marks,overrides FROM learning_grade WHERE submission_id=s.id ORDER BY id DESC LIMIT 1) g ON true
     WHERE s.assignment_id=$1 FOR UPDATE OF s`, [assignmentId],
  );
  let changed = 0;
  for (const row of rows) {
    let scored;
    try { scored = scoreAnswers(questions, row.answers); } catch { continue; }
    if (canonical(scored.detail) === canonical(row.autoDetail)) continue;
    changed += 1;
    const total = scored.autoMax + scored.manualMax;
    const autoScore = scored.autoMax ? Math.round(scored.earned / scored.autoMax * 100) : null;
    await tx.query(
      `UPDATE learning_submission SET auto_marks=$2,auto_max=$3,total_marks=$4,auto_detail=$5,auto_score=$6,
         base_score=CASE WHEN $7::boolean THEN base_score WHEN $8::float8 = 0 THEN $6 ELSE base_score END WHERE id=$1`,
      [row.id, scored.earned, scored.autoMax, total, JSON.stringify(scored.detail), autoScore, row.hasGrade, scored.manualMax],
    );
    if (row.hasGrade && row.score !== null && (row.marks !== null || scored.manualMax === 0)) {
      const earned = applyOverrides(scored.detail, row.overrides).earned + sumValues(row.marks);
      await tx.query(
        "INSERT INTO learning_grade(submission_id,graded_by,score,feedback,marks,earned_marks,overrides) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [row.id, actorId, scoreOf(earned, total), row.feedback ?? "", row.marks ? JSON.stringify(row.marks) : null, earned,
          row.overrides ? JSON.stringify(row.overrides) : null],
      );
    }
  }
  return changed;
}

/**
 * "Accept this answer for everyone": adds one student's wording to the accepted answers of a complete, rewrite or
 * punctuation question and re-marks every submission of the assessment in the same transaction.
 */
export async function acceptAnswerForAll(actorId: string, assignmentId: string, content: z.infer<typeof acceptInput>) {
  return transaction(async (tx) => {
    const assignment = await readAssignment(tx, assignmentId, "update");
    const item = assignment.questions[content.index];
    if (!item || (item.kind !== "complete" && item.kind !== "rewrite" && item.kind !== "punctuation")) {
      throw new DomainError(422, "learning_accept_unsupported");
    }
    const source = await tx.query<{ answers: Answer[]; studentId: string }>(
      "SELECT answers,student_id AS \"studentId\" FROM learning_submission WHERE id=$1 AND assignment_id=$2", [content.submissionId, assignmentId],
    );
    if (!source.rowCount) throw new DomainError(404, "submission_not_found");
    const given = source.rows[0].answers[content.index];
    const wording = typeof given === "string" ? collapse(given) : "";
    if (!wording) throw new DomainError(422, "learning_accept_empty");
    const limit = item.kind === "complete" ? 120 : item.kind === "rewrite" ? 600 : 800;
    if (wording.length > limit) throw new DomainError(422, "learning_accept_too_long");
    if (item.kind === "rewrite" && !containsWord(wording, item.word)) throw new DomainError(422, "learning_accept_missing_word");
    const list = item.kind === "punctuation" ? [item.correct, ...(item.accepted ?? [])] : item.accepted;
    const same = (entry: string) => (item.kind === "rewrite" ? foldRewrite(entry) === foldRewrite(wording)
      : item.kind === "complete" ? collapse(entry).toLowerCase() === wording.toLowerCase() : collapse(entry) === wording);
    if (list.some(same)) throw new DomainError(409, "learning_accept_already");
    if (item.kind === "punctuation" ? (item.accepted?.length ?? 0) >= 10 : list.length >= 10) throw new DomainError(409, "learning_accept_full");
    const questions = assignment.questions.map((entry, index) => {
      if (index !== content.index) return entry;
      if (item.kind === "punctuation") return { ...item, accepted: [...(item.accepted ?? []), wording] };
      return { ...item, accepted: [...item.accepted, wording] };
    });
    await tx.query("UPDATE learning_assignment SET questions=$2 WHERE id=$1", [assignmentId, JSON.stringify(questions)]);
    const changed = await rescoreAll(tx, actorId, assignmentId, questions);
    await audit(tx, actorId, source.rows[0].studentId, "learning_accept_answer", { assignmentId, index: content.index, wording, changed });
    return { changed, assignment: await readTeacherAssignment(tx, assignmentId), submissions: await teacherSubmissions(tx, "WHERE s.assignment_id=$1 ORDER BY s.submitted_at DESC,s.id", [assignmentId]) };
  });
}

export type AssessmentHistoryRow = {
  assignmentId: string; title: { en: string; ar: string }; kind: "assignment" | "quiz" | "exam"; year: number;
  publishedAt: string | null; dueAt: string | null; durationMinutes: number | null;
  startedAt: string | null; submittedAt: string | null;
  earnedMarks: number | null; totalMarks: number | null; score: number | null;   // after teacher marks and overrides
  status: "graded" | "awaiting_marking" | "submitted" | "in_progress" | "missed" | "open" | "upcoming";
  pasteAttempts: number;                                                            // sum over questions
  submissionId: string | null;
};

/** Every published, not-deleted assessment of the student's current year, newest first, with the student's outcome. */
export async function studentAssessmentHistory(studentUserId: string): Promise<AssessmentHistoryRow[]> {
  const profile = await db.query<{ year: number }>(
    "SELECT c.year FROM school_profile p JOIN course c ON c.id=p.course_id WHERE p.user_id=$1 AND p.role='student'", [studentUserId],
  );
  if (!profile.rowCount) return [];
  const year = profile.rows[0].year;
  const [assignments, submissions, attempts, clock] = await Promise.all([
    db.query<Assessment>(
      `SELECT ${assignmentColumns} FROM learning_assignment WHERE published_at IS NOT NULL AND deleted_at IS NULL AND year=$1
       ORDER BY published_at DESC,id`, [year],
    ),
    db.query<Submission>(`${submissionsSelect} WHERE s.student_id=$1 AND a.year=$2 AND a.deleted_at IS NULL`, [studentUserId, year]),
    db.query<Attempt>(
      `SELECT assignment_id AS "assignmentId",started_at AS "startedAt" FROM learning_attempt WHERE student_id=$1`, [studentUserId],
    ),
    serverNow(db),
  ]);
  const bySubmission = new Map(submissions.rows.map((row) => [row.assignmentId, row]));
  const byAttempt = new Map(attempts.rows.map((row) => [row.assignmentId, row]));
  const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);
  return assignments.rows.map((item): AssessmentHistoryRow => {
    const submission = bySubmission.get(item.id);
    const attempt = byAttempt.get(item.id);
    const total = item.questions.reduce((sum, entry) => sum + questionMarks(entry), 0);
    const base = {
      assignmentId: item.id, title: item.title, kind: item.kind, year: item.year, publishedAt: iso(item.publishedAt),
      dueAt: iso(item.dueAt), durationMinutes: item.durationMinutes, startedAt: iso(attempt?.startedAt),
    };
    if (submission) {
      const graded = submission.score !== null;
      return {
        ...base, submittedAt: iso(submission.submittedAt), earnedMarks: graded ? submission.earnedMarks : null,
        totalMarks: submission.totalMarks ?? total, score: submission.score,
        status: graded ? "graded" : submission.totalMarks === null ? "submitted" : "awaiting_marking",
        pasteAttempts: (submission.pasteAttempts ?? []).reduce((sum, count) => sum + count, 0), submissionId: submission.id,
      };
    }
    const deadline = attempt ? attemptDeadline(item, attempt.startedAt) : item.dueAt;
    const over = !!deadline && deadline.getTime() <= clock.getTime();
    return {
      ...base, submittedAt: null, earnedMarks: null, totalMarks: total, score: null,
      status: over ? "missed" : attempt ? "in_progress" : "open", pasteAttempts: 0, submissionId: null,
    };
  });
}


type Ticket = {
  id: string; subject: string; status: TicketStatus; studentId: string; studentName: string;
  studentPublicId: string; createdAt: Date; updatedAt: Date;
};
type TicketMessage = { id: string; sender: "student" | "teacher"; body: string; createdAt: Date };
type TicketActor = { id: string; role: "student" | "teacher" };

const ticketSelect = `
  SELECT t.id,t.subject,t.status,t.student_id AS "studentId",u.name AS "studentName",
    p.public_id AS "studentPublicId",t.created_at AS "createdAt",t.updated_at AS "updatedAt"
  FROM learning_ticket t JOIN school_profile p ON p.user_id=t.student_id JOIN "user" u ON u.id=t.student_id`;

export async function listTickets(actor: TicketActor) {
  const { rows } = await db.query<Ticket>(
    `${ticketSelect} WHERE ($1::uuid IS NULL OR t.student_id=$1)
     ORDER BY (t.status='open') DESC,t.updated_at DESC,t.id`, [actor.role === "student" ? actor.id : null],
  );
  return rows;
}

async function ticketData(tx: PoolClient, actor: TicketActor, ticketId: string, lock = false) {
  const { rows } = await tx.query<Ticket>(
    `${ticketSelect} WHERE t.id=$1 AND ($2::uuid IS NULL OR t.student_id=$2)${lock ? " FOR UPDATE OF t" : ""}`,
    [ticketId, actor.role === "student" ? actor.id : null],
  );
  if (!rows.length) throw new DomainError(404, "ticket_not_found");
  return rows[0];
}

async function ticketDetail(tx: PoolClient, ticket: Ticket) {
  const { rows } = await tx.query<TicketMessage>(
    `SELECT id,sender,body,created_at AS "createdAt" FROM learning_ticket_message WHERE ticket_id=$1 ORDER BY created_at,id`,
    [ticket.id],
  );
  return { ...ticket, messages: rows };
}

async function insertTicketMessage(tx: PoolClient, actor: TicketActor, ticketId: string, body: string) {
  await tx.query(
    "INSERT INTO learning_ticket_message(id,ticket_id,author_id,sender,body) VALUES ($1,$2,$3,$4,$5)",
    [randomUUID(), ticketId, actor.id, actor.role, body],
  );
  await tx.query("UPDATE learning_ticket SET updated_at=clock_timestamp() WHERE id=$1", [ticketId]);
}

export async function createTicket(userId: string, content: z.infer<typeof newTicketInput>) {
  return transaction(async (tx) => {
    const id = randomUUID();
    const actor = { id: userId, role: "student" } as const;
    await tx.query("INSERT INTO learning_ticket(id,student_id,subject) VALUES ($1,$2,$3)", [id, userId, content.subject]);
    await insertTicketMessage(tx, actor, id, content.body);
    return ticketDetail(tx, await ticketData(tx, actor, id));
  });
}

export async function getTicket(actor: TicketActor, id: string) {
  return transaction(async (tx) => ticketDetail(tx, await ticketData(tx, actor, id)));
}

export async function replyTicket(actor: TicketActor, id: string, body: string) {
  return transaction(async (tx) => {
    const ticket = await ticketData(tx, actor, id, true);
    if (ticket.status !== "open") throw new DomainError(409, "ticket_closed");
    await insertTicketMessage(tx, actor, id, body);
    return ticketDetail(tx, await ticketData(tx, actor, id));
  });
}

export async function changeTicketStatus(actorId: string, id: string, status: TicketStatus) {
  return transaction(async (tx) => {
    const actor = { id: actorId, role: "teacher" } as const;
    const ticket = await ticketData(tx, actor, id, true);
    if (ticket.status === status) return ticketDetail(tx, ticket);
    await tx.query(
      "UPDATE learning_ticket SET status=$1,status_changed_by=$2,updated_at=clock_timestamp() WHERE id=$3",
      [status, actorId, id],
    );
    return ticketDetail(tx, await ticketData(tx, actor, id));
  });
}
