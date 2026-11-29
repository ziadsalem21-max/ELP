"use client";

import { ArrowLeft, ArrowRight, CircleCheck, Clock, PlayCircle, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { AnnouncementCard, prettyDate, useStudentLearning } from "../learning";
import { duration } from "../media-model";
import { daysText } from "../payments";
import { YearArt } from "../year-art";
import { AssignmentBadge, assignmentBadge, kindLabel, sortAssignments } from "./assignments-view";
import { lessonState, Locked, useStudentLessons } from "./lessons-view";
import { useStudent } from "./student-shell";

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

export function HomeView({ requestedYear }: { requestedYear: number | null }) {
  const { locale, t, user, course, active, remainingDays, ready, dataError } = useStudent();
  const router = useRouter();
  const { lessons } = useStudentLessons(active);
  const { data: learning } = useStudentLearning(locale, active);
  const Forward = locale === "ar" ? ArrowLeft : ArrowRight;

  // The public course page links here with ?year=N. A student with no course yet goes straight to the choice.
  const needsCourse = ready && !user.courseId;
  useEffect(() => {
    if (needsCourse && requestedYear) router.replace(`/${locale}/learn/account?year=${requestedYear}`);
  }, [needsCourse, requestedYear, router, locale]);

  const artYear = (course?.year === 2 || course?.year === 3 ? course.year : 1) as 1 | 2 | 3;
  const now = Date.now() + (learning?.serverNow ? Date.parse(learning.serverNow) - Date.now() : 0);
  const open = learning ? sortAssignments(learning.assignments, learning.submissions)
    .filter((item) => !learning.submissions?.some((submission) => submission.assignmentId === item.id)) : [];
  const nextDated = open.find((item) => item.dueAt && Date.parse(item.dueAt) > now);

  const resume = lessons?.find((lesson) => lessonState(lesson) === "progress");
  const unwatched = lessons?.find((lesson) => lessonState(lesson) === "new");
  const announcements = learning?.announcements ?? [];
  // Pinned notices plus the newest unpinned one stay open; everything older folds away.
  const latestOpen = announcements.find((item) => !item.pinned);
  const current = announcements.filter((item) => item.pinned || item === latestOpen);
  const older = announcements.filter((item) => !current.includes(item));
  const expired = !active && Boolean(user.expiresAt);
  const renewal = expired || (remainingDays !== null && remainingDays <= 7);

  return <div className="st-home">
    <section className="st-hero" aria-labelledby="st-welcome">
      <div className="st-hero-copy">
        <h2 id="st-welcome">{t("Welcome back, ", "أهلاً بعودتك يا ")}<bdi>{firstName(user.name)}</bdi></h2>
        <p>{course ? <>{locale === "ar" ? course.titleAr : course.titleEn}</> : t("You have not chosen a course yet.", "لسه ما اخترتش كورس.")}</p>
        {user.publicId && <p className="account-id">{t("Student ID", "رقم الطالب")} <bdi>{user.publicId}</bdi></p>}
        <p className={`st-chip ${active ? "st-chip-ok" : "st-chip-off"}`} role="status">
          {active
            ? <><CircleCheck size={16} aria-hidden />{t("Access active", "اشتراك مفعّل")}{remainingDays !== null && <> · {t(`${daysText(locale, remainingDays)} left`, `باقي ${daysText(locale, remainingDays)}`)}</>}</>
            : expired ? <><Clock size={16} aria-hidden />{t("Access ended", "الاشتراك انتهى")}</>
            : user.access === "revoked" ? <><TriangleAlert size={16} aria-hidden />{t("Access revoked", "تم إلغاء الاشتراك")}</>
            : <><Clock size={16} aria-hidden />{t("No active access", "مفيش اشتراك شغّال")}</>}
        </p>
      </div>
      <YearArt year={artYear} className="st-art" />
    </section>

    {dataError && <p className="error" role="alert">{dataError}</p>}
    {!ready && <p role="status">{t("Loading your course…", "جاري تحميل الكورس…")}</p>}

    {ready && renewal && <section className={`st-banner ${expired ? "st-banner-bad" : "st-banner-warn"}`} role="status">
      <p>{expired
        ? t("Your access ended. Renew to open your lessons again.", "اشتراكك انتهى. جدّد عشان دروسك تتفتح تاني.")
        : t(`Your access ends in ${daysText(locale, remainingDays ?? 0)}. Renew early and you keep every day.`, `اشتراكك بينتهي بعد ${daysText(locale, remainingDays ?? 0)}. جدّد بدري ومش هتخسر أي يوم.`)}</p>
      <Link className="button button-small button-primary" href={`/${locale}/learn/account`}>{t("Renew", "جدّد")}</Link>
    </section>}

    {ready && !user.courseId && <section className="st-card st-next" aria-labelledby="st-next-title">
      <span className="eyebrow">{t("Start here", "ابدأ من هنا")}</span>
      <h2 id="st-next-title">{t("Choose your year", "اختار سنتك")}</h2>
      <p>{t("Pick your secondary year, then send the payment to unlock your lessons.", "اختار سنتك الدراسية وبعدين ابعت الدفع عشان تفتح الدروس.")}</p>
      <Link className="button button-primary" href={`/${locale}/learn/account${requestedYear ? `?year=${requestedYear}` : ""}`}>{t("Choose your year", "اختار سنتك")}<Forward size={16} aria-hidden /></Link>
    </section>}

    {ready && user.courseId && !active && !expired && <Locked />}

    {active && <section className="st-card st-next" aria-labelledby="st-next-title">
      <span className="eyebrow">{t("What’s next", "الخطوة الجاية")}</span>
      {!lessons && !learning && <p role="status">{t("Loading…", "جاري التحميل…")}</p>}
      {resume && <>
        <h2 id="st-next-title">{t("Continue where you stopped", "كمّل من وقفت")}</h2>
        <p><strong>{resume.title[locale]}</strong>{resume.progress && <> · {t("resume at", "كمّل من")} <bdi>{duration(resume.progress.positionSeconds)}</bdi></>}</p>
        <Link className="button button-primary" href={`/${locale}/learn/lessons/${resume.id}`}><PlayCircle size={17} aria-hidden />{t("Continue lesson", "كمّل الدرس")}</Link>
      </>}
      {!resume && nextDated && <>
        <h2 id="st-next-title">{t("Next deadline", "أقرب موعد")}</h2>
        <p><strong>{nextDated.title[locale]}</strong> · {kindLabel(nextDated, t)} · <AssignmentBadge badge={assignmentBadge(locale, nextDated, undefined, now)} /></p>
        {nextDated.dueAt && <p>{t("Deadline", "الموعد النهائي")} <bdi>{prettyDate(locale, nextDated.dueAt)}</bdi></p>}
        <Link className="button button-primary" href={`/${locale}/learn/assignments/${nextDated.id}`}>{t("Open it", "افتحه")}<Forward size={16} aria-hidden /></Link>
      </>}
      {!resume && !nextDated && (unwatched ?? lessons?.[0]) && <>
        <h2 id="st-next-title">{lessons?.some((lesson) => lessonState(lesson) !== "new") ? t("Next lesson", "الدرس الجاي") : t("Start your first lesson", "ابدأ أول درس")}</h2>
        <p><strong>{(unwatched ?? lessons![0]).title[locale]}</strong></p>
        <Link className="button button-primary" href={`/${locale}/learn/lessons/${(unwatched ?? lessons![0]).id}`}><PlayCircle size={17} aria-hidden />{t("Watch", "شاهد")}</Link>
      </>}
      {lessons && lessons.length === 0 && !resume && !nextDated && <>
        <h2 id="st-next-title">{t("Nothing to do yet", "مفيش حاجة دلوقتي")}</h2>
        <p>{t("New lessons and work will show up here.", "الدروس والواجبات الجديدة هتظهر هنا.")}</p>
      </>}
    </section>}

    {active && <section className="st-news" aria-labelledby="st-news-title">
      <div className="split-title">
        <h2 id="st-news-title">{t("Announcements", "الإعلانات")}</h2>
      </div>
      {learning && announcements.length === 0 && <p className="st-empty">{t("No announcements yet.", "لا توجد إعلانات بعد.")}</p>}
      {current.map((item) => <AnnouncementCard key={item.id} locale={locale} item={item} />)}
      {older.length > 0 && <details className="cms-course">
        <summary>{t(`Previous announcements (${older.length})`, `الإعلانات السابقة (${older.length})`)}</summary>
        {older.map((item) => <AnnouncementCard key={item.id} locale={locale} item={item} />)}
      </details>}
    </section>}

  </div>;
}
