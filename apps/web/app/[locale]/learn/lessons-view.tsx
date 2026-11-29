"use client";

import { ArrowLeft, ArrowRight, ChevronDown, CircleCheck, Lock, Paperclip } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { get } from "../../../lib/api";
import type { Locale } from "../../../lib/content";
import { pick } from "../course-model";
import { MaterialsPanel, MaterialsToggle } from "../lesson-materials";
import { duration, studentLessonsUrl, type StudentLesson, type WatchProgress } from "../media-model";
import { Player } from "../player";
import { useStudent } from "./student-shell";
import "./units.css";

/** The student's published lessons. Only loads while access is active, because the API refuses otherwise. */
export function useStudentLessons(enabled: boolean) {
  const [lessons, setLessons] = useState<StudentLesson[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    get<{ lessons: StudentLesson[] }>(studentLessonsUrl, { signal: controller.signal })
      .then((result) => setLessons(result.lessons))
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [enabled]);
  function update(lessonId: string, progress: WatchProgress) {
    setLessons((list) => list?.map((item) => item.id === lessonId ? { ...item, progress } : item) ?? null);
  }
  return { lessons, failed, update };
}

export type LessonState = "new" | "progress" | "done";

export function lessonState(lesson: StudentLesson): LessonState {
  if (lesson.progress?.completed) return "done";
  return lesson.progress && (lesson.progress.watchedSeconds > 0 || lesson.progress.positionSeconds > 0) ? "progress" : "new";
}

/** Shown wherever lessons need an active subscription. One reason, one button. */
export function Locked({ reason }: { reason?: string }) {
  const { locale, t, user } = useStudent();
  const expired = Boolean(user.expiresAt);
  return <section className="st-card st-locked" role="status">
    <Lock size={22} aria-hidden />
    <div>
      <h2>{expired ? t("Renew to watch", "جدّد عشان تشاهد") : t("Your lessons unlock after payment", "دروسك بتتفتح بعد الدفع")}</h2>
      <p>{reason ?? (expired
        ? t("Your access has ended. Send a renewal payment and the lessons open again.", "اشتراكك انتهى. ابعت دفعة التجديد والدروس هتتفتح تاني.")
        : t("Send your payment from the Account page and your teacher confirms it.", "ابعت الدفع من صفحة حسابي والمدرّس هيأكده."))}</p>
      <Link className="button button-primary" href={`/${locale}/learn/account`}>{expired ? t("Renew access", "جدّد الاشتراك") : t("Go to Account", "روح لحسابي")}</Link>
    </div>
  </section>;
}

function stateBadge(locale: Locale, lesson: StudentLesson, state: LessonState, t: (en: string, ar: string) => string) {
  if (state === "done") return <span className="st-badge st-ok"><CircleCheck size={14} aria-hidden />{t("Done", "مكتمل")}</span>;
  if (state === "progress" && lesson.progress) {
    const total = lesson.durationMs !== null ? ` ${t("of", "من")} ${duration(lesson.durationMs / 1000)}` : "";
    return <span className="st-badge st-info">{t("Watched", "تمت مشاهدة")} <bdi>{duration(lesson.progress.watchedSeconds)}</bdi>{total && <bdi>{total}</bdi>}</span>;
  }
  return <span className="st-badge">{t("Not started", "لم يبدأ")}</span>;
}

type UnitGroup = { id: string; title: StudentLesson["unit"]["title"]; lessons: StudentLesson[] };

/** Lessons arrive ordered by unit then position, so grouping keeps the teacher's order. */
function groupByUnit(lessons: StudentLesson[]) {
  const groups: UnitGroup[] = [];
  for (const lesson of lessons) {
    const last = groups.at(-1);
    if (last?.id === lesson.unit.id) last.lessons.push(lesson);
    else groups.push({ id: lesson.unit.id, title: lesson.unit.title, lessons: [lesson] });
  }
  return groups;
}

