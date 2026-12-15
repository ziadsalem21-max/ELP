import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  acceptAnswerForAll, acceptInput, deleteAssignment, overrideInput, overrideSubmission, restoreAssignment, unpublishAssignment,
  assignmentUpdateInput, audienceInput, createRetake, getAudience, getStudentReview, releaseInput, releaseResults, removeAcceptedAnswer,
  retakeInput, searchPickerStudents, settingsInput, unacceptInput, updateAssignmentSettings, updateAudience,
  announcementInput, assignmentInput, changeTicketStatus, createAnnouncement, createAssignment, createTicket,
  getAssignmentSubmissions, getStudentLearning, getTeacherLearning, getTicket, gradeInput, gradeSubmission, startAssignment, updateAssignment,
  listTickets, messageInput, newTicketInput, publishAnnouncement, publishAssignment, replyTicket,
  submissionInput, submitAssignment, ticketStatusInput,
} from "./learning.js";
import { DomainError } from "./school.js";
import { limit, perHour } from "./user-rate-limit.js";

type Authorize = (c: Context) => Promise<string | undefined>;
type ParseBody = <T extends z.ZodType>(c: Context, schema: T) => Promise<z.infer<T>>;

function routeId(c: Context, code: string) {
  const value = z.uuid().safeParse(c.req.param("id"));
  if (!value.success) throw new DomainError(404, code);
  return value.data;
}

function authorizedRouter(authorize: Authorize) {
  const routes = new Hono<{ Variables: { actorId: string } }>();
  routes.use("*", async (c, next) => {
    const id = await authorize(c);
    if (!id) return c.json({ error: { code: "sign_in_required" } }, 401);
    c.set("actorId", id);
    await next();
  });
  return routes;
}

export function studentLearningRoutes(authorize: Authorize, parse: ParseBody) {
  const routes = authorizedRouter(authorize);
  routes.get("/", async (c) => c.json(await getStudentLearning(c.get("actorId"))));
  routes.post("/assignments/:id/submit", async (c) => {
    const id = routeId(c, "assignment_not_found");
    const input = await parse(c, submissionInput);
    return c.json({ submission: await submitAssignment(c.get("actorId"), id, input) });
  });
  /** The review of one's own submission. 403 until the teacher's rules open it; limited-access items answer 404 to outsiders. */
  routes.get("/submissions/:id/review", async (c) => c.json(
    await getStudentReview(c.get("actorId"), routeId(c, "submission_not_found")),
  ));
  routes.post("/assignments/:id/start", async (c) => c.json(
    await startAssignment(c.get("actorId"), routeId(c, "assignment_not_found")),
  ));
  routes.post("/tickets", async (c) => {
    await limit(c, { key: "ticket-create", ...perHour(5), subject: c.get("actorId") });
    const input = await parse(c, newTicketInput);
    return c.json({ ticket: await createTicket(c.get("actorId"), input) }, 201);
  });
  addTicketRoutes(routes, "student", parse);
  return routes;
}

