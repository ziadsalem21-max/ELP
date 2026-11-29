"use client";

import { useEffect, useState, type FormEvent } from "react";
import { get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { AssessmentBuilder, type AssessmentPayload } from "./learning-builder";
import { StudentAssessment } from "./learning-exam";
import { GradeDesk } from "./learning-grade";
import type { Answer, Assignment, Submission } from "./learning-model";
import "./cms-editor.css";
import "./learning.css";

type Copy = Record<Locale, string>;
export type Announcement = {
  id: string;
  year: number | null;
  title: Copy;
  body: Copy;
  pinned: boolean;
  publishedAt: string | null;
};
type Ticket = {
  id: string;
  subject: string;
  studentName: string;
  status: "open" | "closed";
  messages?: { id: string; sender: "student" | "teacher"; body: string }[];
};
export type LearningData = { announcements: Announcement[]; assignments: Assignment[]; submissions?: Submission[]; serverNow?: string };

const learning = "/api/v1/learning";
const admin = "/api/v1/admin/learning";

function readCopy(data: FormData, prefix: string): Copy {
  return { en: String(data.get(`${prefix}-en`) ?? "").trim(), ar: String(data.get(`${prefix}-ar`) ?? "").trim() };
}

function CopyFields({ name, label, multiline = false }: { name: string; label: string; multiline?: boolean }) {
  return <div className="cms-pair">{(["en", "ar"] as const).map((language) => (
    <label key={language}>{label} ({language === "en" ? "English" : "العربية"})
      {multiline ? <textarea required name={`${name}-${language}`} rows={3} dir={language === "ar" ? "rtl" : "ltr"} lang={language} />
        : <input required name={`${name}-${language}`} dir={language === "ar" ? "rtl" : "ltr"} lang={language} />}
    </label>
  ))}</div>;
}

function YearSelect({ locale, all = false }: { locale: Locale; all?: boolean }) {
  return <label>{localized(locale, "Academic year", "السنة الدراسية")}<select name="year" defaultValue={all ? "all" : "1"}>
    {all && <option value="all">{localized(locale, "All years", "جميع السنوات")}</option>}
    {[1, 2, 3].map((year) => <option key={year} value={year}>{year}</option>)}</select></label>;
}

export function prettyDate(locale: Locale, value: string) {
  return new Intl.DateTimeFormat(locale === "ar" ? "ar-EG" : "en-GB", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Cairo",
  }).format(new Date(value));
}

/**
 * Student-side data for the learning pages (Home, Assignments). Loads once per page, keeps the server clock offset
 * for exam countdowns, and exposes the same start/submit calls the original panel used.
 */
export function useStudentLearning(locale: Locale, enabled = true) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [data, setData] = useState<LearningData | null>(null);
  const [busy, setBusy] = useState(enabled);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [offset, setOffset] = useState(0);

  function accept(result: LearningData) {
    setData(result);
    if (result.serverNow) setOffset(Date.parse(result.serverNow) - Date.now());
  }

  useEffect(() => {
    if (!enabled) { setBusy(false); return; }
    let mounted = true;
    get<LearningData>(learning)
      .then((result) => { if (mounted) accept(result); })
      .catch(() => { if (mounted) setError(localized(locale, "The learning workspace could not be loaded.", "تعذّر تحميل مساحة الدراسة.")); })
      .finally(() => { if (mounted) setBusy(false); });
    return () => { mounted = false; };
  }, [locale, enabled]);

  const reload = () => get<LearningData>(learning).then(accept);

  async function start(item: Assignment) {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      await post(`${learning}/assignments/${item.id}/start`, {});
      await reload();
    } catch {
      setError(t("The action could not be completed. Check your access and your entries, then try again.", "تعذّر حفظ الإجراء. راجع صلاحياتك والبيانات ثم حاول مرة أخرى."));
    } finally {
      setBusy(false);
    }
  }

  /** Resolves when the server accepted the answers; rejects so the exam view can show its own message. */
  async function submit(item: Assignment, answers: Answer[], pasteAttempts: number[]) {
    await post(`${learning}/assignments/${item.id}/submit`, { answers, pasteAttempts });
    await reload();
    setNotice(t("Answers submitted.", "تم تسليم الإجابات."));
  }

  return { data, busy, notice, error, offset, start, submit };
}

