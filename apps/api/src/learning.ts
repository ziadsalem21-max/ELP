import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { config } from "./config.js";
import { db, transaction } from "./database.js";
import { DomainError } from "./school.js";
import {
  answerValue, canonical, manualSlots, marksInput, question, questionMarks, scoreAnswers, studentQuestion, translated,
  type Answer, type Question,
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
};
type Attempt = { assignmentId: string; startedAt: Date };

const announcementColumns = `id,year,title,body,pinned,created_at AS "createdAt",published_at AS "publishedAt"`;
const assignmentColumns = `id,year,kind,title,instructions,questions,due_at AS "dueAt",duration_minutes AS "durationMinutes",created_at AS "createdAt",published_at AS "publishedAt"`;
const submissionsSelect = `
  SELECT s.id,s.assignment_id AS "assignmentId",s.student_id AS "studentId",u.name AS "studentName",
    p.public_id AS "studentPublicId",s.answers,s.submitted_at AS "submittedAt",
    s.auto_score AS "autoScore",coalesce(g.score,s.base_score) AS score,g.feedback,
    coalesce(g.graded_at,CASE WHEN s.base_score IS NOT NULL THEN s.submitted_at END) AS "gradedAt",
    s.auto_marks AS "autoMarks",s.auto_max AS "autoMax",s.total_marks AS "totalMarks",
    s.auto_detail AS "autoDetail",s.paste_attempts AS "pasteAttempts",g.marks AS "manualMarks",
    coalesce(g.earned_marks,CASE WHEN s.base_score IS NOT NULL THEN s.auto_marks END) AS "earnedMarks",
    att.started_at AS "startedAt"
  FROM learning_submission s JOIN learning_assignment a ON a.id=s.assignment_id
  JOIN school_profile p ON p.user_id=s.student_id JOIN "user" u ON u.id=s.student_id
  LEFT JOIN learning_attempt att ON att.assignment_id=s.assignment_id AND att.student_id=s.student_id
  LEFT JOIN LATERAL (SELECT score,feedback,graded_at,marks,earned_marks FROM learning_grade WHERE submission_id=s.id ORDER BY id DESC LIMIT 1) g ON true`;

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
       WHERE published_at IS NOT NULL AND year=$1 ORDER BY due_at NULLS LAST,published_at DESC,id`, [year],
    );
    const submissions = await tx.query<Submission>(
      `${submissionsSelect} WHERE s.student_id=$1 AND a.year=$2 ORDER BY s.submitted_at DESC,s.id`, [userId, year],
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
      submissions: submissions.rows,
    };
  });
}

export async function getTeacherLearning() {
  const [announcements, assignments] = await Promise.all([
    db.query<Announcement>(`SELECT ${announcementColumns} FROM learning_announcement ORDER BY created_at DESC,id`),
    db.query<Assessment>(`SELECT ${assignmentColumns} FROM learning_assignment ORDER BY created_at DESC,id`),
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

export async function createAssignment(actorId: string, content: z.infer<typeof assignmentInput>) {
  return transaction(async (tx) => {
    await requireCourse(tx, content.year);
    const dueAt = content.dueAt ? new Date(content.dueAt) : null;
    await requireFutureDeadline(tx, dueAt);
    const { rows } = await tx.query<Assessment>(
      `INSERT INTO learning_assignment (id,year,kind,title,instructions,questions,due_at,duration_minutes,creator_id,published_by,published_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::uuid,CASE WHEN $10 THEN $9::uuid END,CASE WHEN $10 THEN clock_timestamp() END)
       RETURNING ${assignmentColumns}`,
      [randomUUID(), content.year, content.kind, content.title, content.instructions, JSON.stringify(content.questions),
        dueAt, content.durationMinutes ?? null, actorId, content.publish],
    );
    return rows[0];
  });
}

async function readAssignment(conn: Connection, id: string, lock = false) {
  const { rows } = await conn.query<Assessment>(
    `SELECT ${assignmentColumns} FROM learning_assignment WHERE id=$1${lock ? " FOR UPDATE" : ""}`, [id],
  );
  if (!rows.length) throw new DomainError(404, "assignment_not_found");
  return rows[0];
}

/** Edit an assessment. Refused once any student has submitted, so graded work never changes under a student. */
export async function updateAssignment(actorId: string, id: string, content: z.infer<typeof assignmentInput>) {
  return transaction(async (tx) => {
    const current = await readAssignment(tx, id, true);
    const submitted = await tx.query("SELECT 1 FROM learning_submission WHERE assignment_id=$1 LIMIT 1", [id]);
    if (submitted.rowCount) throw new DomainError(409, "assignment_has_submissions");
    await requireCourse(tx, content.year);
    const dueAt = content.dueAt ? new Date(content.dueAt) : null;
    if (dueAt?.getTime() !== current.dueAt?.getTime()) await requireFutureDeadline(tx, dueAt);
    const { rows } = await tx.query<Assessment>(
      `UPDATE learning_assignment SET year=$2,kind=$3,title=$4,instructions=$5,questions=$6,due_at=$7,duration_minutes=$8,
         published_by=CASE WHEN $9 AND published_at IS NULL THEN $10::uuid ELSE published_by END,
         published_at=CASE WHEN $9 AND published_at IS NULL THEN clock_timestamp() ELSE published_at END
       WHERE id=$1 RETURNING ${assignmentColumns}`,
      [id, content.year, content.kind, content.title, content.instructions, JSON.stringify(content.questions),
        dueAt, content.durationMinutes ?? null, content.publish, actorId],
    );
    return rows[0];
  });
}

export async function publishAssignment(actorId: string, id: string) {
  return transaction(async (tx) => {
    const item = await readAssignment(tx, id, true);
    if (item.publishedAt) return item;
    await requireFutureDeadline(tx, item.dueAt);
    const { rows } = await tx.query<Assessment>(
      `UPDATE learning_assignment SET published_at=clock_timestamp(),published_by=$2
       WHERE id=$1 RETURNING ${assignmentColumns}`, [id, actorId],
    );
    return rows[0];
  });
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
    const assignment = await readAssignment(tx, id);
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
    return submission;
  });
}

export async function getAssignmentSubmissions(id: string) {
  await readAssignment(db, id);
  const { rows } = await db.query<Submission>(
    `${submissionsSelect} WHERE s.assignment_id=$1 ORDER BY s.submitted_at DESC,s.id`, [id],
  );
  return rows;
}

export async function gradeSubmission(actorId: string, id: string, content: z.infer<typeof gradeInput>) {
  return transaction(async (tx) => {
    const current = await tx.query<{ autoMarks: number | null; totalMarks: number | null; questions: Question[] }>(
      `SELECT s.auto_marks AS "autoMarks",s.total_marks AS "totalMarks",a.questions
       FROM learning_submission s JOIN learning_assignment a ON a.id=s.assignment_id WHERE s.id=$1 FOR UPDATE OF s`, [id],
    );
    if (!current.rowCount) throw new DomainError(404, "submission_not_found");
    const latest = await tx.query<{ score: number; feedback: string; marks: Record<string, number> | null }>(
      "SELECT score,feedback,marks FROM learning_grade WHERE submission_id=$1 ORDER BY id DESC LIMIT 1", [id],
    );
    let score = content.score ?? 0;
    let marks: Record<string, number> | null = null;
    let earned: number | null = null;
    if (content.marks) {
      const row = current.rows[0];
      if (row.autoMarks === null || row.totalMarks === null) throw new DomainError(422, "learning_marks_unavailable");
      const slots = manualSlots(row.questions);
      for (const [key, value] of Object.entries(content.marks)) {
        const max = slots.get(key);
        if (max === undefined || value > max) throw new DomainError(422, "learning_marks_invalid");
      }
      marks = content.marks;
      earned = row.autoMarks + Object.values(marks).reduce((sum, value) => sum + value, 0);
      score = row.totalMarks > 0 ? Math.min(100, Math.round(earned / row.totalMarks * 100)) : 0;
    }
    const before = latest.rows[0];
    if (before?.score !== score || before?.feedback !== content.feedback || canonical(before?.marks ?? null) !== canonical(marks)) {
      await tx.query(
        "INSERT INTO learning_grade(submission_id,graded_by,score,feedback,marks,earned_marks) VALUES ($1,$2,$3,$4,$5,$6)",
        [id, actorId, score, content.feedback, marks ? JSON.stringify(marks) : null, earned],
      );
    }
    const { rows } = await tx.query<Submission>(`${submissionsSelect} WHERE s.id=$1`, [id]);
    return rows[0];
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
