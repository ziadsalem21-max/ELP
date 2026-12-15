"use client";

import { ArrowLeft, ArrowRight, Check, Minus, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { ApiError, get } from "../../../lib/api";
import type { Locale } from "../../../lib/content";
import { useStudentLearning } from "../learning";
import type { Answer, ReviewItem, StudentReview } from "../learning-model";
import { Locked } from "./lessons-view";
import { useStudent } from "./student-shell";
import "../learning.css";

type Translate = (en: string, ar: string) => string;
const fmt = (value: number) => String(Math.round(value * 100) / 100);
const letters = "abcdefghijklmno";

type Verdict = "right" | "partial" | "wrong" | "pending";
function verdictOf(earned: number | null, max: number): Verdict {
  if (earned === null) return "pending";
  if (earned >= max) return "right";
  return earned > 0 ? "partial" : "wrong";
}

function VerdictBadge({ verdict, earned, max, t }: { verdict: Verdict; earned: number | null; max: number; t: Translate }) {
  const Icon = verdict === "right" ? Check : verdict === "wrong" ? X : Minus;
  const label = verdict === "right" ? t("Correct", "صحيح") : verdict === "partial" ? t("Partly correct", "صحيح جزئياً") : verdict === "wrong" ? t("Wrong", "خطأ") : t("Marked by teacher", "تصحيح المدرّس");
  return <span className={`lx-rv-verdict lx-rv-${verdict}`}><Icon size={14} aria-hidden />{label}{earned !== null && <> · <bdi>{fmt(earned)}/{fmt(max)}</bdi></>}</span>;
}

function Row({ label, tone, children }: { label: string; tone?: Verdict | "key"; children: ReactNode }) {
  return <div className={`lx-rv-row${tone ? ` lx-rv-row-${tone}` : ""}`}><span className="lx-rv-label">{label}</span><div className="lx-rv-value">{children}</div></div>;
}

function Wordings({ list }: { list: (string | { wrong: string; correction: string })[] }) {
  return <ul className="lx-wordings">{list.map((entry, at) => <li key={at}><bdi dir="ltr">{typeof entry === "string" ? entry : `${entry.wrong} → ${entry.correction}`}</bdi></li>)}</ul>;
}

function optionLabel(options: unknown, at: unknown, locale: Locale) {
  if (typeof at !== "number" || !Array.isArray(options)) return null;
  const option = options[at] as string | Record<Locale, string> | undefined;
  if (option === undefined) return null;
  return `${letters[at].toUpperCase()}. ${typeof option === "string" ? option : option[locale]}`;
}

function AnswerText({ value, locale, t, rtl }: { value: Answer | undefined; locale: Locale; t: Translate; rtl?: boolean }) {
  const none = <em className="lx-none">{t("No answer", "بدون إجابة")}</em>;
  if (value === null || value === undefined || value === "") return none;
  if (typeof value === "object" && !Array.isArray(value)) {
    return value.wrong || value.correction ? <bdi dir="ltr">{value.wrong || "—"} → {value.correction || "—"}</bdi> : none;
  }
  if (typeof value === "string") return <span className="learning-text" dir={rtl ? "rtl" : "ltr"} lang={rtl ? "ar" : "en"}>{value}</span>;
  return <>{String(value)}</>;
}

function ReviewCard({ item, no, locale, t, showAnswers }: { item: ReviewItem; no: number; locale: Locale; t: Translate; showAnswers: boolean }) {
  const verdict = verdictOf(item.earned, item.max);
  const key = item.key;
  let prompt: ReactNode = null;
  let answer: ReactNode = null;
  let correct: ReactNode = null;
  switch (item.kind) {
    case "text": prompt = item.prompt[locale]; answer = <AnswerText value={item.answer} locale={locale} t={t} />; break;
    case "choice":
      prompt = item.prompt[locale];
      answer = optionLabel(item.options, item.answer, locale) ?? <em className="lx-none">{t("No answer", "بدون إجابة")}</em>;
      correct = key?.correctOption !== undefined ? optionLabel(item.options, key.correctOption, locale) : null;
      break;
    case "mcq":
      prompt = <bdi dir="ltr">{item.prompt}</bdi>;
      answer = <bdi dir="ltr">{optionLabel(item.options, item.answer, locale) ?? <em className="lx-none">{t("No answer", "بدون إجابة")}</em>}</bdi>;
      correct = key?.correct !== undefined ? <bdi dir="ltr">{optionLabel(item.options, key.correct, locale)}</bdi> : null;
      break;
    case "complete": case "punctuation": case "find_mistake":
      prompt = <bdi dir="ltr">{item.prompt}</bdi>;
      answer = <AnswerText value={item.answer} locale={locale} t={t} />;
      correct = key?.accepted ? <Wordings list={key.accepted} /> : null;
      break;
    case "rewrite":
      prompt = <bdi dir="ltr">{item.prompt} <strong>({item.word})</strong></bdi>;
      answer = <AnswerText value={item.answer} locale={locale} t={t} />;
      correct = key?.accepted ? <Wordings list={key.accepted} /> : null;
      break;
    case "translation":
      prompt = <bdi dir={item.direction === "en-ar" ? "ltr" : "rtl"}>{item.source}</bdi>;
      answer = <AnswerText value={item.answer} locale={locale} t={t} rtl={item.direction === "en-ar"} />;
      correct = key?.model ? <span className="learning-text" dir={item.direction === "en-ar" ? "rtl" : "ltr"}>{key.model}</span> : null;
      break;
    case "writing":
      prompt = <bdi dir="ltr">{item.prompt}</bdi>;
      answer = <AnswerText value={item.answer} locale={locale} t={t} />;
      break;
    case "novel":
      prompt = <bdi dir="ltr">{item.novel ? <em>{item.novel}. </em> : null}{item.prompt}</bdi>;
      answer = <AnswerText value={item.answer} locale={locale} t={t} />;
      correct = key?.model ? <span className="learning-text" dir="ltr">{key.model}</span> : null;
      break;
    case "reading": break;
  }
  const correctLabel = item.kind === "complete" || item.kind === "rewrite" || item.kind === "punctuation" || item.kind === "find_mistake"
    ? t("Accepted answers", "الإجابات المقبولة")
    : item.kind === "translation" || item.kind === "novel" ? t("Model answer", "الإجابة النموذجية") : t("Correct answer", "الإجابة الصحيحة");

  if (item.kind === "reading") {
    return <li className={`lx-rv lx-rv-card-${verdict}`}>
      <header className="lx-rv-head"><span className="lx-qno">{no}</span>
        <span className="lx-rv-prompt">{t("Reading passage", "قطعة القراءة")}</span><VerdictBadge verdict={verdict} earned={item.earned} max={item.max} t={t} /></header>
      <div className="lx-rv-body">
        <details className="lx-passage-fold"><summary>{t("Passage", "القطعة")}</summary><p className="learning-text" dir="ltr">{item.passage}</p></details>
        {item.items.map((entry, at) => {
          const part = item.parts?.[at];
          const partVerdict = verdictOf(part?.earned ?? null, entry.marks);
          return <div className={`lx-rv-sub lx-rv-card-${partVerdict}`} key={at}>
            <p className="lx-rv-subhead"><strong>{letters[at]}.</strong> <bdi dir="ltr">{entry.prompt}</bdi> <VerdictBadge verdict={partVerdict} earned={part?.earned ?? null} max={entry.marks} t={t} /></p>
            <Row label={t("Your answer", "إجابتك")} tone={partVerdict}>
              {entry.kind === "mcq"
                ? <bdi dir="ltr">{optionLabel(entry.options, part?.answer, locale) ?? <em className="lx-none">{t("No answer", "بدون إجابة")}</em>}</bdi>
                : <AnswerText value={part?.answer} locale={locale} t={t} />}</Row>
            {showAnswers && part?.key && (entry.kind === "mcq"
              ? part.key.correct !== undefined && <Row label={t("Correct answer", "الإجابة الصحيحة")} tone="key"><bdi dir="ltr">{optionLabel(entry.options, part.key.correct, locale)}</bdi></Row>
              : part.key.model ? <Row label={t("Model answer", "الإجابة النموذجية")} tone="key"><span className="learning-text" dir="ltr">{part.key.model}</span></Row> : null)}
          </div>;
        })}
      </div>
    </li>;
  }

  return <li className={`lx-rv lx-rv-card-${verdict}`}>
    <header className="lx-rv-head"><span className="lx-qno">{no}</span><span className="lx-rv-prompt">{prompt}</span>
      <VerdictBadge verdict={verdict} earned={item.earned} max={item.max} t={t} /></header>
    <div className="lx-rv-body">
      <Row label={t("Your answer", "إجابتك")} tone={verdict}>{answer}</Row>
      {showAnswers && correct && <Row label={correctLabel} tone="key">{correct}</Row>}
    </div>
  </li>;
}

export function AssignmentReview({ id }: { id: string }) {
  const { locale, t, active } = useStudent();
  const { data, error: listError } = useStudentLearning(locale, active);
  const [review, setReview] = useState<StudentReview | null>(null);
  const [problem, setProblem] = useState<"" | "closed" | "missing" | "failed">("");
  const submission = data?.submissions?.find((entry) => entry.assignmentId === id);
  const Back = locale === "ar" ? ArrowRight : ArrowLeft;

  useEffect(() => {
    if (!data) return;
    if (!submission) { setProblem("missing"); return; }
    if (!submission.reviewVisible) { setProblem("closed"); return; }
    let live = true;
    get<StudentReview>(`/api/v1/learning/submissions/${submission.id}/review`)
      .then((result) => { if (live) setReview(result); })
      .catch((failure) => { if (live) setProblem(failure instanceof ApiError && failure.status === 403 ? "closed" : failure instanceof ApiError && failure.status === 404 ? "missing" : "failed"); });
    return () => { live = false; };
  }, [data, submission?.id, submission?.reviewVisible]);

  const total = review?.submission.totalMarks ?? null;
  const earned = review?.submission.earnedMarks ?? null;
  return <section aria-labelledby="st-review-title" className="lx-review">
    <Link className="st-back" href={`/${locale}/learn/assignments/${id}`}><Back size={16} aria-hidden />{t("Back to the assessment", "رجوع للتقييم")}</Link>
    {!active && <Locked reason={t("Assignments and exams open with an active subscription.", "الواجبات والاختبارات بتتفتح مع الاشتراك الشغّال.")} />}
    {listError && <p role="alert" className="error">{listError}</p>}
    {active && !data && !listError && <p role="status">{t("Loading…", "جاري التحميل…")}</p>}
    {problem === "closed" && <p className="st-empty" role="status">{t("The review is not open yet. Your teacher will release it.", "المراجعة لسه ما اتفتحتش. المدرّس هيفتحها.")}</p>}
    {problem === "missing" && <p className="st-empty" role="status">{t("This review is not available.", "المراجعة دي مش متاحة.")}</p>}
    {problem === "failed" && <p role="alert" className="error">{t("The review could not be loaded. Try again later.", "تعذّر تحميل المراجعة. حاول تاني بعد شوية.")}</p>}
    {review && <>
      <header className="lx-rv-summary">
        <span className="eyebrow">{t("Review of your answers", "مراجعة إجاباتك")}</span>
        <h2 id="st-review-title">{review.assignment.title[locale]}</h2>
        {earned !== null && total !== null
          ? <p className="lx-score">{t("Score", "الدرجة")}: <strong>{fmt(earned)}/{fmt(total)}</strong>{review.submission.score !== null && <> · <bdi>{review.submission.score}%</bdi></>}</p>
          : review.submission.score !== null && <p className="lx-score">{t("Score", "الدرجة")}: <strong>{review.submission.score}/100</strong></p>}
        {review.submission.feedback && <div className="lx-rv-feedback"><strong>{t("Teacher feedback", "ملاحظات المدرّس")}</strong><p className="learning-text" dir="auto">{review.submission.feedback}</p></div>}
        {!review.showAnswers && <p className="lx-hint">{t("Your teacher chose not to show the correct answers in this review.", "المدرّس اختار إنه ما يعرضش الإجابات الصحيحة في المراجعة دي.")}</p>}
      </header>
      <ol className="lx-rv-list">
        {review.questions.map((question, at) => <ReviewCard key={question.index} item={question} no={at + 1} locale={locale} t={t} showAnswers={review.showAnswers} />)}
      </ol>
    </>}
  </section>;
}
