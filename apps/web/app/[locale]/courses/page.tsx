import { ArrowRight } from "lucide-react";
import { notFound } from "next/navigation";
import { localized } from "../../../lib/content";
import { courseInfo, readPublicContent, words } from "../public-content";
import { SiteFooter, SiteHeader, YearMark } from "../site";

type PageProps = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: PageProps) {
  const { locale } = await params;
  return {
    title: locale === "ar" ? "الكورسات | ذا إنجلش روم" : "Courses | The English Room",
    alternates: { languages: { en: "/en/courses", ar: "/ar/courses" } },
  };
}

export default async function CoursesPage({ params }: PageProps) {
  const { locale } = await params;
  if (locale !== "en" && locale !== "ar") notFound();
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const content = await readPublicContent();
  const courses = [1, 2, 3].flatMap((year) => {
    const course = courseInfo(content, locale, year);
    return course ? [course] : [];
  });
  const showTeacher = !content.homepage || Boolean(words(content.homepage.teacherName, locale));

  return (
    <>
      <SiteHeader locale={locale} path="/courses" publicPage showTeacher={showTeacher} />
      <main id="main" className="public-site">
        <section className="band band-paper">
          <div className="frame page-head">
            <h1>{t("Find your English course", "اختار كورس الإنجليزي")}</h1>
            <p>{t("Start with the course for your secondary school year. Each course combines clear examples with practice for class and exams.", "ابدأ بالكورس المناسب لسنتك في المرحلة الثانوية. كل كورس فيه أمثلة واضحة وتدريبات للفصل والامتحان.")}</p>
          </div>
        </section>
        <section className="band band-sheet">
          <div className="frame">
            {courses.length ? (
              <ul className="course-rows">
                {courses.map((course) => (
                  <li key={course.year}>
                    <a className="course-row" href={`/${locale}/courses/${course.year}`}>
                      <YearMark locale={locale} year={course.year} />
                      <div><h2>{course.title}</h2><p>{course.description}</p></div>
                      <span className="go"><ArrowRight className="arrow-icon" size={22} aria-hidden /></span>
                    </a>
                  </li>
                ))}
              </ul>
            ) : <p className="notice">{t("No courses are published yet.", "لا توجد كورسات منشورة حتى الآن.")}</p>}
          </div>
        </section>
      </main>
      <SiteFooter locale={locale} publicPage text={words(content.homepage?.footerText, locale) || undefined} />
    </>
  );
}