export function LessonsList() {
  const { locale, t, active, teacherName } = useStudent();
  const { lessons, failed } = useStudentLessons(active);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const idBase = useId();
  const number = (value: number) => new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(value);
  const groups = lessons ? groupByUnit(lessons) : [];
  // The unit holding the first lesson that is not finished opens by itself; the student can open the others.
  const current = groups.find((group) => group.lessons.some((lesson) => lessonState(lesson) !== "done"))?.id ?? groups[0]?.id;
  return <section aria-labelledby="st-lessons-title">
    <h2 id="st-lessons-title">{t("Your lessons", "دروسك")}</h2>
    {!active && <Locked />}
    {active && failed && <p role="alert" className="error">{t("The lesson list could not load. Refresh and try again.", "تعذّر تحميل الدروس. حدّث الصفحة وحاول مرة أخرى.")}</p>}
    {active && !failed && !lessons && <p role="status">{t("Loading lessons…", "جاري تحميل الدروس…")}</p>}
    {active && lessons && lessons.length === 0 && <p className="st-empty">{teacherName
      ? t(`Lessons will appear here when ${teacherName} publishes them.`, `الدروس هتظهر هنا لما ${teacherName} ينشرها.`)
      : t("Lessons will appear here when your teacher publishes them.", "الدروس هتظهر هنا لما المدرّس ينشرها.")}</p>}
    {groups.length > 0 && <div className="st-units">
      {groups.map((group) => {
        const done = group.lessons.filter((lesson) => lessonState(lesson) === "done").length;
        const open = toggled[group.id] ?? group.id === current;
        const panel = `${idBase}-${group.id}`;
        return <section key={group.id} className="st-unit" data-open={open}>
          <h3>
            <button type="button" className="st-unit-head" aria-expanded={open} aria-controls={panel}
              onClick={() => setToggled((state) => ({ ...state, [group.id]: !open }))}>
              <span className="st-unit-main">
                <strong><bdi>{pick(group.title, locale)}</bdi></strong>
                <small>{number(done)}/{number(group.lessons.length)} {t("done", "مكتمل")}</small>
                <span className="st-unit-bar" aria-hidden><span style={{ inlineSize: `${Math.round(100 * done / group.lessons.length)}%` }} /></span>
              </span>
              <ChevronDown size={20} className="st-unit-chevron" aria-hidden />
            </button>
          </h3>
          <ol className="st-list st-unit-list" id={panel} hidden={!open}>
            {group.lessons.map((lesson, index) => {
              const state = lessonState(lesson);
              return <li key={lesson.id}>
                <Link className="st-row" href={`/${locale}/learn/lessons/${lesson.id}`}>
                  <span className="st-index" aria-hidden>{number(index + 1)}</span>
                  <span className="st-row-main">
                    <strong>{lesson.title[locale]}</strong>
                    <small>
                      {lesson.durationMs !== null && <>{t("Duration", "المدة")} <bdi>{duration(lesson.durationMs / 1000)}</bdi></>}
                      {lesson.materialCount > 0 && <span className="st-row-materials"><Paperclip size={13} aria-hidden />{t("Materials", "ملفات")} <bdi>{number(lesson.materialCount)}</bdi></span>}
                    </small>
                  </span>
                  {stateBadge(locale, lesson, state, t)}
                </Link>
              </li>;
            })}
          </ol>
        </section>;
      })}
    </div>}
  </section>;
}

export function LessonView({ id }: { id: string }) {
  const { locale, t, active, user } = useStudent();
  const { lessons, failed, update } = useStudentLessons(active);
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const panelId = useId();
  const Back = locale === "ar" ? ArrowRight : ArrowLeft;
  const Forward = locale === "ar" ? ArrowLeft : ArrowRight;
  const index = lessons?.findIndex((item) => item.id === id) ?? -1;
  const lesson = lessons && index >= 0 ? lessons[index] : undefined;
  const previous = lessons && index > 0 ? lessons[index - 1] : undefined;
  const next = lessons && index >= 0 ? lessons[index + 1] : undefined;
  const inUnit = lesson && lessons ? lessons.filter((item) => item.unit.id === lesson.unit.id) : [];
  const numberInUnit = lesson ? inUnit.findIndex((item) => item.id === lesson.id) + 1 : 0;
  const digits = (value: number) => new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(value);
  return <section aria-labelledby="st-lesson-title">
    <Link className="st-back" href={`/${locale}/learn/lessons`}><Back size={16} aria-hidden />{t("Back to lessons", "رجوع للدروس")}</Link>
    {!active && <Locked />}
    {active && failed && <p role="alert" className="error">{t("The lesson could not load. Refresh and try again.", "تعذّر تحميل الدرس. حدّث الصفحة وحاول مرة أخرى.")}</p>}
    {active && !failed && !lessons && <p role="status">{t("Loading lessons…", "جاري تحميل الدروس…")}</p>}
    {active && lessons && !lesson && <p className="st-empty">{t("This lesson is not available.", "الدرس ده مش متاح.")}</p>}
    {lesson && <article className="st-lesson">
      <p className="st-kicker"><bdi>{pick(lesson.unit.title, locale)}</bdi> · {t("Lesson", "الدرس")} <bdi>{digits(numberInUnit)}</bdi></p>
      <h2 id="st-lesson-title">{lesson.title[locale]}</h2>
      {lesson.description[locale] && <p>{lesson.description[locale]}</p>}
      <p className="st-meta">
        {lesson.durationMs !== null && <span>{t("Duration", "المدة")} <bdi>{duration(lesson.durationMs / 1000)}</bdi></span>}
        {lesson.progress && <span>{lesson.progress.completed ? t("Completed", "مكتمل") : t("Watched", "تمت مشاهدة")} <bdi>{duration(lesson.progress.watchedSeconds)}</bdi></span>}
      </p>
      {lesson.materialCount > 0 && <div className="mat-toggle-row">
        <MaterialsToggle locale={locale} total={lesson.materialCount} open={materialsOpen} onToggle={() => setMaterialsOpen((value) => !value)} panelId={panelId} />
      </div>}
      <Player key={lesson.id} locale={locale} publicId={user.publicId} lesson={lesson} onProgress={update} />
      {materialsOpen && lesson.materialCount > 0 && <MaterialsPanel key={lesson.id} id={panelId} locale={locale} lessonId={lesson.id} publicId={user.publicId} email={user.email} />}
      <nav className="st-pager" aria-label={t("Lesson navigation", "التنقّل بين الدروس")}>
        {previous ? <Link className="button button-outline" href={`/${locale}/learn/lessons/${previous.id}`}><Back size={16} aria-hidden />{t("Previous lesson", "الدرس السابق")}</Link> : <span />}
        {next ? <Link className="button button-primary" href={`/${locale}/learn/lessons/${next.id}`}>{t("Next lesson", "الدرس التالي")}<Forward size={16} aria-hidden /></Link> : <span />}
      </nav>
    </article>}
  </section>;
}
