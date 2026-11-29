import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { db, transaction } from "./database.js";
import { DomainError } from "./school.js";

const unitText = z.string().trim().min(1).max(120);
export const unitTitleInput = z.strictObject({ en: unitText, ar: unitText });
export const createUnitInput = z.strictObject({ year: z.int().min(1).max(3), title: unitTitleInput });
export const updateUnitInput = z.strictObject({
  title: unitTitleInput.optional(),
  published: z.boolean().optional(),
}).refine((value) => value.title !== undefined || value.published !== undefined);
export const reorderUnitsInput = z.strictObject({
  year: z.int().min(1).max(3),
  order: z.array(z.uuid()).min(1).max(100),
});
export const moveLessonInput = z.strictObject({
  lessonId: z.uuid(),
  unitId: z.uuid(),
  /** Zero-based slot among the target unit's other lessons. Values past the end append. */
  index: z.int().min(0).max(1000),
});

type Db = Pool | PoolClient;
export type UnitOutline = {
  id: string; title: { en: string; ar: string }; position: number; published: boolean; lessonIds: string[];
};
export type YearOutline = { year: number; courseId: string; units: UnitOutline[] };

/**
 * Every position change in a year (units and lessons alike) runs under this one row lock, so concurrent edits
 * serialize and always renumber from the committed state. Never acquire another lesson lock after calling it.
 */
async function lockYear(tx: PoolClient, year: number) {
  const { rows } = await tx.query<{ id: string }>("SELECT id FROM course WHERE year=$1 FOR NO KEY UPDATE", [year]);
  if (!rows.length) throw new DomainError(404, "year_not_found");
  return rows[0].id;
}

async function lockYearOfUnit(tx: PoolClient, unitId: string) {
  const { rows: found } = await tx.query<{ course_id: string }>("SELECT course_id FROM course_unit WHERE id=$1", [unitId]);
  if (!found.length) throw new DomainError(404, "unit_not_found");
  await tx.query("SELECT id FROM course WHERE id=$1 FOR NO KEY UPDATE", [found[0].course_id]);
  // The unit may have been deleted while this request waited for the lock.
  const { rows } = await tx.query<{ course_id: string; year: number }>(
    "SELECT u.course_id,c.year FROM course_unit u JOIN course c ON c.id=u.course_id WHERE u.id=$1", [unitId],
  );
  if (!rows.length) throw new DomainError(404, "unit_not_found");
  return { courseId: rows[0].course_id, year: rows[0].year };
}

export async function outline(conn: Db, year?: number): Promise<YearOutline[]> {
  const { rows: courses } = await conn.query<{ id: string; year: number }>(
    "SELECT id,year FROM course WHERE ($1::integer IS NULL OR year=$1) ORDER BY year", [year ?? null],
  );
  const { rows: units } = await conn.query<{ id: string; course_id: string; title: UnitOutline["title"]; position: number; published: boolean }>(
    `SELECT u.id,u.course_id,u.title,u.position,u.published FROM course_unit u JOIN course c ON c.id=u.course_id
     WHERE ($1::integer IS NULL OR c.year=$1) ORDER BY u.position,u.id`, [year ?? null],
  );
  const { rows: lessons } = await conn.query<{ id: string; unit_id: string }>(
    `SELECT l.id,l.unit_id FROM lesson l JOIN course c ON c.id=l.course_id
     WHERE ($1::integer IS NULL OR c.year=$1) ORDER BY l.position,l.created_at,l.id`, [year ?? null],
  );
  return courses.map((course) => ({
    year: course.year,
    courseId: course.id,
    units: units.filter((unit) => unit.course_id === course.id).map((unit) => ({
      id: unit.id, title: unit.title, position: unit.position, published: unit.published,
      lessonIds: lessons.filter((lesson) => lesson.unit_id === unit.id).map((lesson) => lesson.id),
    })),
  }));
}

export const teacherOutline = () => outline(db);

async function yearOutline(tx: PoolClient, year: number) {
  return (await outline(tx, year))[0];
}

/** Renumbers the lessons of one unit to 1..n in their current order. */
async function renumberLessons(tx: PoolClient, unitId: string, ids?: string[]) {
  await tx.query(
    `UPDATE lesson l SET position=o.n
     FROM (SELECT id,row_number() OVER (ORDER BY ${ids ? "array_position($2::uuid[],id)" : "position,created_at,id"})::integer AS n
           FROM lesson WHERE unit_id=$1) o
     WHERE l.id=o.id AND l.position<>o.n`,
    ids ? [unitId, ids] : [unitId],
  );
}

async function renumberUnits(tx: PoolClient, courseId: string) {
  await tx.query(
    `UPDATE course_unit u SET position=o.n
     FROM (SELECT id,row_number() OVER (ORDER BY position,id)::integer AS n FROM course_unit WHERE course_id=$1) o
     WHERE u.id=o.id AND u.position<>o.n`, [courseId],
  );
}

export async function createUnit(input: z.infer<typeof createUnitInput>) {
  return transaction(async (tx) => {
    const courseId = await lockYear(tx, input.year);
    await tx.query(
      `INSERT INTO course_unit(id,course_id,title,position)
       SELECT $1,$2,$3,coalesce(max(position),0)+1 FROM course_unit WHERE course_id=$2`,
      [randomUUID(), courseId, input.title],
    );
    return yearOutline(tx, input.year);
  });
}