export function AnnouncementCard({ locale, item }: { locale: Locale; item: Announcement }) {
  return <article className="st-announcement">
    <h3>{item.title[locale]}</h3>
    <p className="learning-text">{item.body[locale]}</p>
  </article>;
}

export function LearningPanel({ locale, teacher = false }: { locale: Locale; teacher?: boolean }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const path = teacher ? admin : learning;
  const [data, setData] = useState<LearningData | null>(null);
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [submissions, setSubmissions] = useState<Record<string, Submission[]>>({});
  const [editing, setEditing] = useState<string | null>(null);
  /** Server clock minus device clock, so the countdown follows the server even if the device clock is wrong. */
  const [offset, setOffset] = useState(0);

  function accept(result: LearningData) {
    setData(result);
    if (result.serverNow) setOffset(Date.parse(result.serverNow) - Date.now());
  }

  useEffect(() => {
    let mounted = true;
    get<LearningData>(path)
      .then((result) => { if (mounted) accept(result); })
      .catch(() => { if (mounted) setError(localized(locale, "The learning workspace could not be loaded.", "تعذّر تحميل مساحة الدراسة.")); })
      .finally(() => { if (mounted) setBusy(false); });
    return () => { mounted = false; };
  }, [locale, path]);

  async function action(callback: () => Promise<void>, success?: string) {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      await callback();
      if (success) setNotice(success);
    } catch {
      setError(t("The action could not be completed. Check your access and your entries, then try again.", "تعذّر حفظ الإجراء. راجع صلاحياتك والبيانات ثم حاول مرة أخرى."));
    } finally {
      setBusy(false);
    }
  }

  const reload = () => get<LearningData>(path).then(accept);

  function addAnnouncement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void action(async () => {
      await post(`${admin}/announcements`, {
        year: fields.get("year") === "all" ? null : Number(fields.get("year")),
        title: readCopy(fields, "title"), body: readCopy(fields, "body"),
        pinned: fields.has("pinned"), publish: fields.has("publish"),
      });
      form.reset();
      await reload();
    }, t("Announcement saved.", "تم حفظ الإعلان."));
  }

  /** Builder errors are shown inside the builder, so these helpers rethrow instead of using action(). */
  async function createAssessment(payload: AssessmentPayload) {
    setNotice("");
    setBusy(true);
    try {
      await post(`${admin}/assignments`, payload);
      await reload();
      setNotice(t("Assessment saved.", "تم حفظ التقييم."));
    } finally { setBusy(false); }
  }

  async function updateAssessment(id: string, payload: AssessmentPayload) {
    setNotice("");
    setBusy(true);
    try {
      await post(`${admin}/assignments/${id}/update`, payload);
      await reload();
      setEditing(null);
      setNotice(t("Assessment updated.", "تم تعديل التقييم."));
    } finally { setBusy(false); }
  }

  /** Resolves when the server accepted the answers; rejects so the exam view can show its own message. */
  async function submitAnswers(item: Assignment, answers: Answer[], pasteAttempts: number[]) {
    await post(`${learning}/assignments/${item.id}/submit`, { answers, pasteAttempts });
    await reload();
    setNotice(t("Answers submitted.", "تم تسليم الإجابات."));
  }

  function loadSubmissions(id: string) {
    return get<{ submissions: Submission[] }>(`${admin}/assignments/${id}/submissions`)
      .then((result) => setSubmissions((previous) => ({ ...previous, [id]: result.submissions })));
  }

  /** Rejects on failure so the grading desk can show the error under its own Save button. */
  async function grade(submission: Submission, payload: { score?: number; marks?: Record<string, number>; feedback: string }) {
    const result = await post<{ submission: Submission }>(`${admin}/submissions/${submission.id}/grade`, payload);
    return result.submission;
  }

  const renderAnnouncement = (item: Announcement) => <article className="cms-course" key={item.id}>
    <h4>{item.title[locale]}</h4><p className="learning-text">{item.body[locale]}</p>
    {teacher && !item.publishedAt && <button type="button" className="button button-outline" disabled={busy} onClick={() =>
      void action(async () => { await post(`${admin}/announcements/${item.id}/publish`, {}); await reload(); })}>{t("Publish announcement", "انشر الإعلان")}</button>}
  </article>;

  return <section className="panel cms-editor" aria-labelledby="learning-title">
    <h2 id="learning-title">{t("Learning workspace", "مساحة الدراسة")}</h2>
    {notice && <p role="status" className="notice">{notice}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {busy && <p role="status">{t("Working…", "جاري العمل…")}</p>}
    {data && <>
      <h3>{t("Announcements", "الإعلانات")}</h3>
      {teacher && <details className="cms-course"><summary>{t("Write an announcement", "اكتب إعلاناً")}</summary>
        <form className="form" onSubmit={addAnnouncement}>
          <YearSelect locale={locale} all />
          <CopyFields name="title" label={t("Title", "العنوان")} />
          <CopyFields name="body" label={t("Message", "الرسالة")} multiline />
          <label className="check-label"><input type="checkbox" name="pinned" />{t("Pin to top", "ثبّت في الأعلى")}</label>
          <label className="check-label"><input type="checkbox" name="publish" />{t("Publish now", "انشر الآن")}</label>
          <button className="button button-primary" disabled={busy}>{t("Save announcement", "احفظ الإعلان")}</button>
        </form>
      </details>}
      {data.announcements.length === 0 && <p>{t("No announcements yet.", "لا توجد إعلانات بعد.")}</p>}
      {data.announcements.slice(0, 1).map(renderAnnouncement)}
      {data.announcements.length > 1 && <details className="cms-course">
        <summary>{t(`Previous announcements (${data.announcements.length - 1})`, `الإعلانات السابقة (${data.announcements.length - 1})`)}</summary>
        {data.announcements.slice(1).map(renderAnnouncement)}
      </details>}

      <h3>{t("Assignments and exams", "الواجبات والامتحانات")}</h3>
      {teacher && <details className="cms-course"><summary>{t("Create an assessment", "أنشئ تقييماً")}</summary>
        <AssessmentBuilder locale={locale} busy={busy} onSave={createAssessment} />
      </details>}
      {data.assignments.length === 0 && <p>{t("No assessments yet.", "لا توجد تقييمات بعد.")}</p>}
      {data.assignments.map((item) => {
        const completed = data.submissions?.find((submission) => submission.assignmentId === item.id);
        return <details className="cms-course" key={item.id}>
          <summary>{item.title[locale]}{item.durationMinutes ? ` · ${item.durationMinutes} ${t("min", "د")}` : ""}</summary>
          <p className="learning-text">{item.instructions[locale]}</p>
          {item.dueAt && <p>{t("Deadline", "الموعد النهائي")} <bdi>{prettyDate(locale, item.dueAt)}</bdi></p>}
          {teacher ? <>
            <div className="cms-actions">
              {!item.publishedAt && <button type="button" className="button button-outline" disabled={busy} onClick={() =>
                void action(async () => { await post(`${admin}/assignments/${item.id}/publish`, {}); await reload(); })}>{t("Publish assessment", "انشر التقييم")}</button>}
              <button type="button" className="button button-outline" disabled={busy}
                onClick={() => setEditing(editing === item.id ? null : item.id)}>{editing === item.id ? t("Close editor", "أغلق المحرر") : t("Edit questions", "عدّل الأسئلة")}</button>
              <button type="button" className="button button-outline" disabled={busy}
                onClick={() => void action(() => loadSubmissions(item.id))}>{t("Load submissions", "عرض الإجابات")}</button>
            </div>
            {editing === item.id && <AssessmentBuilder locale={locale} busy={busy} initial={item}
              onSave={(payload) => updateAssessment(item.id, payload)} onCancel={() => setEditing(null)} />}
            {submissions[item.id]?.length === 0 && <p>{t("No submissions yet.", "لا توجد إجابات بعد.")}</p>}
            {submissions[item.id] && submissions[item.id].length > 0 && <GradeDesk locale={locale} assignment={item} submissions={submissions[item.id]} onGrade={grade} />}
          </> : <StudentAssessment locale={locale} item={item} submission={completed} offset={offset} busy={busy}
            onStart={() => void action(async () => { await post(`${learning}/assignments/${item.id}/start`, {}); await reload(); })}
            onSubmit={(answers, paste) => submitAnswers(item, answers, paste)} />}
        </details>;
      })}
    </>}
  </section>;
}

