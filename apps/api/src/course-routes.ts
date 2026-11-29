import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  createNote, deleteMaterial, fileTitleQuery, noteInput, reorderMaterials, reorderMaterialsInput, studentMaterialFile,
  studentMaterials, teacherMaterialFile, teacherMaterials, updateMaterial, updateMaterialInput, uploadMaterialFile,
} from "./materials.js";
import { DomainError } from "./school.js";
import { limit, perHour } from "./user-rate-limit.js";
import {
  createUnit, createUnitInput, deleteUnit, moveLesson, moveLessonInput, reorderUnits, reorderUnitsInput, teacherOutline,
  updateUnit, updateUnitInput,
} from "./units.js";

type ParseBody = <T extends z.ZodType>(c: Context, schema: T) => Promise<z.infer<T>>;
type Teacher = { userId: string };
type Student = { userId: string; email: string };

function routeId(c: Context, name: string, code: string) {
  const value = z.uuid().safeParse(c.req.param(name));
  if (!value.success) throw new DomainError(404, code);
  return value.data;
}

const flag = (c: Context, name: string) => c.req.query(name) === "1";

/** Teacher (TOTP-verified) routes, mounted under /api/v1/admin/course. Units, lesson placement and lesson materials. */
export function courseAdminRoutes(authorize: (c: Context) => Promise<Teacher | undefined>, parse: ParseBody) {
  const routes = new Hono<{ Variables: { actor: Teacher } }>();
  routes.use("*", async (c, next) => {
    const actor = await authorize(c);
    if (!actor) return c.json({ error: { code: "sign_in_required" } }, 401);
    c.set("actor", actor);
    await next();
  });

  routes.get("/units", async (c) => c.json({ years: await teacherOutline() }));
  routes.post("/units", async (c) => c.json({ outline: await createUnit(await parse(c, createUnitInput)) }, 201));
  routes.post("/units/reorder", async (c) => c.json({ outline: await reorderUnits(await parse(c, reorderUnitsInput)) }));
  routes.post("/units/move-lesson", async (c) => c.json({ outline: await moveLesson(await parse(c, moveLessonInput)) }));
  routes.put("/units/:id", async (c) => c.json({
    outline: await updateUnit(routeId(c, "id", "unit_not_found"), await parse(c, updateUnitInput)),
  }));
  routes.delete("/units/:id", async (c) => c.json({ outline: await deleteUnit(routeId(c, "id", "unit_not_found")) }));

  const lessonMaterials = "/lessons/:id/materials";
  routes.get(lessonMaterials, async (c) => c.json({ materials: await teacherMaterials(routeId(c, "id", "lesson_not_found")) }));
  routes.post(`${lessonMaterials}/note`, async (c) => c.json({
    material: await createNote(c.get("actor").userId, routeId(c, "id", "lesson_not_found"), await parse(c, noteInput)),
  }, 201));
  // Raw file body. Titles travel in the query string because the body is the file itself.
  routes.put(`${lessonMaterials}/file`, async (c) => {
    const titles = fileTitleQuery.safeParse({ titleEn: c.req.query("titleEn") ?? undefined, titleAr: c.req.query("titleAr") ?? undefined });
    if (!titles.success) throw new DomainError(422, "invalid_input");
    const material = await uploadMaterialFile(c.get("actor").userId, routeId(c, "id", "lesson_not_found"), c.req.raw, titles.data);
    return c.json({ material }, 201);
  });
  routes.post(`${lessonMaterials}/reorder`, async (c) => c.json({
    materials: await reorderMaterials(routeId(c, "id", "lesson_not_found"), (await parse(c, reorderMaterialsInput)).order),
  }));
  routes.put("/materials/:id", async (c) => c.json({
    material: await updateMaterial(routeId(c, "id", "material_not_found"), await parse(c, updateMaterialInput)),
  }));
  routes.delete("/materials/:id", async (c) => c.json(await deleteMaterial(routeId(c, "id", "material_not_found"))));
  // Unstamped by default so the teacher sees exactly what was uploaded. ?stamped=1 shows what a student receives.
  routes.get("/materials/:id/file", async (c) => teacherMaterialFile(routeId(c, "id", "material_not_found"), c.req.raw, {
    download: flag(c, "download"), viewer: flag(c, "viewer"), stamped: flag(c, "stamped"),
  }));
  return routes;
}

/** Student routes, mounted under /api/v1/course. Access is checked per request against the video entitlement. */
export function courseStudentRoutes(authorize: (c: Context) => Promise<Student | undefined>) {
  const routes = new Hono<{ Variables: { actor: Student } }>();
  routes.use("*", async (c, next) => {
    const actor = await authorize(c);
    if (!actor) return c.json({ error: { code: "sign_in_required" } }, 401);
    c.set("actor", actor);
    await next();
  });
  routes.get("/lessons/:id/materials", async (c) => c.json({
    materials: await studentMaterials(c.get("actor").userId, routeId(c, "id", "lesson_not_found")),
  }));
  routes.get("/lessons/:id/materials/:material/file", async (c) => {
    const actor = c.get("actor");
    await limit(c, flag(c, "download")
      ? { key: "material-download", ...perHour(60), subject: actor.userId }
      : { key: "material-view", ...perHour(240), subject: actor.userId });
    return studentMaterialFile(
      actor.userId, actor.email, routeId(c, "id", "lesson_not_found"), routeId(c, "material", "material_not_found"), c.req.raw,
      { download: flag(c, "download"), viewer: flag(c, "viewer") },
    );
  });
  return routes;
}
