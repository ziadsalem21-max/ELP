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
  | { kind: "punctuation"; prompt: string; correct?: string; accepted?: string[]; marks: number }
  | { kind: "rewrite"; prompt: string; word: string; accepted?: string[]; marks: number }
  | { kind: "translation"; direction: "en-ar" | "ar-en"; source: string; model?: string; marks: number }
  | { kind: "writing"; writingKind: WritingKind; prompt: string; minWords?: number; maxWords?: number; marks: number }
  | { kind: "novel"; prompt: string; novel?: string; minWords?: number; maxWords?: number; model?: string; marks: number }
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
  /** Teacher payload only. */
  deletedAt?: string | null;
  purgeAt?: string | null;
  submissionCount?: number;
  attemptCount?: number;
  marksRelease?: ReleaseMode;
  marksReleaseAt?: string | null;
  reviewRelease?: ReleaseMode;
  reviewReleaseAt?: string | null;
  reviewShowAnswers?: boolean;
  audience?: "everyone" | "limited";
  audienceCount?: number;
  retakeOf?: string | null;
  releaseStats?: { total: number; marked: number; marksVisible: number; reviewVisible: number };
};

export type ReleaseMode = "now" | "at" | "manual";

/**
 * What a student gets for their own submission. Before the marks are released only the first group exists: the rest is
 * never sent by the server, so every check must go through marksVisible (undefined is not "no marks yet").
 */
export type StudentSubmission = {
  id: string;
  assignmentId: string;
  submittedAt: string;
  startedAt: string | null;
  marksVisible: boolean;
  reviewVisible: boolean;
  /** Countdown targets, present only while a scheduled release is still ahead. */
  marksReleaseAt: string | null;
  reviewReleaseAt: string | null;
  autoScore?: number | null;
  score?: number | null;
  feedback?: string | null;
  gradedAt?: string | null;
  autoMarks?: number | null;
  autoMax?: number | null;
  totalMarks?: number | null;
  autoDetail?: (number | null | (number | null)[])[] | null;
  manualMarks?: Record<string, number> | null;
  earnedMarks?: number | null;
};

/** One question of the student review: the student's projection plus their answer, marks per part and (optionally) the key. */
export type ReviewItem = Question & {
  index: number;
  answer: Answer;
  max: number;
  earned: number | null;
  parts?: { answer: Answer; earned: number | null; max: number; key?: { correct?: number; model?: string | null } }[];
  key?: { correctOption?: number; correct?: number; accepted?: (string | { wrong: string; correction: string })[]; model?: string | null };
};

export type StudentReview = {
  serverNow: string;
  assignment: { id: string; kind: Assignment["kind"]; title: Copy; instructions: Copy };
  submission: { id: string; submittedAt: string; score: number | null; earnedMarks: number | null; totalMarks: number | null; feedback: string | null };
  showAnswers: boolean;
  questions: ReviewItem[];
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
  /** Teacher payload only: release state and exam-integrity signals. */
  marksVisible?: boolean;
  reviewVisible?: boolean;
  needsMarking?: boolean;
  marksReleasedAt?: string | null;
  reviewReleasedAt?: string | null;
  focusLeaves?: number;
  focusAwayMs?: number;
  copyAttempts?: number;
  /** Teacher payload only: overrides keyed "i" or "i.j", the automatic detail before them, and who changed what. */
  overrides?: Record<string, number>;
  rawAutoDetail?: (number | null | (number | null)[])[] | null;
  overrideLog?: { key: string; from: number | null; to: number | null; by: string | null; at: string }[];
};

/** A gap in a "complete" sentence: 2+ underscores, 4+ dots, or the ellipsis character. */
const gapPattern = /_{2,}|[.…]*…[.…]*|\.{4,}/;
export const gapCount = (value: string) => (value.match(new RegExp(gapPattern.source, "g")) ?? []).length;
/** Splits a sentence around its (first) gap; null when it has none. */
export function splitGap(value: string): [string, string] | null {
  const match = gapPattern.exec(value);
  if (!match) return null;
  return [value.slice(0, match.index), value.slice(match.index + match[0].length)];
}

const unify = (value: string) => value.normalize("NFKC").replace(/[‘’‛ʼ]/g, "'").replace(/[“”„]/g, '"')
  .trim().replace(/\s+/g, " ").toLowerCase();
/** The comparison the server uses to mark a rewrite. */
export const foldRewrite = (value: string) => unify(value).replace(/[.!?]+$/, "").trim();
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whole-word check, as the server does it. */
export function containsWord(answer: string, word: string) {
  const target = unify(word);
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- every regex metacharacter of the teacher's word is escaped by escapeRegex above, and the pattern has no nested quantifier
  return target !== "" && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(target)}(?![\\p{L}\\p{N}])`, "u").test(unify(answer));
}
/** Used only to count "N other students wrote the same"; the server is the judge. */
export const foldAnswer = (item: Question, value: string) => item.kind === "rewrite" ? foldRewrite(value)
  : item.kind === "complete" ? value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()
    : value.normalize("NFKC").trim().replace(/\s+/g, " ");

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
    if (item.kind === "text" || item.kind === "translation" || item.kind === "writing" || item.kind === "novel") slots.push({ key: String(index), max: questionMarks(item), index });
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
