"use client";

import { ArrowLeft, ArrowRight } from "lucide-react";
import Link from "next/link";
import type { Locale } from "../../../lib/content";
import { prettyDate, useStudentLearning } from "../learning";
import { StudentAssessment } from "../learning-exam";
import type { Assignment, StudentSubmission } from "../learning-model";
import { Locked } from "./lessons-view";
import { useStudent } from "./student-shell";

type Tone = "ok" | "info" | "warn" | "bad" | "plain";
export type Badge = { key: "graded" | "submitted" | "overdue" | "today" | "soon" | "open"; tone: Tone; text: string };

const cairoDay = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(ms);
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;

export function assignmentBadge(locale: Locale, item: Assignment, submission: StudentSubmission | undefined, now: number): Badge {
  const t = (en: string, ar: string) => (locale === "ar" ? ar : en);
  const number = new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en");
  if (submission) {
    // Only a released result counts as graded; before that the student sees "Submitted" and nothing else.
    return submission.marksVisible && (submission.score != null || submission.earnedMarks != null)
      ? { key: "graded", tone: "ok", text: t("Graded", "تم التصحيح") }
      : { key: "submitted", tone: "info", text: t("Submitted", "تم التسليم") };
  }
  if (!item.dueAt) return { key: "open", tone: "plain", text: t("No deadline", "بدون موعد") };
  const due = Date.parse(item.dueAt);
  if (due <= now) return { key: "overdue", tone: "bad", text: t("Overdue", "متأخر") };
  const days = Math.round(dayNumber(cairoDay(due)) - dayNumber(cairoDay(now)));
  if (days <= 0) return { key: "today", tone: "warn", text: t("Due today", "الموعد النهاردة") };
  const n = number.format(days);
  const text = days === 1 ? t("Due tomorrow", "الموعد بكرة")
    : days === 2 ? t("Due in 2 days", "الموعد بعد يومين")
    : t(`Due in ${n} days`, `الموعد بعد ${n} ${days <= 10 ? "أيام" : "يوم"}`);
  return { key: "soon", tone: days <= 2 ? "warn" : "plain", text };
}

export function kindLabel(item: Assignment, t: (en: string, ar: string) => string) {
  return item.kind === "exam" ? t("Exam", "امتحان") : item.kind === "quiz" ? t("Quiz", "اختبار") : t("Assignment", "واجب");
}

/** Open work first, soonest deadline on top and undated last; finished work follows. */
export function sortAssignments(items: Assignment[], submissions: StudentSubmission[] | undefined) {
  const done = new Set((submissions ?? []).map((item) => item.assignmentId));
  const when = (item: Assignment) => item.dueAt ? Date.parse(item.dueAt) : Number.POSITIVE_INFINITY;
  return items.toSorted((a, b) => Number(done.has(a.id)) - Number(done.has(b.id)) || (when(a) === when(b) ? 0 : when(a) < when(b) ? -1 : 1));
}

export function AssignmentBadge({ badge }: { badge: Badge }) {
  return <span className={`st-badge st-${badge.tone}`}>{badge.text}</span>;
}

export function AssignmentsList() {
  const { locale, t, active } = useStudent();
  const { data, busy, error, offset } = useStudentLearning(locale, active);
  const now = Date.now() + offset;
  const items = data ? sortAssignments(data.assignments, data.submissions) : [];
  return <section aria-labelledby="st-work-title">
    <h2 id="st-work-title">{t("Assignments and exams", "الواجبات والاختبارات")}</h2>
    {!active && <Locked reason={t("Assignments and exams open with an active subscription.", "الواجبات والاختبارات بتتفتح مع الاشتراك الشغّال.")} />}
    {error && <p role="alert" className="error">{error}</p>}
    {active && busy && !data && <p role="status">{t("Loading…", "جاري التحميل…")}</p>}
    {data && items.length === 0 && <p className="st-empty">{t("No work due right now.", "مافيش واجبات دلوقتي.")}</p>}
    {items.length > 0 && <ul className="st-list">
      {items.map((item) => {
        const badge = assignmentBadge(locale, item, data?.submissions?.find((submission) => submission.assignmentId === item.id), now);
        return <li key={item.id}>
          <Link className="st-row" href={`/${locale}/learn/assignments/${item.id}`}>
            <span className="st-row-main">
              <strong>{item.title[locale]}</strong>
              <small>
                {kindLabel(item, t)}
                {item.durationMinutes ? <> · <bdi>{item.durationMinutes}</bdi> {t("min", "د")}</> : null}
                {item.dueAt ? <> · {t("Deadline", "الموعد النهائي")} <bdi>{prettyDate(locale, item.dueAt)}</bdi></> : null}
              </small>
            </span>
            <AssignmentBadge badge={badge} />
          </Link>
        </li>;
      })}
    </ul>}
  </section>;
}

export function AssignmentView({ id }: { id: string }) {
  const { locale, t, active, user } = useStudent();
  const { data, busy, notice, error, offset, start, submit, refresh } = useStudentLearning(locale, active);
  const Back = locale === "ar" ? ArrowRight : ArrowLeft;
  const item = data?.assignments.find((entry) => entry.id === id);
  const submission = data?.submissions?.find((entry) => entry.assignmentId === id);
  const badge = item ? assignmentBadge(locale, item, submission, Date.now() + offset) : null;
  return <section aria-labelledby="st-assignment-title">
    <Link className="st-back" href={`/${locale}/learn/assignments`}><Back size={16} aria-hidden />{t("Back to assignments", "رجوع للواجبات")}</Link>
    {!active && <Locked reason={t("Assignments and exams open with an active subscription.", "الواجبات والاختبارات بتتفتح مع الاشتراك الشغّال.")} />}
    {notice && <p role="status" className="notice">{notice}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {active && busy && !data && <p role="status">{t("Loading…", "جاري التحميل…")}</p>}
    {active && data && !item && <p className="st-empty">{t("This assessment is not available.", "التقييم ده مش متاح.")}</p>}
    {item && <article className="st-assessment">
      <div className="st-assessment-head">
        <div>
          <span className="eyebrow">{kindLabel(item, t)}</span>
          <h2 id="st-assignment-title">{item.title[locale]}</h2>
        </div>
        {badge && <AssignmentBadge badge={badge} />}
      </div>
      <p className="st-meta">
        {item.durationMinutes ? <span>{t("Time allowed", "الوقت المسموح")} <bdi>{item.durationMinutes}</bdi> {t("min", "د")}</span> : null}
        {item.dueAt ? <span>{t("Deadline", "الموعد النهائي")} <bdi>{prettyDate(locale, item.dueAt)}</bdi></span> : null}
      </p>
      <p className="learning-text">{item.instructions[locale]}</p>
      <StudentAssessment locale={locale} item={item} submission={submission} offset={offset} busy={busy} publicId={user.publicId}
        onStart={() => void start(item)} onSubmit={(answers, paste, signals) => submit(item, answers, paste, signals)} onReload={refresh} />
    </article>}
  </section>;
}
