"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronDown, Lock, Search, Undo2, Users, X } from "lucide-react";
import { ApiError, get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import type { Assignment, ReleaseMode, Submission } from "./learning-model";
import "./learning.css";

type Translate = (en: string, ar: string) => string;
const admin = "/api/v1/admin/learning";

export type Person = { userId: string; publicId: string; name: string };
export type ResultsValue = {
  marksRelease: ReleaseMode; marksReleaseAt: string; reviewRelease: ReleaseMode; reviewReleaseAt: string; reviewShowAnswers: boolean;
};
export type ResultsPayload = {
  marksRelease: ReleaseMode; marksReleaseAt: string | null; reviewRelease: ReleaseMode; reviewReleaseAt: string | null; reviewShowAnswers: boolean;
};

/** Q1: new assessments hold their results until the teacher releases them, for every kind. */
export const defaultResults: ResultsValue = {
  marksRelease: "manual", marksReleaseAt: "", reviewRelease: "manual", reviewReleaseAt: "", reviewShowAnswers: true,
};

function toLocalInput(value: string | null | undefined) {
  if (!value) return "";
  const date = new Date(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function resultsFrom(item: Assignment): ResultsValue {
  return {
    marksRelease: item.marksRelease ?? "manual", marksReleaseAt: toLocalInput(item.marksReleaseAt),
    reviewRelease: item.reviewRelease ?? "manual", reviewReleaseAt: toLocalInput(item.reviewReleaseAt),
    reviewShowAnswers: item.reviewShowAnswers ?? true,
  };
}

/** Problems the server would reject, so the teacher sees them before saving. */
export function resultsProblems(value: ResultsValue, t: Translate) {
  const out: string[] = [];
  if (value.marksRelease === "at" && !value.marksReleaseAt) out.push(t("Choose the date and time when marks appear.", "اختار تاريخ ووقت ظهور الدرجات."));
  if (value.reviewRelease === "at" && !value.reviewReleaseAt) out.push(t("Choose the date and time when the review opens.", "اختار تاريخ ووقت فتح المراجعة."));
  return out;
}

export function resultsPayload(value: ResultsValue): ResultsPayload {
  return {
    marksRelease: value.marksRelease, marksReleaseAt: value.marksRelease === "at" && value.marksReleaseAt ? new Date(value.marksReleaseAt).toISOString() : null,
    reviewRelease: value.reviewRelease, reviewReleaseAt: value.reviewRelease === "at" && value.reviewReleaseAt ? new Date(value.reviewReleaseAt).toISOString() : null,
    reviewShowAnswers: value.reviewShowAnswers,
  };
}

const when = (locale: Locale, value: string | Date) => new Intl.DateTimeFormat(locale === "ar" ? "ar-EG" : "en-GB", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Cairo",
}).format(new Date(value));

function ModeGroup({ name, legend, hint, mode, at, onMode, onAt, t }: {
  name: string; legend: string; hint?: string; mode: ReleaseMode; at: string; onMode: (mode: ReleaseMode) => void; onAt: (value: string) => void; t: Translate;
}) {
  const options: { key: ReleaseMode; label: string }[] = [
    { key: "now", label: t("Show now", "اعرضها دلوقتي") },
    { key: "at", label: t("Show at a date and time", "اعرضها في وقت محدد") },
    { key: "manual", label: t("Show when I release", "اعرضها لما أنا أفتحها") },
  ];
  return <fieldset className="lx-mode">
    <legend>{legend}</legend>
    {hint && <p className="lx-hint">{hint}</p>}
    <div className="lx-mode-options" role="radiogroup" aria-label={legend}>
      {options.map((option) => <label key={option.key} className={`lx-mode-option${mode === option.key ? " lx-on" : ""}`}>
        <input type="radio" name={name} checked={mode === option.key} onChange={() => onMode(option.key)} />
        <span>{option.label}</span>
      </label>)}
    </div>
    {mode === "at" && <label className="lx-field lx-mode-date"><span>{t("Date and time (this device’s time zone)", "التاريخ والوقت (بتوقيت هذا الجهاز)")}</span>
      <input type="datetime-local" value={at} onChange={(event) => onAt(event.target.value)} aria-label={`${legend}: ${t("date and time", "التاريخ والوقت")}`} /></label>}
    {mode === "at" && <p className="lx-hint">{t("Students see a countdown until then.", "الطلاب هيشوفوا عدّاد تنازلي لحد الوقت ده.")}</p>}
  </fieldset>;
}

/** The "Results" section: two independent switches and the "show correct answers" tick box. */
export function ResultsFields({ value, onChange, locale }: { value: ResultsValue; onChange: (next: ResultsValue) => void; locale: Locale }) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const id = useRef(`r${Math.random().toString(36).slice(2, 8)}`).current;
  return <section className="lx-section" aria-label={t("Results", "النتائج")}>
    <h4>{t("Results", "النتائج")}</h4>
    <p className="lx-hint">{t("Until you release them, students see only “Submitted ✓”. The review can never open before the marks.", "لحد ما تفتحها، الطالب بيشوف بس «تم التسليم ✓». والمراجعة مبتفتحش قبل الدرجات.")}</p>
    <ModeGroup name={`${id}-marks`} legend={t("Marks", "الدرجات")} mode={value.marksRelease} at={value.marksReleaseAt} t={t}
      onMode={(marksRelease) => onChange({ ...value, marksRelease })} onAt={(marksReleaseAt) => onChange({ ...value, marksReleaseAt })} />
    <ModeGroup name={`${id}-review`} legend={t("Review of answers", "مراجعة الإجابات")} t={t}
      hint={t("Each question, the student’s answer, right or wrong, marks and your feedback.", "كل سؤال وإجابة الطالب وصح أو غلط والدرجات وملاحظاتك.")}
      mode={value.reviewRelease} at={value.reviewReleaseAt}
      onMode={(reviewRelease) => onChange({ ...value, reviewRelease })} onAt={(reviewReleaseAt) => onChange({ ...value, reviewReleaseAt })} />
    <label className="check-label lx-check"><input type="checkbox" checked={value.reviewShowAnswers}
      onChange={(event) => onChange({ ...value, reviewShowAnswers: event.target.checked })} />
      {t("Show correct answers in the review", "اعرض الإجابات الصحيحة في المراجعة")}</label>
    <p className="lx-hint">{t("Includes accepted answers and the model answers for novel and writing questions.", "تشمل الإجابات المقبولة والإجابات النموذجية لأسئلة القصة والكتابة.")}</p>
  </section>;
}

/** Student picker: search by ID or name, filtered by year; chips for the chosen students. */
export function AudiencePicker({ locale, year, people, onAdd, onRemove, disabled = false, label }: {
  locale: Locale; year: number; people: Person[]; onAdd: (person: Person) => void; onRemove: (person: Person) => void; disabled?: boolean; label?: string;
}) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Person[]>([]);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      get<{ students: (Person & { year: number })[] }>(`${admin}/students?year=${year}&q=${encodeURIComponent(query.trim())}`, { signal: controller.signal })
        .then((result) => { setFound(result.students); setFailed(false); })
        .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, year, open]);
  const chosen = new Set(people.map((person) => person.userId));
  const options = found.filter((person) => !chosen.has(person.userId));
  return <div className="lx-people">
    <span className="lx-list-title">{label ?? t("Students", "الطلاب")}</span>
    {people.length === 0 && <p className="lx-hint">{t("No students chosen yet.", "لم يتم اختيار طلاب بعد.")}</p>}
    {people.length > 0 && <ul className="lx-person-chips" aria-label={t("Chosen students", "الطلاب المختارون")}>
      {people.map((person) => <li key={person.userId}>
        <span><bdi>{person.name}</bdi> <bdi className="lx-hint">{person.publicId}</bdi></span>
        <button type="button" className="lx-icon-sm" disabled={disabled} aria-label={`${t("Remove", "إزالة")} ${person.name}`} onClick={() => onRemove(person)}><X size={14} aria-hidden /></button>
      </li>)}
    </ul>}
    <label className="lx-search"><Search size={16} aria-hidden />
      <input value={query} disabled={disabled} placeholder={t(`Search Year ${year} students by ID or name`, `ابحث عن طلاب السنة ${year} بالرقم أو الاسم`)}
        aria-label={t("Search students by ID or name", "ابحث عن الطلاب بالرقم أو الاسم")}
        onFocus={() => setOpen(true)} onChange={(event) => { setOpen(true); setQuery(event.target.value); }} /></label>
    {open && <div className="lx-results-box" role="listbox" aria-label={t("Matching students", "الطلاب المطابقون")}>
      {failed && <p className="error" role="alert">{t("The student list could not be loaded.", "تعذّر تحميل قائمة الطلاب.")}</p>}
      {!failed && options.length === 0 && <p className="lx-hint">{t("No other students match.", "لا يوجد طلاب آخرون مطابقون.")}</p>}
      {options.map((person) => <button type="button" role="option" aria-selected={false} key={person.userId} className="lx-pick-option" disabled={disabled}
        onClick={() => onAdd(person)}><bdi>{person.name}</bdi><bdi className="lx-hint">{person.publicId}</bdi></button>)}
      <button type="button" className="button button-small button-outline" onClick={() => setOpen(false)}>{t("Done", "تم")}</button>
    </div>}
  </div>;
}

