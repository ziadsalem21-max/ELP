"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronLeft, ChevronRight, CircleHelp, Eye, EyeOff, UserCheck, X } from "lucide-react";
import { ApiError } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import { kindName } from "./learning-builder";
import {
  containsWord, foldAnswer, manualSlots, questionMarks, wordCount,
  type Answer, type Assignment, type Question, type Submission,
} from "./learning-model";
import "./learning.css";

type Translate = (en: string, ar: string) => string;
type Detail = number | null | (number | null)[] | undefined;
type Filter = "needs" | "graded" | "all";
type Draft = { marks: Record<string, string>; feedback: string; legacy: string };
export type GradePayload = { score?: number; marks?: Record<string, number>; feedback: string };
export type GradeHandler = (submission: Submission, payload: GradePayload) => Promise<Submission>;
export type OverrideHandler = (submission: Submission, key: string, marks: number | null) => Promise<Submission>;
export type AcceptHandler = (submission: Submission, index: number) => Promise<{ changed: number; submissions: Submission[] }>;
/** Takes one accepted wording back out. With dryRun it only reports how many students would be re-marked. */
export type UnacceptHandler = (index: number, wording: string, dryRun: boolean) => Promise<{ changed: number; submissions?: Submission[] }>;
type Status = { id: string; state: "saving" | "saved" | "error"; at?: string; message?: string };

const PAGE_SIZE = 5;
const AUTO_KEY = "lx-show-auto";
const draftKey = (id: string) => `lx-draft-${id}`;

function Pair({ label, children }: { label: string; children: ReactNode }) {
  return <div className="lx-pair"><span className="lx-pair-label">{label}</span><div>{children}</div></div>;
}

function show(value: unknown, empty: string) {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text : <em className="lx-none">{empty}</em>;
}

function earnedOf(detail: Detail) {
  if (Array.isArray(detail)) return detail.reduce<number>((sum, part) => sum + (part ?? 0), 0);
  return detail ?? 0;
}

const fmt = (value: number) => String(Math.round(value * 100) / 100);

/** "1 min 20 s" / "45 s" / "1 h 05 min". */
/** Arabic count of times: مرة / مرتين / 3-10 مرات / 11+ مرة. */
const arTimes = (n: number) => (n === 1 ? "مرة" : n === 2 ? "مرتين" : n <= 10 ? `${n} مرات` : `${n} مرة`);
function awayText(ms: number, t: Translate) {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return t(`${hours} h ${String(minutes).padStart(2, "0")} min`, `${hours} س ${String(minutes).padStart(2, "0")} د`);
  if (minutes > 0) return t(`${minutes} min ${seconds} s`, `${minutes} د ${seconds} ث`);
  return t(`${seconds} s`, `${seconds} ث`);
}

/** True when the student's wording is already one of the accepted ones (same comparison the server uses). */
function alreadyAccepted(question: Question, given: string) {
  if (question.kind !== "complete" && question.kind !== "rewrite" && question.kind !== "punctuation") return false;
  const list = question.kind === "punctuation" ? [question.correct ?? "", ...(question.accepted ?? [])] : question.accepted ?? [];
  const target = foldAnswer(question, given);
  return list.some((entry) => foldAnswer(question, entry) === target);
}

/** A question counts as manual when the teacher has to enter marks for it (or a part of it). */
function isManual(question: Question) {
  return question.kind === "text" || question.kind === "translation" || question.kind === "writing" || question.kind === "novel"
    || (question.kind === "reading" && question.items.some((entry) => entry.kind === "short"));
}

function autoMax(question: Question) {
  if (question.kind === "reading") return question.items.filter((entry) => entry.kind === "mcq").reduce((sum, entry) => sum + entry.marks, 0);
  return questionMarks(question);
}

function hasAuto(question: Question) {
  return question.kind === "reading" ? question.items.some((entry) => entry.kind === "mcq") : !isManual(question);
}

function baseline(submission: Submission): Draft {
  return {
    marks: Object.fromEntries(Object.entries(submission.manualMarks ?? {}).map(([key, value]) => [key, String(value)])),
    feedback: submission.feedback ?? "",
    legacy: String(submission.score ?? submission.autoScore ?? ""),
  };
}

function sameDraft(a: Draft, b: Draft, keys: string[]) {
  return a.feedback.trim() === b.feedback.trim() && a.legacy === b.legacy
    && keys.every((key) => (a.marks[key] ?? "").trim() === (b.marks[key] ?? "").trim());
}

function isMarked(submission: Submission) {
  return submission.totalMarks !== null && submission.autoMarks !== null;
}

type State = "ungraded" | "progress" | "graded";
function stateOf(assignment: Assignment, submission: Submission): State {
  if (!isMarked(submission)) return submission.score !== null ? "graded" : "ungraded";
  const slots = manualSlots(assignment.questions);
  if (!slots.length) return "graded";
  if (submission.manualMarks === null) return "ungraded";
  return slots.every((slot) => slot.key in submission.manualMarks!) ? "graded" : "progress";
}

function friendlyError(error: unknown, t: Translate) {
  if (!(error instanceof ApiError)) return t("Could not reach the server. Check your connection and try again.", "تعذّر الاتصال بالسيرفر. تحقق من الاتصال وحاول مرة أخرى.");
  switch (error.code) {
    case "learning_marks_invalid": return t("A mark is above the question's maximum.", "إحدى الدرجات أعلى من الحد الأقصى للسؤال.");
    case "learning_marks_unavailable": return t("This is an older submission without auto-marks. Grade it as a percentage instead.", "هذا تسليم قديم بدون درجات آلية. صححه كنسبة مئوية.");
    case "submission_not_found": return t("This submission no longer exists. Reload the list.", "هذا التسليم لم يعد موجوداً. أعد تحميل القائمة.");
    case "learning_accept_already": return t("That wording is already accepted.", "الصياغة دي مقبولة بالفعل.");
    case "learning_accept_full": return t("The list of accepted answers is full (10). Remove one in the editor first.", "قائمة الإجابات المقبولة ممتلئة (10). احذف واحدة من المحرر أولاً.");
    case "learning_accept_missing_word": return t("This rewrite does not contain the given word, so it cannot be accepted.", "إعادة الكتابة دي لا تحتوي الكلمة المعطاة فلا يمكن قبولها.");
    case "learning_accept_empty": case "learning_accept_too_long": case "learning_accept_unsupported":
      return t("This answer cannot be accepted for everyone.", "لا يمكن قبول هذه الإجابة للجميع.");
    case "learning_accept_last": return t("The last accepted answer cannot be removed. Add another one first.", "آخر إجابة مقبولة لا يمكن حذفها. أضف إجابة أخرى الأول.");
    case "learning_accept_not_found": return t("That wording is no longer in the list. Reload and try again.", "الصياغة دي لم تعد في القائمة. أعد التحميل وحاول تاني.");
    case "sign_in_required": return t("Your session ended. Sign in again, then save.", "انتهت الجلسة. سجّل الدخول ثم احفظ.");
  }
  if (error.status === 401 || error.status === 403) return t("You are not allowed to grade this. Sign in again.", "غير مسموح لك بالتصحيح. سجّل الدخول مرة أخرى.");
  if (error.status === 400 || error.status === 422) return t("The marks or feedback were rejected. Marks use steps of 0.5; feedback is limited to 1200 characters.", "تم رفض الدرجات أو الملاحظات. الدرجات بخطوة 0.5 والملاحظات حتى 1200 حرف.");
  return t("The grade could not be saved. Try again.", "تعذّر حفظ الدرجة. حاول مرة أخرى.");
}

