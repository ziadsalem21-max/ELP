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
    kind: z.literal("complete"), prompt: text(600).refine((value) => value.includes("____"), { message: "Sentence needs a ____ gap" }),
    accepted: z.array(text(120)).min(1).max(10), marks: marks.default(1),
  }),
  z.strictObject({
    kind: z.literal("find_mistake"), prompt: text(600),
    accepted: z.array(z.strictObject({ wrong: text(120), correction: text(120) })).min(1).max(5), marks: marks.default(1),
  }),
  z.strictObject({ kind: z.literal("punctuation"), prompt: text(600), correct: text(800), marks: marks.default(1) }),
  z.strictObject({
    kind: z.literal("translation"), direction: z.enum(["en-ar", "ar-en"]), source: text(1200),
    model: z.string().trim().max(1200).optional(), marks: marks.default(2),
  }),
  z.strictObject({
    kind: z.literal("writing"), writingKind: z.enum(writingKinds), prompt: text(1200),
    minWords: z.int().min(1).max(1000).optional(), maxWords: z.int().min(1).max(1000).optional(), marks: marks.default(5),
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
    if (item.kind === "text" || item.kind === "translation" || item.kind === "writing") slots.set(String(index), questionMarks(item));
    if (item.kind === "reading") item.items.forEach((entry, at) => { if (entry.kind === "short") slots.set(`${index}.${at}`, entry.marks); });
  });
  return slots;
}

const fold = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const collapse = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ");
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
      case "text": case "translation": case "writing":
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
        result.detail.push(auto(max, given !== "" && given === collapse(item.correct)));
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