export function AudienceMode({ value, onChange, locale }: { value: "everyone" | "limited"; onChange: (next: "everyone" | "limited") => void; locale: Locale }) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const id = useRef(`a${Math.random().toString(36).slice(2, 8)}`).current;
  return <fieldset className="lx-mode">
    <legend className="lx-sr">{t("Who can take it", "مين يقدر يحله")}</legend>
    <div className="lx-mode-options" role="radiogroup" aria-label={t("Who can take it", "مين يقدر يحله")}>
      <label className={`lx-mode-option${value === "everyone" ? " lx-on" : ""}`}><input type="radio" name={id} checked={value === "everyone"} onChange={() => onChange("everyone")} />
        <span><Users size={15} aria-hidden /> {t("Everyone in the year", "كل طلاب السنة")}</span></label>
      <label className={`lx-mode-option${value === "limited" ? " lx-on" : ""}`}><input type="radio" name={id} checked={value === "limited"} onChange={() => onChange("limited")} />
        <span><Lock size={15} aria-hidden /> {t("Limited access", "وصول محدود")}</span></label>
    </div>
    {value === "limited" && <p className="lx-hint">{t("Only the students you choose see it. Anyone else gets “not found”, even with the link.", "الطلاب اللي تختارهم بس هيشوفوه. أي حد تاني هيطلعله «غير موجود» حتى لو معاه الرابط.")}</p>}
  </fieldset>;
}

