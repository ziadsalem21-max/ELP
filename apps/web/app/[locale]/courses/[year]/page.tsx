import { ArrowLeft, ArrowRight, Check } from "lucide-react";
import { notFound } from "next/navigation";
import { localized } from "../../../../lib/content";
import { courseInfo, readPublicContent, words } from "../../public-content";
import { PlanPrices } from "../../payments";
import "../../payments-ui.css";
import { SiteFooter, SiteHeader, YearMark } from "../../site";

type PageProps = { params: Promise<{ locale: string; year: string }> };

export async function generateMetadata({ params }: PageProps) {
  const { locale, year } = await params;
  if ((locale !== "en" && locale !== "ar") || !/^[123]$/.test(year)) return {};
  const course = courseInfo(await readPublicContent(), locale, Number(year));
  if (!course) return {};
  return {
    title: `${course.title} | The English Room`,
    description: course.description,
    alternates: { languages: { en: `/en/courses/${year}`, ar: `/ar/courses/${year}` } },
  };
}

export default async function CoursePage({ params }: PageProps) {
  const { locale, year } = await params;
  if ((locale !== "en" && locale !== "ar") || !/^[123]$/.test(year)) notFound();
  const content = await readPublicContent();
  const course = courseInfo(content, locale, Number(year));
  if (!course) notFound();
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const showTeacher = !content.homepage || Boolean(words(content.homepage.teacherName, locale));
  return (
    <>
      <SiteHeader locale={locale} path={`/courses/${year}`} publicPage showTeacher={showTeacher} />
      <main id="main" className="public-site">
        <section className="band band-paper">
          <div className="frame">
            <a className="text-link back-link" href={`/${locale}/courses`}><ArrowLeft size={17} aria-hidden />{t("All courses", "كل الكورسات")}</a>
            <div className="detail-hero">
              <YearMark locale={locale} year={course.year} size="lg" draw />
              <div>
                <p className="hero-eyebrow">{t("Secondary English", "اللغة الإنجليزية للثانوي")}</p>
                <h1>{course.title}</h1>
                <p>{course.description}</p>
                {course.introduction && <p>{course.introduction}</p>}
              </div>
            </div>
          </div>
        </section>
        <section className="band band-sheet">
          <div className="frame detail-body">
            <div className="detail-topics">
              <h2>{t("Course topics", "موضوعات الكورس")}</h2>
              {course.curriculumSummary ? <p>{course.curriculumSummary}</p> : <ul className="tick-list">{course.topics.map((topic) => <li key={topic}><Check size={18} aria-hidden />{topic}</li>)}</ul>}
              {course.learningOutcomes && <div className="course-outcomes"><h3>{t("What you’ll learn", "ما ستتعلّمه")}</h3><p>{course.learningOutcomes}</p></div>}
            </div>
            {course.enrollable ? (
              <div className="course-enrollment">
                <PlanPrices locale={locale} monthly={course.priceMinor} yearly={course.yearlyPriceMinor} />
                <a className="button button-primary button-lg" href={`/${locale}/learn?year=${year}`}>{t("Continue to enrollment", "كمّل التسجيل")} <ArrowRight className="btn-arrow" size={17} aria-hidden /></a>
              </div>
            ) : (
              <p className="notice">{t("This course is available as a preview.", "هذا الكورس متاح للمعاينة.")}</p>
            )}
          </div>
        </section>
      </main>
      <SiteFooter locale={locale} publicPage text={words(content.homepage?.footerText, locale) || undefined} />
    </>
  );
}
