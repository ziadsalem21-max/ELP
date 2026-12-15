"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArchiveRestore, CheckCircle2, Lock, Trash2, Undo2, X } from "lucide-react";
import { ApiError, get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import { AccessPanel, ReleaseBar, RetakePanel } from "./learning-access";
import { AssessmentBuilder, type AssessmentPayload } from "./learning-builder";
import { StudentAssessment, type Integrity } from "./learning-exam";
import { GradeDesk } from "./learning-grade";
import type { Answer, Assignment, StudentSubmission, Submission } from "./learning-model";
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
export type LearningData = { announcements: Announcement[]; assignments: Assignment[]; submissions?: StudentSubmission[]; serverNow?: string };

const learning = "/api/v1/learning";
const admin = "/api/v1/admin/learning";

const LAST_KEY = "ziad-learning-last";
type Last = { assignmentId: string; submissionId?: string };
function rememberLast(value: Last) {
  try { sessionStorage.setItem(LAST_KEY, JSON.stringify(value)); } catch { /* storage unavailable: nothing to restore */ }
}
function readLast(): Last | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(LAST_KEY) ?? "null");
    return value && typeof value.assignmentId === "string" ? { assignmentId: value.assignmentId, submissionId: typeof value.submissionId === "string" ? value.submissionId : undefined } : null;
  } catch { return null; }
}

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
  /** Re-reads the student's data, e.g. when a scheduled release time arrives. Errors are ignored: the next visit retries. */
  const refresh = () => { void reload().catch(() => undefined); };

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
  async function submit(item: Assignment, answers: Answer[], pasteAttempts: number[], signals: Integrity) {
    await post(`${learning}/assignments/${item.id}/submit`, { answers, pasteAttempts, ...signals });
    await reload();
    setNotice(t("Answers submitted.", "تم تسليم الإجابات."));
  }

  return { data, busy, notice, error, offset, start, submit, refresh };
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
  const [confirm, dialog] = useConfirm();
  /** The green "Published" banner stays until dismissed; the matching card is highlighted and scrolled into view. */
  const [banner, setBanner] = useState<{ id: string; year: number } | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const [createOpen, setCreateOpen] = useState(false);
  const [createNonce, setCreateNonce] = useState(0);
  const [focus, setFocus] = useState<{ assignmentId: string; submissionId: string } | null>(null);
  const restored = useRef(false);
  const [undoMessage, setUndoMessage] = useState<{ id: string; text: string } | null>(null);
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

  /** Deep link from the student summary: ?submission=<id> opens that assessment with the submission selected. */
  useEffect(() => {
    if (!teacher || !data || focus) return;
    const wanted = new URLSearchParams(window.location.search).get("submission");
    if (!wanted || !/^[0-9a-f-]{36}$/i.test(wanted)) return;
    let live = true;
    (async () => {
      for (const item of data.assignments.filter((entry) => !entry.deletedAt && (entry.submissionCount ?? 0) > 0)) {
        const result = await get<{ submissions: Submission[] }>(`${admin}/assignments/${item.id}/submissions`).catch(() => null);
        if (!live || !result) continue;
        if (result.submissions.some((entry) => entry.id === wanted)) {
          setSubmissions((previous) => ({ ...previous, [item.id]: result.submissions }));
          setOpened((before) => new Set(before).add(item.id));
          setFocus({ assignmentId: item.id, submissionId: wanted });
          setHighlight(item.id);
          // The link is consumed: a refresh must not light it up again (the last-opened memory takes over).
          const url = new URL(window.location.href);
          url.searchParams.delete("submission");
          window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
          rememberLast({ assignmentId: item.id, submissionId: wanted });
          return;
        }
      }
    })();
    return () => { live = false; };
  }, [teacher, data, focus]);

  /** On refresh, reopen the assessment and submission that were open, without a highlight. */
  useEffect(() => {
    if (!teacher || !data || restored.current) return;
    if (new URLSearchParams(window.location.search).get("submission")) return;
    restored.current = true;
    const last = readLast();
    if (!last || !data.assignments.some((entry) => entry.id === last.assignmentId && !entry.deletedAt)) return;
    setOpened((before) => new Set(before).add(last.assignmentId));
    if (!last.submissionId) return;
    void get<{ submissions: Submission[] }>(`${admin}/assignments/${last.assignmentId}/submissions`).then((result) => {
      setSubmissions((previous) => ({ ...previous, [last.assignmentId]: result.submissions }));
      if (result.submissions.some((entry) => entry.id === last.submissionId)) setFocus({ assignmentId: last.assignmentId, submissionId: last.submissionId! });
    }).catch(() => undefined);
  }, [teacher, data]);

  useEffect(() => {
    if (!highlight) return;
    const node = document.getElementById(`lx-assess-${highlight}`);
    if (!node) return;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    node.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "center" });
  }, [highlight, data]);

  /** The highlight is a pointer, not a state: it fades after about four seconds (the "Published" banner stays). */
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(null), 4000);
    return () => clearTimeout(timer);
  }, [highlight]);

  function showPublished(id: string, year: number) {
    setBanner({ id, year });
    setHighlight(id);
    setOpened((before) => new Set(before).add(id));
    setUndoMessage(null);
  }

  /** Builder errors are shown inside the builder, so these helpers rethrow instead of using action(). */
  async function createAssessment(payload: AssessmentPayload, key: string) {
    setNotice("");
    setBusy(true);
    try {
      const result = await post<{ assignment: Assignment }>(`${admin}/assignments`, payload, { "Idempotency-Key": key });
      await reload();
      setCreateOpen(false);
      setCreateNonce((value) => value + 1);
      setNotice(t("Assessment saved.", "تم حفظ التقييم."));
      if (payload.publish) showPublished(result.assignment.id, payload.year);
      else { setHighlight(result.assignment.id); setOpened((before) => new Set(before).add(result.assignment.id)); }
    } finally { setBusy(false); }
  }

  async function updateAssessment(id: string, payload: AssessmentPayload, wasPublished: boolean) {
    setNotice("");
    setBusy(true);
    try {
      await post(`${admin}/assignments/${id}/update`, payload);
      await reload();
      setEditing(null);
      setNotice(t("Assessment updated.", "تم تعديل التقييم."));
      if (payload.publish && !wasPublished) showPublished(id, payload.year);
    } finally { setBusy(false); }
  }

  async function publish(item: Assignment) {
    const ok = await confirm({
      title: t(`Publish ${item.title.en} to all Year ${item.year} students now?`, `نشر ${item.title.ar} لكل طلاب السنة ${item.year} الآن؟`),
      body: t("Students will see it immediately. You can undo this until the first student starts it.", "الطلاب هيشوفوه فوراً. تقدر تتراجع لحد ما أول طالب يبدأه."),
      confirmLabel: t("Publish now", "انشر الآن"), cancelLabel: t("Not yet", "مش دلوقتي"),
    });
    if (!ok) return;
    await action(async () => {
      await post(`${admin}/assignments/${item.id}/publish`, {});
      await reload();
      showPublished(item.id, item.year);
    });
  }

  async function unpublish(item: Assignment) {
    const ok = await confirm({
      title: t(`Undo publishing "${item.title.en}"?`, `التراجع عن نشر "${item.title.ar}"؟`),
      body: t("It goes back to draft and Year students stop seeing it.", "هيرجع مسودة والطلاب مش هيشوفوه."),
      confirmLabel: t("Undo publish", "تراجع عن النشر"), cancelLabel: t("Keep it published", "خلّيه منشوراً"),
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    try {
      await post(`${admin}/assignments/${item.id}/unpublish`, {});
      await reload();
      setBanner((current) => current?.id === item.id ? null : current);
      setNotice(t("Publishing undone. It is a draft again.", "تم التراجع عن النشر. رجع مسودة."));
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === "assignment_has_activity") {
        await reload().catch(() => undefined);
        setUndoMessage({ id: item.id, text: t("A student has already started or submitted this, so publishing can no longer be undone.", "في طالب بدأه أو سلّمه بالفعل، فلا يمكن التراجع عن النشر.") });
      } else setError(t("The action could not be completed. Check your access and your entries, then try again.", "تعذّر حفظ الإجراء. راجع صلاحياتك والبيانات ثم حاول مرة أخرى."));
    } finally { setBusy(false); }
  }

  async function remove(item: Assignment) {
    const submitted = item.submissionCount ?? 0;
    const ok = await confirm({
      title: t(`Delete "${item.title.en}"?`, `حذف "${item.title.ar}"؟`),
      body: <>
        <p>{item.publishedAt ? t("Students stop seeing it right away and cannot start or submit it.", "الطلاب مش هيشوفوه فوراً ومش هيقدروا يبدؤوه أو يسلّموه.") : t("This draft moves to the Deleted list.", "المسودة هتنتقل لقائمة المحذوفات.")}</p>
        <p>{submitted > 0 ? t(`${submitted} student${submitted === 1 ? " has" : "s have"} already submitted it. Their work is kept.`, `${submitted} طالب سلّموه بالفعل. إجاباتهم هتتحفظ.`) : t("No student has submitted it yet.", "لا يوجد طالب سلّمه بعد.")}</p>
        <p>{t("You can restore it from Deleted for 30 days. After that it is removed permanently, with all submissions and grades.", "تقدر ترجّعه من المحذوفات لمدة 30 يوماً. بعدها بيتحذف نهائياً مع كل الإجابات والدرجات.")}</p></>,
      confirmLabel: t("Delete", "احذف"), cancelLabel: t("Keep it", "احتفظ به"), tone: "danger",
    });
    if (!ok) return;
    await action(async () => {
      await post(`${admin}/assignments/${item.id}/delete`, {});
      await reload();
      setBanner((current) => current?.id === item.id ? null : current);
      setEditing((current) => current === item.id ? null : current);
    }, t("Moved to Deleted. You can restore it for 30 days.", "اتنقل للمحذوفات. تقدر ترجّعه لمدة 30 يوماً."));
  }

  function restore(item: Assignment) {
    return action(async () => {
      await post(`${admin}/assignments/${item.id}/restore`, {});
      await reload();
      setHighlight(item.id);
    }, t("Restored.", "تم الاسترجاع."));
  }

  /** Resolves when the server accepted the answers; rejects so the exam view can show its own message. */
  async function submitAnswers(item: Assignment, answers: Answer[], pasteAttempts: number[], signals: Integrity) {
    await post(`${learning}/assignments/${item.id}/submit`, { answers, pasteAttempts, ...signals });
    await reload();
    setNotice(t("Answers submitted.", "تم تسليم الإجابات."));
  }

  function loadSubmissions(id: string) {
    return get<{ submissions: Submission[] }>(`${admin}/assignments/${id}/submissions`)
      .then((result) => setSubmissions((previous) => ({ ...previous, [id]: result.submissions })));
  }

  async function overrideMark(submission: Submission, key: string, marks: number | null) {
    const result = await post<{ submission: Submission }>(`${admin}/submissions/${submission.id}/override`, { key, marks });
    return result.submission;
  }

  /** Marks / review release for all marked, selected or everyone. Replaces the loaded submissions with the server's fresh ones. */
  async function releaseResults(item: Assignment, what: "marks" | "review", action: "release" | "hide", target: "marked" | "selected" | "all", ids: string[]) {
    const result = await post<{ changed: number; assignment: Assignment; submissions: Submission[] }>(
      `${admin}/assignments/${item.id}/release`, { what, action, target, submissionIds: ids });
    setSubmissions((before) => ({ ...before, [item.id]: result.submissions }));
    await reload();
    return { changed: result.changed };
  }

  async function removeAccepted(item: Assignment, index: number, wording: string, dryRun: boolean) {
    const result = await post<{ changed: number; dryRun: boolean; assignment?: Assignment; submissions?: Submission[] }>(
      `${admin}/assignments/${item.id}/unaccept-answer`, { index, wording, dryRun });
    if (!result.dryRun && result.assignment && result.submissions) {
      setData((before) => before ? { ...before, assignments: before.assignments.map((entry) => entry.id === item.id ? { ...entry, ...result.assignment } : entry) } : before);
      setSubmissions((before) => ({ ...before, [item.id]: result.submissions! }));
    }
    return { changed: result.changed, submissions: result.submissions };
  }

  async function acceptAnswer(item: Assignment, submission: Submission, index: number) {
    const result = await post<{ changed: number; assignment: Assignment; submissions: Submission[] }>(
      `${admin}/assignments/${item.id}/accept-answer`, { submissionId: submission.id, index });
    setData((before) => before ? { ...before, assignments: before.assignments.map((entry) => entry.id === item.id ? { ...entry, ...result.assignment } : entry) } : before);
    setSubmissions((before) => ({ ...before, [item.id]: result.submissions }));
    return { changed: result.changed, submissions: result.submissions };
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
    {dialog}
    {banner && <div className="lx-banner" role="status">
      <CheckCircle2 size={22} aria-hidden />
      <p><strong>{t(`Published — Year ${banner.year} students can see it now`, `تم النشر — طلاب السنة ${banner.year} يقدروا يشوفوه دلوقتي`)}</strong></p>
      <button type="button" className="lx-icon" aria-label={t("Dismiss", "إغلاق")} onClick={() => setBanner(null)}><X size={16} aria-hidden /></button>
    </div>}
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
      {teacher && <details className="cms-course" open={createOpen} onToggle={(event) => setCreateOpen(event.currentTarget.open)}>
        <summary>{t("Create an assessment", "أنشئ تقييماً")}</summary>
        <AssessmentBuilder key={createNonce} locale={locale} busy={busy} onSave={createAssessment} />
      </details>}
      {data.assignments.filter((item) => !item.deletedAt).length === 0 && <p>{t("No assessments yet.", "لا توجد تقييمات بعد.")}</p>}
      {data.assignments.filter((item) => !item.deletedAt).map((item) => {
        const completed = data.submissions?.find((submission) => submission.assignmentId === item.id);
        const untouched = (item.attemptCount ?? 0) === 0 && (item.submissionCount ?? 0) === 0;
        return <details className={`cms-course${highlight === item.id ? " lx-highlight" : ""}`} key={item.id} id={`lx-assess-${item.id}`}
          open={opened.has(item.id)} onToggle={(event) => {
            const isOpen = event.currentTarget.open;
            if (teacher && isOpen) rememberLast({ assignmentId: item.id });
            setOpened((before) => { if (before.has(item.id) === isOpen) return before; const next = new Set(before); if (isOpen) next.add(item.id); else next.delete(item.id); return next; });
          }}>
          <summary>{item.title[locale]}{item.durationMinutes ? ` · ${item.durationMinutes} ${t("min", "د")}` : ""}
            {teacher && <> <span className={`lx-chip ${item.publishedAt ? "lx-chip-ok" : ""}`}>{item.publishedAt ? t(`Published · Year ${item.year}`, `منشور · السنة ${item.year}`) : t(`Draft · Year ${item.year}`, `مسودة · السنة ${item.year}`)}</span>
            {item.audience === "limited" && <> <span className="lx-chip"><Lock size={12} aria-hidden />&nbsp;{t(`Limited · ${item.audienceCount ?? 0}`, `محدود · ${item.audienceCount ?? 0}`)}</span></>}
            {item.retakeOf && <> <span className="lx-chip">{t("Retake", "إعادة")}</span></>}</>}</summary>
          <p className="learning-text">{item.instructions[locale]}</p>
          {item.dueAt && <p>{t("Deadline", "الموعد النهائي")} <bdi>{prettyDate(locale, item.dueAt)}</bdi></p>}
          {teacher ? <>
            <div className="cms-actions">
              {!item.publishedAt && <button type="button" className="button button-outline" disabled={busy} onClick={() => void publish(item)}>{t("Publish assessment", "انشر التقييم")}</button>}
              {item.publishedAt && untouched && <button type="button" className="button button-outline" disabled={busy} onClick={() => void unpublish(item)}><Undo2 size={16} aria-hidden />{t("Undo publish", "تراجع عن النشر")}</button>}
              <button type="button" className="button button-outline" disabled={busy}
                onClick={() => setEditing(editing === item.id ? null : item.id)}>{editing === item.id ? t("Close editor", "أغلق المحرر") : t("Edit questions", "عدّل الأسئلة")}</button>
              <button type="button" className="button button-outline" disabled={busy}
                onClick={() => void action(() => loadSubmissions(item.id))}>{t("Load submissions", "عرض الإجابات")}</button>
              <button type="button" className="button button-outline lx-danger-button" disabled={busy} onClick={() => void remove(item)}><Trash2 size={16} aria-hidden />{t("Delete", "حذف")}</button>
            </div>
            {item.publishedAt && !untouched && <p className="lx-hint">{t("Publishing can no longer be undone because a student has started or submitted this.", "لا يمكن التراجع عن النشر لأن طالباً بدأ هذا التقييم أو سلّمه.")}</p>}
            <AccessPanel key={`${item.id}-${item.audience}-${item.marksRelease}-${item.reviewRelease}-${item.reviewShowAnswers}-${item.marksReleaseAt}-${item.reviewReleaseAt}-${item.audienceCount}`}
              locale={locale} item={item} all={data.assignments} now={Date.now() + offset}
              onSaved={async (message) => { await reload(); setNotice(message); }} />
            {item.publishedAt && <RetakePanel locale={locale} item={item} all={data.assignments} now={Date.now() + offset}
              onCreated={async (created) => {
                await reload();
                setNotice(t("Retake created. It is limited to the students you chose.", "تم إنشاء الإعادة. هي متاحة للطلاب اللي اخترتهم بس."));
                setHighlight(created.id);
                setOpened((before) => new Set(before).add(created.id));
              }} />}
            {item.publishedAt && <ReleaseBar locale={locale} item={item} submissions={submissions[item.id]} all={data.assignments} now={Date.now() + offset}
              onLoad={() => loadSubmissions(item.id)} onRelease={(what, action, target, ids) => releaseResults(item, what, action, target, ids)} />}
            {undoMessage?.id === item.id && <p role="alert" className="error">{undoMessage.text}</p>}
            {editing === item.id && <AssessmentBuilder locale={locale} busy={busy} initial={item}
              onSave={(payload) => updateAssessment(item.id, payload, !!item.publishedAt)} onCancel={() => setEditing(null)} />}
            {submissions[item.id]?.length === 0 && <p>{t("No submissions yet.", "لا توجد إجابات بعد.")}</p>}
            {submissions[item.id] && submissions[item.id].length > 0 && <GradeDesk locale={locale} assignment={item} submissions={submissions[item.id]} onGrade={grade} focusId={focus?.assignmentId === item.id ? focus.submissionId : undefined}
              onOverride={overrideMark} onAccept={(submission, index) => acceptAnswer(item, submission, index)}
              onUnaccept={(index, wording, dryRun) => removeAccepted(item, index, wording, dryRun)}
              onSelect={(submissionId) => rememberLast({ assignmentId: item.id, submissionId })} />}
          </> : <StudentAssessment locale={locale} item={item} submission={completed} offset={offset} busy={busy}
            onStart={() => void action(async () => { await post(`${learning}/assignments/${item.id}/start`, {}); await reload(); })}
            onSubmit={(answers, paste, signals) => submitAnswers(item, answers, paste, signals)} />}
        </details>;
      })}
      {teacher && data.assignments.some((item) => item.deletedAt) && <details className="cms-course lx-deleted">
        <summary>{t(`Deleted (${data.assignments.filter((item) => item.deletedAt).length})`, `المحذوفات (${data.assignments.filter((item) => item.deletedAt).length})`)}</summary>
        <ul className="lx-deleted-list">
          {data.assignments.filter((item) => item.deletedAt).map((item) => <li key={item.id}>
            <div>
              <strong>{item.title[locale]}</strong>
              <p className="lx-hint">{t(`Year ${item.year} · ${item.submissionCount ?? 0} submission${item.submissionCount === 1 ? "" : "s"} kept`, `السنة ${item.year} · ${item.submissionCount ?? 0} تسليم محفوظ`)}
                {" · "}{t("deleted on", "حُذف في")} <bdi>{prettyDate(locale, item.deletedAt!)}</bdi>
                {" · "}{t("removed permanently on", "يُحذف نهائياً في")} <bdi>{item.purgeAt ? prettyDate(locale, item.purgeAt) : ""}</bdi></p>
            </div>
            <button type="button" className="button button-small button-outline" disabled={busy} onClick={() => void restore(item)}><ArchiveRestore size={15} aria-hidden />{t("Restore", "استرجاع")}</button>
          </li>)}
        </ul>
      </details>}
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