/** The two sections for the builder (new assessments): Results and Who can take it. */
export function AccessSection({ locale, year, results, onResults, audience, onAudience, people, onAdd, onRemove }: {
  locale: Locale; year: number; results: ResultsValue; onResults: (next: ResultsValue) => void;
  audience: "everyone" | "limited"; onAudience: (next: "everyone" | "limited") => void;
  people: Person[]; onAdd: (person: Person) => void; onRemove: (person: Person) => void;
}) {
  return <>
    <ResultsFields locale={locale} value={results} onChange={onResults} />
    <section className="lx-section">
      <h4>{localized(locale, "Who can take it", "مين يقدر يحله")}</h4>
      <AudienceMode locale={locale} value={audience} onChange={onAudience} />
      {audience === "limited" && <AudiencePicker locale={locale} year={year} people={people} onAdd={onAdd} onRemove={onRemove} />}
    </section>
  </>;
}

function errorText(error: unknown, t: Translate) {
  const code = error instanceof ApiError ? error.code : "";
  switch (code) {
    case "learning_audience_empty": return t("Limited access needs at least one student before it can be published.", "الوصول المحدود محتاج طالب واحد على الأقل قبل النشر.");
    case "learning_audience_invalid": return t("One of the students is not in this year.", "أحد الطلاب مش في السنة دي.");
    case "learning_release_date_required": return t("Choose the date and time for the scheduled release.", "اختار تاريخ ووقت الإظهار المجدول.");
    case "learning_due_in_past": return t("The deadline must be in the future.", "لازم يكون الموعد النهائي في المستقبل.");
    case "learning_retake_needs_published": return t("Only a published assessment can be retaken.", "ينفع إعادة التقييم المنشور بس.");
    case "rate_limited": return t("Too many changes. Wait a little and try again.", "تغييرات كتير. استنى شوية وحاول تاني.");
    default: return t("The change could not be saved. Check the fields and try again.", "تعذّر حفظ التغيير. راجع الحقول وحاول تاني.");
  }
}

/** Assessments linked to this one (its original and its retakes) that students can still hand in. */
export function openSiblings(item: Assignment, all: Assignment[], now: number) {
  const root = item.retakeOf ?? item.id;
  return all.filter((other) => !other.deletedAt && other.id !== item.id && (other.id === root || other.retakeOf === root)
    && other.publishedAt && (!other.dueAt || Date.parse(other.dueAt) > now));
}

