import { z } from "zod";
import { DomainError } from "./school.js";

/**
 * Question model for assessments (stored as jsonb in learning_assignment.questions).
 *
 * Legacy kinds `text` (written answer) and `choice` (bilingual MCQ) keep working unchanged.
 * New kinds follow the Thanaweya Amma paper: mcq, complete, find_mistake, punctuation,
 * translation, writing and reading (a shared passage with sub-questions).
 * Exam content (sentences, options, answers) is a single string because it is English exam text;
 * only the legacy kinds carry bilingual {en, ar} prompts.
 */
export function translated(max: number) {
  const text = z.string().trim().min(1).max(max);
  return z.strictObject({ en: text, ar: text });
}

const text = (max: number) => z.string().trim().min(1).max(max);
const marks = z.number().min(0.5).max(100).multipleOf(0.5);
const legacyMarks = marks.optional();
const options = z.array(text(240)).min(2).max(6);

/**
 * A gap in a "complete" sentence: 2+ underscores, 4+ dots, or the ellipsis character (any run of dots that includes one).
 * Old data typed with "____" keeps working.
 */
export const gapPattern = /_{2,}|[.\u2026]*\u2026[.\u2026]*|\.{4,}/g;
export const gapCount = (value: string) => (value.match(gapPattern) ?? []).length;

export const sections = ["vocabulary", "grammar", "dialogue", "reading"] as const;
export const writingKinds = ["paragraph", "email", "essay", "story"] as const;

const readingItem = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("mcq"), prompt: text(400), options, correct: z.int().min(0).max(5), marks: marks.default(1),
  }).refine((item) => item.correct < item.options.length, { message: "Correct option is outside the choices" }),
  z.strictObject({ kind: z.literal("short"), prompt: text(400), model: z.string().trim().max(800).optional(), marks: marks.default(1) }),
]);

export const question = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), prompt: translated(420), marks: legacyMarks }),
  z.strictObject({
    kind: z.literal("choice"), prompt: translated(420), options: z.array(translated(140)).min(2).max(8),
    correctOption: z.int().min(0).max(7), marks: legacyMarks,
  }).refine((item) => item.correctOption < item.options.length, { message: "Correct option is outside the choices" }),
  z.strictObject({
    kind: z.literal("mcq"), section: z.enum(sections).optional(), prompt: text(600), options,
    correct: z.int().min(0).max(5), marks: marks.default(1),
  }).refine((item) => item.correct < item.options.length, { message: "Correct option is outside the choices" }),
  z.strictObject({
    kind: z.literal("complete"), prompt: text(600).refine((value) => gapCount(value) === 1, { message: "Sentence needs exactly one gap (dots or ____)" }),
    accepted: z.array(text(120)).min(1).max(10), marks: marks.default(1),
  }),
  z.strictObject({
    kind: z.literal("rewrite"), prompt: text(600), word: text(40), accepted: z.array(text(600)).min(1).max(10), marks: marks.default(1),
  }),
  z.strictObject({
    kind: z.literal("find_mistake"), prompt: text(600),
    accepted: z.array(z.strictObject({ wrong: text(120), correction: text(120) })).min(1).max(5), marks: marks.default(1),
  }),
  z.strictObject({
    kind: z.literal("punctuation"), prompt: text(600), correct: text(800), accepted: z.array(text(800)).max(10).optional(), marks: marks.default(1),
  }),
  z.strictObject({
    kind: z.literal("translation"), direction: z.enum(["en-ar", "ar-en"]), source: text(1200),
    model: z.string().trim().max(1200).optional(), marks: marks.default(2),
  }),
  z.strictObject({
    kind: z.literal("writing"), writingKind: z.enum(writingKinds), prompt: text(1200),
    minWords: z.int().min(1).max(1000).optional(), maxWords: z.int().min(1).max(1000).optional(), marks: marks.default(5),
  }).refine((item) => !item.minWords || !item.maxWords || item.minWords <= item.maxWords, { message: "Minimum words exceeds maximum" }),
  z.strictObject({
    kind: z.literal("novel"), prompt: text(1200), novel: z.string().trim().max(200).optional(),
    minWords: z.int().min(1).max(1000).optional(), maxWords: z.int().min(1).max(1000).optional(),
    model: z.string().trim().max(3000).optional(), marks: marks.default(3),
  }).refine((item) => !item.minWords || !item.maxWords || item.minWords <= item.maxWords, { message: "Minimum words exceeds maximum" }),
  z.strictObject({ kind: z.literal("reading"), passage: text(6000), items: z.array(readingItem).min(1).max(15) }),
]);

export type Question = z.infer<typeof question>;
export type ReadingItem = z.infer<typeof readingItem>;

const choiceValue = z.union([z.null(), z.int().min(0).max(7), z.string().trim().max(2000)]);
export const answerValue = z.union([
  z.null(),
  z.int().min(0).max(7),
  z.string().trim().max(6000),
  z.strictObject({ wrong: z.string().trim().max(200), correction: z.string().trim().max(200) }),
  z.array(choiceValue).max(15),
]);
export type Answer = z.infer<typeof answerValue>;

