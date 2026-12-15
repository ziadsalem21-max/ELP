"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CheckCircle2, Clock, Hourglass, Timer } from "lucide-react";
import Link from "next/link";
import { ApiError } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import {
  blankAnswer, isAnswered, questionMarks, sectionLabel, splitGap, wordCount, writingLabel,
  type Answer, type Assignment, type Question, type StudentSubmission,
} from "./learning-model";
import "./learning.css";

type Translate = (en: string, ar: string) => string;
const GRACE_MS = 30_000;
/** Exam-integrity signals gathered on the attempt screen. A signal for the teacher, never a penalty. */
export type Integrity = { focusLeaves: number; focusAwayMs: number; copyAttempts: number };
const noSignals: Integrity = { focusLeaves: 0, focusAwayMs: 0, copyAttempts: 0 };

function storageKey(id: string) {
  return `ziad-exam:${id}`;
}
function loadDraft(item: Assignment): { answers: Answer[]; paste: number[]; signals: Integrity } {
  const blank = { answers: item.questions.map(blankAnswer), paste: item.questions.map(() => 0), signals: { ...noSignals } };
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey(item.id)) ?? "null");
    if (saved && Array.isArray(saved.answers) && saved.answers.length === item.questions.length) {
      const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
      return {
        answers: saved.answers, paste: Array.isArray(saved.paste) && saved.paste.length === item.questions.length ? saved.paste : blank.paste,
        signals: { focusLeaves: count(saved.signals?.focusLeaves), focusAwayMs: count(saved.signals?.focusAwayMs), copyAttempts: count(saved.signals?.copyAttempts) },
      };
    }
  } catch { /* storage unavailable or corrupt: start blank */ }
  return blank;
}
function saveDraft(id: string, answers: Answer[], paste: number[], signals: Integrity) {
  try { sessionStorage.setItem(storageKey(id), JSON.stringify({ answers, paste, signals })); } catch { /* private mode: no autosave */ }
}
function clearDraft(id: string) {
  try { sessionStorage.removeItem(storageKey(id)); } catch { /* ignore */ }
}

