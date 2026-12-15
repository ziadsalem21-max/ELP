"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowDown, ArrowUp, BookMarked, BookOpen, Bug, Languages, ListChecks, PenLine, Pilcrow, Plus, Repeat2, TextCursorInput, Trash2,
} from "lucide-react";
import { ApiError } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import { AccessSection, defaultResults, resultsPayload, resultsProblems, type Person, type ResultsPayload } from "./learning-access";
import { GapSentence } from "./learning-exam";
import {
  containsWord, gapCount, questionMarks, sectionKeys, sectionLabel, totalMarks, writingKinds, writingLabel,
  type Assignment, type Copy, type Question, type QuestionKind, type ReadingItem,
} from "./learning-model";
import "./learning.css";

type Draft = { uid: number; q: Question };
type Translate = (en: string, ar: string) => string;
export type AssessmentPayload = {
  year: number; kind: Assignment["kind"]; title: Copy; instructions: Copy; dueAt: string | null;
  durationMinutes: number | null; questions: Question[]; publish: boolean;
} & Partial<ResultsPayload> & { audience?: "everyone" | "limited"; audienceUserIds?: string[] };

const pickerKinds: { kind: Exclude<QuestionKind, "text" | "choice">; icon: typeof ListChecks; en: string; ar: string }[] = [
  { kind: "mcq", icon: ListChecks, en: "Choose (MCQ)", ar: "اختار" },
  { kind: "complete", icon: TextCursorInput, en: "Complete", ar: "أكمل" },
  { kind: "find_mistake", icon: Bug, en: "Find the mistake", ar: "استخرج الخطأ" },
  { kind: "punctuation", icon: Pilcrow, en: "Punctuation", ar: "علامات الترقيم" },
  { kind: "rewrite", icon: Repeat2, en: "Rewrite", ar: "أعد الكتابة" },
  { kind: "translation", icon: Languages, en: "Translation", ar: "ترجمة" },
  { kind: "writing", icon: PenLine, en: "Writing", ar: "كتابة" },
  { kind: "novel", icon: BookMarked, en: "Novel question", ar: "سؤال القصة" },
  { kind: "reading", icon: BookOpen, en: "Reading passage", ar: "قطعة" },
];

export function kindName(kind: QuestionKind, t: Translate) {
  const found = pickerKinds.find((entry) => entry.kind === kind);
  if (found) return t(found.en, found.ar);
  return kind === "choice" ? t("Multiple choice (legacy)", "اختيار من متعدد (قديم)") : t("Written answer (legacy)", "إجابة مكتوبة (قديم)");
}

function blankQuestion(kind: (typeof pickerKinds)[number]["kind"]): Question {
  switch (kind) {
    case "mcq": return { kind, prompt: "", options: ["", "", "", ""], correct: 0, marks: 1 };
    case "complete": return { kind, prompt: "", accepted: [""], marks: 1 };
    case "find_mistake": return { kind, prompt: "", accepted: [{ wrong: "", correction: "" }], marks: 1 };
    case "punctuation": return { kind, prompt: "", correct: "", accepted: [], marks: 1 };
    case "rewrite": return { kind, prompt: "", word: "", accepted: [""], marks: 1 };
    case "novel": return { kind, prompt: "", novel: "", model: "", marks: 3 };
    case "translation": return { kind, direction: "en-ar", source: "", model: "", marks: 2 };
    case "writing": return { kind, writingKind: "paragraph", prompt: "", marks: 5 };
    case "reading": return { kind, passage: "", items: [{ kind: "mcq", prompt: "", options: ["", "", "", ""], correct: 0, marks: 1 }] };
  }
}

