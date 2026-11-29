import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { config } from "./config.js";
import { db, transaction } from "./database.js";
import { enqueueMessage } from "./mail.js";

export class DomainError extends Error {
  constructor(public status: 403 | 404 | 409 | 413 | 422 | 429, public code: string, public nextEligibleAt?: Date) {
    super(code);
  }
}

export const paymentPlan = z.enum(["monthly", "yearly"]);
export type PaymentPlan = z.infer<typeof paymentPlan>;
/** Access granted by one approved payment, in elapsed hours (30 days and 365 days). */
export const planHours: Record<PaymentPlan, number> = { monthly: 720, yearly: 8760 };
const planPriceColumn = { monthly: "price_minor", yearly: "yearly_price_minor" } as const;

export const claimInput = z.object({
  method: z.enum(["instapay", "vodafone_cash", "in_person"]),
  reference: z.string().trim().max(140).transform((value) => value || null).optional(),
  plan: paymentPlan.default("monthly"),
  expectedPriceMinor: z.int().positive().max(2_147_483_647).optional(),
});
export const claimReferenceInput = z.strictObject({
  reference: z.string().trim().max(140).transform((value) => value || null),
});
export const decisionInput = z.object({
  action: z.enum(["approve", "reject", "clarify"]),
  note: z.string().trim().max(1200).transform((value) => value || null).optional(),
});
export const clarificationInput = z.strictObject({ requestId: z.uuid(), message: z.string().trim().min(1).max(1200) });
export const publicIdInput = z.string().trim().toUpperCase().regex(/^STU-[0-9]{4}-[0-9]{6,19}$/);
export const inPersonInput = z.strictObject({
  publicId: publicIdInput,
  courseId: z.uuid(),
  expectedPriceMinor: z.int().positive().max(2_147_483_647).optional(),
  plan: paymentPlan.default("monthly"),
  reference: claimInput.shape.reference,
  note: decisionInput.shape.note,
});

type Profile = {
  role: "student" | "admin";
  publicId: string | null;
  courseId: string | null;
  expiresAt: Date | null;
  access: "none" | "active" | "expired" | "revoked";
  status: "active" | "suspended" | "banned";
};

export async function profile(userId: string) {
  const { rows } = await db.query<Profile>(
    `SELECT p.role, p.status, p.public_id AS "publicId", p.course_id AS "courseId",
       CASE WHEN e.revoked_at IS NULL THEN e.expires_at END AS "expiresAt", CASE
         WHEN e.revoked_at IS NOT NULL THEN 'revoked'
         WHEN e.expires_at > clock_timestamp() THEN 'active'
         WHEN e.expires_at IS NOT NULL THEN 'expired'
         ELSE 'none' END AS access
     FROM school_profile p
     LEFT JOIN entitlement e ON e.user_id=p.user_id AND e.course_id=p.course_id
     WHERE p.user_id=$1`, [userId],
  );
  return rows[0] as Profile | undefined;
}

export async function courses() {
  const { rows } = await db.query(
    `SELECT id, year, title_en AS "titleEn", title_ar AS "titleAr",
       description_en AS "descriptionEn", description_ar AS "descriptionAr", lesson_en AS "lessonTitleEn",
       lesson_ar AS "lessonTitleAr", price_minor AS "priceMinor", yearly_price_minor AS "yearlyPriceMinor",
       EXISTS (SELECT 1 FROM lesson l WHERE l.course_id=course.id AND l.status='published') AS "hasVideo"
     FROM course WHERE published ORDER BY year`,
  );
  return rows;
}