/** Results and access for an existing assessment: editable at any time, also after publishing. */
export function AccessPanel({ locale, item, all, now, onSaved }: {
  locale: Locale; item: Assignment; all: Assignment[]; now: number; onSaved: (message: string) => Promise<void>;
}) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const [confirm, dialog] = useConfirm();
  const [results, setResults] = useState(() => resultsFrom(item));
  const [audience, setAudience] = useState<"everyone" | "limited">(item.audience ?? "everyone");
  const [members, setMembers] = useState<(Person & { submitted?: boolean })[] | null>(null);
  const [added, setAdded] = useState<Person[]>([]);
  const [removed, setRemoved] = useState<Person[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [opened, setOpened] = useState(false);

  useEffect(() => {
    if (!opened) return;
    let live = true;
    get<{ audience: (Person & { submitted: boolean })[] }>(`${admin}/assignments/${item.id}/audience`)
      .then((result) => { if (live) { setMembers(result.audience); setAdded([]); setRemoved([]); } })
      .catch(() => { if (live) setMessage({ kind: "error", text: t("The student list could not be loaded.", "تعذّر تحميل قائمة الطلاب.") }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, item.id, item.audienceCount]);

  const shown: (Person & { submitted?: boolean })[] = [...(members ?? []).filter((member) => !removed.some((gone) => gone.userId === member.userId)),
    ...added.filter((person) => !(members ?? []).some((member) => member.userId === person.userId))];

  async function removePerson(person: Person & { submitted?: boolean }) {
    if (added.some((entry) => entry.userId === person.userId)) { setAdded((before) => before.filter((entry) => entry.userId !== person.userId)); return; }
    if (person.submitted) {
      const ok = await confirm({
        title: t(`Remove ${person.name}?`, `إزالة ${person.name}؟`),
        body: t("This student already handed work in. After the change they can no longer open it or see their result. The submission stays on your side.", "الطالب ده سلّم بالفعل. بعد التغيير مش هيقدر يفتحه ولا يشوف نتيجته. التسليم هيفضل عندك."),
        confirmLabel: t("Remove student", "أزل الطالب"), cancelLabel: t("Keep", "احتفظ به"), tone: "danger",
      });
      if (!ok) return;
    }
    setRemoved((before) => [...before, person]);
  }

  async function save() {
    const problems = resultsProblems(results, t);
    if (problems.length) { setMessage({ kind: "error", text: problems.join(" ") }); return; }
    const siblings = openSiblings(item, all, now);
    if (results.reviewShowAnswers && results.reviewRelease !== "manual" && item.reviewRelease === "manual" && siblings.length) {
      const ok = await confirm({
        title: t("A linked attempt is still open", "في محاولة مرتبطة لسه مفتوحة"),
        body: t(`Opening the review with correct answers can help students who still have to take “${siblings[0].title.en}”. Continue?`, `فتح المراجعة بالإجابات الصحيحة ممكن يساعد طلاب لسه هيحلوا «${siblings[0].title.ar}». تكمل؟`),
        confirmLabel: t("Continue", "كمّل"), cancelLabel: t("Cancel", "إلغاء"),
      });
      if (!ok) return;
    }
    setBusy(true);
    setMessage(null);
    try {
      if (added.length) await post(`${admin}/assignments/${item.id}/audience`, { add: added.map((person) => person.userId) });
      await post(`${admin}/assignments/${item.id}/settings`, { ...resultsPayload(results), audience });
      if (removed.length) await post(`${admin}/assignments/${item.id}/audience`, { remove: removed.map((person) => person.userId) });
      await onSaved(t("Results and access saved.", "تم حفظ النتائج والوصول."));
      setMessage({ kind: "ok", text: t("Saved ✓", "تم الحفظ ✓") });
    } catch (error) {
      setMessage({ kind: "error", text: errorText(error, t) });
    } finally { setBusy(false); }
  }

  return <details className="cms-course lx-access" onToggle={(event) => { if (event.currentTarget.open) setOpened(true); }}>
    {dialog}
    <summary>{t("Results and who can take it", "النتائج ومين يقدر يحله")}</summary>
    <div className="lx-access-body">
      <ResultsFields locale={locale} value={results} onChange={setResults} />
      <section className="lx-section">
        <h4>{t("Who can take it", "مين يقدر يحله")}</h4>
        <AudienceMode locale={locale} value={audience} onChange={setAudience} />
        {audience === "limited" && <AudiencePicker locale={locale} year={item.year} people={shown} disabled={busy}
          onAdd={(person) => { setRemoved((before) => before.filter((entry) => entry.userId !== person.userId)); if (!(members ?? []).some((member) => member.userId === person.userId)) setAdded((before) => [...before, person]); }}
          onRemove={(person) => void removePerson(person)} />}
        {audience === "limited" && members === null && <p className="lx-hint" role="status">{t("Loading the student list…", "جاري تحميل قائمة الطلاب…")}</p>}
      </section>
      <div className="cms-actions">
        <button type="button" className="button button-primary" disabled={busy} onClick={() => void save()}>{busy ? t("Saving…", "جارٍ الحفظ…") : t("Save results and access", "احفظ النتائج والوصول")}</button>
      </div>
      {message && <p role={message.kind === "error" ? "alert" : "status"} className={message.kind === "error" ? "error" : "notice"}>{message.text}</p>}
    </div>
  </details>;
}

/** "Retake for…": copies a published assessment as limited access for chosen students, with a new deadline. */
export function RetakePanel({ locale, item, all, now, onCreated }: {
  locale: Locale; item: Assignment; all: Assignment[]; now: number; onCreated: (created: Assignment) => Promise<void>;
}) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const [confirm, dialog] = useConfirm();
  const [people, setPeople] = useState<Person[]>([]);
  const [dueAt, setDueAt] = useState("");
  const [duration, setDuration] = useState(item.durationMinutes ? String(item.durationMinutes) : "");
  const [publish, setPublish] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const answersOut = (item.releaseStats?.reviewVisible ?? 0) > 0 && (item.reviewShowAnswers ?? true);
  const anyRetake = all.some((other) => other.retakeOf === item.id && !other.deletedAt);

  async function create() {
    setError("");
    if (!people.length) { setError(t("Choose at least one student.", "اختار طالب واحد على الأقل.")); return; }
    if (!dueAt || Date.parse(dueAt) <= Date.now()) { setError(t("Choose a new deadline in the future.", "اختار موعداً نهائياً جديداً في المستقبل.")); return; }
    if (answersOut) {
      const ok = await confirm({
        title: t("The review with correct answers is already out", "المراجعة بالإجابات الصحيحة اتفتحت بالفعل"),
        body: t(`${item.releaseStats?.reviewVisible} student(s) can already see the correct answers of “${item.title.en}”. A retake has the same questions, so the students who retake it may know the answers.`, `${item.releaseStats?.reviewVisible} طالب يقدروا يشوفوا الإجابات الصحيحة لـ«${item.title.ar}». الإعادة بنفس الأسئلة، فالطلاب ممكن يعرفوا الإجابات.`),
        confirmLabel: t("Create the retake anyway", "أنشئ الإعادة برضه"), cancelLabel: t("Cancel", "إلغاء"), tone: "danger",
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      const result = await post<{ assignment: Assignment }>(`${admin}/assignments/${item.id}/retake`, {
        userIds: people.map((person) => person.userId), dueAt: new Date(dueAt).toISOString(),
        ...(duration ? { durationMinutes: Number(duration) } : { durationMinutes: null }), publish,
      });
      setPeople([]); setDueAt("");
      await onCreated(result.assignment);
    } catch (failure) { setError(errorText(failure, t)); } finally { setBusy(false); }
  }

  return <details className="cms-course lx-access">
    {dialog}
    <summary><Undo2 size={15} aria-hidden /> {t("Retake for…", "إعادة لـ…")}{anyRetake ? ` · ${t("has retakes", "فيه إعادات")}` : ""}</summary>
    <div className="lx-access-body">
      <p className="lx-hint">{t("Copies this assessment as a limited-access item for the students you choose, with a new deadline. Both attempts stay on the student summary.", "بينسخ التقييم ده كتقييم بوصول محدود للطلاب اللي تختارهم بموعد جديد. المحاولتين بيفضلوا ظاهرين في ملخص الطالب.")}</p>
      {answersOut && <p className="error" role="status">{t("Heads up: the review with correct answers is already released for this assessment.", "تنبيه: المراجعة بالإجابات الصحيحة اتفتحت بالفعل للتقييم ده.")}</p>}
      <AudiencePicker locale={locale} year={item.year} people={people} disabled={busy} label={t("Students who retake it", "الطلاب اللي هيعيدوه")}
        onAdd={(person) => setPeople((before) => before.some((entry) => entry.userId === person.userId) ? before : [...before, person])}
        onRemove={(person) => setPeople((before) => before.filter((entry) => entry.userId !== person.userId))} />
      <div className="lx-inline">
        <label className="lx-field"><span>{t("New deadline (this device’s time zone)", "الموعد النهائي الجديد (بتوقيت هذا الجهاز)")}</span>
          <input type="datetime-local" value={dueAt} onChange={(event) => setDueAt(event.target.value)} /></label>
        <label className="lx-field"><span>{t("Time limit in minutes (optional)", "المدة بالدقائق (اختياري)")}</span>
          <input type="number" min={1} max={600} className="lx-marks" value={duration} onChange={(event) => setDuration(event.target.value)} /></label>
      </div>
      <div className="lx-mode-options" role="radiogroup" aria-label={t("After creating", "بعد الإنشاء")}>
        <label className={`lx-mode-option${!publish ? " lx-on" : ""}`}><input type="radio" name={`retake-${item.id}`} checked={!publish} onChange={() => setPublish(false)} /><span>{t("Save as draft", "احفظها كمسودة")}</span></label>
        <label className={`lx-mode-option${publish ? " lx-on" : ""}`}><input type="radio" name={`retake-${item.id}`} checked={publish} onChange={() => setPublish(true)} /><span>{t("Publish now", "انشرها الآن")}</span></label>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="cms-actions"><button type="button" className="button button-primary" disabled={busy} onClick={() => void create()}>{busy ? t("Creating…", "جارٍ الإنشاء…") : t("Create the retake", "أنشئ الإعادة")}</button></div>
    </div>
  </details>;
}

type MenuKind = "marks" | "review";
type Pending = { what: MenuKind; action: "release" | "hide" } | null;

function policyLine(locale: Locale, label: string, mode: ReleaseMode, at: string | null | undefined, visible: number, total: number, tail?: string) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const base = mode === "manual" ? t("held", "محجوبة")
    : mode === "now" ? t("shown to everyone", "ظاهرة للجميع")
      : at && Date.parse(at) > Date.now() ? t(`shows on ${when(locale, at)}`, `هتظهر ${when(locale, at)}`) : t("shown to everyone", "ظاهرة للجميع");
  return `${label}: ${base}${total ? ` · ${t(`${visible} of ${total} released`, `${visible} من ${total} ظاهرة`)}` : ""}${tail ? ` · ${tail}` : ""}`;
}

/** Marking-area strip: status of both switches and the "Release marks / Release review" menus (Classroom style). */
export function ReleaseBar({ locale, item, submissions, all, now, onLoad, onRelease }: {
  locale: Locale; item: Assignment; submissions: Submission[] | undefined; all: Assignment[]; now: number;
  onLoad: () => Promise<void>;
  onRelease: (what: MenuKind, action: "release" | "hide", target: "marked" | "selected" | "all", ids: string[]) => Promise<{ changed: number }>;
}) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const [confirm, dialog] = useConfirm();
  const [pending, setPending] = useState<Pending>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const menus = useRef<Record<string, HTMLDetailsElement | null>>({});
  const stats = item.releaseStats ?? { total: 0, marked: 0, marksVisible: 0, reviewVisible: 0 };
  const total = submissions?.length ?? stats.total;
  const marked = submissions ? submissions.filter((entry) => !entry.needsMarking).length : stats.marked;
  const marksVisible = submissions ? submissions.filter((entry) => entry.marksVisible).length : stats.marksVisible;
  const reviewVisible = submissions ? submissions.filter((entry) => entry.reviewVisible).length : stats.reviewVisible;
  const answers = item.reviewShowAnswers ?? true;

  const close = () => Object.values(menus.current).forEach((menu) => { if (menu) menu.open = false; });

  async function run(what: MenuKind, action: "release" | "hide", target: "marked" | "selected" | "all", ids: string[]) {
    setBusy(true);
    setNote(null);
    try {
      const result = await onRelease(what, action, target, ids);
      const noun = what === "marks" ? t("marks", "الدرجات") : t("review", "المراجعة");
      setNote({
        kind: "ok", text: action === "release"
          ? t(`Released the ${noun} to ${result.changed} student${result.changed === 1 ? "" : "s"}.`, `تم فتح ${noun} لـ ${result.changed} طالب.`)
          : t(`Hid the ${noun} again for ${result.changed} student${result.changed === 1 ? "" : "s"}.`, `تم إخفاء ${noun} تاني عن ${result.changed} طالب.`),
      });
      setPending(null); setPicked(new Set());
    } catch (error) { setNote({ kind: "error", text: errorText(error, t) }); } finally { setBusy(false); }
  }

  /** The warning for a linked attempt that is still open, shown before a review with correct answers goes out. */
  async function reviewWarning() {
    const siblings = openSiblings(item, all, now);
    if (!answers || !siblings.length) return true;
    return confirm({
      title: t("A linked attempt is still open", "في محاولة مرتبطة لسه مفتوحة"),
      body: t(`The review shows the correct answers, and students can still hand in “${siblings[0].title.en}”. Release it anyway?`, `المراجعة بتعرض الإجابات الصحيحة، والطلاب لسه ممكن يسلّموا «${siblings[0].title.ar}». تفتحها برضه؟`),
      confirmLabel: t("Release anyway", "افتحها برضه"), cancelLabel: t("Cancel", "إلغاء"), tone: "danger",
    });
  }

  async function choose(what: MenuKind, action: "release" | "hide", target: "marked" | "selected" | "all") {
    close();
    setNote(null);
    if (target === "selected") {
      if (!submissions) { setBusy(true); try { await onLoad(); } catch { setNote({ kind: "error", text: errorText(null, t) }); setBusy(false); return; } setBusy(false); }
      setPending({ what, action }); setPicked(new Set());
      return;
    }
    const noun = what === "marks" ? t("marks", "الدرجات") : t("review", "المراجعة");
    if (action === "release") {
      if (what === "review" && !(await reviewWarning())) return;
      const count = marked;
      if (count === 0) { setNote({ kind: "error", text: t("No student is fully marked yet.", "لا يوجد طالب اتصحح له كل شيء بعد.") }); return; }
      const ok = await confirm({
        title: t(`Release the ${what === "marks" ? "marks" : "review"} to ${count} marked student${count === 1 ? "" : "s"}?`, `فتح ${noun} لـ ${count} طالب تم تصحيحهم؟`),
        body: what === "review"
          ? t("They will see each question, their answer, right or wrong, marks and your feedback. Their marks are released too.", "هيشوفوا كل سؤال وإجابتهم وصح أو غلط والدرجات وملاحظاتك. والدرجات هتتفتح معاها.")
          : t("They will see their score and your feedback. Students you mark later stay hidden until you release again (or the switch is “now”).", "هيشوفوا درجتهم وملاحظاتك. الطلاب اللي هتصححهم بعد كده هيفضلوا مخفيين لحد ما تفتح تاني (أو لو الاختيار «دلوقتي»)."),
        confirmLabel: t("Release", "افتح"), cancelLabel: t("Cancel", "إلغاء"),
      });
      if (ok) await run(what, "release", "marked", []);
    } else {
      const ok = await confirm({
        title: t(`Hide the ${what === "marks" ? "marks" : "review"} again for everyone?`, `إخفاء ${noun} تاني عن الجميع؟`),
        body: what === "marks" ? t("Students go back to seeing only “Submitted ✓”. The review closes too.", "الطلاب هيرجعوا يشوفوا «تم التسليم ✓» بس. والمراجعة هتتقفل كمان.")
          : t("Students keep their marks but can no longer open the review.", "الطلاب هيحتفظوا بدرجاتهم لكن مش هيقدروا يفتحوا المراجعة."),
        confirmLabel: t("Hide", "أخفِ"), cancelLabel: t("Cancel", "إلغاء"), tone: "danger",
      });
      if (ok) await run(what, "hide", "all", []);
    }
  }

  async function confirmSelected() {
    if (!pending || picked.size === 0) return;
    if (pending.action === "release" && pending.what === "review" && !(await reviewWarning())) return;
    await run(pending.what, pending.action, "selected", [...picked]);
  }

  const menu = (what: MenuKind) => {
    const noun = what === "marks" ? t("marks", "الدرجات") : t("review", "المراجعة");
    return <details className="lx-menu" ref={(node) => { menus.current[what] = node; }}>
      <summary className="button button-small button-outline" aria-haspopup="menu">
        {what === "marks" ? t("Release marks", "افتح الدرجات") : t("Release review", "افتح المراجعة")}<ChevronDown size={15} aria-hidden /></summary>
      <div className="lx-menu-list" role="menu">
        <button type="button" role="menuitem" disabled={busy} onClick={() => void choose(what, "release", "marked")}>{t(`To all marked students (${marked})`, `لكل الطلاب اللي اتصححوا (${marked})`)}</button>
        <button type="button" role="menuitem" disabled={busy || total === 0} onClick={() => void choose(what, "release", "selected")}>{t("To selected students…", "لطلاب محددين…")}</button>
        <button type="button" role="menuitem" disabled={busy || total === 0} onClick={() => void choose(what, "hide", "all")}>{t(`Hide ${noun} again for everyone`, `أخفِ ${noun} تاني عن الجميع`)}</button>
        <button type="button" role="menuitem" disabled={busy || total === 0} onClick={() => void choose(what, "hide", "selected")}>{t("Hide again for selected students…", "أخفِها تاني عن طلاب محددين…")}</button>
        {what === "review" && <p className="lx-hint">{t("Releasing the review also releases the marks.", "فتح المراجعة بيفتح الدرجات كمان.")}</p>}
      </div>
    </details>;
  };

  return <div className="lx-release" aria-label={t("Results release", "إظهار النتائج")}>
    {dialog}
    <div className="lx-release-status" role="status">
      <span>{policyLine(locale, t("Marks", "الدرجات"), item.marksRelease ?? "manual", item.marksReleaseAt, marksVisible, total)}</span>
      <span>{policyLine(locale, t("Review", "المراجعة"), item.reviewRelease ?? "manual", item.reviewReleaseAt, reviewVisible, total,
        answers ? t("with correct answers", "بالإجابات الصحيحة") : t("without correct answers", "بدون الإجابات الصحيحة"))}</span>
    </div>
    <div className="lx-release-actions">{menu("marks")}{menu("review")}</div>
    {pending && submissions && <div className="lx-pick-panel" role="group" aria-label={t("Choose students", "اختار الطلاب")}>
      <p><strong>{pending.action === "release"
        ? (pending.what === "marks" ? t("Release marks to the selected students", "افتح الدرجات للطلاب المحددين") : t("Release the review to the selected students", "افتح المراجعة للطلاب المحددين"))
        : (pending.what === "marks" ? t("Hide marks again for the selected students", "أخفِ الدرجات تاني عن الطلاب المحددين") : t("Hide the review again for the selected students", "أخفِ المراجعة تاني عن الطلاب المحددين"))}</strong></p>
      <div className="lx-pick-tools">
        <button type="button" className="button button-small button-outline" onClick={() => setPicked(new Set(submissions.filter((entry) => !entry.needsMarking).map((entry) => entry.id)))}>{t("Select all marked", "حدد كل اللي اتصححوا")}</button>
        <button type="button" className="button button-small button-outline" onClick={() => setPicked(new Set(submissions.map((entry) => entry.id)))}>{t("Select everyone", "حدد الكل")}</button>
        <button type="button" className="button button-small button-outline" onClick={() => setPicked(new Set())}>{t("Clear", "امسح")}</button>
      </div>
      <ul className="lx-pick-list">
        {submissions.map((entry) => <li key={entry.id}><label>
          <input type="checkbox" checked={picked.has(entry.id)} onChange={(event) => setPicked((before) => { const next = new Set(before); if (event.target.checked) next.add(entry.id); else next.delete(entry.id); return next; })} />
          <span><bdi>{entry.studentName}</bdi> <bdi className="lx-hint">{entry.studentPublicId}</bdi></span>
          <span className="lx-pick-state">
            <span className={`lx-chip${entry.needsMarking ? "" : " lx-chip-ok"}`}>{entry.needsMarking ? t("needs marking", "محتاج تصحيح") : t("marked", "اتصحح")}</span>
            <span className="lx-chip">{pending.what === "marks" ? (entry.marksVisible ? t("marks visible", "الدرجات ظاهرة") : t("marks held", "الدرجات محجوبة")) : (entry.reviewVisible ? t("review visible", "المراجعة ظاهرة") : t("review held", "المراجعة محجوبة"))}</span>
          </span></label></li>)}
      </ul>
      <div className="cms-actions">
        <button type="button" className="button button-primary" disabled={busy || picked.size === 0} onClick={() => void confirmSelected()}>
          {pending.action === "release" ? t(`Release to ${picked.size} student${picked.size === 1 ? "" : "s"}`, `افتح لـ ${picked.size} طالب`) : t(`Hide for ${picked.size} student${picked.size === 1 ? "" : "s"}`, `أخفِ عن ${picked.size} طالب`)}</button>
        <button type="button" className="button button-outline" onClick={() => { setPending(null); setPicked(new Set()); }}>{t("Cancel", "إلغاء")}</button>
      </div>
    </div>}
    {note && <p role={note.kind === "error" ? "alert" : "status"} className={note.kind === "error" ? "error" : "notice"}>{note.text}</p>}
  </div>;
}