function loadDraft(id: string): Draft | null {
  try {
    const raw = sessionStorage.getItem(draftKey(id));
    return raw ? JSON.parse(raw) as Draft : null;
  } catch { return null; }
}
function storeDraft(id: string, draft: Draft | null) {
  try {
    if (draft) sessionStorage.setItem(draftKey(id), JSON.stringify(draft)); else sessionStorage.removeItem(draftKey(id));
  } catch { /* storage unavailable: the draft lives in memory only */ }
}

function typing(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

/** Read-only view of one auto-marked question: what the student chose and whether it earned the marks. */
function AutoRow({ question, answer, detail, index, locale, t, controls, accept, wordings }: {
  question: Question; answer: Answer; detail: Detail; index: number; locale: Locale; t: Translate;
  /** The accepted wordings, each with its remove button. */
  wordings: (list: string[], index: number) => ReactNode;
  /** Override controls for one markable part ("i" or "i.j"). */
  controls: (key: string, max: number, earned: number) => ReactNode;
  accept: ReactNode;
}) {
  const none = t("No answer", "بدون إجابة");
  const verdict = (earned: number, max: number) => {
    const full = earned >= max;
    return <span className={`lx-verdict ${full ? "lx-right" : earned > 0 ? "lx-part-ok" : "lx-wrong"}`}>
      {full ? t("Correct", "صحيح") : earned > 0 ? t("Partly", "جزئي") : t("Wrong", "خطأ")} · {fmt(earned)}/{fmt(max)}</span>;
  };
  const head = (prompt: string, earned: number, max: number) => <>
    <p className="learning-text"><span className="lx-qno">{index + 1}</span> {prompt} {verdict(earned, max)}</p></>;
  switch (question.kind) {
    case "choice": case "mcq": {
      const options = question.options ?? [];
      const label = (at: number | undefined | null) => at === undefined || at === null ? null : question.kind === "choice" ? (options as { en: string; ar: string }[])[at]?.[locale] : (options as string[])[at];
      const correct = question.kind === "choice" ? question.correctOption : question.correct;
      return <div className="lx-auto-row">{head(question.kind === "choice" ? question.prompt[locale] : question.prompt, earnedOf(detail), questionMarks(question))}
        <Pair label={t("Student", "الطالب")}>{typeof answer === "number" ? label(answer) : <em className="lx-none">{none}</em>}</Pair>
        <Pair label={t("Correct", "الصحيح")}>{label(correct)}</Pair>
        {controls(String(index), questionMarks(question), earnedOf(detail))}</div>;
    }
    case "complete": return <div className="lx-auto-row">{head(question.prompt, earnedOf(detail), questionMarks(question))}
      <Pair label={t("Student", "الطالب")}>{show(answer, none)}</Pair>
      <Pair label={t("Accepted", "المقبول")}>{wordings(question.accepted ?? [], index)}</Pair>
      {accept}{controls(String(index), questionMarks(question), earnedOf(detail))}</div>;
    case "rewrite": return <div className="lx-auto-row">{head(`${question.prompt} (${question.word})`, earnedOf(detail), questionMarks(question))}
      <Pair label={t("Student", "الطالب")}><span dir="ltr">{show(answer, none)}</span></Pair>
      <Pair label={t("Accepted", "المقبول")}>{wordings(question.accepted ?? [], index)}</Pair>
      {accept}{controls(String(index), questionMarks(question), earnedOf(detail))}</div>;
    case "find_mistake": {
      const pair = answer && typeof answer === "object" && !Array.isArray(answer) ? answer : { wrong: "", correction: "" };
      return <div className="lx-auto-row">{head(question.prompt, earnedOf(detail), questionMarks(question))}
        <Pair label={t("Student", "الطالب")}>{pair.wrong || pair.correction ? `${pair.wrong || "—"} → ${pair.correction || "—"}` : <em className="lx-none">{none}</em>}</Pair>
        <Pair label={t("Accepted", "المقبول")}>{(question.accepted ?? []).map((entry) => `${entry.wrong} → ${entry.correction}`).join("  |  ")}</Pair>
        {controls(String(index), questionMarks(question), earnedOf(detail))}</div>;
    }
    case "punctuation": return <div className="lx-auto-row">{head(question.prompt, earnedOf(detail), questionMarks(question))}
      <Pair label={t("Student", "الطالب")}>{show(answer, none)}</Pair>
      <Pair label={t("Correct", "الصحيح")}>{wordings([question.correct ?? "", ...(question.accepted ?? [])].filter(Boolean), index)}</Pair>
      {accept}{controls(String(index), questionMarks(question), earnedOf(detail))}</div>;
    case "reading": {
      const values = Array.isArray(answer) ? answer : [];
      const parts = Array.isArray(detail) ? detail : [];
      return <div className="lx-auto-row">{head(t("Reading passage (multiple-choice parts)", "قطعة القراءة (أجزاء الاختيار)"), earnedOf(detail), autoMax(question))}
        {question.items.map((entry, at) => entry.kind === "mcq" && <Pair key={at} label={`${"abcdefghijklmno"[at]}.`}>
          {entry.prompt}<br />{typeof values[at] === "number" ? entry.options[values[at] as number] : <em className="lx-none">{none}</em>}
          {" "}{verdict(parts[at] ?? 0, entry.marks)}
          {entry.correct !== undefined && <><br /><span className="lx-hint">{t("Correct", "الصحيح")}: {entry.options[entry.correct]}</span></>}
          {controls(`${index}.${at}`, entry.marks, parts[at] ?? 0)}</Pair>)}</div>;
    }
    default: return null;
  }
}

/** The part of a question the teacher marks by hand. */
function ManualCard({ question, answer, index, locale, t, marks, setMark, pastes }: {
  question: Question; answer: Answer; index: number; locale: Locale; t: Translate; pastes: number;
  marks: Record<string, string>; setMark: (key: string, value: string) => void;
}) {
  const none = t("No answer", "بدون إجابة");
  const markInput = (key: string, max: number, label: string) => {
    const raw = marks[key] ?? "";
    const bad = raw.trim() !== "" && (!(Number(raw) >= 0) || Number(raw) > max);
    return <label className={`lx-markbox${bad ? " lx-bad" : ""}`}>
      <span>{t("Marks", "الدرجة")}</span>
      <input type="number" min={0} max={max} step={0.5} value={raw} placeholder="—" aria-invalid={bad || undefined}
        aria-label={`${t("Marks for", "درجة")} ${label} (${t("max", "الحد الأقصى")} ${max})`} onChange={(event) => setMark(key, event.target.value)} />
      <span>/ {max}</span>{bad && <span className="lx-flag" role="alert">{t("Above the maximum", "أعلى من الحد الأقصى")}</span>}</label>;
  };
  const qLabel = `${t("question", "السؤال")} ${index + 1}`;
  let body: ReactNode = null;
  switch (question.kind) {
    case "text": body = <>
      <p className="learning-text">{question.prompt[locale]}</p>
      <Pair label={t("Student", "الطالب")}><p className="learning-text">{show(answer, none)}</p></Pair>
      {markInput(String(index), questionMarks(question), qLabel)}</>; break;
    case "translation": body = <>
      <p className="learning-text" dir={question.direction === "en-ar" ? "ltr" : "rtl"}>{question.source}</p>
      <Pair label={t("Student", "الطالب")}><p className="learning-text" dir={question.direction === "en-ar" ? "rtl" : "ltr"}>{show(answer, none)}</p></Pair>
      {question.model && <Pair label={t("Model answer", "الإجابة النموذجية")}><p className="learning-text" dir={question.direction === "en-ar" ? "rtl" : "ltr"}>{question.model}</p></Pair>}
      {markInput(String(index), questionMarks(question), qLabel)}</>; break;
    case "writing": body = <>
      <p className="learning-text">{question.prompt}</p>
      <Pair label={`${t("Student", "الطالب")} · ${wordCount(typeof answer === "string" ? answer : "")} ${t("words", "كلمة")}`}>
        <p className="learning-text" dir="ltr">{show(answer, none)}</p></Pair>
      {markInput(String(index), questionMarks(question), qLabel)}</>; break;
    case "novel": body = <>
      <p className="learning-text" dir="ltr">{question.novel && <em>{question.novel}. </em>}{question.prompt}</p>
      <div className="lx-side">
        <Pair label={`${t("Student", "الطالب")} · ${wordCount(typeof answer === "string" ? answer : "")} ${t("words", "كلمة")}`}>
          <p className="learning-text" dir="ltr">{show(answer, none)}</p></Pair>
        <Pair label={t("Model answer / key points", "إجابة نموذجية / نقاط أساسية")}>
          <p className="learning-text" dir="ltr">{show(question.model, t("No model answer was written.", "لم تُكتب إجابة نموذجية."))}</p></Pair>
      </div>
      {markInput(String(index), questionMarks(question), qLabel)}</>; break;
    case "reading": {
      const values = Array.isArray(answer) ? answer : [];
      body = <>
        <details className="lx-passage-fold"><summary>{t("Passage", "القطعة")}</summary><p className="learning-text" dir="ltr">{question.passage}</p></details>
        {question.items.map((entry, at) => entry.kind === "short" && <div className="lx-sub" key={at}>
          <p className="learning-text"><strong>{"abcdefghijklmno"[at]}.</strong> {entry.prompt}</p>
          <Pair label={t("Student", "الطالب")}><p className="learning-text">{show(values[at], none)}</p></Pair>
          {entry.model && <Pair label={t("Model answer", "الإجابة النموذجية")}>{entry.model}</Pair>}
          {markInput(`${index}.${at}`, entry.marks, `${qLabel} ${"abcdefghijklmno"[at]}`)}
        </div>)}</>; break;
    }
    default: return null;
  }
  const max = question.kind === "reading" ? question.items.filter((entry) => entry.kind === "short").reduce((sum, entry) => sum + entry.marks, 0) : questionMarks(question);
  return <li className="lx-card">
    <header className="lx-card-head">
      <span className="lx-number">{index + 1}</span><strong>{kindName(question.kind, t)}</strong><span className="lx-spacer" />
      {pastes > 0 && <span className="lx-chip lx-chip-warn">{t(`${pastes} paste attempt${pastes === 1 ? "" : "s"}`, `${pastes} محاولة لصق`)}</span>}
      <span className="lx-chip">{fmt(max)} {t("marks", "درجة")}</span>
    </header>
    <div className="lx-body">{body}</div>
  </li>;
}

const when = (locale: Locale, value: string) => new Intl.DateTimeFormat(locale === "ar" ? "ar-EG" : "en-GB", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Cairo",
}).format(new Date(value));