export async function chooseCourse(userId: string, courseId: string) {
  await transaction(async (tx) => {
    const current = await tx.query<{ course_id: string | null }>(
      "SELECT course_id FROM school_profile WHERE user_id=$1 AND role='student' AND status='active' FOR UPDATE",
      [userId],
    );
    if (!current.rowCount) throw new DomainError(403, "student_required");
    const course = await tx.query(
      `SELECT 1 FROM course WHERE id=$1 AND published AND
       (NOT $2 OR EXISTS (SELECT 1 FROM lesson l WHERE l.course_id=course.id AND l.status='published'))`,
      [courseId, config.DEMO_MODE === "true"],
    );
    if (!course.rowCount) throw new DomainError(404, "course_not_found");
    if (current.rows[0].course_id === courseId) return;
    const restriction = await tx.query(
      `SELECT 1 FROM entitlement WHERE user_id=$1 AND revoked_at IS NULL AND expires_at > clock_timestamp()
       UNION ALL
       SELECT 1 FROM payment_claim WHERE user_id=$1 AND status IN ('pending','clarification_requested')`,
      [userId],
    );
    if (restriction.rowCount) throw new DomainError(409, "course_change_blocked");
    await tx.query("UPDATE school_profile SET course_id=$2, access_version=access_version+1 WHERE user_id=$1", [userId, courseId]);
  });
}

type Claim = {
  id: string;
  studentPublicId: string;
  studentName: string;
  courseId: string;
  courseTitleEn: string;
  courseTitleAr: string;
  method: string;
  reference: string | null;
  status: "pending" | "approved" | "rejected" | "clarification_requested";
  priceMinor: number;
  currency: string;
  createdAt: Date;
  source: "student" | "teacher";
  nextEligibleAt: Date | null;
  note: string | null;
  clarificationId: string | null;
  response: string | null;
  hasReceipt: boolean;
  plan: PaymentPlan;
  editedAt: Date | null;
  decidedAt: Date | null;
  rejectionReason: string | null;
  receiptType: string | null;
  accessEndsAt: Date | null;
  currentAccessEndsAt: Date | null;
};

const claimFields = `c.id, p.public_id AS "studentPublicId", u.name AS "studentName", c.course_id AS "courseId",
    s.title_en AS "courseTitleEn", s.title_ar AS "courseTitleAr",
    c.method, c.reference, c.status, c.price_minor AS "priceMinor", c.currency, c.source,
    c.created_at AS "createdAt", CASE WHEN c.source='student' AND c.status IN ('pending','clarification_requested','rejected') THEN c.created_at + interval '72 hours' END AS "nextEligibleAt",
    c.note, c.clarification_id AS "clarificationId", c.response, r.claim_id IS NOT NULL AS "hasReceipt",
    c.plan, c.edited_at AS "editedAt", c.decided_at AS "decidedAt",
    CASE WHEN c.status='rejected' THEN c.decision_note END AS "rejectionReason",
    r.media_type AS "receiptType", ap.expires_at AS "accessEndsAt", e.expires_at AS "currentAccessEndsAt"`;
const claimTables = `
  FROM payment_claim c
  JOIN school_profile p ON p.user_id=c.user_id
  JOIN "user" u ON u.id=c.user_id
  JOIN course s ON s.id=c.course_id
  LEFT JOIN payment_receipt r ON r.claim_id=c.id
  LEFT JOIN payment_approval ap ON ap.claim_id=c.id
  LEFT JOIN entitlement e ON e.user_id=c.user_id AND e.course_id=c.course_id AND e.revoked_at IS NULL`;
const claimQuery = `SELECT ${claimFields} ${claimTables}`;

export async function listClaims(userId?: string) {
  const result = userId
    ? await db.query<Claim>(`${claimQuery} WHERE c.user_id=$1 ORDER BY c.created_at DESC LIMIT 100`, [userId])
    : await db.query<Claim>(`${claimQuery} ORDER BY (c.status='pending') DESC, c.created_at DESC LIMIT 100`);
  return result.rows;
}