function toLocalInput(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Messages for anything the server would reject, so the teacher sees what to fix before saving. */
function findProblems(question: Question, t: Translate): string[] {
  const out: string[] = [];
  const need = (ok: boolean, en: string, ar: string) => { if (!ok) out.push(t(en, ar)); };
  const filled = (value: string | undefined) => (value ?? "").trim() !== "";
  const options = (list: string[]) => need(list.every(filled), "Fill in every option.", "املأ كل الاختيارات.");
  switch (question.kind) {
    case "mcq": need(filled(question.prompt), "Write the question.", "اكتب السؤال."); options(question.options); break;
    case "complete":
      need(gapCount(question.prompt) === 1, "The sentence needs exactly one gap (type dots ...... or ____).", "الجملة محتاجة فراغ واحد بالظبط (اكتب نقط ...... أو ____).");
      need(question.accepted?.some(filled) ?? false, "Add at least one accepted answer.", "أضف إجابة مقبولة واحدة على الأقل.");
      break;
    case "find_mistake":
      need(filled(question.prompt), "Write the sentence.", "اكتب الجملة.");
      need(question.accepted?.some((pair) => filled(pair.wrong) && filled(pair.correction)) ?? false,
        "Add the wrong word and its correction.", "أضف الكلمة الخطأ وتصحيحها.");
      break;
    case "punctuation":
      need(filled(question.prompt), "Write the unpunctuated sentence.", "اكتب الجملة بدون ترقيم.");
      need(filled(question.correct), "Write the correct version.", "اكتب النسخة الصحيحة.");
      break;
    case "rewrite":
      need(filled(question.prompt), "Write the sentence to rewrite.", "اكتب الجملة المطلوب إعادة كتابتها.");
      need(filled(question.word), "Write the word the student must use.", "اكتب الكلمة المطلوب استخدامها.");
      need(question.accepted?.some(filled) ?? false, "Add at least one accepted rewrite.", "أضف إعادة كتابة مقبولة واحدة على الأقل.");
      need((question.accepted ?? []).filter(filled).every((entry) => !filled(question.word) || containsWord(entry, question.word)),
        "Every accepted rewrite must contain the given word.", "كل إعادة كتابة مقبولة لازم تحتوي الكلمة المعطاة.");
      break;
    case "novel":
      need(filled(question.prompt), "Write the question.", "اكتب السؤال.");
      need(!question.minWords || !question.maxWords || question.minWords <= question.maxWords, "Minimum words exceeds the maximum.", "الحد الأدنى للكلمات أكبر من الأقصى.");
      break;
    case "translation": need(filled(question.source), "Write the text to translate.", "اكتب النص المراد ترجمته."); break;
    case "writing":
      need(filled(question.prompt), "Write the task.", "اكتب المطلوب.");
      need(!question.minWords || !question.maxWords || question.minWords <= question.maxWords, "Minimum words exceeds the maximum.", "الحد الأدنى للكلمات أكبر من الأقصى.");
      break;
    case "reading":
      need(filled(question.passage), "Paste or write the passage.", "اكتب القطعة.");
      question.items.forEach((item) => {
        need(filled(item.prompt), "Every sub-question needs text.", "كل سؤال فرعي يحتاج نصاً.");
        if (item.kind === "mcq") options(item.options);
      });
      break;
    case "text": case "choice":
      need(filled(question.prompt.en) && filled(question.prompt.ar), "Write the prompt in both languages.", "اكتب السؤال باللغتين.");
      if (question.kind === "choice") need((question.options ?? []).every((option) => filled(option.en) && filled(option.ar)), "Fill in every option in both languages.", "املأ كل الاختيارات باللغتين.");
      break;
  }
  return out;
}

function clean(question: Question): Question {
  const trim = (value: string) => value.trim();
  switch (question.kind) {
    case "mcq": return { ...question, prompt: trim(question.prompt), options: question.options.map(trim) };
    case "complete": return { ...question, prompt: trim(question.prompt), accepted: (question.accepted ?? []).map(trim).filter(Boolean) };
    case "find_mistake": return {
      ...question, prompt: trim(question.prompt),
      accepted: (question.accepted ?? []).map((pair) => ({ wrong: trim(pair.wrong), correction: trim(pair.correction) })).filter((pair) => pair.wrong && pair.correction),
    };
    case "punctuation": {
      const accepted = (question.accepted ?? []).map(trim).filter(Boolean);
      const { accepted: _drop, ...rest } = question;
      return { ...rest, prompt: trim(question.prompt), correct: trim(question.correct ?? ""), ...(accepted.length ? { accepted } : {}) };
    }
    case "rewrite": return { ...question, prompt: trim(question.prompt), word: trim(question.word), accepted: (question.accepted ?? []).map(trim).filter(Boolean) };
    case "novel": {
      const { model, novel, ...rest } = question;
      return { ...rest, prompt: trim(question.prompt), ...(trim(novel ?? "") ? { novel: trim(novel ?? "") } : {}), ...(trim(model ?? "") ? { model: trim(model ?? "") } : {}) };
    }
    case "translation": {
      const { model, ...rest } = question;
      return { ...rest, source: trim(question.source), ...(trim(model ?? "") ? { model: trim(model ?? "") } : {}) };
    }
    case "writing": return { ...question, prompt: trim(question.prompt) };
    case "reading": return {
      kind: "reading", passage: trim(question.passage),
      items: question.items.map((item): ReadingItem => item.kind === "mcq"
        ? { ...item, prompt: trim(item.prompt), options: item.options.map(trim) }
        : { kind: "short", prompt: trim(item.prompt), marks: item.marks, ...(trim(item.model ?? "") ? { model: trim(item.model ?? "") } : {}) }),
    };
    default: return question;
  }
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="lx-field"><span>{label}</span>{children}</label>;
}

function MarksField({ value, onChange, t }: { value: number; onChange: (value: number) => void; t: Translate }) {
  return <Field label={t("Marks", "الدرجة")}>
    <input type="number" min={0.5} max={100} step={0.5} value={value} className="lx-marks"
      onChange={(event) => onChange(Number(event.target.value))} />
  </Field>;
}

function StringList({ label, values, onChange, add, t, optional = false }: {
  label: string; values: string[]; onChange: (next: string[]) => void; add: string; t: Translate; optional?: boolean;
}) {
  return <div className="lx-list" role="group" aria-label={label}>
    <span className="lx-list-title">{label}</span>
    {values.map((value, index) => <div className="lx-row" key={index}>
      <input value={value} aria-label={`${label} ${index + 1}`} onChange={(event) => onChange(values.map((item, at) => at === index ? event.target.value : item))} />
      {(optional || values.length > 1) && <button type="button" className="lx-icon" aria-label={t("Remove", "احذف")}
        onClick={() => onChange(values.filter((_, at) => at !== index))}><Trash2 size={16} aria-hidden /></button>}
    </div>)}
    <button type="button" className="button button-small button-outline" onClick={() => onChange([...values, ""])}><Plus size={15} aria-hidden />{add}</button>
  </div>;
}

function Options({ options, correct, onChange, t, name }: {
  options: string[]; correct: number; onChange: (options: string[], correct: number) => void; t: Translate; name: string;
}) {
  return <div className="lx-options" role="radiogroup" aria-label={t("Options (select the correct one)", "الاختيارات (حدد الصحيحة)")}>
    {options.map((option, index) => {
      const letter = "ABCDEF"[index];
      return <div className="lx-row lx-option" key={index}>
        <input type="radio" className="lx-radio" name={name} checked={correct === index}
          aria-label={`${t("Correct answer", "الإجابة الصحيحة")}: ${letter}`} onChange={() => onChange(options, index)} />
        <span className="lx-letter" aria-hidden>{letter}</span>
        <input className="lx-text" value={option} aria-label={`${t("Option", "الاختيار")} ${letter}`}
          onChange={(event) => onChange(options.map((item, at) => at === index ? event.target.value : item), correct)} />
      </div>;
    })}
  </div>;
}

function CopyPair({ label, value, onChange }: { label: string; value: Copy; onChange: (next: Copy) => void }) {
  return <div className="cms-pair">{(["en", "ar"] as const).map((language) => (
    <label className="lx-field" key={language}><span>{label} ({language === "en" ? "English" : "العربية"})</span>
      <input value={value[language]} dir={language === "ar" ? "rtl" : "ltr"} lang={language} onChange={(event) => onChange({ ...value, [language]: event.target.value })} />
    </label>
  ))}</div>;
}

function Editor({ q, set, uid, t }: { q: Question; set: (next: Question) => void; uid: number; t: Translate }) {
  const name = `correct-${uid}`;
  switch (q.kind) {
    case "mcq": return <>
      <Field label={t("Section", "القسم")}>
        <select value={q.section ?? ""} onChange={(event) => set({ ...q, section: (event.target.value || undefined) as typeof q.section })}>
          <option value="">{t("No section", "بدون قسم")}</option>
          {sectionKeys.map((key) => <option key={key} value={key}>{sectionLabel(key, t)}</option>)}
        </select></Field>
      <Field label={t("Question", "السؤال")}><textarea rows={2} value={q.prompt} lang="en" dir="ltr" onChange={(event) => set({ ...q, prompt: event.target.value })} /></Field>
      <Options name={name} options={q.options} correct={q.correct ?? 0} t={t} onChange={(options, correct) => set({ ...q, options, correct })} />
      <MarksField value={q.marks} onChange={(marks) => set({ ...q, marks })} t={t} />
    </>;
    case "complete": return <>
      <Field label={t("Sentence with one gap (type dots ...... or ____ for the gap)", "جملة فيها فراغ واحد (اكتب نقط ...... أو ____ مكان الفراغ)")}>
        <textarea rows={2} value={q.prompt} lang="en" dir="ltr" placeholder="She ...... to school every day." onChange={(event) => set({ ...q, prompt: event.target.value })} /></Field>
      <div className="lx-preview" aria-label={t("Preview: what the student sees", "معاينة: اللي هيشوفه الطالب")}>
        <span className="lx-list-title">{t("Preview: what the student sees", "معاينة: اللي هيشوفه الطالب")}</span>
        {gapCount(q.prompt) === 1 ? <GapSentence prompt={q.prompt} value="" readOnly label={t("Preview of the gap", "معاينة الفراغ")} />
          : <em className="lx-none">{t("Add exactly one gap to see the preview.", "أضف فراغاً واحداً بالظبط لتظهر المعاينة.")}</em>}
      </div>
      <StringList label={t("Accepted answers", "الإجابات المقبولة")} values={q.accepted ?? [""]} onChange={(accepted) => set({ ...q, accepted })} add={t("Add another accepted answer", "أضف إجابة مقبولة")} t={t} />
      <p className="lx-hint">{t("Matching ignores capital letters and extra spaces.", "المقارنة لا تفرّق بين الحروف الكبيرة والصغيرة ولا المسافات الزائدة.")}</p>
      <MarksField value={q.marks} onChange={(marks) => set({ ...q, marks })} t={t} />
    </>;
    case "find_mistake": return <>
      <Field label={t("Sentence containing a mistake", "جملة فيها خطأ")}><textarea rows={2} value={q.prompt} lang="en" dir="ltr" onChange={(event) => set({ ...q, prompt: event.target.value })} /></Field>
      <div className="lx-list" role="group" aria-label={t("Accepted (wrong word, correction) pairs", "أزواج (الخطأ، التصحيح) المقبولة")}>
        <span className="lx-list-title">{t("Accepted (wrong word, correction) pairs", "أزواج (الخطأ، التصحيح) المقبولة")}</span>
        {(q.accepted ?? []).map((pair, index) => <div className="lx-row" key={index}>
          <input value={pair.wrong} placeholder={t("Wrong word", "الكلمة الخطأ")} aria-label={`${t("Wrong word", "الكلمة الخطأ")} ${index + 1}`}
            onChange={(event) => set({ ...q, accepted: (q.accepted ?? []).map((item, at) => at === index ? { ...item, wrong: event.target.value } : item) })} />
          <input value={pair.correction} placeholder={t("Correction", "التصحيح")} aria-label={`${t("Correction", "التصحيح")} ${index + 1}`}
            onChange={(event) => set({ ...q, accepted: (q.accepted ?? []).map((item, at) => at === index ? { ...item, correction: event.target.value } : item) })} />
          {(q.accepted ?? []).length > 1 && <button type="button" className="lx-icon" aria-label={t("Remove", "احذف")}
            onClick={() => set({ ...q, accepted: (q.accepted ?? []).filter((_, at) => at !== index) })}><Trash2 size={16} aria-hidden /></button>}
        </div>)}
        <button type="button" className="button button-small button-outline"
          onClick={() => set({ ...q, accepted: [...(q.accepted ?? []), { wrong: "", correction: "" }] })}><Plus size={15} aria-hidden />{t("Add another pair", "أضف زوجاً آخر")}</button>
      </div>
      <MarksField value={q.marks} onChange={(marks) => set({ ...q, marks })} t={t} />
    </>;
    case "punctuation": return <>
      <Field label={t("Unpunctuated sentence", "الجملة بدون ترقيم")}><textarea rows={2} value={q.prompt} lang="en" dir="ltr" onChange={(event) => set({ ...q, prompt: event.target.value })} /></Field>
      <Field label={t("Correct version", "النسخة الصحيحة")}><textarea rows={2} value={q.correct ?? ""} lang="en" dir="ltr" onChange={(event) => set({ ...q, correct: event.target.value })} /></Field>
      <StringList optional label={t("Other accepted versions (optional)", "نسخ مقبولة أخرى (اختياري)")} values={q.accepted ?? []} onChange={(accepted) => set({ ...q, accepted })} add={t("Add another accepted version", "أضف نسخة مقبولة")} t={t} />
      <p className="lx-hint">{t("Punctuation and capital letters must match exactly. Extra spaces are ignored.", "علامات الترقيم والحروف الكبيرة لازم تتطابق تماماً. المسافات الزائدة تُهمل.")}</p>
      <MarksField value={q.marks} onChange={(marks) => set({ ...q, marks })} t={t} />
    </>;
    case "rewrite": return <>
      <Field label={t("Sentence to rewrite", "الجملة المطلوب إعادة كتابتها")}><textarea rows={2} value={q.prompt} lang="en" dir="ltr" onChange={(event) => set({ ...q, prompt: event.target.value })} /></Field>
      <Field label={t("Word the student must use (shown in brackets)", "الكلمة المطلوب استخدامها (تظهر بين قوسين)")}>
        <input value={q.word} lang="en" dir="ltr" maxLength={40} onChange={(event) => set({ ...q, word: event.target.value })} /></Field>
      {q.word.trim() && q.prompt.trim() && <div className="lx-preview"><span className="lx-list-title">{t("Preview: what the student sees", "معاينة: اللي هيشوفه الطالب")}</span>
        <span lang="en" dir="ltr">{q.prompt} <strong className="lx-word">({q.word.trim()})</strong></span></div>}
      <StringList label={t("Accepted rewrites", "إعادات الكتابة المقبولة")} values={q.accepted ?? [""]} onChange={(accepted) => set({ ...q, accepted })} add={t("Add another accepted rewrite", "أضف إعادة كتابة مقبولة")} t={t} />
      <p className="lx-hint">{t("Marked automatically: capital letters, extra spaces and a final . ! ? are ignored, and the answer must contain the given word.", "التصحيح آلي: لا فرق بين الحروف الكبيرة والصغيرة ولا المسافات الزائدة ولا . ! ? في آخر الجملة، والإجابة لازم تحتوي الكلمة المعطاة.")}</p>
      <MarksField value={q.marks} onChange={(marks) => set({ ...q, marks })} t={t} />
    </>;
    case "novel": return <>
      <Field label={t("Novel (optional)", "القصة (اختياري)")}><input value={q.novel ?? ""} lang="en" dir="ltr" maxLength={200} onChange={(event) => set({ ...q, novel: event.target.value })} /></Field>
      <Field label={t("Question", "السؤال")}><textarea rows={3} value={q.prompt} lang="en" dir="ltr" onChange={(event) => set({ ...q, prompt: event.target.value })} /></Field>
      <Field label={t("Model answer / key points (only you see this, next to the student's answer)", "إجابة نموذجية / نقاط أساسية (تظهر لك فقط بجوار إجابة الطالب)")}>
        <textarea rows={4} maxLength={3000} value={q.model ?? ""} lang="en" dir="ltr" onChange={(event) => set({ ...q, model: event.target.value })} /></Field>
      <div className="lx-inline">
        <Field label={t("Minimum words (optional)", "أقل عدد كلمات (اختياري)")}>
          <input type="number" min={1} max={1000} value={q.minWords ?? ""} className="lx-marks" onChange={(event) => set({ ...q, minWords: event.target.value ? Number(event.target.value) : undefined })} /></Field>
        <Field label={t("Maximum words (optional)", "أقصى عدد كلمات (اختياري)")}>
          <input type="number" min={1} max={1000} value={q.maxWords ?? ""} className="lx-marks" onChange={(event) => set({ ...q, maxWords: event.target.value ? Number(event.target.value) : undefined })} /></Field>
        <MarksField value={q.marks} onChange={(marks) => set({ ...q, marks })} t={t} />
      </div>
      <p className="lx-hint">{t("Marked by you. Students never see the model answer.", "تصحيحه عليك. الطلاب لا يرون الإجابة النموذجية.")}</p>
    </>;
    case "translation": return <>
      <Field label={t("Direction", "الاتجاه")}>
        <select value={q.direction} onChange={(event) => set({ ...q, direction: event.target.value as typeof q.direction })}>
          <option value="en-ar">{t("English to Arabic", "من الإنجليزية إلى العربية")}</option>
          <option value="ar-en">{t("Arabic to English", "من العربية إلى الإنجليزية")}</option>
        </select></Field>
      <Field label={t("Text to translate", "النص المراد ترجمته")}>
        <textarea rows={3} value={q.source} dir={q.direction === "en-ar" ? "ltr" : "rtl"} onChange={(event) => set({ ...q, source: event.target.value })} /></Field>
      <Field label={t("Model answer (shown to you when grading)", "إجابة نموذجية (تظهر لك عند التصحيح)")}>
        <textarea rows={2} value={q.model ?? ""} dir={q.direction === "en-ar" ? "rtl" : "ltr"} onChange={(event) => set({ ...q, model: event.target.value })} /></Field>
      <MarksField value={q.marks} onChange={(marks) => set({ ...q, marks })} t={t} />
    </>;
    case "writing": return <>
      <Field label={t("Kind of writing", "نوع الكتابة")}>
        <select value={q.writingKind} onChange={(event) => set({ ...q, writingKind: event.target.value as typeof q.writingKind })}>
          {writingKinds.map((key) => <option key={key} value={key}>{writingLabel(key, t)}</option>)}
        </select></Field>
      <Field label={t("Task", "المطلوب")}><textarea rows={3} value={q.prompt} lang="en" dir="ltr" onChange={(event) => set({ ...q, prompt: event.target.value })} /></Field>
      <div className="lx-inline">
        <Field label={t("Minimum words (optional)", "أقل عدد كلمات (اختياري)")}>
          <input type="number" min={1} max={1000} value={q.minWords ?? ""} className="lx-marks" onChange={(event) => set({ ...q, minWords: event.target.value ? Number(event.target.value) : undefined })} /></Field>
        <Field label={t("Maximum words (optional)", "أقصى عدد كلمات (اختياري)")}>
          <input type="number" min={1} max={1000} value={q.maxWords ?? ""} className="lx-marks" onChange={(event) => set({ ...q, maxWords: event.target.value ? Number(event.target.value) : undefined })} /></Field>
        <MarksField value={q.marks} onChange={(marks) => set({ ...q, marks })} t={t} />
      </div>
    </>;
    case "reading": return <>
      <Field label={t("Passage", "القطعة")}><textarea rows={7} value={q.passage} lang="en" dir="ltr" onChange={(event) => set({ ...q, passage: event.target.value })} /></Field>
      {q.items.map((item, index) => <fieldset className="lx-sub" key={index}>
        <legend>{t("Sub-question", "سؤال فرعي")} {index + 1}</legend>
        <Field label={t("Type", "النوع")}>
          <select value={item.kind} onChange={(event) => {
            const next: ReadingItem = event.target.value === "mcq"
              ? { kind: "mcq", prompt: item.prompt, options: ["", "", "", ""], correct: 0, marks: item.marks }
              : { kind: "short", prompt: item.prompt, marks: item.marks };
            set({ ...q, items: q.items.map((entry, at) => at === index ? next : entry) });
          }}>
            <option value="mcq">{t("Choose (MCQ)", "اختار")}</option>
            <option value="short">{t("Short written answer", "إجابة قصيرة مكتوبة")}</option>
          </select></Field>
        <Field label={t("Question", "السؤال")}><input value={item.prompt} lang="en" dir="ltr"
          onChange={(event) => set({ ...q, items: q.items.map((entry, at) => at === index ? { ...entry, prompt: event.target.value } : entry) })} /></Field>
        {item.kind === "mcq"
          ? <Options name={`${name}-${index}`} options={item.options} correct={item.correct ?? 0} t={t}
            onChange={(options, correct) => set({ ...q, items: q.items.map((entry, at) => at === index ? { ...item, options, correct } : entry) })} />
          : <Field label={t("Model answer (shown to you when grading)", "إجابة نموذجية (تظهر لك عند التصحيح)")}><input value={item.model ?? ""} lang="en" dir="ltr"
            onChange={(event) => set({ ...q, items: q.items.map((entry, at) => at === index ? { ...item, model: event.target.value } : entry) })} /></Field>}
        <div className="lx-inline">
          <MarksField value={item.marks} t={t} onChange={(marks) => set({ ...q, items: q.items.map((entry, at) => at === index ? { ...entry, marks } : entry) })} />
          {q.items.length > 1 && <button type="button" className="button button-small button-outline"
            onClick={() => set({ ...q, items: q.items.filter((_, at) => at !== index) })}>{t("Remove sub-question", "احذف السؤال الفرعي")}</button>}
        </div>
      </fieldset>)}
      <div className="cms-actions">
        <button type="button" className="button button-small button-outline" disabled={q.items.length >= 15}
          onClick={() => set({ ...q, items: [...q.items, { kind: "mcq", prompt: "", options: ["", "", "", ""], correct: 0, marks: 1 }] })}><Plus size={15} aria-hidden />{t("Add sub-question", "أضف سؤالاً فرعياً")}</button>
        <span className="lx-hint">{t("Marks for the passage:", "درجة القطعة:")} {questionMarks(q)}</span>
      </div>
    </>;
    case "text": return <CopyPair label={t("Prompt", "نص السؤال")} value={q.prompt} onChange={(prompt) => set({ ...q, prompt })} />;
    case "choice": return <>
      <CopyPair label={t("Prompt", "نص السؤال")} value={q.prompt} onChange={(prompt) => set({ ...q, prompt })} />
      {(q.options ?? []).map((option, index) => <CopyPair key={index} label={`${t("Option", "الاختيار")} ${index + 1}`} value={option}
        onChange={(next) => set({ ...q, options: (q.options ?? []).map((entry, at) => at === index ? next : entry) })} />)}
      <Field label={t("Correct option", "الإجابة الصحيحة")}>
        <select value={q.correctOption ?? 0} onChange={(event) => set({ ...q, correctOption: Number(event.target.value) })}>
          {(q.options ?? []).map((_, index) => <option key={index} value={index}>{index + 1}</option>)}
        </select></Field>
    </>;
  }
}

export function AssessmentBuilder({ locale, initial, busy, onSave, onCancel }: {
  locale: Locale; initial?: Assignment; busy: boolean;
  /** The key is stable for this form, so a double click or a retry cannot create the assessment twice. */
  onSave: (payload: AssessmentPayload, idempotencyKey: string) => Promise<void>; onCancel?: () => void;
}) {
  const t: Translate = (en, ar) => localized(locale, en, ar);
  const [confirm, dialog] = useConfirm();
  const [seed] = useState(() => initial?.questions.length ? initial.questions.map((q, index) => ({ uid: index + 1, q })) : [] as Draft[]);
  const [drafts, setDrafts] = useState<Draft[]>(seed);
  const nextUid = useRef(seed.length + 1);
  const [year, setYear] = useState(initial?.year ?? 1);
  const [kind, setKind] = useState<Assignment["kind"]>(initial?.kind ?? "quiz");
  const [title, setTitle] = useState<Copy>(initial?.title ?? { en: "", ar: "" });
  const [instructions, setInstructions] = useState<Copy>(initial?.instructions ?? { en: "", ar: "" });
  const [dueAt, setDueAt] = useState(toLocalInput(initial?.dueAt ?? null));
  const [duration, setDuration] = useState(initial?.durationMinutes ? String(initial.durationMinutes) : "");
  const [publish, setPublish] = useState(false);
  /** Results and who-can-take-it are set when creating; an existing assessment edits them from its own panel. */
  const [results, setResults] = useState(defaultResults);
  const [audience, setAudience] = useState<"everyone" | "limited">("everyone");
  const [people, setPeople] = useState<Person[]>([]);
  const [problems, setProblems] = useState<string[]>([]);
  const [failure, setFailure] = useState("");
  const [saving, setSaving] = useState(false);
  const saveKey = useRef(globalThis.crypto?.randomUUID?.() ?? `k${Date.now()}${Math.random().toString(36).slice(2)}`);
  const inFlight = useRef(false);

  const total = totalMarks(drafts.map((entry) => entry.q));
  const setQuestion = (uid: number, q: Question) => setDrafts((before) => before.map((entry) => entry.uid === uid ? { uid, q } : entry));
  const move = (index: number, by: -1 | 1) => setDrafts((before) => {
    const copy = [...before];
    const target = index + by;
    if (target < 0 || target >= copy.length) return before;
    [copy[index], copy[target]] = [copy[target], copy[index]];
    return copy;
  });
  async function remove(entry: Draft, index: number) {
    const ok = await confirm({
      title: t(`Delete question ${index + 1}?`, `حذف السؤال ${index + 1}؟`),
      body: t("This removes the question and its answer key from the assessment you are editing.", "هيتم حذف السؤال ومفتاح إجابته من التقييم اللي بتعدّله."),
      confirmLabel: t("Delete question", "احذف السؤال"), cancelLabel: t("Keep it", "احتفظ به"), tone: "danger",
    });
    if (ok) setDrafts((before) => before.filter((item) => item.uid !== entry.uid));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const found: string[] = [];
    if (!title.en.trim() || !title.ar.trim()) found.push(t("Add a title in English and Arabic.", "أضف عنواناً بالعربية والإنجليزية."));
    if (!instructions.en.trim() || !instructions.ar.trim()) found.push(t("Add instructions in English and Arabic.", "أضف التعليمات بالعربية والإنجليزية."));
    if (!drafts.length) found.push(t("Add at least one question.", "أضف سؤالاً واحداً على الأقل."));
    drafts.forEach((entry, index) => findProblems(entry.q, t).forEach((message) => found.push(`${t("Question", "السؤال")} ${index + 1}: ${message}`)));
    if (!initial) {
      found.push(...resultsProblems(results, t));
      if (audience === "limited" && publish && people.length === 0) found.push(t("Limited access needs at least one student before it can be published.", "الوصول المحدود محتاج طالب واحد على الأقل قبل النشر."));
    }
    setProblems(found);
    setFailure("");
    if (found.length) return;
    if (publish && !initial?.publishedAt) {
      const ok = await confirm({
        title: t(`Publish ${title.en.trim()} to all Year ${year} students now?`, `نشر ${title.ar.trim()} لكل طلاب السنة ${year} الآن؟`),
        body: t("Students will see it immediately. You can undo this until the first student starts it.", "الطلاب هيشوفوه فوراً. تقدر تتراجع لحد ما أول طالب يبدأه."),
        confirmLabel: t("Publish now", "انشر الآن"), cancelLabel: t("Not yet", "مش دلوقتي"),
      });
      if (!ok) return;
    }
    inFlight.current = true;
    setSaving(true);
    try {
      await onSave({
        year, kind, title: { en: title.en.trim(), ar: title.ar.trim() }, instructions: { en: instructions.en.trim(), ar: instructions.ar.trim() },
        dueAt: dueAt ? new Date(dueAt).toISOString() : null, durationMinutes: duration ? Number(duration) : null,
        questions: drafts.map((entry) => clean(entry.q)), publish,
        ...(initial ? {} : { ...resultsPayload(results), audience, audienceUserIds: audience === "limited" ? people.map((person) => person.userId) : [] }),
      }, saveKey.current);
    } catch (error) {
      const code = error instanceof ApiError ? error.code : "";
      setFailure(code === "assignment_has_submissions"
        ? t("Students have already submitted this assessment, so it can no longer be edited.", "الطلاب سلّموا هذا التقييم بالفعل، فلا يمكن تعديله.")
        : code === "learning_due_in_past" ? t("The deadline must be in the future.", "لازم يكون الموعد النهائي في المستقبل.")
          : code === "learning_audience_empty" ? t("Limited access needs at least one student before it can be published.", "الوصول المحدود محتاج طالب واحد على الأقل قبل النشر.")
          : code === "learning_audience_invalid" ? t("One of the chosen students is not in this year.", "أحد الطلاب المختارين مش في السنة دي.")
          : t("The assessment could not be saved. Check every field and try again.", "تعذّر حفظ التقييم. راجع كل الحقول وحاول مرة أخرى."));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return <form className="form lx-builder" onSubmit={(event) => void save(event)} noValidate>
    {dialog}
    <div className="lx-inline">
      <Field label={t("Academic year", "السنة الدراسية")}><select value={year} onChange={(event) => { setYear(Number(event.target.value)); setPeople([]); }}>
        {[1, 2, 3].map((value) => <option key={value} value={value}>{value}</option>)}</select></Field>
      <Field label={t("Type", "النوع")}><select value={kind} onChange={(event) => setKind(event.target.value as Assignment["kind"])}>
        <option value="assignment">{t("Assignment", "واجب")}</option><option value="quiz">{t("Quiz", "اختبار قصير")}</option>
        <option value="exam">{t("Exam", "امتحان")}</option></select></Field>
      <Field label={t("Time limit in minutes (optional)", "المدة بالدقائق (اختياري)")}>
        <input type="number" min={1} max={600} value={duration} className="lx-marks" onChange={(event) => setDuration(event.target.value)} /></Field>
      <Field label={t("Deadline in this device’s time zone", "الموعد النهائي بتوقيت هذا الجهاز")}>
        <input type="datetime-local" value={dueAt} onChange={(event) => setDueAt(event.target.value)} /></Field>
    </div>
    {duration && <p className="lx-hint">{t("The countdown starts when the student presses Start. The server accepts answers for 30 seconds after it ends.", "العد التنازلي يبدأ لما الطالب يضغط ابدأ. السيرفر يقبل الإجابات 30 ثانية بعد انتهائه.")}</p>}
    <CopyPair label={t("Title", "العنوان")} value={title} onChange={setTitle} />
    <div className="cms-pair">{(["en", "ar"] as const).map((language) => (
      <label className="lx-field" key={language}><span>{t("Instructions", "التعليمات")} ({language === "en" ? "English" : "العربية"})</span>
        <textarea rows={3} value={instructions[language]} dir={language === "ar" ? "rtl" : "ltr"} lang={language}
          onChange={(event) => setInstructions({ ...instructions, [language]: event.target.value })} /></label>
    ))}</div>

    {!initial && <AccessSection locale={locale} year={year} results={results} onResults={setResults} audience={audience} onAudience={setAudience} people={people}
      onAdd={(person) => setPeople((before) => before.some((entry) => entry.userId === person.userId) ? before : [...before, person])}
      onRemove={(person) => setPeople((before) => before.filter((entry) => entry.userId !== person.userId))} />}

    <div className="lx-bar" role="status">
      <strong>{t("Questions", "الأسئلة")}: {drafts.length}</strong>
      <strong>{t("Total marks", "مجموع الدرجات")}: {total}</strong>
    </div>

    <ol className="lx-questions">
      {drafts.map((entry, index) => {
        const found = pickerKinds.find((candidate) => candidate.kind === entry.q.kind);
        const Icon = found?.icon ?? PenLine;
        return <li className="lx-card" key={entry.uid}>
          <header className="lx-card-head">
            <span className="lx-number">{index + 1}</span>
            <Icon size={18} aria-hidden />
            <strong>{kindName(entry.q.kind, t)}</strong>
            <span className="lx-spacer" />
            <span className="lx-chip">{questionMarks(entry.q)} {t("marks", "درجة")}</span>
            <button type="button" className="lx-icon" disabled={index === 0} onClick={() => move(index, -1)} aria-label={t("Move up", "انقل لأعلى")}><ArrowUp size={16} aria-hidden /></button>
            <button type="button" className="lx-icon" disabled={index === drafts.length - 1} onClick={() => move(index, 1)} aria-label={t("Move down", "انقل لأسفل")}><ArrowDown size={16} aria-hidden /></button>
            <button type="button" className="lx-icon lx-danger" onClick={() => void remove(entry, index)} aria-label={t("Delete question", "احذف السؤال")}><Trash2 size={16} aria-hidden /></button>
          </header>
          <div className="lx-body"><Editor q={entry.q} uid={entry.uid} t={t} set={(q) => setQuestion(entry.uid, q)} /></div>
        </li>;
      })}
    </ol>
    {drafts.length === 0 && <p className="lx-empty">{t("No questions yet. Pick a type below to add the first one.", "لا توجد أسئلة بعد. اختر نوعاً بالأسفل لإضافة أول سؤال.")}</p>}

    <div className="lx-picker" role="group" aria-label={t("Add a question", "أضف سؤالاً")}>
      <span className="lx-list-title">{t("Add a question", "أضف سؤالاً")}</span>
      <div className="lx-picker-grid">
        {pickerKinds.map(({ kind: pick, icon: Icon, en, ar }) => <button type="button" className="lx-pick" key={pick} disabled={drafts.length >= 60}
          onClick={() => { const uid = nextUid.current++; setDrafts((before) => [...before, { uid, q: blankQuestion(pick) }]); }}>
          <Icon size={22} aria-hidden /><strong>{t(en, ar)}</strong><small>{t(ar, en)}</small>
        </button>)}
      </div>
    </div>

    {problems.length > 0 && <div role="alert" className="error"><strong>{t("Please fix:", "من فضلك صحّح:")}</strong>
      <ul>{problems.map((message) => <li key={message}>{message}</li>)}</ul></div>}
    {failure && <p role="alert" className="error">{failure}</p>}
    <div className="cms-actions">
      {!initial?.publishedAt && <label className="check-label"><input type="checkbox" checked={publish} onChange={(event) => setPublish(event.target.checked)} />{t("Publish now", "انشر الآن")}</label>}
      <button className="button button-primary" disabled={busy || saving} aria-busy={saving}>{saving ? t("Saving…", "جارٍ الحفظ…") : initial ? t("Save changes", "احفظ التعديلات") : t("Save assessment", "احفظ التقييم")}</button>
      {onCancel && <button type="button" className="button button-outline" onClick={onCancel}>{t("Cancel", "إلغاء")}</button>}
    </div>
  </form>;
}