export function questionMarks(item: Question): number {
  if (item.kind === "reading") return item.items.reduce((sum, entry) => sum + entry.marks, 0);
  return item.marks ?? 1;
}

/** Marks that need a teacher: key "i" for a question, "i.j" for a short item in a reading passage. */
export function manualSlots(questions: Question[]) {
  const slots = new Map<string, number>();
  questions.forEach((item, index) => {
    if (item.kind === "text" || item.kind === "translation" || item.kind === "writing" || item.kind === "novel") slots.set(String(index), questionMarks(item));
    if (item.kind === "reading") item.items.forEach((entry, at) => { if (entry.kind === "short") slots.set(`${index}.${at}`, entry.marks); });
  });
  return slots;
}

/** Auto-marked parts a teacher may override: "i" for a question, "i.j" for an MCQ item inside a reading passage. */
export function autoSlots(questions: Question[]) {
  const slots = new Map<string, number>();
  questions.forEach((item, index) => {
    if (item.kind === "reading") item.items.forEach((entry, at) => { if (entry.kind === "mcq") slots.set(`${index}.${at}`, entry.marks); });
    else if (!manualSlots([item]).size) slots.set(String(index), questionMarks(item));
  });
  return slots;
}

export type Overrides = Record<string, number>;

/** Auto detail with the teacher's per-part overrides applied. `earned` sums every auto-marked part. */
export function applyOverrides(detail: Detail[], overrides: Overrides | null | undefined) {
  const merged = detail.map((entry) => (Array.isArray(entry) ? [...entry] : entry));
  for (const [key, value] of Object.entries(overrides ?? {})) {
    const [i, j] = key.split(".").map(Number);
    const slot = merged[i];
    if (j === undefined) { if (!Array.isArray(slot) && slot !== undefined) merged[i] = value; }
    else if (Array.isArray(slot) && slot[j] !== undefined && slot[j] !== null) slot[j] = value;
  }
  let earned = 0;
  for (const entry of merged) {
    if (Array.isArray(entry)) for (const part of entry) earned += part ?? 0;
    else earned += entry ?? 0;
  }
  return { detail: merged, earned };
}

/** English exam text comparison: NFKC, curly quotes unified, spaces collapsed, case-insensitive. */
const unify = (value: string) => value.normalize("NFKC").replace(/[\u2018\u2019\u201B\u02BC]/g, "'").replace(/[\u201C\u201D\u201E]/g, '"')
  .trim().replace(/\s+/g, " ").toLowerCase();