/** Mark correct / Mark wrong / partial marks for one auto-marked part, plus its "Changed by teacher" history. */
function OverrideBar({ slotKey, max, earned, submission, disabled, onSet, t, locale }: {
  slotKey: string; max: number; earned: number; submission: Submission; disabled: boolean;
  onSet: (marks: number | null) => void; t: Translate; locale: Locale;
}) {
  const [partial, setPartial] = useState("");
  const overridden = submission.overrides?.[slotKey];
  const [slotI, slotJ] = slotKey.split(".").map(Number);
  const rawSlot = submission.rawAutoDetail?.[slotI];
  const rawValue = slotJ === undefined ? rawSlot : Array.isArray(rawSlot) ? rawSlot[slotJ] : null;
  const autoMark = typeof rawValue === "number" ? rawValue : null;
  const log = (submission.overrideLog ?? []).filter((entry) => entry.key === slotKey);
  const value = Number(partial);
  const valid = partial.trim() !== "" && Number.isFinite(value) && value >= 0 && value <= max && Math.round(value * 2) === value * 2;
  return <div className="lx-override" role="group" aria-label={t("Teacher override", "تعديل المدرّس")}>
    <div className="lx-override-row">
      <button type="button" className="button button-small button-outline" disabled={disabled || earned === max} onClick={() => onSet(max)}><Check size={15} aria-hidden />{t("Mark correct", "اعتبرها صحيحة")}</button>
      <button type="button" className="button button-small button-outline" disabled={disabled || earned === 0} onClick={() => onSet(0)}><X size={15} aria-hidden />{t("Mark wrong", "اعتبرها خطأ")}</button>
      <label className="lx-markbox"><span>{t("Partial", "جزئي")}</span>
        <input type="number" min={0} max={max} step={0.5} value={partial} placeholder={fmt(earned)} aria-label={`${t("Marks (max", "الدرجة (الحد الأقصى")} ${fmt(max)})`}
          onChange={(event) => setPartial(event.target.value)} /><span>/ {fmt(max)}</span></label>
      <button type="button" className="button button-small button-outline" disabled={disabled || !valid} onClick={() => { onSet(value); setPartial(""); }}>{t("Set marks", "ضع الدرجة")}</button>
      {overridden !== undefined && <button type="button" className="button button-small button-outline" disabled={disabled} onClick={() => onSet(null)}>{t("Use automatic mark", "ارجع للدرجة الآلية")}</button>}
    </div>
    {overridden !== undefined && <p className="lx-hint lx-changed">{t("Marked by teacher", "درجة المدرّس")}: <strong>{fmt(overridden)}/{fmt(max)}</strong></p>}
    {overridden !== undefined && autoMark !== null && autoMark !== overridden && <p className="lx-hint lx-replaces" role="status">
      {t(`Your mark (${fmt(overridden)}) replaces the automatic mark (${fmt(autoMark)})`, `درجتك (${fmt(overridden)}) بتحل محل الدرجة الآلية (${fmt(autoMark)})`)}</p>}
    {log.length > 0 && <ul className="lx-log" aria-label={t("Changed by teacher", "غُيّرت بواسطة المدرّس")}>
      {log.map((entry, at) => <li key={at}>{t("Changed by teacher", "غُيّرت بواسطة المدرّس")}: <bdi>{entry.from === null ? "—" : fmt(entry.from)}</bdi> → <bdi>{entry.to === null ? "—" : fmt(entry.to)}</bdi>
        {" · "}<bdi>{entry.by ?? t("a teacher", "مدرّس")}</bdi>{" · "}<bdi>{when(locale, entry.at)}</bdi></li>)}
    </ul>}
  </div>;
}