export async function createClaim(userId: string, key: string, input: z.infer<typeof claimInput>) {
  return transaction(async (tx) => {
    const { rows: profiles } = await tx.query<{ course_id: string | null; public_id: string }>(
      "SELECT course_id, public_id FROM school_profile WHERE user_id=$1 AND role='student' AND status='active' FOR UPDATE",
      [userId],
    );
    const student = profiles[0];
    if (!student) throw new DomainError(403, "student_required");
    const reference = input.reference ?? null;
    const previous = await tx.query<Claim>(`${claimQuery} WHERE c.user_id=$1 AND c.idempotency_key=$2`, [userId, key]);
    if (previous.rowCount) {
      const original = previous.rows[0];
      if (original.method !== input.method || original.reference !== reference || original.plan !== input.plan ||
        (input.expectedPriceMinor !== undefined && original.priceMinor !== input.expectedPriceMinor)) {
        throw new DomainError(409, "idempotency_conflict");
      }
      return { claim: original, created: false };
    }
    if (!student.course_id) throw new DomainError(422, "select_course");
    // The profile row is locked above, so these checks and the insert below are one serialized step per student.
    // Never more than one open claim. Otherwise only a recently rejected claim imposes the 72-hour wait; after an
    // approval the student may renew immediately (a renewal starts when the current period ends).
    const { rows: [open] } = await tx.query<{ next_eligible_at: Date; waiting: boolean }>(
      `SELECT created_at + interval '72 hours' AS next_eligible_at,
         created_at + interval '72 hours' > clock_timestamp() AS waiting
       FROM payment_claim WHERE user_id=$1 AND status IN ('pending','clarification_requested')
       ORDER BY created_at DESC LIMIT 1`, [userId],
    );
    if (open) {
      if (open.waiting) throw new DomainError(429, "claim_cooldown", open.next_eligible_at);
      throw new DomainError(409, "claim_open");
    }
    const { rows: [rejected] } = await tx.query<{ next_eligible_at: Date }>(
      `SELECT created_at + interval '72 hours' AS next_eligible_at FROM (
         SELECT status, created_at FROM payment_claim WHERE user_id=$1 AND source='student'
         ORDER BY created_at DESC LIMIT 1) latest
       WHERE status='rejected' AND created_at > clock_timestamp() - interval '72 hours'`, [userId],
    );
    if (rejected) throw new DomainError(429, "claim_cooldown", rejected.next_eligible_at);
    const { rows: available } = await tx.query<{ price_minor: number | null }>(
      `SELECT ${planPriceColumn[input.plan]} AS price_minor FROM course WHERE id=$1 AND published AND
       (NOT $2 OR EXISTS (SELECT 1 FROM lesson l WHERE l.course_id=course.id AND l.status='published'))`,
      [student.course_id, config.DEMO_MODE === "true"],
    );
    if (!available.length || available[0].price_minor === null) throw new DomainError(404, "course_not_found");
    if (input.expectedPriceMinor !== undefined && input.expectedPriceMinor !== available[0].price_minor) {
      throw new DomainError(409, "payment_price_changed");
    }

    const claimId = randomUUID();
    await tx.query(
      `INSERT INTO payment_claim (id,user_id,course_id,method,reference,price_minor,idempotency_key,created_at,plan)
       VALUES ($1,$2,$3,$4,$5,$6,$7,clock_timestamp(),$8)`,
      [claimId, userId, student.course_id, input.method, reference, available[0].price_minor, key, input.plan],
    );
    if (config.ADMIN_EMAIL) {
      await enqueueMessage(tx, {
        key: `claim/${claimId}`,
        recipient: config.ADMIN_EMAIL,
        subject: "Payment report awaits review | بلاغ دفع بانتظار المراجعة",
        body: "Review the new payment report in the teacher console.\nراجع بلاغ الدفع الجديد في لوحة المدرس.",
      });
    }
    const { rows } = await tx.query<Claim>(`${claimQuery} WHERE c.id=$1`, [claimId]);
    return { claim: rows[0], created: true };
  });
}

type PaymentStudent = { userId: string; courseId: string | null; status: Profile["status"]; email: string };