export async function updateUnit(id: string, input: z.infer<typeof updateUnitInput>) {
  return transaction(async (tx) => {
    const { year } = await lockYearOfUnit(tx, id);
    await tx.query(
      `UPDATE course_unit SET title=coalesce($2,title),published=coalesce($3,published),updated_at=clock_timestamp() WHERE id=$1`,
      [id, input.title ?? null, input.published ?? null],
    );
    return yearOutline(tx, year);
  });
}

export async function deleteUnit(id: string) {
  return transaction(async (tx) => {
    const { courseId, year } = await lockYearOfUnit(tx, id);
    const lessons = await tx.query("SELECT 1 FROM lesson WHERE unit_id=$1 LIMIT 1", [id]);
    if (lessons.rowCount) throw new DomainError(409, "unit_not_empty");
    await tx.query("DELETE FROM course_unit WHERE id=$1", [id]);
    await renumberUnits(tx, courseId);
    return yearOutline(tx, year);
  });
}

export async function reorderUnits(input: z.infer<typeof reorderUnitsInput>) {
  return transaction(async (tx) => {
    const courseId = await lockYear(tx, input.year);
    const { rows } = await tx.query<{ id: string }>("SELECT id FROM course_unit WHERE course_id=$1", [courseId]);
    const current = new Set(rows.map((row) => row.id));
    // The client must have seen every unit. Otherwise a concurrent create or delete would silently reorder it away.
    if (new Set(input.order).size !== input.order.length || input.order.length !== current.size
      || input.order.some((id) => !current.has(id))) throw new DomainError(409, "order_stale");
    await tx.query(
      `UPDATE course_unit u SET position=o.n FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id,n) WHERE u.id=o.id`,
      [input.order],
    );
    return yearOutline(tx, input.year);
  });
}

/**
 * Moves a lesson to a unit and slot. Only unit_id and position change, so the lesson id, its video assets,
 * playback leases and every student's progress stay exactly as they were.
 */
export async function moveLesson(input: z.infer<typeof moveLessonInput>) {
  return transaction(async (tx) => {
    const { courseId, year } = await lockYearOfUnit(tx, input.unitId);
    const { rows } = await tx.query<{ course_id: string; unit_id: string }>(
      "SELECT course_id,unit_id FROM lesson WHERE id=$1", [input.lessonId],
    );
    if (!rows.length) throw new DomainError(404, "lesson_not_found");
    if (rows[0].course_id !== courseId) throw new DomainError(422, "unit_year_mismatch");
    const sourceUnit = rows[0].unit_id;
    const { rows: target } = await tx.query<{ id: string }>(
      "SELECT id FROM lesson WHERE unit_id=$1 AND id<>$2 ORDER BY position,created_at,id", [input.unitId, input.lessonId],
    );
    const ids = target.map((row) => row.id);
    ids.splice(Math.min(input.index, ids.length), 0, input.lessonId);
    await tx.query("UPDATE lesson SET unit_id=$2 WHERE id=$1 AND unit_id<>$2", [input.lessonId, input.unitId]);
    await renumberLessons(tx, input.unitId, ids);
    if (sourceUnit !== input.unitId) await renumberLessons(tx, sourceUnit);
    return yearOutline(tx, year);
  });
}

/** The unit a new lesson joins, appended at the end. Runs inside the caller's year lock. */
export async function appendSlot(tx: PoolClient, courseId: string, requestedUnit?: string) {
  let unitId = requestedUnit;
  if (unitId) {
    const { rows } = await tx.query("SELECT 1 FROM course_unit WHERE id=$1 AND course_id=$2", [unitId, courseId]);
    if (!rows.length) throw new DomainError(422, "unit_year_mismatch");
  } else {
    const { rows } = await tx.query<{ id: string }>(
      "SELECT id FROM course_unit WHERE course_id=$1 ORDER BY position,id LIMIT 1", [courseId],
    );
    unitId = rows[0]?.id;
    if (!unitId) {
      unitId = randomUUID();
      await tx.query(
        "INSERT INTO course_unit(id,course_id,title,position,published) VALUES ($1,$2,$3,1,true)",
        [unitId, courseId, { en: "Unit 1", ar: "الوحدة ١" }],
      );
    }
  }
  const { rows } = await tx.query<{ next: number }>(
    "SELECT coalesce(max(position),0)+1 AS next FROM lesson WHERE unit_id=$1", [unitId],
  );
  return { unitId, position: rows[0].next };
}

export { lockYear };

/** Closes the gap a deleted lesson leaves. Best effort and separate from the delete: order was never ambiguous. */
export async function compactUnit(unitId: string) {
  try {
    await transaction(async (tx) => {
      const { rows } = await tx.query<{ course_id: string }>("SELECT course_id FROM course_unit WHERE id=$1", [unitId]);
      if (!rows.length) return;
      await tx.query("SELECT id FROM course WHERE id=$1 FOR NO KEY UPDATE", [rows[0].course_id]);
      await renumberLessons(tx, unitId);
    });
  } catch {
    console.warn("unit_compact_failed");
  }
}