export function GradeDesk({ locale, assignment, submissions, onGrade, onOverride, onAccept, onUnaccept, onSelect, focusId }: {
  locale: Locale; assignment: Assignment; submissions: Submission[]; onGrade: GradeHandler;
  onOverride?: OverrideHandler; onAccept?: AcceptHandler; onUnaccept?: UnacceptHandler;
  /** Called with the id of the submission being looked at (the page remembers it across a refresh). */
  onSelect?: (submissionId: string) => void;
  /** Submission to select and scroll into view (deep link from the student summary). */
  focusId?: string;
}) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const rtl = locale === "ar";
  const slots = useMemo(() => manualSlots(assignment.questions), [assignment.questions]);
  const slotKeys = useMemo(() => slots.map((slot) => slot.key), [slots]);
  const [subs, setSubs] = useState(submissions);
  const [filter, setFilter] = useState<Filter>("needs");
  const [order, setOrder] = useState<string[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [status, setStatus] = useState<Status | null>(null);
  const [page, setPage] = useState(0);
  const [showAuto, setShowAuto] = useState(false);
  const [help, setHelp] = useState(false);
  const [working, setWorking] = useState(false);
  const [note, setNote] = useState<{ id: string; kind: "ok" | "error"; text: string } | null>(null);
  const [confirmLeave, dialog] = useConfirm();
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => { try { setShowAuto(localStorage.getItem(AUTO_KEY) === "1"); } catch { /* ignore */ } }, []);

  const stateMap = useMemo(() => new Map(subs.map((item) => [item.id, stateOf(assignment, item)])), [subs, assignment]);
  const counts = useMemo(() => ({
    needs: subs.filter((item) => stateMap.get(item.id) !== "graded").length,
    graded: subs.filter((item) => stateMap.get(item.id) === "graded").length,
    all: subs.length,
  }), [subs, stateMap]);

  /** The visiting order is fixed when the filter or the loaded list changes, so a just-graded sheet does not vanish mid-review. */
  const rebuild = useCallback((list: Submission[], next: Filter, keep?: string | null) => {
    const ids = list.filter((item) => {
      const state = stateOf(assignment, item);
      return next === "all" || (next === "graded" ? state === "graded" : state !== "graded");
    }).map((item) => item.id);
    setOrder(ids);
    setCurrent(keep && ids.includes(keep) ? keep : ids[0] ?? null);
    setPage(0);
  }, [assignment]);

  useEffect(() => { setSubs(submissions); rebuild(submissions, filter, current); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [submissions]);

  useEffect(() => {
    if (!focusId || !submissions.some((item) => item.id === focusId)) return;
    setFilter("all");
    rebuild(submissions, "all", focusId);
    root.current?.scrollIntoView({ block: "start" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusId]);

  useEffect(() => { if (current) onSelect?.(current); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [current]);

  const submission = subs.find((item) => item.id === current) ?? null;
  const position = current ? order.indexOf(current) : -1;
  const marked = submission ? isMarked(submission) : false;
  const base = useMemo(() => submission ? baseline(submission) : null, [submission]);
  const draft = submission ? drafts[submission.id] ?? loadDraft(submission.id) ?? base : null;
  const dirty = !!(submission && base && draft && !sameDraft(draft, base, slotKeys));

  function edit(patch: Partial<Draft>, markKey?: string, markValue?: string) {
    if (!submission || !draft) return;
    const next: Draft = { ...draft, ...patch, marks: markKey ? { ...draft.marks, [markKey]: markValue ?? "" } : draft.marks };
    setDrafts((before) => ({ ...before, [submission.id]: next }));
    storeDraft(submission.id, base && sameDraft(next, base, slotKeys) ? null : next);
    if (status?.id === submission.id) setStatus(null);
  }

  /** Moves to another submission, asking first when the current one has marks that were not saved. */
  async function go(id: string | null) {
    if (!id || id === current) return;
    if (dirty && submission) {
      const ok = await confirmLeave({
        title: t("Leave without saving?", "المغادرة بدون حفظ؟"),
        body: t(`The marks and feedback for ${submission.studentName} are not saved yet.`, `درجات وملاحظات ${submission.studentName} لم تُحفظ بعد.`),
        confirmLabel: t("Leave and discard", "غادر وتجاهل"), cancelLabel: t("Stay here", "ابقَ هنا"), tone: "danger",
      });
      if (!ok) return;
      storeDraft(submission.id, null);
      setDrafts((before) => { const copy = { ...before }; delete copy[submission.id]; return copy; });
    }
    setCurrent(id);
    setPage(0);
    setStatus(null);
  }

  const step = (by: 1 | -1) => { if (position >= 0) void go(order[position + by] ?? null); };
  const nextUngraded = () => {
    const from = position >= 0 ? position : -1;
    const ring = [...order.slice(from + 1), ...order.slice(0, Math.max(from, 0))];
    void go(ring.find((id) => stateMap.get(id) !== "graded" && id !== current) ?? null);
  };

  async function save(thenNext: boolean) {
    if (!submission || !draft || status?.state === "saving") return;
    const feedback = draft.feedback.trim();
    let payload: GradePayload;
    if (marked) {
      const out: Record<string, number> = {};
      for (const slot of slots) {
        const raw = (draft.marks[slot.key] ?? "").trim();
        const value = raw === "" ? 0 : Number(raw);
        if (!Number.isFinite(value) || value < 0 || value > slot.max || Math.round(value * 2) !== value * 2) {
          setStatus({ id: submission.id, state: "error", message: t("A mark is above the question's maximum, negative, or not in steps of 0.5. Fix the highlighted box.", "إحدى الدرجات أعلى من الحد الأقصى أو سالبة أو ليست بخطوة 0.5. صحّح الخانة المحددة.") });
          return;
        }
        out[slot.key] = value;
      }
      payload = { marks: out, feedback };
    } else {
      const score = Number(draft.legacy);
      if (!Number.isInteger(score) || score < 0 || score > 100) {
        setStatus({ id: submission.id, state: "error", message: t("Enter a whole number from 0 to 100.", "أدخل رقماً صحيحاً من 0 إلى 100.") });
        return;
      }
      payload = { score, feedback };
    }
    const id = submission.id;
    setStatus({ id, state: "saving" });
    try {
      const saved = await onGrade(submission, payload);
      storeDraft(id, null);
      setDrafts((before) => { const copy = { ...before }; delete copy[id]; return copy; });
      setSubs((before) => before.map((item) => item.id === id ? { ...item, ...saved } : item));
      const at = new Intl.DateTimeFormat(rtl ? "ar-EG" : "en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Cairo" }).format(new Date());
      setStatus({ id, state: "saved", at });
      if (thenNext) {
        const later = order.slice(position + 1).find((other) => other !== id);
        if (later) { setCurrent(later); setPage(0); }
      }
    } catch (error) {
      setStatus({ id, state: "error", message: friendlyError(error, t) });
    }
  }

  /** Per-student override of one auto-marked part. Saved at once and recorded with who/when/old/new. */
  async function override(key: string, marks: number | null) {
    if (!submission || !onOverride || working) return;
    const id = submission.id;
    setWorking(true);
    setNote(null);
    try {
      const saved = await onOverride(submission, key, marks);
      setSubs((before) => before.map((item) => item.id === id ? { ...item, ...saved } : item));
      setNote({ id, kind: "ok", text: marks === null ? t("Back to the automatic mark.", "رجع للدرجة الآلية.") : t("Mark changed.", "تم تغيير الدرجة.") });
    } catch (error) {
      setNote({ id, kind: "error", text: friendlyError(error, t) });
    } finally { setWorking(false); }
  }

  /** "Accept this answer for everyone": adds the wording to the accepted answers and re-marks every submission. */
  async function acceptForAll(index: number) {
    if (!submission || !onAccept || working) return;
    const question = assignment.questions[index];
    const raw = typeof submission.answers[index] === "string" ? (submission.answers[index] as string).trim() : "";
    const same = subs.filter((other) => other.id !== submission.id && typeof other.answers[index] === "string"
      && foldAnswer(question, other.answers[index] as string) === foldAnswer(question, raw)
      && earnedOf(other.autoDetail?.[index]) < questionMarks(question)).length;
    const ok = await confirmLeave({
      title: t(`Accept "${raw}" for all students?`, `قبول "${raw}" لكل الطلاب؟`),
      body: t(`${same} other student${same === 1 ? "" : "s"} wrote the same and will gain marks. Everyone's marks for this question are recalculated; your own overrides and marks stay.`,
        `${same} طالب آخر كتبوا نفس الإجابة وهياخدوا درجة. هتتعاد حسابات الدرجات لهذا السؤال؛ وتعديلاتك ودرجاتك اليدوية تبقى كما هي.`),
      confirmLabel: t("Accept for everyone", "اقبلها للجميع"), cancelLabel: t("Cancel", "إلغاء"),
    });
    if (!ok) return;
    const id = submission.id;
    setWorking(true);
    setNote(null);
    try {
      const result = await onAccept(submission, index);
      setSubs(result.submissions);
      setNote({ id, kind: "ok", text: t(`Accepted. ${result.changed} submission${result.changed === 1 ? "" : "s"} re-marked.`, `تم القبول. أُعيد تصحيح ${result.changed} تسليم.`) });
    } catch (error) {
      setNote({ id, kind: "error", text: friendlyError(error, t) });
    } finally { setWorking(false); }
  }

  /** ✕ on an accepted wording: asks the server how many students would change, confirms, then re-marks them all. */
  async function unaccept(index: number, wording: string) {
    if (!submission || !onUnaccept || working) return;
    const id = submission.id;
    setWorking(true);
    setNote(null);
    try {
      const preview = await onUnaccept(index, wording, true);
      const ok = await confirmLeave({
        title: t(`Remove "${wording}"?`, `إزالة "${wording}"؟`),
        body: t(`${preview.changed} student${preview.changed === 1 ? "" : "s"} will be re-marked. Your own overrides and hand-given marks stay.`,
          `${preview.changed === 1 ? "طالب واحد هيتعاد تصحيحه" : preview.changed === 2 ? "طالبين هيتعاد تصحيحهم" : preview.changed <= 10 ? `${preview.changed} طلاب هيتعاد تصحيحهم` : `${preview.changed} طالب هيتعاد تصحيحهم`}. تعديلاتك ودرجاتك اليدوية تبقى كما هي.`),
        confirmLabel: t("Remove it", "أزلها"), cancelLabel: t("Cancel", "إلغاء"), tone: "danger",
      });
      if (!ok) return;
      const result = await onUnaccept(index, wording, false);
      if (result.submissions) setSubs(result.submissions);
      setNote({ id, kind: "ok", text: t(`Removed. ${result.changed} submission${result.changed === 1 ? "" : "s"} re-marked.`, `تمت الإزالة. أُعيد تصحيح ${result.changed} تسليم.`) });
    } catch (error) {
      setNote({ id, kind: "error", text: friendlyError(error, t) });
    } finally { setWorking(false); }
  }

  function toggleAuto() {
    const next = !showAuto;
    setShowAuto(next);
    try { localStorage.setItem(AUTO_KEY, next ? "1" : "0"); } catch { /* ignore */ }
  }

  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (target.closest("dialog")) return;
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); void save(true); return; }
    if (typing(event.target) || event.ctrlKey || event.metaKey) return;
    if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const forward = (event.key === "ArrowRight") !== rtl;
      step(forward ? 1 : -1);
    } else if (!event.altKey && event.key.toLowerCase() === "j") step(1);
    else if (!event.altKey && event.key.toLowerCase() === "k") step(-1);
    else if (!event.altKey && event.key.toLowerCase() === "n") nextUngraded();
    else if (event.key === "?") setHelp((open) => !open);
    else if (event.key === "Escape") setHelp(false);
  }

  // ---- derived numbers for the summary bar ----
  const manualEntered = draft ? slots.reduce((sum, slot) => sum + Math.min(slot.max, Math.max(0, Number(draft.marks[slot.key]) || 0)), 0) : 0;
  const manualMax = slots.reduce((sum, slot) => sum + slot.max, 0);
  const remaining = draft ? slots.filter((slot) => (draft.marks[slot.key] ?? "").trim() === "").length : 0;
  const pasteTotal = (submission?.pasteAttempts ?? []).reduce((sum, count) => sum + count, 0);
  const minutes = submission?.startedAt ? Math.max(0, Math.round((Date.parse(submission.submittedAt) - Date.parse(submission.startedAt)) / 60000)) : null;
  const autoQuestions = assignment.questions.map((question, index) => ({ question, index })).filter((entry) => hasAuto(entry.question));
  const manualQuestions = assignment.questions.map((question, index) => ({ question, index })).filter((entry) => isManual(entry.question));
  const pages = Math.max(1, Math.ceil(manualQuestions.length / PAGE_SIZE));
  const shown = manualQuestions.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);
  const pageDone = (pageIndex: number) => !!draft && manualQuestions.slice(pageIndex * PAGE_SIZE, pageIndex * PAGE_SIZE + PAGE_SIZE)
    .every((entry) => slots.filter((slot) => slot.index === entry.index).every((slot) => (draft.marks[slot.key] ?? "").trim() !== ""));
  const autoEarned = submission?.autoMarks ?? 0;
  const autoTotal = autoQuestions.reduce((sum, entry) => sum + autoMax(entry.question), 0);
  const wrongAuto = submission?.autoDetail ? autoQuestions.filter((entry) => earnedOf(submission.autoDetail?.[entry.index]) < autoMax(entry.question)).length : 0;
  const PrevIcon = rtl ? ChevronRight : ChevronLeft;
  const NextIcon = rtl ? ChevronLeft : ChevronRight;
  const stateLabel = (state: State | undefined) => state === "graded" ? t("graded", "مصحح") : state === "progress" ? t("in progress", "قيد التصحيح") : t("needs grading", "يحتاج تصحيح");
  const dot = (state: State | undefined) => state === "graded" ? "●" : state === "progress" ? "◐" : "○";
  const filters: { key: Filter; en: string; ar: string }[] = [
    { key: "needs", en: "Needs grading", ar: "يحتاج تصحيح" },
    { key: "graded", en: "Graded", ar: "تم تصحيحه" },
    { key: "all", en: "All", ar: "الكل" },
  ];

  return <div className="lx-desk" ref={root} onKeyDown={onKey}>
    {dialog}
    <div className="lx-desk-filters" role="group" aria-label={t("Filter submissions", "تصفية التسليمات")}>
      {filters.map((entry) => <button type="button" key={entry.key} className={`lx-seg${filter === entry.key ? " lx-on" : ""}`} aria-pressed={filter === entry.key}
        onClick={() => { if (filter === entry.key) return; void (async () => {
          if (dirty && submission) {
            const ok = await confirmLeave({
              title: t("Leave without saving?", "المغادرة بدون حفظ؟"),
              body: t(`The marks and feedback for ${submission.studentName} are not saved yet.`, `درجات وملاحظات ${submission.studentName} لم تُحفظ بعد.`),
              confirmLabel: t("Leave and discard", "غادر وتجاهل"), cancelLabel: t("Stay here", "ابقَ هنا"), tone: "danger",
            });
            if (!ok) return;
            storeDraft(submission.id, null);
            setDrafts({});
          }
          setFilter(entry.key); rebuild(subs, entry.key); setStatus(null);
        })(); }}>
        {t(entry.en, entry.ar)} <span className="lx-count-pill">{counts[entry.key]}</span></button>)}
    </div>

    {!submission && <div className="lx-empty">
      <p>{subs.length === 0 ? t("No submissions yet.", "لا توجد إجابات بعد.")
        : filter === "needs" ? t("Everything is graded. Nothing needs your attention.", "تم تصحيح كل التسليمات. لا شيء يحتاج انتباهك.")
          : t("No submissions in this filter.", "لا توجد تسليمات في هذه التصفية.")}</p>
      {subs.length > 0 && filter !== "all" && <button type="button" className="button button-small button-outline" onClick={() => { setFilter("all"); rebuild(subs, "all"); }}>{t("Show all submissions", "اعرض كل التسليمات")}</button>}
    </div>}

    {submission && draft && <>
      <div className="lx-desk-head">
        <div className="lx-desk-who">
          <h4><bdi>{submission.studentName}</bdi> · <bdi>{submission.studentPublicId}</bdi></h4>
          <p className="lx-hint" aria-live="polite">{t(`Submission ${position + 1} of ${order.length}`, `التسليم ${position + 1} من ${order.length}`)}
            {" · "}{stateLabel(stateMap.get(submission.id))}</p>
        </div>
        <div className="lx-desk-nav">
          <button type="button" className="button button-small button-outline" disabled={position <= 0} onClick={() => step(-1)} aria-keyshortcuts="K"><PrevIcon size={16} aria-hidden />{t("Previous", "السابق")}</button>
          <label className="lx-picker-select"><span className="lx-sr">{t("Choose a student", "اختر طالباً")}</span>
            <select value={submission.id} onChange={(event) => void go(event.target.value)}>
              {order.map((id) => { const item = subs.find((entry) => entry.id === id)!; return <option key={id} value={id}>{dot(stateMap.get(id))} {item.studentName} ({item.studentPublicId}) — {stateLabel(stateMap.get(id))}</option>; })}
            </select></label>
          <button type="button" className="button button-small button-outline" disabled={position < 0 || position >= order.length - 1} onClick={() => step(1)} aria-keyshortcuts="J">{t("Next", "التالي")}<NextIcon size={16} aria-hidden /></button>
          <button type="button" className="button button-small button-outline" disabled={counts.needs === 0 || (counts.needs === 1 && stateMap.get(submission.id) !== "graded")} onClick={nextUngraded} aria-keyshortcuts="N">{t("Next ungraded", "التالي غير المصحح")}</button>
          <button type="button" className="lx-icon" aria-expanded={help} aria-label={t("Keyboard shortcuts", "اختصارات لوحة المفاتيح")} onClick={() => setHelp((open) => !open)}><CircleHelp size={16} aria-hidden /></button>
        </div>
      </div>
      {help && <div className="lx-help" role="region" aria-label={t("Keyboard shortcuts", "اختصارات لوحة المفاتيح")}>
        <p className="lx-hint">{t("Shortcuts work when no text box is focused. Every one has a button.", "الاختصارات تعمل عندما لا يكون أي حقل نص نشطاً. ولكل اختصار زر.")}</p>
        <dl>
          <div><dt><kbd>J</kbd> / <kbd>Alt</kbd>+<kbd>{rtl ? "←" : "→"}</kbd></dt><dd>{t("Next submission", "التسليم التالي")}</dd></div>
          <div><dt><kbd>K</kbd> / <kbd>Alt</kbd>+<kbd>{rtl ? "→" : "←"}</kbd></dt><dd>{t("Previous submission", "التسليم السابق")}</dd></div>
          <div><dt><kbd>N</kbd></dt><dd>{t("Next ungraded", "التالي غير المصحح")}</dd></div>
          <div><dt><kbd>Ctrl</kbd>+<kbd>Enter</kbd></dt><dd>{t("Save and next (works inside a field)", "احفظ وانتقل للتالي (يعمل داخل الحقول)")}</dd></div>
          <div><dt><kbd>?</kbd></dt><dd>{t("Show or hide this list", "إظهار أو إخفاء هذه القائمة")}</dd></div>
        </dl></div>}

      <div className={`lx-summary${marked && remaining > 0 ? " lx-warn" : ""}`} role="status">
        {marked ? <>
          <span>{t("Auto", "آلي")} <strong>{fmt(autoEarned)}/{fmt(submission.autoMax ?? autoTotal)}</strong></span>
          <span>{t("Manual", "يدوي")} <strong>{fmt(manualEntered)}/{fmt(manualMax)}</strong>{remaining > 0 && <> · {t(`${remaining} to mark`, `${remaining} متبقي`)}</>}</span>
          <span className="lx-total-live">{t("Total", "المجموع")} <strong>{fmt(autoEarned + manualEntered)} / {fmt(submission.totalMarks ?? 0)}</strong></span>
        </> : <span>{t("Older submission graded as a percentage", "تسليم قديم يُصحَّح كنسبة مئوية")}</span>}
        {minutes !== null && <span>{t("Time", "الوقت")} <strong>{minutes} {t("min", "د")}</strong></span>}
        <span className={pasteTotal ? "lx-flag" : undefined}>{pasteTotal ? t(`${pasteTotal} paste attempt${pasteTotal === 1 ? "" : "s"} blocked`, `تم منع ${pasteTotal} محاولة لصق`) : t("No paste attempts", "لا محاولات لصق")}</span>
        {(submission.focusLeaves ?? 0) > 0 && <span className="lx-flag">{t(`Left the exam ${submission.focusLeaves} time${submission.focusLeaves === 1 ? "" : "s"}`, `غادر الامتحان ${arTimes(submission.focusLeaves ?? 0)}`)}
          {(submission.focusAwayMs ?? 0) > 0 && <> · {awayText(submission.focusAwayMs ?? 0, t)} {t("away", "بعيداً")}</>}</span>}
        {(submission.copyAttempts ?? 0) > 0 && <span className="lx-flag">{t(`${submission.copyAttempts} copy attempt${submission.copyAttempts === 1 ? "" : "s"} blocked`, `تم منع ${submission.copyAttempts} محاولة نسخ`)}</span>}
      </div>

      <form className="form lx-grade" onSubmit={(event) => { event.preventDefault(); void save(false); }}>
        {!marked && <>
          <ol>{submission.answers.map((answer, index) => <li key={index}>{typeof answer === "number" ? (assignment.questions[index] as { options?: { en: string; ar: string }[] })?.options?.[answer]?.[locale] ?? answer + 1 : typeof answer === "string" ? answer : ""}</li>)}</ol>
          {submission.autoScore !== null && <p>{t("Automatic score", "الدرجة الآلية")} {submission.autoScore}/100</p>}
          <label className="lx-field">{t("Final grade (out of 100)", "الدرجة النهائية (من 100)")}
            <input type="number" min={0} max={100} required value={draft.legacy} onChange={(event) => edit({ legacy: event.target.value })} /></label></>}

        {marked && autoQuestions.length > 0 && <section className="lx-auto" aria-label={t("Auto-marked questions", "الأسئلة المصححة آلياً")}>
          <div className="lx-auto-line">
            <span>{t(`${autoQuestions.length} auto-marked question${autoQuestions.length === 1 ? "" : "s"}`, `${autoQuestions.length} أسئلة مصححة آلياً`)} · <strong>{fmt(autoEarned)}/{fmt(autoTotal)}</strong>{wrongAuto > 0 && <> · {t(`${wrongAuto} not full marks`, `${wrongAuto} بدون الدرجة الكاملة`)}</>}</span>
            <button type="button" className="button button-small button-outline" aria-expanded={showAuto} aria-controls="lx-auto-list" onClick={toggleAuto}>
              {showAuto ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}{showAuto ? t("Hide auto-marked questions", "إخفاء الأسئلة المصححة آلياً") : t("Show auto-marked questions", "اعرض الأسئلة المصححة آلياً")}</button>
          </div>
          {showAuto && <ol id="lx-auto-list" className="lx-grade-list">
            {autoQuestions.map(({ question, index }) => {
              const given = submission.answers[index];
              const earnedNow = earnedOf(submission.autoDetail?.[index]);
              const canAccept = !!onAccept && (question.kind === "complete" || question.kind === "rewrite" || question.kind === "punctuation")
                && typeof given === "string" && given.trim() !== "" && earnedNow < questionMarks(question)
                && !(question.kind === "rewrite" && !containsWord(given, question.word))
                && !alreadyAccepted(question, given);
              return <li className="lx-card" key={index}><div className="lx-body">
                <AutoRow question={question} answer={given} detail={submission.autoDetail?.[index]} index={index} locale={locale} t={t}
                  wordings={(list, at) => <ul className="lx-wordings" aria-label={t("Accepted answers", "الإجابات المقبولة")}>
                    {list.map((wording) => <li key={wording}><bdi dir="ltr">{wording}</bdi>
                      {onUnaccept && <button type="button" className="lx-icon-sm" disabled={working || list.length <= 1}
                        title={list.length <= 1 ? t("The last accepted answer cannot be removed", "آخر إجابة مقبولة لا يمكن حذفها") : t("Remove this accepted answer", "احذف هذه الإجابة المقبولة")}
                        aria-label={`${t("Remove accepted answer", "احذف الإجابة المقبولة")} ${wording}`} onClick={() => void unaccept(at, wording)}><X size={13} aria-hidden /></button>}</li>)}</ul>}
                  controls={(key, max, earned) => <OverrideBar slotKey={key} max={max} earned={earned} submission={submission} disabled={working || !onOverride}
                    onSet={(marks) => void override(key, marks)} t={t} locale={locale} />}
                  accept={canAccept ? <button type="button" className="button button-small button-outline lx-accept" disabled={working} onClick={() => void acceptForAll(index)}>
                    <UserCheck size={15} aria-hidden />{t("Accept this answer for everyone", "اقبل هذه الإجابة للجميع")}</button> : null} /></div></li>;
            })}</ol>}
          {note?.id === submission.id && <p className={note.kind === "error" ? "error" : "notice"} role={note.kind === "error" ? "alert" : "status"}>{note.text}</p>}
        </section>}

        {marked && manualQuestions.length === 0 && <p className="lx-hint">{t("Nothing to mark by hand in this assessment.", "لا يوجد ما يحتاج تصحيحاً يدوياً في هذا التقييم.")}</p>}
        {marked && manualQuestions.length > 0 && <>
          {pages > 1 && <Pager page={page} pages={pages} setPage={setPage} done={pageDone} t={t} total={manualQuestions.length} from={page * PAGE_SIZE + 1} to={Math.min(manualQuestions.length, (page + 1) * PAGE_SIZE)} />}
          <ol className="lx-grade-list">
            {shown.map(({ question, index }) => <ManualCard key={index} question={question} answer={submission.answers[index]} index={index} locale={locale} t={t}
              pastes={submission.pasteAttempts?.[index] ?? 0} marks={draft.marks} setMark={(key, value) => edit({}, key, value)} />)}</ol>
          {pages > 1 && <Pager page={page} pages={pages} setPage={setPage} done={pageDone} t={t} total={manualQuestions.length} from={page * PAGE_SIZE + 1} to={Math.min(manualQuestions.length, (page + 1) * PAGE_SIZE)} />}
        </>}

        <label className="lx-field">{t("Feedback", "ملاحظات التصحيح")}
          <textarea rows={2} maxLength={1200} value={draft.feedback} onChange={(event) => edit({ feedback: event.target.value })} /></label>

        <div className="lx-save">
          <div className="lx-save-row">
            <button className="button button-primary" disabled={status?.state === "saving"}>
              {status?.id === submission.id && status.state === "saving" ? t("Saving…", "جارٍ الحفظ…") : t("Save grade", "احفظ الدرجة")}</button>
            <button type="button" className="button button-outline" disabled={status?.state === "saving" || position >= order.length - 1} onClick={() => void save(true)}>{t("Save and next", "احفظ والتالي")}</button>
            <span className="lx-saved" role="status" aria-live="polite">
              {status?.id === submission.id && status.state === "saved" && <>{t("Saved ✓", "تم الحفظ ✓")} <bdi>{status.at}</bdi></>}
              {dirty && status?.state !== "saved" && status?.state !== "saving" && <span className="lx-none">{t("Unsaved changes", "تغييرات غير محفوظة")}</span>}
            </span>
          </div>
          {status?.id === submission.id && status.state === "error" && <p className="error" role="alert">{status.message}</p>}
        </div>
      </form>
    </>}
  </div>;
}