export const foldRewrite = (value: string) => unify(value).replace(/[.!?]+$/, "").trim();
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function containsWord(answer: string, word: string) {
  const target = unify(word);
  if (!target) return false;
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- every regex metacharacter of the teacher's word is escaped by escapeRegex above, and the pattern has no nested quantifier
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(target)}(?![\\p{L}\\p{N}])`, "u").test(unify(answer));
}
export function rewriteCorrect(item: { word: string; accepted: string[] }, given: string) {
  const folded = foldRewrite(given);
  return folded !== "" && containsWord(given, item.word) && item.accepted.some((entry) => foldRewrite(entry) === folded);
}

const fold = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
export const collapse = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ");
const bad = () => new DomainError(422, "learning_answer_type");

function pickNumber(answer: Answer, count: number) {
  if (answer === null) return null;
  if (typeof answer !== "number" || answer >= count) throw bad();
  return answer;
}
function pickText(answer: Answer) {
  if (answer === null) return "";
  if (typeof answer !== "string") throw bad();
  return answer;
}

export type Detail = number | null | (number | null)[];
export type Scored = { earned: number; autoMax: number; manualMax: number; detail: Detail[] };

/** Scores every auto-graded part. `null` detail means the part waits for the teacher. */
export function scoreAnswers(questions: Question[], answers: Answer[]): Scored {
  const result: Scored = { earned: 0, autoMax: 0, manualMax: 0, detail: [] };
  const auto = (max: number, correct: boolean) => {
    result.autoMax += max;
    if (correct) result.earned += max;
    return correct ? max : 0;
  };
  questions.forEach((item, index) => {
    const answer = answers[index] ?? null;
    const max = questionMarks(item);
    switch (item.kind) {
      case "text": case "translation": case "writing": case "novel":
        pickText(answer);
        result.manualMax += max;
        result.detail.push(null);
        break;
      case "choice": {
        const picked = pickNumber(answer, item.options.length);
        result.detail.push(auto(max, picked === item.correctOption));
        break;
      }
      case "mcq": {
        const picked = pickNumber(answer, item.options.length);
        result.detail.push(auto(max, picked === item.correct));
        break;
      }
      case "complete": {
        const given = fold(pickText(answer));
        result.detail.push(auto(max, given !== "" && item.accepted.some((entry) => fold(entry) === given)));
        break;
      }
      case "rewrite":
        result.detail.push(auto(max, rewriteCorrect(item, pickText(answer))));
        break;
      case "find_mistake": {
        if (answer !== null && (typeof answer !== "object" || Array.isArray(answer))) throw bad();
        const given = answer as { wrong: string; correction: string } | null;
        const hit = !!given && fold(given.wrong) !== "" && item.accepted.some((pair) =>
          fold(pair.wrong) === fold(given.wrong) && fold(pair.correction) === fold(given.correction));
        result.detail.push(auto(max, hit));
        break;
      }
      case "punctuation": {
        const given = collapse(pickText(answer));
        result.detail.push(auto(max, given !== "" && [item.correct, ...(item.accepted ?? [])].some((entry) => collapse(entry) === given)));
        break;
      }
      case "reading": {
        if (answer !== null && !Array.isArray(answer)) throw bad();
        if (Array.isArray(answer) && answer.length !== item.items.length) throw new DomainError(422, "learning_answers_incomplete");
        const parts = item.items.map((entry, at) => {
          const value = answer ? answer[at] ?? null : null;
          if (entry.kind === "short") {
            if (value !== null && typeof value !== "string") throw bad();
            result.manualMax += entry.marks;
            return null;
          }
          return auto(entry.marks, pickNumber(value, entry.options.length) === entry.correct);
        });
        result.detail.push(parts);
        break;
      }
    }
  });
  return result;
}

/** Student-safe projection. A whitelist per kind, so a new key can never leak by accident. */
export function studentQuestion(item: Question) {
  switch (item.kind) {
    case "text": return { kind: item.kind, prompt: item.prompt, marks: questionMarks(item) };
    case "choice": return { kind: item.kind, prompt: item.prompt, options: item.options, marks: questionMarks(item) };
    case "mcq": return { kind: item.kind, section: item.section, prompt: item.prompt, options: item.options, marks: item.marks };
    case "complete": case "find_mistake": case "punctuation":
      return { kind: item.kind, prompt: item.prompt, marks: item.marks };
    case "rewrite": return { kind: item.kind, prompt: item.prompt, word: item.word, marks: item.marks };
    case "novel":
      return { kind: item.kind, prompt: item.prompt, novel: item.novel, minWords: item.minWords, maxWords: item.maxWords, marks: item.marks };
    case "translation": return { kind: item.kind, direction: item.direction, source: item.source, marks: item.marks };
    case "writing":
      return { kind: item.kind, writingKind: item.writingKind, prompt: item.prompt, minWords: item.minWords, maxWords: item.maxWords, marks: item.marks };
    case "reading":
      return {
        kind: item.kind, passage: item.passage, marks: questionMarks(item),
        items: item.items.map((entry) => entry.kind === "mcq"
          ? { kind: entry.kind, prompt: entry.prompt, options: entry.options, marks: entry.marks }
          : { kind: entry.kind, prompt: entry.prompt, marks: entry.marks }),
      };
  }
}

/** Key-order independent JSON so jsonb round-trips compare equal. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const marksInput = z.record(z.string().regex(/^\d{1,2}(\.\d{1,2})?$/), z.number().min(0).max(100).multipleOf(0.5));

type MarkDetail = number | null | (number | null)[];

/**
 * What a student gets back in the review (only once the review is visible). Built from the same whitelist as the paper
 * (studentQuestion); the answer key (accepted / correct / model answers) is added only when the teacher ticked
 * "Show correct answers in the review". Marks per part come from the automatic detail (with the teacher's overrides
 * already applied) and from the teacher's own marks for hand-marked parts.
 */
export function reviewQuestions(
  questions: Question[], answers: Answer[], detail: MarkDetail[], manual: Record<string, number> | null, showAnswers: boolean,
) {
  const hand = manual ?? {};
  return questions.map((item, index) => {
    const raw = detail[index];
    const max = questionMarks(item);
    const base = { index, ...studentQuestion(item) };
    if (item.kind === "reading") {
      const given = Array.isArray(answers[index]) ? answers[index] as Answer[] : [];
      const parts = item.items.map((entry, at) => {
        const part = Array.isArray(raw) ? raw[at] ?? hand[`${index}.${at}`] ?? null : hand[`${index}.${at}`] ?? null;
        return {
          answer: (given[at] ?? null) as Answer, earned: part, max: entry.marks,
          ...(showAnswers ? { key: entry.kind === "mcq" ? { correct: entry.correct } : { model: entry.model ?? null } } : {}),
        };
      });
      return { ...base, answer: answers[index] ?? null, max, earned: parts.reduce((sum, part) => sum + (part.earned ?? 0), 0), parts };
    }
    const earned = typeof raw === "number" ? raw : hand[String(index)] ?? null;
    let key: Record<string, unknown> | undefined;
    if (showAnswers) {
      switch (item.kind) {
        case "choice": key = { correctOption: item.correctOption }; break;
        case "mcq": key = { correct: item.correct }; break;
        case "complete": case "rewrite": key = { accepted: item.accepted }; break;
        case "find_mistake": key = { accepted: item.accepted }; break;
        case "punctuation": key = { accepted: [item.correct, ...(item.accepted ?? [])] }; break;
        case "translation": case "novel": key = { model: item.model ?? null }; break;
        default: key = undefined;
      }
    }
    return { ...base, answer: answers[index] ?? null, max, earned, ...(key ? { key } : {}) };
  });
}