function clock(totalSeconds: number) {
  const minutes = Math.floor(totalSeconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(totalSeconds % 60).padStart(2, "0")}`;
}

/**
 * Text field that refuses pasted content.
 * This is a deterrent, not a guarantee: a determined student can still type a memorised answer, use a second
 * device, or bypass the browser with developer tools. It stops casual copy-paste and records each blocked
 * attempt so the teacher can see it when grading.
 */
function GuardedField({ value, onChange, onBlocked, label, multiline = true, rows = 4, dir, lang, className, t }: {
  value: string; onChange: (value: string) => void; onBlocked: () => void; label: string; multiline?: boolean;
  rows?: number; dir?: "ltr" | "rtl"; lang?: string; className?: string; t: Translate;
}) {
  const ref = useRef<HTMLTextAreaElement & HTMLInputElement>(null);
  const [shown, setShown] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const warn = useCallback((counted: boolean) => {
    if (counted) onBlocked();
    setShown(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setShown(false), 3500);
  }, [onBlocked]);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    // Catches paste/drop paths that do not raise a paste event (some IMEs, "paste as plain text", drag from another app).
    const node = ref.current;
    if (!node) return;
    const stop = (event: Event) => {
      const type = (event as InputEvent).inputType;
      if (type === "insertFromPaste" || type === "insertFromDrop" || type === "insertFromYank" || type === "insertFromPasteAsQuotation") {
        event.preventDefault();
      }
    };
    node.addEventListener("beforeinput", stop);
    return () => node.removeEventListener("beforeinput", stop);
  }, []);
  const common = {
    ref, value, "aria-label": label, dir, lang, className,
    autoComplete: "off", autoCorrect: "off", autoCapitalize: "off", spellCheck: false,
    "data-gramm": "false", "data-lpignore": "true",
    onChange: (event: { target: { value: string } }) => onChange(event.target.value),
    onPaste: (event: { preventDefault: () => void }) => { event.preventDefault(); warn(true); },
    onDrop: (event: { preventDefault: () => void }) => { event.preventDefault(); warn(true); },
    onCopy: (event: { preventDefault: () => void }) => { event.preventDefault(); warn(false); },
    onCut: (event: { preventDefault: () => void }) => { event.preventDefault(); warn(false); },
    onContextMenu: (event: { preventDefault: () => void }) => { event.preventDefault(); warn(false); },
  };
  return <>
    {multiline ? <textarea {...common} rows={rows} /> : <input {...common} />}
    <span className="lx-notice" role="status">{shown ? t("Pasting is turned off for this answer", "اللصق متوقف في هذه الإجابة") : ""}</span>
  </>;
}

type Group = { key: string; label: string; hint: string; };
function groupFor(item: Question, t: Translate): Group {
  switch (item.kind) {
    case "mcq": return item.section
      ? { key: item.section, label: sectionLabel(item.section, t), hint: t("Choose the correct answer.", "اختار الإجابة الصحيحة.") }
      : { key: "mcq", label: t("Choose the correct answer", "اختار الإجابة الصحيحة"), hint: "" };
    case "choice": return { key: "choice", label: t("Choose the correct answer", "اختار الإجابة الصحيحة"), hint: "" };
    case "text": return { key: "text", label: t("Written questions", "أسئلة مكتوبة"), hint: "" };
    case "reading": return { key: "reading", label: t("Reading passage", "قطعة القراءة"), hint: t("Read the passage, then answer the questions.", "اقرأ القطعة ثم أجب عن الأسئلة.") };
    case "complete": return { key: "complete", label: t("Complete", "أكمل"), hint: t("Complete each sentence with a suitable word.", "أكمل كل جملة بكلمة مناسبة.") };
    case "find_mistake": return { key: "find_mistake", label: t("Find the mistake", "استخرج الخطأ"), hint: t("Write the wrong word, then its correction.", "اكتب الكلمة الخطأ ثم تصحيحها.") };
    case "punctuation": return { key: "punctuation", label: t("Punctuation", "علامات الترقيم"), hint: t("Rewrite the sentence with correct punctuation and capital letters.", "أعد كتابة الجملة بعلامات الترقيم والحروف الكبيرة الصحيحة.") };
    case "rewrite": return { key: "rewrite", label: t("Rewrite", "أعد الكتابة"), hint: t("Rewrite each sentence using the word in brackets. Keep the same meaning.", "أعد كتابة كل جملة باستخدام الكلمة بين القوسين مع الحفاظ على المعنى.") };
    case "novel": return { key: "novel", label: t("The novel", "سؤال القصة"), hint: t("Answer in your own words.", "أجب بأسلوبك.") };
    case "translation": return { key: "translation", label: t("Translation", "ترجمة"), hint: t("Translate the text.", "ترجم النص.") };
    case "writing": return { key: `writing-${item.writingKind}`, label: writingLabel(item.writingKind, t), hint: t("Write your answer in the box.", "اكتب إجابتك في الصندوق.") };
  }
}

function MarksBadge({ marks, t }: { marks: number; t: Translate }) {
  return <span className="lx-qmarks">{marks} {marks === 1 ? t("mark", "درجة") : t("marks", "درجات")}</span>;
}

function Choices({ name, options, value, onPick, locale }: {
  name: string; options: (string | Record<Locale, string>)[]; value: Answer; onPick: (index: number) => void; locale: Locale;
}) {
  return <div className="lx-choices">{options.map((option, index) => <label className="lx-choice" key={index}>
    <input type="radio" name={name} checked={value === index} onChange={() => onPick(index)} />
    <span className="lx-letter" aria-hidden>{"abcdefgh"[index]}</span>
    <span lang={typeof option === "string" ? "en" : locale} dir={typeof option === "string" ? "ltr" : undefined}>{typeof option === "string" ? option : option[locale]}</span>
  </label>)}</div>;
}

/**
 * A "complete" sentence with its gap drawn as one dotted blank (like an exam paper) holding the answer field.
 * Also used by the teacher's builder preview so both sides look identical.
 */
export function GapSentence({ prompt, value, onChange, label, readOnly = false }: {
  prompt: string; value: string; onChange?: (value: string) => void; label: string; readOnly?: boolean;
}) {
  const parts = splitGap(prompt) ?? [prompt, ""];
  return <span lang="en" dir="ltr" className="lx-sentence">{parts[0]}
    <input className="lx-gap" value={value} aria-label={label} readOnly={readOnly} tabIndex={readOnly ? -1 : undefined}
      autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} onChange={(event) => onChange?.(event.target.value)} />
    {parts[1]}</span>;
}

function Prompt({ no, children, marks, t }: { no: number | string; children: ReactNode; marks: number; t: Translate }) {
  return <div className="lx-qhead"><span className="lx-qno">{no}</span><span className="lx-qtext">{children}</span><MarksBadge marks={marks} t={t} /></div>;
}

function QuestionView({ item, no, index, answer, onAnswer, onBlocked, locale, t }: {
  item: Question; no: number; index: number; answer: Answer; onAnswer: (value: Answer) => void; onBlocked: () => void; locale: Locale; t: Translate;
}) {
  const name = `q-${index}`;
  const marks = questionMarks(item);
  switch (item.kind) {
    case "text": return <fieldset className="lx-q"><legend className="lx-sr">{`${t("Question", "السؤال")} ${no}`}</legend>
      <Prompt no={no} marks={marks} t={t}>{item.prompt[locale]}</Prompt>
      <GuardedField value={typeof answer === "string" ? answer : ""} onChange={onAnswer} onBlocked={onBlocked} t={t} label={`${t("Answer to question", "إجابة السؤال")} ${no}`} />
    </fieldset>;
    case "choice": return <fieldset className="lx-q"><legend className="lx-sr">{`${t("Question", "السؤال")} ${no}`}</legend>
      <Prompt no={no} marks={marks} t={t}>{item.prompt[locale]}</Prompt>
      <Choices name={name} options={item.options ?? []} value={answer} onPick={onAnswer} locale={locale} />
    </fieldset>;
    case "mcq": return <fieldset className="lx-q"><legend className="lx-sr">{`${t("Question", "السؤال")} ${no}`}</legend>
      <Prompt no={no} marks={marks} t={t}><span lang="en" dir="ltr">{item.prompt}</span></Prompt>
      <Choices name={name} options={item.options} value={answer} onPick={onAnswer} locale={locale} />
    </fieldset>;
    case "complete": {
      return <div className="lx-q"><Prompt no={no} marks={marks} t={t}>
        <GapSentence prompt={item.prompt} value={typeof answer === "string" ? answer : ""} onChange={onAnswer}
          label={`${t("Missing word for question", "الكلمة الناقصة للسؤال")} ${no}`} /></Prompt></div>;
    }
    case "find_mistake": {
      const pair = (answer && typeof answer === "object" && !Array.isArray(answer) ? answer : { wrong: "", correction: "" });
      return <div className="lx-q"><Prompt no={no} marks={marks} t={t}><span lang="en" dir="ltr">{item.prompt}</span></Prompt>
        <div className="lx-inline">
          <label className="lx-field"><span>{t("The wrong word", "الكلمة الخطأ")}</span><input lang="en" dir="ltr" value={pair.wrong} autoComplete="off" spellCheck={false}
            onChange={(event) => onAnswer({ ...pair, wrong: event.target.value })} /></label>
          <label className="lx-field"><span>{t("Correction", "التصحيح")}</span><input lang="en" dir="ltr" value={pair.correction} autoComplete="off" spellCheck={false}
            onChange={(event) => onAnswer({ ...pair, correction: event.target.value })} /></label>
        </div></div>;
    }
    case "punctuation": return <div className="lx-q"><Prompt no={no} marks={marks} t={t}><span lang="en" dir="ltr" className="lx-quote">{item.prompt}</span></Prompt>
      <GuardedField value={typeof answer === "string" ? answer : ""} onChange={onAnswer} onBlocked={onBlocked} t={t} rows={2} dir="ltr" lang="en"
        label={`${t("Rewrite the sentence for question", "أعد كتابة الجملة للسؤال")} ${no}`} />
    </div>;
    case "rewrite": return <div className="lx-q"><Prompt no={no} marks={marks} t={t}>
      <span lang="en" dir="ltr">{item.prompt} <strong className="lx-word">({item.word})</strong></span></Prompt>
      <GuardedField value={typeof answer === "string" ? answer : ""} onChange={onAnswer} onBlocked={onBlocked} t={t} rows={2} dir="ltr" lang="en"
        label={`${t("Rewrite the sentence for question", "أعد كتابة الجملة للسؤال")} ${no}`} />
    </div>;
    case "novel": {
      const text = typeof answer === "string" ? answer : "";
      const words = wordCount(text);
      const over = item.maxWords !== undefined && words > item.maxWords;
      const under = item.minWords !== undefined && words < item.minWords;
      return <div className="lx-q"><Prompt no={no} marks={marks} t={t}>
        <span lang="en" dir="ltr">{item.novel && <em className="lx-novel">{item.novel}. </em>}{item.prompt}</span></Prompt>
        <GuardedField value={text} onChange={onAnswer} onBlocked={onBlocked} t={t} rows={9} dir="ltr" lang="en"
          label={`${t("The novel", "سؤال القصة")} — ${t("question", "السؤال")} ${no}`} />
        <p className={`lx-count${over ? " lx-over" : ""}`}>
          <strong>{words}</strong> {t("words", "كلمة")}
          {item.minWords !== undefined && <> · {t("minimum", "الحد الأدنى")} {item.minWords}{under && words > 0 ? ` (${t("too short", "قصير")})` : ""}</>}
          {item.maxWords !== undefined && <> · {t("maximum", "الحد الأقصى")} {item.maxWords}{over ? ` (${t("too long", "طويل")})` : ""}</>}
        </p></div>;
    }
    case "translation": {
      const toArabic = item.direction === "en-ar";
      return <div className="lx-q"><Prompt no={no} marks={marks} t={t}>
        {toArabic ? t("Translate into Arabic:", "ترجم إلى العربية:") : t("Translate into English:", "ترجم إلى الإنجليزية:")}</Prompt>
        <blockquote className="lx-source" dir={toArabic ? "ltr" : "rtl"} lang={toArabic ? "en" : "ar"}>{item.source}</blockquote>
        <GuardedField value={typeof answer === "string" ? answer : ""} onChange={onAnswer} onBlocked={onBlocked} t={t} rows={4}
          dir={toArabic ? "rtl" : "ltr"} lang={toArabic ? "ar" : "en"} label={`${t("Translation for question", "الترجمة للسؤال")} ${no}`} />
      </div>;
    }
    case "writing": {
      const text = typeof answer === "string" ? answer : "";
      const words = wordCount(text);
      const over = item.maxWords !== undefined && words > item.maxWords;
      const under = item.minWords !== undefined && words < item.minWords;
      return <div className="lx-q"><Prompt no={no} marks={marks} t={t}><span lang="en" dir="ltr">{item.prompt}</span></Prompt>
        <GuardedField value={text} onChange={onAnswer} onBlocked={onBlocked} t={t} rows={9} dir="ltr" lang="en"
          label={`${writingLabel(item.writingKind, t)} — ${t("question", "السؤال")} ${no}`} />
        <p className={`lx-count${over ? " lx-over" : ""}`}>
          <strong>{words}</strong> {t("words", "كلمة")}
          {item.minWords !== undefined && <> · {t("minimum", "الحد الأدنى")} {item.minWords}{under && words > 0 ? ` (${t("too short", "قصير")})` : ""}</>}
          {item.maxWords !== undefined && <> · {t("maximum", "الحد الأقصى")} {item.maxWords}{over ? ` (${t("too long", "طويل")})` : ""}</>}
        </p></div>;
    }
    case "reading": {
      const values = Array.isArray(answer) ? answer : [];
      const set = (at: number, value: number | string) => onAnswer(item.items.map((_, i) => i === at ? value : (values[i] ?? null)));
      return <div className="lx-q lx-reading">
        <Prompt no={no} marks={marks} t={t}>{t("Read the passage and answer the questions.", "اقرأ القطعة وأجب عن الأسئلة.")}</Prompt>
        <div className="lx-passage" lang="en" dir="ltr" tabIndex={0} aria-label={t("Reading passage", "قطعة القراءة")}>{item.passage}</div>
        {item.items.map((entry, at) => <fieldset className="lx-sub" key={at}>
          <legend className="lx-sr">{`${no}.${"abcdefghijklmno"[at]}`}</legend>
          <Prompt no={`${no}${"abcdefghijklmno"[at]}`} marks={entry.marks} t={t}><span lang="en" dir="ltr">{entry.prompt}</span></Prompt>
          {entry.kind === "mcq"
            ? <Choices name={`${name}-${at}`} options={entry.options} value={(values[at] ?? null) as Answer} onPick={(picked) => set(at, picked)} locale={locale} />
            : <GuardedField value={typeof values[at] === "string" ? values[at] as string : ""} onChange={(value) => set(at, value)} onBlocked={onBlocked} t={t} rows={2}
              dir="ltr" lang="en" label={`${t("Answer to question", "إجابة السؤال")} ${no}${"abcdefghijklmno"[at]}`} />}
        </fieldset>)}
      </div>;
    }
  }
}

const stamp = (locale: Locale, ms: number) => new Intl.DateTimeFormat(locale === "ar" ? "ar-EG" : "en-GB", {
  day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Cairo",
}).format(ms);

/** Faint, click-through overlay with the student's ID and the time, so a photo of the screen can be traced. */
function ExamWatermark({ locale, publicId, offset }: { locale: Locale; publicId: string; offset: number }) {
  const [now, setNow] = useState(() => Date.now() + offset);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() + offset), 30_000);
    return () => clearInterval(id);
  }, [offset]);
  const text = `${publicId} · ${stamp(locale, now)}`;
  return <div className="lx-watermark" aria-hidden="true"><div>{Array.from({ length: 160 }, (_, at) => <span key={at} dir="ltr">{text}</span>)}</div></div>;
}

const inField = (target: EventTarget | null) => {
  const node = target instanceof Node ? (target instanceof Element ? target : target.parentElement) : null;
  return !!node?.closest("input, textarea, select, [contenteditable='true']");
};

function ExamPaper({ locale, item, offset, publicId, onSubmit }: {
  locale: Locale; item: Assignment; offset: number; publicId?: string | null;
  onSubmit: (answers: Answer[], paste: number[], signals: Integrity) => Promise<void>;
}) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const [confirm, dialog] = useConfirm();
  const [draft] = useState(() => loadDraft(item));
  const [answers, setAnswers] = useState<Answer[]>(draft.answers);
  const [paste, setPaste] = useState<number[]>(draft.paste);
  const signals = useRef<Integrity>(draft.signals);
  const awaySince = useRef<number | null>(null);
  const latest = useRef({ answers: draft.answers, paste: draft.paste });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const deadline = item.durationMinutes && item.attempt?.deadlineAt ? Date.parse(item.attempt.deadlineAt) : null;
  const [now, setNow] = useState(() => Date.now() + offset);
  const [spoken, setSpoken] = useState("");
  const said = useRef({ five: false, one: false });
  const auto = useRef(false);
  const busy = useRef(false);
  const remaining = deadline === null ? null : deadline - now;
  const seconds = remaining === null ? null : Math.max(0, Math.ceil(remaining / 1000));

  latest.current = { answers, paste };
  useEffect(() => { saveDraft(item.id, answers, paste, signals.current); }, [item.id, answers, paste]);
  const snapshot = useCallback((): Integrity => ({
    focusLeaves: signals.current.focusLeaves,
    focusAwayMs: signals.current.focusAwayMs + (awaySince.current === null ? 0 : Date.now() - awaySince.current),
    copyAttempts: signals.current.copyAttempts,
  }), []);

  useEffect(() => {
    // Leaving the exam tab: counted once per departure, with the time spent away. The paper itself cannot be copied or printed.
    const persist = () => saveDraft(item.id, latest.current.answers, latest.current.paste, signals.current);
    const away = () => { if (awaySince.current === null) { awaySince.current = Date.now(); signals.current.focusLeaves += 1; persist(); } };
    const back = () => {
      if (awaySince.current !== null) { signals.current.focusAwayMs += Date.now() - awaySince.current; awaySince.current = null; persist(); }
    };
    const visibility = () => (document.visibilityState === "hidden" ? away() : back());
    const block = (event: Event) => {
      if (inField(event.target)) return;
      event.preventDefault();
      if (event.type === "copy" || event.type === "cut") { signals.current.copyAttempts += 1; persist(); }
    };
    const printed = () => { signals.current.copyAttempts += 1; persist(); };
    window.addEventListener("blur", away);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("beforeprint", printed);
    const blocked = ["copy", "cut", "contextmenu", "dragstart", "selectstart"] as const;
    blocked.forEach((name) => document.addEventListener(name, block));
    return () => {
      window.removeEventListener("blur", away);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("beforeprint", printed);
      blocked.forEach((name) => document.removeEventListener(name, block));
    };
  }, [item.id]);
  useEffect(() => {
    if (deadline === null) return;
    const id = setInterval(() => setNow(Date.now() + offset), 1000);
    return () => clearInterval(id);
  }, [deadline, offset]);
  useEffect(() => {
    if (seconds === null) return;
    if (seconds <= 60 && !said.current.one) {
      said.current.one = true; said.current.five = true;
      setSpoken(t("One minute remaining.", "باقي دقيقة واحدة."));
    } else if (seconds <= 300 && seconds > 60 && !said.current.five) {
      said.current.five = true;
      setSpoken(t("Five minutes remaining.", "باقي خمس دقائق."));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seconds]);

  const send = useCallback(async (automatic: boolean) => {
    if (busy.current) return;
    busy.current = true;
    setSubmitting(true);
    setError("");
    try {
      await onSubmit(answers, paste, snapshot());
      clearDraft(item.id);
    } catch (failure) {
      busy.current = false;
      const code = failure instanceof ApiError ? failure.code : "";
      if (code === "attempt_time_expired" || code === "submission_deadline_passed") {
        setError(t("Time ran out and the server could not accept the answers.", "انتهى الوقت ولم يستطع السيرفر قبول الإجابات."));
      } else if (!(failure instanceof ApiError) && automatic) {
        setError(t("Connection problem. Retrying…", "مشكلة في الاتصال. نعيد المحاولة…"));
        setTimeout(() => void send(true), 3000);
      } else {
        setError(t("The answers could not be submitted. Your work is saved on this device; try again.", "تعذّر تسليم الإجابات. إجاباتك محفوظة على هذا الجهاز؛ حاول مرة أخرى."));
      }
    } finally {
      setSubmitting(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answers, paste, item.id, onSubmit, locale, snapshot]);

  useEffect(() => {
    if (remaining !== null && remaining <= 0 && !auto.current) {
      auto.current = true;
      setSpoken(t("Time is up. Submitting your answers.", "انتهى الوقت. جاري تسليم إجاباتك."));
      void send(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remaining, send]);

  const answered = item.questions.filter((question, index) => isAnswered(question, answers[index])).length;
  async function manualSubmit() {
    const missing = item.questions.length - answered;
    const ok = await confirm({
      title: t("Submit your answers now?", "تسليم الإجابات الآن؟"),
      body: missing
        ? t(`${missing} of ${item.questions.length} questions have no answer. You cannot change answers after submitting.`, `${missing} من ${item.questions.length} أسئلة بدون إجابة. لا يمكنك التعديل بعد التسليم.`)
        : t("You cannot change your answers after submitting.", "لا يمكنك تعديل إجاباتك بعد التسليم."),
      confirmLabel: t("Submit", "سلّم"), cancelLabel: t("Keep working", "أكمل العمل"),
    });
    if (ok) void send(false);
  }

  let part = 0;
  let last = "";
  const urgent = seconds !== null && seconds <= 300;
  return <>
    <p className="lx-print-note">{t("This exam cannot be printed.", "لا يمكن طباعة هذا الامتحان.")}</p>
  <div className="lx-paper lx-secure">
    {publicId && <ExamWatermark locale={locale} publicId={publicId} offset={offset} />}
    {dialog}
    <div className="lx-sticky">
      <div className="lx-sticky-main">
        <strong>{item.title[locale]}</strong>
        <span className="lx-progress">{answered}/{item.questions.length} {t("answered", "تمت الإجابة")}</span>
      </div>
      {seconds !== null && <div className={`lx-timer${urgent ? " lx-urgent" : ""}`} role="timer" aria-label={t("Time remaining", "الوقت المتبقي")}>
        <Timer size={18} aria-hidden /><span dir="ltr">{clock(seconds)}</span></div>}
      <span className="lx-sr" role="status" aria-live="polite">{spoken}</span>
    </div>
    <p className="lx-meta">{t("Total", "المجموع")}: {item.totalMarks} {t("marks", "درجة")}
      {item.durationMinutes ? <> · <Clock size={14} aria-hidden /> {item.durationMinutes} {t("minutes", "دقيقة")}</> : null}
      {" · "}{t("Answers are saved on this device as you type.", "تُحفظ إجاباتك على هذا الجهاز أثناء الكتابة.")}
      {" · "}{t("Leaving this tab and copying the questions are recorded for your teacher.", "مغادرة هذه الصفحة ونسخ الأسئلة بيتسجّلوا للمدرّس.")}</p>
    <form className="lx-form" onSubmit={(event) => { event.preventDefault(); void manualSubmit(); }}>
      {item.questions.map((question, index) => {
        const group = groupFor(question, t);
        const heading = group.key !== last;
        if (heading) part += 1;
        last = group.key;
        const number = index + 1;
        return <section key={index} className="lx-block">
          {heading && <header className="lx-part"><span className="lx-part-no">{t("Part", "الجزء")} {part}</span><h4>{group.label}</h4>{group.hint && <p>{group.hint}</p>}</header>}
          <QuestionView item={question} no={number} index={index} locale={locale} t={t} answer={answers[index]}
            onAnswer={(value) => setAnswers((before) => before.map((entry, at) => at === index ? value : entry))}
            onBlocked={() => setPaste((before) => before.map((count, at) => at === index ? count + 1 : count))} />
        </section>;
      })}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="cms-actions">
        <button className="button button-primary" disabled={submitting}>{submitting ? t("Submitting…", "جاري التسليم…") : t("Submit answers", "سلّم الإجابات")}</button>
      </div>
    </form>
  </div>
  </>;
}

function StartPanel({ locale, item, busy, onStart }: { locale: Locale; item: Assignment; busy: boolean; onStart: () => void }) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  return <div className="lx-start">
    <Hourglass size={28} aria-hidden />
    <h4>{t("Timed assessment", "تقييم بوقت محدد")}</h4>
    <ul>
      <li>{t("Time limit", "المدة")}: <strong>{item.durationMinutes} {t("minutes", "دقيقة")}</strong></li>
      <li>{t("Questions", "الأسئلة")}: <strong>{item.questionCount}</strong> · {t("Total", "المجموع")}: <strong>{item.totalMarks}</strong> {t("marks", "درجة")}</li>
      <li>{t("The countdown starts when you press Start and cannot be paused. If you refresh, it keeps running.", "العد التنازلي يبدأ عند الضغط على ابدأ ولا يمكن إيقافه. لو حدّثت الصفحة يستمر.")}</li>
      <li>{t("Your answers are submitted automatically when time runs out.", "تُسلَّم إجاباتك تلقائياً عند انتهاء الوقت.")}</li>
    </ul>
    <button type="button" className="button button-primary" disabled={busy} onClick={onStart}>{t("Start", "ابدأ")}</button>
  </div>;
}

/** Counts down to a scheduled release; asks the page to reload when the moment arrives. */
function ReleaseCountdown({ at, offset, onElapsed, locale }: { at: string; offset: number; onElapsed: () => void; locale: Locale }) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const [now, setNow] = useState(() => Date.now() + offset);
  const fired = useRef(false);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() + offset), 1000);
    return () => clearInterval(id);
  }, [offset]);
  const left = Math.max(0, Math.ceil((Date.parse(at) - now) / 1000));
  useEffect(() => {
    if (left === 0 && !fired.current) { fired.current = true; setTimeout(onElapsed, 800); }
  }, [left, onElapsed]);
  const days = Math.floor(left / 86_400);
  const rest = left % 86_400;
  const clockText = [Math.floor(rest / 3600), Math.floor((rest % 3600) / 60), rest % 60].map((n) => String(n).padStart(2, "0")).join(":");
  return <span className="lx-countdown" dir="ltr" aria-label={t("Time left", "الوقت المتبقي")}>{days > 0 ? `${days}${t("d", "ي")} ` : ""}{clockText}</span>;
}

const whenLong = (locale: Locale, value: string) => new Intl.DateTimeFormat(locale === "ar" ? "ar-EG" : "en-GB", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Cairo",
}).format(new Date(value));

function ResultView({ locale, item, submission, offset, onReload }: {
  locale: Locale; item: Assignment; submission: StudentSubmission; offset: number; onReload: () => void;
}) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const submitted = <p><CheckCircle2 size={18} aria-hidden /> <strong>{t("Submitted", "تم التسليم")} ✓</strong></p>;
  // Until the marks are released the student sees only this: no score, automatic marks, per-question chips or feedback.
  if (!submission.marksVisible) {
    return <div className="lx-result">
      {submitted}
      {submission.marksReleaseAt
        ? <p className="lx-wait"><Hourglass size={16} aria-hidden /> {t("Your results will appear on", "نتيجتك هتظهر يوم")} <bdi>{whenLong(locale, submission.marksReleaseAt)}</bdi> · <ReleaseCountdown at={submission.marksReleaseAt} offset={offset} onElapsed={onReload} locale={locale} /></p>
        : <p className="lx-wait"><Hourglass size={16} aria-hidden /> {t("Your teacher will release your results.", "المدرّس هيفتح نتيجتك.")}</p>}
    </div>;
  }
  const graded = submission.score != null;
  const hasMarks = submission.totalMarks != null;
  return <div className="lx-result">
    {submitted}
    {graded
      ? <p className="lx-score">{t("Score", "الدرجة")}: <strong>{hasMarks && submission.earnedMarks != null ? `${submission.earnedMarks}/${submission.totalMarks}` : `${submission.score}/100`}</strong></p>
      : submission.autoMarks != null && submission.autoMax != null
        ? <p>{t("Auto-graded so far", "الدرجة الآلية حتى الآن")}: <strong>{submission.autoMarks}/{submission.autoMax}</strong>. {t("Your teacher will mark the written parts.", "المدرّس هيصحح الأجزاء المكتوبة.")}</p>
        : submission.autoScore != null ? <p>{t("Automatic score", "الدرجة الآلية")}: {submission.autoScore}/100</p> : null}
    {submission.autoDetail && <ul className="lx-chips" aria-label={t("Result per question", "النتيجة لكل سؤال")}>
      {item.questions.map((question, index) => {
        // Hand-marked parts (novel, writing, reading short answers) are null in the automatic detail; the teacher's marks fill them in.
        const manual = submission.manualMarks ?? {};
        const raw = submission.autoDetail?.[index];
        const detail = Array.isArray(raw) ? raw.map((part, at) => part ?? manual[`${index}.${at}`] ?? null) : (raw ?? manual[String(index)] ?? null);
        const pending = detail === null || (Array.isArray(detail) && detail.some((part) => part === null));
        const earned = Array.isArray(detail) ? detail.reduce<number>((sum, part) => sum + (part ?? 0), 0) : (detail ?? 0);
        return <li key={index} className={pending ? "lx-pending" : earned >= questionMarks(question) ? "lx-right" : earned > 0 ? "lx-part-ok" : "lx-wrong"}>
          <span>{index + 1}</span>{pending ? t("pending", "قيد التصحيح") : `${earned}/${questionMarks(question)}`}</li>;
      })}
    </ul>}
    {submission.feedback && <p className="learning-text" dir="auto">{submission.feedback}</p>}
    {submission.reviewVisible
      ? <p><Link className="button button-primary" href={`/${locale}/learn/assignments/${item.id}/review`}>{t("Review your answers", "راجع إجاباتك")}</Link></p>
      : submission.reviewReleaseAt
        ? <p className="lx-wait"><Hourglass size={16} aria-hidden /> {t("The review of your answers opens on", "مراجعة إجاباتك هتفتح يوم")} <bdi>{whenLong(locale, submission.reviewReleaseAt)}</bdi> · <ReleaseCountdown at={submission.reviewReleaseAt} offset={offset} onElapsed={onReload} locale={locale} /></p>
        : <p className="lx-hint">{t("The review of your answers will open when your teacher releases it.", "مراجعة إجاباتك هتفتح لما المدرّس يفتحها.")}</p>}
  </div>;
}

export function StudentAssessment({ locale, item, submission, offset, busy, publicId, onStart, onSubmit, onReload }: {
  locale: Locale; item: Assignment; submission?: StudentSubmission; offset: number; busy: boolean; publicId?: string | null;
  onStart: () => void; onSubmit: (answers: Answer[], paste: number[], signals: Integrity) => Promise<void>; onReload?: () => void;
}) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  if (submission) return <ResultView locale={locale} item={item} submission={submission} offset={offset} onReload={onReload ?? (() => window.location.reload())} />;
  const clockNow = Date.now() + offset;
  if (item.dueAt && Date.parse(item.dueAt) <= clockNow) return <p>{t("The deadline has passed.", "انتهى وقت التسليم.")}</p>;
  if (item.questionsHidden) return <StartPanel locale={locale} item={item} busy={busy} onStart={onStart} />;
  const ends = item.durationMinutes && item.attempt?.deadlineAt ? Date.parse(item.attempt.deadlineAt) : null;
  if (ends !== null && ends + GRACE_MS <= clockNow) {
    return <p role="alert" className="error">{t("Your time for this assessment has ended, so it can no longer be submitted.", "انتهى وقتك في هذا التقييم فلا يمكن تسليمه الآن.")}</p>;
  }
  return <ExamPaper locale={locale} item={item} offset={offset} publicId={publicId} onSubmit={onSubmit} />;
}