export function Tickets({ locale, teacher = false }: { locale: Locale; teacher?: boolean }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const path = `${teacher ? admin : learning}/tickets`;
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [current, setCurrent] = useState<Ticket | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    get<{ tickets: Ticket[] }>(path, { signal: controller.signal })
      .then((result) => setTickets(result.tickets))
      .catch(() => { if (!controller.signal.aborted) setError(localized(locale, "Support requests could not be loaded.", "تعذّر تحميل طلبات المساعدة.")); });
    return () => controller.abort();
  }, [locale, path]);

  async function run(task: () => Promise<{ ticket: Ticket }>) {
    setBusy(true);
    setError("");
    try {
      const { ticket } = await task();
      setCurrent(ticket);
      setTickets((before) => [ticket, ...before.filter((item) => item.id !== ticket.id)]);
    } catch {
      setError(t("The support request could not be saved or opened.", "تعذّر حفظ طلب المساعدة أو فتحه."));
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const body = String(fields.get("body") ?? "").trim();
    const subject = String(fields.get("subject") ?? "").trim();
    void run(async () => {
      const result = current
        ? await post<{ ticket: Ticket }>(`${path}/${current.id}/messages`, { body })
        : await post<{ ticket: Ticket }>(path, { subject, body });
      form.reset();
      return result;
    });
  }

  return <section className="panel cms-editor" aria-labelledby="tickets-title">
    <h2 id="tickets-title">{t("Private support", "مساعدة خاصة")}</h2>
    {error && <p role="alert" className="error">{error}</p>}
    {tickets.length === 0 && <p>{t("No support requests yet.", "لا توجد طلبات مساعدة بعد.")}</p>}
    <ul className="ticket-list">{tickets.map((ticket) => <li key={ticket.id}>
      <button type="button" className="button button-small button-outline" disabled={busy} onClick={() =>
        void run(() => get<{ ticket: Ticket }>(`${path}/${ticket.id}`))}>{teacher ? `${ticket.studentName} · ` : ""}{ticket.subject}</button>
    </li>)}</ul>
    {current && <div className="cms-course">
      <div className="split-title"><h3>{current.subject}</h3><button type="button" className="button button-small button-outline"
        disabled={busy} onClick={() => setCurrent(null)}>{t("Back to requests", "ارجع للطلبات")}</button></div>
      {current.messages?.map((message) => <article key={message.id}>
        <strong>{message.sender === "teacher" ? t("Teacher", "المدرّس") : t("Student", "الطالب")}</strong>
        <p className="learning-text">{message.body}</p>
      </article>)}
      {teacher && <button type="button" className="button button-small button-outline" disabled={busy}
        onClick={() => void run(() => post<{ ticket: Ticket }>(`${path}/${current.id}/status`,
          { status: current.status === "open" ? "closed" : "open" }))}>
        {current.status === "open" ? t("Close request", "أغلق الطلب") : t("Reopen request", "افتح الطلب مجدداً")}</button>}
    </div>}
    {((!current && !teacher) || current?.status === "open") &&
      <form className="form" onSubmit={submit} key={current?.id ?? "new"}>
        {!current && <label>{t("Subject", "الموضوع")}<input name="subject" maxLength={160} required /></label>}
        <label>{t("Message", "الرسالة")}<textarea name="body" rows={3} maxLength={4000} required /></label>
        <button className="button button-primary" disabled={busy}>{current ? t("Send reply", "أرسل الرد") : t("Open support request", "افتح طلب مساعدة")}</button>
      </form>}
  </section>;
}