export async function lockPaymentClaim(tx: PoolClient, claimId: string, ownerId?: string) {
  // Claim creation, course selection and every claim mutation lock the profile first.
  const { rows: [student] } = await tx.query<PaymentStudent>(
    `SELECT p.user_id AS "userId", p.course_id AS "courseId", p.status, u.email
     FROM payment_claim c JOIN school_profile p ON p.user_id=c.user_id JOIN "user" u ON u.id=p.user_id
     WHERE c.id=$1 AND ($2::uuid IS NULL OR p.user_id=$2) FOR UPDATE OF p`, [claimId, ownerId ?? null],
  );
  if (!student) throw new DomainError(404, "claim_not_found");
  if (ownerId && student.status !== "active") throw new DomainError(403, "student_required");
  const { rows: [claim] } = await tx.query<Claim>(`${claimQuery} WHERE c.id=$1 FOR UPDATE OF c`, [claimId]);
  return { claim, student };
}

async function paymentExpiry(tx: PoolClient, claimId: string) {
  const { rows: [approval] } = await tx.query<{ expires_at: Date }>(
    "SELECT expires_at FROM payment_approval WHERE claim_id=$1", [claimId],
  );
  return approval.expires_at;
}

export async function addAccessHours(tx: PoolClient, userId: string, courseId: string, start: Date, hours: number) {
  const { rows: [access] } = await tx.query<{ expires_at: Date }>(
    `INSERT INTO entitlement(user_id,course_id,expires_at)
     VALUES ($1,$2,$3::timestamptz+$4::integer*interval '1 hour')
     ON CONFLICT (user_id,course_id) DO UPDATE SET expires_at=greatest(
       CASE WHEN entitlement.revoked_at IS NULL THEN entitlement.expires_at ELSE $3::timestamptz END,
       $3::timestamptz
     )+$4::integer*interval '1 hour', revoked_at=NULL
     RETURNING expires_at`,
    [userId, courseId, start, hours],
  );
  return access.expires_at;
}

async function applyDecision(tx: PoolClient, actorId: string, student: PaymentStudent, claim: Claim, input: z.infer<typeof decisionInput>) {
  const claimId = claim.id;
  const { userId, email } = student;
  if (claim.status === "approved" && input.action === "approve") {
    return { claim, expiresAt: await paymentExpiry(tx, claimId) };
  }
  if (claim.status === "approved" || claim.status === "rejected") throw new DomainError(409, "claim_already_decided");

  const resultStatus = { approve: "approved", reject: "rejected", clarify: "clarification_requested" } as const;
  const note = input.note ?? null;
  if (input.action === "clarify" && !note) throw new DomainError(422, "clarification_note_required");
  if (claim.status === "clarification_requested" && input.action === "clarify" && claim.note === note) {
    return { claim, expiresAt: null };
  }
  const { rows: clock } = await tx.query<{ approved_at: Date }>("SELECT clock_timestamp() AS approved_at");
  const decidedAt = clock[0].approved_at;
  let expiresAt: Date | null = null;
  if (input.action === "approve") {
    if (student.status !== "active" || student.courseId !== claim.courseId) throw new DomainError(409, "student_course_unavailable");
    expiresAt = await addAccessHours(tx, userId, claim.courseId, decidedAt, planHours[claim.plan]);
    await tx.query("UPDATE school_profile SET access_version=access_version+1 WHERE user_id=$1", [userId]);
    await tx.query(
      "INSERT INTO payment_approval (claim_id,approved_by,approved_at,expires_at) VALUES ($1,$2,$3,$4)",
      [claimId, actorId, decidedAt, expiresAt],
    );
  }
  const eventId = randomUUID();
  await tx.query(
    `UPDATE payment_claim SET status=$2, decided_at=$3,
       note=CASE WHEN $4::uuid IS NULL THEN note ELSE $5 END,
       clarification_id=coalesce($4, clarification_id),
       decision_note=CASE WHEN $2::text='rejected' THEN $5 ELSE decision_note END,
       response=CASE WHEN $4 IS NULL THEN response ELSE NULL END WHERE id=$1`,
    [claimId, resultStatus[input.action], decidedAt, input.action === "clarify" ? eventId : null, note],
  );
  await tx.query(
    "INSERT INTO decision_audit (id,claim_id,actor_id,action,internal_note,public_message) VALUES ($1,$2,$3,$4,$5,$6)",
    [eventId, claimId, actorId, input.action, input.action === "clarify" ? null : note, input.action === "clarify" ? note : null],
  );
  const messages = {
    approve: ["Payment approved | تمت الموافقة على الدفع", "Open your learning dashboard for the updated access period.\nافتح لوحة الدراسة لمعرفة مدة الوصول الجديدة."],
    reject: ["Payment report declined | لم يُقبل بلاغ الدفع", "Open your dashboard for the payment decision.\nافتح لوحة الدراسة للاطلاع على قرار الدفع."],
    clarify: ["Payment clarification needed | مطلوب توضيح الدفع", "Open your dashboard to read the teacher's request.\nافتح لوحة الدراسة للاطلاع على طلب المدرس."],
  };
  await enqueueMessage(tx, {
    key: `decision/${eventId}`,
    recipient: email,
    subject: messages[input.action][0],
    body: messages[input.action][1],
  });
  const { rows } = await tx.query<Claim>(`${claimQuery} WHERE c.id=$1`, [claimId]);
  return { claim: rows[0], expiresAt };
}