function Pager({ page, pages, setPage, done, t, total, from, to }: {
  page: number; pages: number; setPage: (page: number) => void; done: (page: number) => boolean; t: Translate; total: number; from: number; to: number;
}) {
  return <nav className="lx-pager" aria-label={t("Question pages", "صفحات الأسئلة")}>
    <span className="lx-hint">{t(`Hand-marked questions ${from}–${to} of ${total}`, `الأسئلة اليدوية ${from}–${to} من ${total}`)}</span>
    <div className="lx-pager-buttons">
      <button type="button" className="lx-icon" disabled={page === 0} onClick={() => setPage(page - 1)} aria-label={t("Previous page", "الصفحة السابقة")}>‹</button>
      {Array.from({ length: pages }, (_, at) => <button type="button" key={at} className={`lx-page${at === page ? " lx-on" : ""}${done(at) ? " lx-done" : ""}`}
        aria-current={at === page ? "page" : undefined} aria-label={`${t("Page", "صفحة")} ${at + 1}${done(at) ? ` (${t("all marked", "كلها مصححة")})` : ""}`} onClick={() => setPage(at)}>{at + 1}</button>)}
      <button type="button" className="lx-icon" disabled={page === pages - 1} onClick={() => setPage(page + 1)} aria-label={t("Next page", "الصفحة التالية")}>›</button>
    </div>
  </nav>;
}
