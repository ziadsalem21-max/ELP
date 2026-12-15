import { z } from "zod";
import { manualSlots, type Question } from "./learning-questions.js";

/**
 * Who may see a student's results, and when. This is the ONLY place that decides it: every student-facing payload
 * (assignment list, submit reply, review) asks resultVisibility() and omits marks, automatic detail, feedback and the
 * review whenever it says no. Two independent switches per assessment, each "now" / "at a date-time" / "when I release",
 * plus a per-submission release stamp set by the teacher (Classroom-style release to all marked or to selected students).
 */
export const releaseMode = z.enum(["now", "at", "manual"]);
export type ReleaseMode = z.infer<typeof releaseMode>;

export type ReleasePolicy = {
  marksRelease: ReleaseMode; marksReleaseAt: Date | null;
  reviewRelease: ReleaseMode; reviewReleaseAt: Date | null;
  reviewShowAnswers: boolean;
};
export type ReleaseState = {
  marksReleasedAt: Date | null; reviewReleasedAt: Date | null;
  /** A hand-marked part still waits for the teacher (or an older submission without a final grade). */
  unmarked: boolean;
  /** The submission has per-question detail to review (older percentage-only submissions do not). */
  reviewable: boolean;
};

function open(mode: ReleaseMode, at: Date | null, stamp: Date | null, now: Date) {
  if (stamp !== null) return true;
  if (mode === "now") return true;
  return mode === "at" && at !== null && now.getTime() >= at.getTime();
}

/**
 * marks visible iff the marks policy is "now", or "at" and the time has come, or the teacher released this submission.
 * review visible iff marks are visible AND the review rule says so (same three ways) AND no hand-marked part is unmarked.
 * The review can therefore never be visible while the marks are hidden.
 */
export function resultVisibility(policy: ReleasePolicy, state: ReleaseState, now: Date) {
  const marks = open(policy.marksRelease, policy.marksReleaseAt, state.marksReleasedAt, now);
  const review = marks && !state.unmarked && state.reviewable
    && open(policy.reviewRelease, policy.reviewReleaseAt, state.reviewReleasedAt, now);
  return { marks, review };
}

/** The moment a countdown should point at: only a future "at" date that no per-student release has replaced. */
export function countdownAt(mode: ReleaseMode, at: Date | null, stamp: Date | null, now: Date) {
  return stamp === null && mode === "at" && at !== null && at.getTime() > now.getTime() ? at : null;
}

/** True while a hand-marked part (or an older submission's final grade) is still missing. */
export function needsMarking(
  questions: Question[], manualMarks: Record<string, number> | null, totalMarks: number | null, score: number | null,
) {
  if (totalMarks === null) return score === null;
  const slots = manualSlots(questions);
  if (slots.size === 0) return false;
  if (manualMarks === null) return true;
  for (const key of slots.keys()) if (!(key in manualMarks)) return true;
  return false;
}

export const releaseFields = {
  marksRelease: releaseMode.default("manual"),
  marksReleaseAt: z.iso.datetime({ offset: true }).nullable().optional(),
  reviewRelease: releaseMode.default("manual"),
  reviewReleaseAt: z.iso.datetime({ offset: true }).nullable().optional(),
  /** "Show correct answers in the review": the accepted/correct answers and the model answers. */
  reviewShowAnswers: z.boolean().default(true),
};

/** "at" needs a date; any other mode carries none. Returns the normalised pair or null when the pair is invalid. */
export function normaliseRelease(mode: ReleaseMode, at: string | null | undefined): Date | null | undefined {
  if (mode === "at") return at ? new Date(at) : undefined;
  return null;
}