export async function decideClaim(actorId: string, claimId: string, input: z.infer<typeof decisionInput>) {
  return transaction(async (tx) => {
    const { claim, student } = await lockPaymentClaim(tx, claimId);
    return applyDecision(tx, actorId, student, claim, input);
  });
}

export async function respondToClarification(userId: string, claimId: string, input: z.infer<typeof clarificationInput>) {
  return transaction(async (tx) => {
    const { claim } = await lockPaymentClaim(tx, claimId, userId);
    if (claim.clarificationId !== input.requestId) throw new DomainError(409, "clarification_changed");
    if (claim.response === input.message) return { claim };
    if (claim.status !== "clarification_requested") throw new DomainError(409, "clarification_changed");
    await tx.query("UPDATE payment_claim SET status='pending', response=$2 WHERE id=$1", [claimId, input.message]);
    const eventId = randomUUID();
    await tx.query(
      "INSERT INTO decision_audit (id,claim_id,actor_id,action,public_message) VALUES ($1,$2,$3,'respond',$4)",
      [eventId, claimId, userId, input.message],
    );
    if (config.ADMIN_EMAIL) {
      await enqueueMessage(tx, {
        key: `decision/${eventId}`,
        recipient: config.ADMIN_EMAIL,
        subject: "Payment clarification received | وصل رد بخصوص الدفع",
        body: "Open the payment claim in the teacher console to read the reply.\nافتح طلب الدفع في لوحة المدرّس لقراءة الرد.",
      });
    }
    const { rows: [updated] } = await tx.query<Claim>(`${claimQuery} WHERE c.id=$1`, [claimId]);
    return { claim: updated };
  });
}

export async function findPaymentStudent(publicId: string) {
  const { rows: [student] } = await db.query(
    `SELECT p.public_id AS "publicId", u.name, p.course_id AS "courseId", p.status,
       c.title_en AS "courseTitleEn", c.title_ar AS "courseTitleAr", c.price_minor AS "priceMinor",
       c.yearly_price_minor AS "yearlyPriceMinor", e.expires_at AS "expiresAt"
     FROM school_profile p JOIN "user" u ON u.id=p.user_id
     LEFT JOIN course c ON c.id=p.course_id
     LEFT JOIN entitlement e ON e.user_id=p.user_id AND e.course_id=p.course_id AND e.revoked_at IS NULL
     WHERE p.public_id=$1 AND p.role='student'`, [publicId],
  );
  return student ?? null;
}