export function teacherLearningRoutes(authorize: Authorize, parse: ParseBody) {
  const routes = authorizedRouter(authorize);
  routes.get("/", async (c) => c.json(await getTeacherLearning()));
  routes.post("/announcements", async (c) => {
    const input = await parse(c, announcementInput);
    return c.json({ announcement: await createAnnouncement(c.get("actorId"), input) }, 201);
  });
  routes.post("/announcements/:id/publish", async (c) => c.json({
    announcement: await publishAnnouncement(c.get("actorId"), routeId(c, "announcement_not_found")),
  }));
  routes.post("/assignments", async (c) => {
    await limit(c, { key: "learning-create", ...perHour(60), subject: c.get("actorId") });
    const key = c.req.header("idempotency-key");
    if (key !== undefined && !/^[a-z0-9_-]{8,128}$/i.test(key)) throw new DomainError(422, "invalid_idempotency_key");
    const input = await parse(c, assignmentInput);
    const { assignment, replayed } = await createAssignment(c.get("actorId"), input, key);
    return c.json({ assignment, replayed }, replayed ? 200 : 201);
  });
  routes.post("/assignments/:id/update", async (c) => {
    await limit(c, { key: "learning-update", ...perHour(240), subject: c.get("actorId") });
    const id = routeId(c, "assignment_not_found");
    const input = await parse(c, assignmentUpdateInput);
    return c.json({ assignment: await updateAssignment(c.get("actorId"), id, input) });
  });
  routes.post("/assignments/:id/settings", async (c) => {
    await limit(c, { key: "learning-settings", ...perHour(240), subject: c.get("actorId") });
    const id = routeId(c, "assignment_not_found");
    return c.json({ assignment: await updateAssignmentSettings(c.get("actorId"), id, await parse(c, settingsInput)) });
  });
  routes.get("/assignments/:id/audience", async (c) => c.json({ audience: await getAudience(routeId(c, "assignment_not_found")) }));
  routes.post("/assignments/:id/audience", async (c) => {
    await limit(c, { key: "learning-audience", ...perHour(240), subject: c.get("actorId") });
    const id = routeId(c, "assignment_not_found");
    return c.json(await updateAudience(c.get("actorId"), id, await parse(c, audienceInput)));
  });
  routes.post("/assignments/:id/retake", async (c) => {
    await limit(c, { key: "learning-retake", ...perHour(30), subject: c.get("actorId") });
    const id = routeId(c, "assignment_not_found");
    return c.json({ assignment: await createRetake(c.get("actorId"), id, await parse(c, retakeInput)) }, 201);
  });
  routes.post("/assignments/:id/release", async (c) => {
    await limit(c, { key: "learning-release", ...perHour(300), subject: c.get("actorId") });
    const id = routeId(c, "assignment_not_found");
    return c.json(await releaseResults(c.get("actorId"), id, await parse(c, releaseInput)));
  });
  routes.post("/assignments/:id/unaccept-answer", async (c) => {
    await limit(c, { key: "learning-accept", ...perHour(120), subject: c.get("actorId") });
    const id = routeId(c, "assignment_not_found");
    return c.json(await removeAcceptedAnswer(c.get("actorId"), id, await parse(c, unacceptInput)));
  });
  routes.get("/students", async (c) => {
    const query = z.object({ year: z.coerce.number().int().min(1).max(3).optional(), q: z.string().trim().max(60).default("") })
      .safeParse({ year: c.req.query("year") || undefined, q: c.req.query("q") ?? "" });
    if (!query.success) throw new DomainError(422, "invalid_input");
    return c.json({ students: await searchPickerStudents(query.data.year ?? null, query.data.q) });
  });
  routes.post("/assignments/:id/publish", async (c) => {
    await limit(c, { key: "learning-publish", ...perHour(120), subject: c.get("actorId") });
    return c.json({ assignment: await publishAssignment(c.get("actorId"), routeId(c, "assignment_not_found")) });
  });
  routes.post("/assignments/:id/unpublish", async (c) => {
    await limit(c, { key: "learning-publish", ...perHour(120), subject: c.get("actorId") });
    return c.json({ assignment: await unpublishAssignment(c.get("actorId"), routeId(c, "assignment_not_found")) });
  });
  routes.post("/assignments/:id/delete", async (c) => {
    await limit(c, { key: "learning-delete", ...perHour(60), subject: c.get("actorId") });
    return c.json({ assignment: await deleteAssignment(c.get("actorId"), routeId(c, "assignment_not_found")) });
  });
  routes.post("/assignments/:id/restore", async (c) => {
    await limit(c, { key: "learning-delete", ...perHour(60), subject: c.get("actorId") });
    return c.json({ assignment: await restoreAssignment(c.get("actorId"), routeId(c, "assignment_not_found")) });
  });
  routes.post("/assignments/:id/accept-answer", async (c) => {
    await limit(c, { key: "learning-accept", ...perHour(120), subject: c.get("actorId") });
    const id = routeId(c, "assignment_not_found");
    return c.json(await acceptAnswerForAll(c.get("actorId"), id, await parse(c, acceptInput)));
  });
  routes.post("/submissions/:id/override", async (c) => {
    await limit(c, { key: "learning-override", ...perHour(600), subject: c.get("actorId") });
    const id = routeId(c, "submission_not_found");
    return c.json({ submission: await overrideSubmission(c.get("actorId"), id, await parse(c, overrideInput)) });
  });
  routes.get("/assignments/:id/submissions", async (c) => c.json({
    submissions: await getAssignmentSubmissions(routeId(c, "assignment_not_found")),
  }));
  routes.post("/submissions/:id/grade", async (c) => {
    await limit(c, { key: "learning-grade", ...perHour(600), subject: c.get("actorId") });
    const id = routeId(c, "submission_not_found");
    const input = await parse(c, gradeInput);
    return c.json({ submission: await gradeSubmission(c.get("actorId"), id, input) });
  });
  addTicketRoutes(routes, "teacher", parse);
  routes.post("/tickets/:id/status", async (c) => {
    const id = routeId(c, "ticket_not_found");
    const { status } = await parse(c, ticketStatusInput);
    return c.json({ ticket: await changeTicketStatus(c.get("actorId"), id, status) });
  });
  return routes;
}

function addTicketRoutes(routes: ReturnType<typeof authorizedRouter>, role: "student" | "teacher", parse: ParseBody) {
  routes.get("/tickets", async (c) => c.json({
    tickets: await listTickets({ id: c.get("actorId"), role }),
  }));
  routes.get("/tickets/:id", async (c) => c.json({
    ticket: await getTicket({ id: c.get("actorId"), role }, routeId(c, "ticket_not_found")),
  }));
  routes.post("/tickets/:id/messages", async (c) => {
    const id = routeId(c, "ticket_not_found");
    if (role === "student") await limit(c, { key: "ticket-reply", ...perHour(30), subject: c.get("actorId") });
    const { body } = await parse(c, messageInput);
    return c.json({ ticket: await replyTicket({ id: c.get("actorId"), role }, id, body) });
  });
}
