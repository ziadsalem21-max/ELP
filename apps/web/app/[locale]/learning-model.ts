import type { Locale } from "../../lib/content";

export type Copy = Record<Locale, string>;
export const sectionKeys = ["vocabulary", "grammar", "dialogue", "reading"] as const;
export type Section = (typeof sectionKeys)[number];
export const writingKinds = ["paragraph", "email", "essay", "story"] as const;
export type WritingKind = (typeof writingKinds)[number];

/** Answer keys (correct, accepted, model) exist only in the teacher payload; students never receive them. */
export type ReadingItem =
  | { kind: "mcq"; prompt: string; options: string[]; correct?: number; marks: number }
  | { kind: "short"; prompt: string; model?: string; marks: number };

export type Question =
  | { kind: "text"; prompt: Copy; marks?: number }
  | { kind: "choice"; prompt: Copy; options?: Copy[]; correctOption?: number; marks?: number }
  | { kind: "mcq"; section?: Section; prompt: string; options: string[]; correct?: number; marks: number }
  | { kind: "complete"; prompt: string; accepted?: string[]; marks: number }
  | { kind: "find_mistake"; prompt: string; accepted?: { wrong: string; correction: string }[]; marks: number }
  | { kind: "punctuation"; prompt: string; correct?: string; marks: number }
  | { kind: "translation"; direction: "en-ar" | "ar-en"; source: string; model?: string; marks: number }
  | { kind: "writing"; writingKind: WritingKind; prompt: string; minWords?: number; maxWords?: number; marks: number }
  | { kind: "reading"; passage: string; items: ReadingItem[]; marks?: number };

export type QuestionKind = Question["kind"];

export type Answer = null | number | string | { wrong: string; correction: string } | (null | number | string)[];

export type Assignment = {
  id: string;
  year: number;
  kind: "assignment" | "quiz" | "exam";
  title: Copy;
  instructions: Copy;
  dueAt: string | null;
  durationMinutes: number | null;
  questions: Question[];
  publishedAt: string | null;
  /** Student payload only. */
  questionsHidden?: boolean;
  questionCount?: number;
  totalMarks?: number;
  attempt?: { startedAt: string; deadlineAt: string | null } | null;
};

export type Submission = {
  id: string;
  assignmentId: string;
  studentName: string;
  studentPublicId: string;
  answers: Answer[];
  submittedAt: string;
  autoScore: number | null;
  score: number | null;
  feedback: string | null;
  autoMarks: number | null;
  autoMax: number | null;
  totalMarks: number | null;
  autoDetail: (number | null | (number | null)[])[] | null;
  pasteAttempts: number[] | null;
  manualMarks: Record<string, number> | null;
  earnedMarks: number | null;
  startedAt: string | null;
};

export function questionMarks(item: Question): number {
  if (item.kind === "reading") return item.items.reduce((sum, entry) => sum + entry.marks, 0);
  return item.marks ?? 1;
}

export function totalMarks(questions: Question[]) {
  return questions.reduce((sum, item) => sum + questionMarks(item), 0);
}

/** Slots the teacher marks by hand: "i" for a question, "i.j" for a short item inside a reading passage. */
export function manualSlots(questions: Question[]) {
  const slots: { key: string; max: number; index: number; item?: number }[] = [];
  questions.forEach((item, index) => {
    if (item.kind === "text" || item.kind === "translation" || item.kind === "writing") slots.push({ key: String(index), max: questionMarks(item), index });
    if (item.kind === "reading") item.items.forEach((entry, at) => {
      if (entry.kind === "short") slots.push({ key: `${index}.${at}`, max: entry.marks, index, item: at });
    });
  });
  return slots;
}

export function blankAnswer(item: Question): Answer {
  switch (item.kind) {
    case "find_mistake": return { wrong: "", correction: "" };
    case "reading": return item.items.map((entry) => entry.kind === "short" ? "" : null);
    case "mcq": case "choice": return null;
    default: return "";
  }
}

export function wordCount(value: string) {
  const words = value.trim().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu);
  return words ? words.length : 0;
}

export function isAnswered(item: Question, answer: Answer): boolean {
  if (answer === null || answer === undefined) return false;
  if (item.kind === "find_mistake") {
    const pair = answer as { wrong: string; correction: string };
    return pair.wrong.trim() !== "" || pair.correction.trim() !== "";
  }
  if (Array.isArray(answer)) return answer.some((part) => part !== null && String(part).trim() !== "");
  return typeof answer === "number" || String(answer).trim() !== "";
}

export function sectionLabel(section: Section, t: (en: string, ar: string) => string) {
  return {
    vocabulary: t("Vocabulary", "المفردات"),
    grammar: t("Grammar", "القواعد"),
    dialogue: t("Dialogue", "الحوار"),
    reading: t("Reading", "القراءة"),
  }[section];
}

export function writingLabel(kind: WritingKind, t: (en: string, ar: string) => string) {
  return {
    paragraph: t("Paragraph", "فقرة"),
    email: t("Email", "بريد إلكتروني"),
    essay: t("Essay", "مقال"),
    story: t("Story", "قصة"),
  }[kind];
}
