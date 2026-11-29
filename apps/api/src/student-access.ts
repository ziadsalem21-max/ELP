import { randomInt, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { db, transaction } from "./database.js";
import { normalizeName } from "./name-policy.js";
import { addAccessHours, DomainError } from "./school.js";
import { invalidateStudentStamps } from "./material-stamp.js";

export const studentSearchInput = z.strictObject({
  q: z.string().trim().max(140).refine((query) => query.length !== 1).default(""),
  year: z.enum(["1", "2", "3"]).optional(),
  status: z.enum(["active", "suspended", "banned"]).optional(),
});
const accessActions = ["grant", "renew", "extend", "revoke", "suspend", "ban", "reactivate"] as const;
export const accessInput = z.strictObject({
  action: z.enum(accessActions),
  expectedVersion: z.string().regex(/^(0|[1-9]\d{0,18})$/),
  days: z.int().min(1).max(365).optional(),
  reason: z.string().trim().max(500).optional(),
}).refine(({ action, days }) => (action === "extend") === (days !== undefined));

type AccessRequest = z.infer<typeof accessInput>;
type Status = "active" | "suspended" | "banned";
type Access = "none" | "active" | "expired" | "revoked";
type AccessStudent = {
  publicId: string;
  name: string;
  email: string;
  courseId: string | null;
  courseTitleEn: string | null;
  courseTitleAr: string | null;
  status: Status;
  access: Access;
  expiresAt: Date | null;
  revokedAt: Date | null;
  version: string;
};
type Snapshot = Pick<AccessStudent, "courseId" | "status" | "access" | "expiresAt">;
type AccessEvent = {
  id: string;
  action: AccessRequest["action"];
  actorName: string;
  reason: string | null;
  days: number | null;
  before: Snapshot;
  after: Snapshot;
  createdAt: Date;
};

const studentsQuery = `SELECT p.public_id AS "publicId", u.name, u.email, p.course_id AS "courseId", p.status,
  c.title_en AS "courseTitleEn", c.title_ar AS "courseTitleAr", p.access_version::text AS version,
  e.expires_at AS "expiresAt", e.revoked_at AS "revokedAt", CASE
    WHEN e.revoked_at IS NOT NULL THEN 'revoked'
    WHEN e.expires_at > clock_timestamp() THEN 'active'
    WHEN e.expires_at IS NOT NULL THEN 'expired'
    ELSE 'none'
  END AS access
  FROM school_profile p JOIN "user" u ON u.id=p.user_id
  LEFT JOIN course c ON c.id=p.course_id
  LEFT JOIN entitlement e ON e.user_id=p.user_id AND e.course_id=p.course_id`;

export async function searchStudents({ q, year, status }: z.infer<typeof studentSearchInput>) {
  const { rows } = await db.query<AccessStudent>(
    `${studentsQuery} WHERE p.role='student' AND ($2::integer IS NULL OR c.year=$2)
      AND ($3::text IS NULL OR p.status=$3) AND (
      $1='' OR strpos(p.public_id,upper($1))>0 OR strpos(lower(u.name),lower($1))>0 OR strpos(lower(u.email),lower($1))>0
    ) ORDER BY (p.public_id=upper($1)) DESC, lower(u.name), p.public_id LIMIT 25`, [q, year ?? null, status ?? null],
  );
  return rows;
}

async function readStudent(conn: Pool | PoolClient, publicId: string) {
  const { rows: [student] } = await conn.query<AccessStudent>(
    `${studentsQuery} WHERE p.role='student' AND p.public_id=$1`, [publicId],
  );
  if (!student) throw new DomainError(404, "student_not_found");
  return student;
}

async function accessHistory(conn: Pool | PoolClient, publicId: string) {
  const { rows } = await conn.query<AccessEvent>(
    `SELECT a.id, u.name AS "actorName", a.request->>'action' AS action, a.request->>'reason' AS reason,
       (a.request->>'days')::int AS days, a.before_state AS before, a.after_state AS after, a.created_at AS "createdAt"
     FROM access_audit a JOIN school_profile p ON p.user_id=a.student_id JOIN "user" u ON u.id=a.actor_id
     WHERE p.public_id=$1 ORDER BY a.created_at DESC,a.id DESC LIMIT 50`, [publicId],
  );
  return rows;
}

export async function studentAccess(publicId: string) {
  // Use one database snapshot so access and the newest audit entry agree.
  return transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    return { student: await readStudent(tx, publicId), history: await accessHistory(tx, publicId) };
  });
}

function snapshot({ courseId, status, access, expiresAt }: AccessStudent): Snapshot {
  return { courseId, status, access, expiresAt };
}

const courseActions: Record<"grant" | "renew" | "extend" | "revoke", Access[]> = {
  grant: ["none", "expired", "revoked"], renew: ["active", "expired"], extend: ["active"], revoke: ["active"],
};