export async function confirmInPerson(actorId: string, requestKey: string, input: z.infer<typeof inPersonInput>) {
  return transaction(async (tx) => {
    const { rows: [student] } = await tx.query<PaymentStudent>(
      `SELECT p.user_id AS "userId", p.course_id AS "courseId", p.status, u.email
       FROM school_profile p JOIN "user" u ON u.id=p.user_id WHERE p.public_id=$1 AND p.role='student' FOR UPDATE OF p`,
      [input.publicId],
    );
    if (!student) throw new DomainError(404, "student_not_found");
    const key = `in-person:${actorId}:${requestKey}`;
    const reference = input.reference ?? null;
    const { rows: [prior] } = await tx.query<Claim & { approvalNote: string | null }>(
      `SELECT ${claimFields}, a.internal_note AS "approvalNote" ${claimTables}
       JOIN decision_audit a ON a.claim_id=c.id AND a.action='approve'
       WHERE c.user_id=$1 AND c.idempotency_key=$2`, [student.userId, key],
    );
    if (prior) {
      const { approvalNote, ...claim } = prior;
      if (claim.courseId !== input.courseId || claim.reference !== reference || claim.plan !== input.plan || approvalNote !== (input.note ?? null) ||
        (input.expectedPriceMinor !== undefined && claim.priceMinor !== input.expectedPriceMinor)) {
        throw new DomainError(409, "idempotency_conflict");
      }
      return { claim, expiresAt: await paymentExpiry(tx, claim.id), created: false };
    }
    if (student.status !== "active" || student.courseId !== input.courseId) throw new DomainError(409, "student_course_unavailable");
    const unresolved = await tx.query(
      "SELECT 1 FROM payment_claim WHERE user_id=$1 AND status IN ('pending','clarification_requested') LIMIT 1", [student.userId],
    );
    if (unresolved.rowCount) throw new DomainError(409, "in_person_unresolved_claim");
    const { rows: [course] } = await tx.query<{ price_minor: number | null }>(
      `SELECT ${planPriceColumn[input.plan]} AS price_minor FROM course WHERE id=$1 AND published AND
       (NOT $2 OR EXISTS (SELECT 1 FROM lesson l WHERE l.course_id=course.id AND l.status='published')) FOR SHARE`,
      [input.courseId, config.DEMO_MODE === "true"],
    );
    if (!course || course.price_minor === null) throw new DomainError(409, "student_course_unavailable");
    if (input.expectedPriceMinor !== undefined && input.expectedPriceMinor !== course.price_minor) throw new DomainError(409, "payment_price_changed");
    const claimId = randomUUID();
    await tx.query(
      `INSERT INTO payment_claim (id,user_id,course_id,method,reference,price_minor,idempotency_key,created_at,source,plan)
       VALUES ($1,$2,$3,'in_person',$4,$5,$6,clock_timestamp(),'teacher',$7)`,
      [claimId, student.userId, input.courseId, reference, course.price_minor, key, input.plan],
    );
    const { rows: [claim] } = await tx.query<Claim>(`${claimQuery} WHERE c.id=$1`, [claimId]);
    return { ...await applyDecision(tx, actorId, student, claim, { action: "approve", note: input.note }), created: true };
  });
}

/** Student corrects the transaction reference of a claim that nobody has decided yet. */
export async function updateClaimReference(userId: string, claimId: string, reference: string | null) {
  return transaction(async (tx) => {
    const { claim } = await lockPaymentClaim(tx, claimId, userId);
    if (claim.status !== "pending" && claim.status !== "clarification_requested") {
      throw new DomainError(409, "claim_already_decided");
    }
    if (claim.reference === reference) return { claim, changed: false };
    await tx.query("UPDATE payment_claim SET reference=$2, edited_at=clock_timestamp() WHERE id=$1", [claimId, reference]);
    await tx.query(
      `INSERT INTO payment_claim_edit (id,claim_id,actor_id,old_reference,new_reference)
       VALUES ($1,$2,$3,$4,$5)`,
      [randomUUID(), claimId, userId, claim.reference, reference],
    );
    const { rows: [updated] } = await tx.query<Claim>(`${claimQuery} WHERE c.id=$1`, [claimId]);
    return { claim: updated, changed: true };
  });
}