async function updateAccess(tx: PoolClient, userId: string, student: AccessStudent, { action, days }: AccessRequest) {
  if (action === "suspend" || action === "ban" || action === "reactivate") {
    const status = { suspend: "suspended", ban: "banned", reactivate: "active" } as const;
    if (student.status === status[action] || (action === "suspend" && student.status !== "active")) {
      throw new DomainError(409, "access_action_unavailable");
    }
    await tx.query("UPDATE school_profile SET status=$2 WHERE user_id=$1", [userId, status[action]]);
    await tx.query(`DELETE FROM "session" WHERE "userId"=$1`, [userId]);
    if (action !== "reactivate") await invalidateStudentStamps(userId).catch(() => {});
    return;
  }

  const { courseId } = student;
  if (!courseId || student.status !== "active" || !courseActions[action].includes(student.access)) {
    throw new DomainError(409, "access_action_unavailable");
  }
  if (action === "revoke") {
    await tx.query("UPDATE entitlement SET revoked_at=clock_timestamp() WHERE user_id=$1 AND course_id=$2", [userId, courseId]);
    await tx.query("DELETE FROM lesson_playback_lease WHERE user_id=$1", [userId]);
    await tx.query("DELETE FROM playback_lease WHERE user_id=$1", [userId]);
    await invalidateStudentStamps(userId).catch(() => {});
    return;
  }
  const { rows: [time] } = await tx.query<{ now: Date }>("SELECT clock_timestamp() AS now");
  await addAccessHours(tx, userId, courseId, time.now, (days ?? 30) * 24);
}

export async function changeStudentAccess(actorId: string, publicId: string, key: string, input: AccessRequest) {
  const request = { ...input, days: input.days ?? null, reason: input.reason || null };
  return transaction(async (tx) => {
    const { rows: [target] } = await tx.query<{ user_id: string }>(
      "SELECT user_id FROM school_profile WHERE role='student' AND public_id=$1 FOR UPDATE", [publicId],
    );
    if (!target) throw new DomainError(404, "student_not_found");
    const userId = target.user_id;
    const { rows: [existing] } = await tx.query<{ id: string; same: boolean }>(
      `SELECT id, request=$4::jsonb AS same FROM access_audit
       WHERE student_id=$1 AND actor_id=$2 AND request_key=$3`, [userId, actorId, key, JSON.stringify(request)],
    );
    const before = await readStudent(tx, publicId);
    if (existing) {
      if (!existing.same) throw new DomainError(409, "idempotency_conflict");
      return { student: before, history: await accessHistory(tx, publicId), eventId: existing.id, created: false };
    }
    if (before.version !== input.expectedVersion) throw new DomainError(409, "access_changed");

    await updateAccess(tx, userId, before, input);
    await tx.query("UPDATE school_profile SET access_version=access_version+1 WHERE user_id=$1", [userId]);
    const student = await readStudent(tx, publicId);
    const eventId = randomUUID();
    await tx.query(
      `INSERT INTO access_audit(id,student_id,actor_id,request_key,request,before_state,after_state)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb)`,
      [eventId, userId, actorId, key, JSON.stringify(request), JSON.stringify(snapshot(before)), JSON.stringify(snapshot(student))],
    );
    return { student, history: await accessHistory(tx, publicId), eventId, created: true };
  });
}

// Upper-case letters and digits without look-alikes (no I, O, 0, 1): 12 symbols from 32 = 60 bits.
const readable = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function temporaryPassword() {
  const group = () => Array.from({ length: 4 }, () => readable[randomInt(readable.length)]).join("");
  return `${group()}-${group()}-${group()}`;
}

/**
 * Teacher-initiated reset. Sets a new random password through Better Auth's own hasher, ends every session and
 * records who did it. The plaintext is returned to the caller once and never stored or logged.
 */
export async function resetStudentPassword(actorId: string, publicId: string) {
  const password = temporaryPassword();
  const hash = await hashPassword(password);
  const student = await transaction(async (tx) => {
    const { rows: [target] } = await tx.query<{ user_id: string }>(
      "SELECT user_id FROM school_profile WHERE role='student' AND public_id=$1 FOR UPDATE", [publicId],
    );
    if (!target) throw new DomainError(404, "student_not_found");
    const userId = target.user_id;
    const updated = await tx.query(
      `UPDATE account SET password=$2, "updatedAt"=now() WHERE "userId"=$1 AND "providerId"='credential'`, [userId, hash],
    );
    if (!updated.rowCount) throw new DomainError(409, "no_password_account");
    await tx.query(`DELETE FROM "session" WHERE "userId"=$1`, [userId]);
    await tx.query("DELETE FROM lesson_playback_lease WHERE user_id=$1", [userId]);
    await tx.query("DELETE FROM playback_lease WHERE user_id=$1", [userId]);
    await tx.query(
      "INSERT INTO admin_audit(id,actor_id,student_id,action,detail) VALUES ($1,$2,$3,'reset_student_password','{}'::jsonb)",
      [randomUUID(), actorId, userId],
    );
    return readStudent(tx, publicId);
  });
  return { temporaryPassword: password, student: { publicId: student.publicId, name: student.name, email: student.email } };
}

/** Teacher correction of a student's display name (students cannot rename themselves). Audited. */
export async function correctStudentName(actorId: string, publicId: string, rawName: unknown) {
  const name = normalizeName(rawName);
  if (!name) throw new DomainError(422, "invalid_name");
  return transaction(async (tx) => {
    const { rows: [target] } = await tx.query<{ user_id: string; name: string }>(
      `SELECT p.user_id, u.name FROM school_profile p JOIN "user" u ON u.id=p.user_id
       WHERE p.role='student' AND p.public_id=$1 FOR UPDATE OF p`, [publicId],
    );
    if (!target) throw new DomainError(404, "student_not_found");
    await tx.query(`UPDATE "user" SET name=$2, "updatedAt"=now() WHERE id=$1`, [target.user_id, name]);
    await tx.query(
      "INSERT INTO admin_audit(id,actor_id,student_id,action,detail) VALUES ($1,$2,$3,'correct_student_name',$4::jsonb)",
      [randomUUID(), actorId, target.user_id, JSON.stringify({ before: target.name, after: name })],
    );
    return { student: { publicId, name } };
  });
}
