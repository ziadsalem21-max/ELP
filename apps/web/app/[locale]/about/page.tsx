import Image from "next/image";
import { ArrowRight } from "lucide-react";
import { notFound } from "next/navigation";
import { localized, type Locale } from "../../../lib/content";
import { readPublicContent, teacherFallback, words } from "../public-content";
import { SiteFooter, SiteHeader } from "../site";

type PageProps = { params: Promise<{ locale: string }> };

async function teacherProfile(params: PageProps["params"]) {
  const { locale: requestedLocale } = await params;
  if (requestedLocale !== "en" && requestedLocale !== "ar") notFound();
  const locale: Locale = requestedLocale;
  const { homepage } = await readPublicContent();
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const fallback = teacherFallback(locale);
  const name = words(homepage?.teacherName, locale, homepage ? "" : fallback.name);
  if (!name) notFound();
  return {
    locale, t, name,
    role: words(homepage?.teacherRole, locale, fallback.role),
    bio: words(homepage?.bio, locale, homepage ? "" : fallback.bio),
    philosophy: words(homepage?.teachingPhilosophy, locale),
    experience: words(homepage?.teachingExperience, locale),
    footer: words(homepage?.footerText, locale, homepage ? "" : fallback.footer) || undefined,
  };
}

export async function generateMetadata({ params }: PageProps) {
  const { name, bio } = await teacherProfile(params);
  return {
    title: `${name} | The English Room`,
    description: bio || undefined,
    alternates: { languages: { en: "/en/about", ar: "/ar/about" } },
  };
}

export default async function AboutPage({ params }: PageProps) {
  const { locale, t, name, role, bio, philosophy, experience, footer } = await teacherProfile(params);
  return (
    <>
      <SiteHeader locale={locale} path="/about" publicPage />
      <main id="main" className="public-site">
        <section className="band band-paper hero">
          <div className="frame about-grid">
            <figure className="about-photo">
              <Image src="/teacher-salem.jpg" alt={name} width={666} height={774} sizes="(max-width: 900px) 100vw, 440px" priority />
            </figure>
            <div className="about-copy">
              <p className="hero-eyebrow">{role}</p>
              <h1><span className="swipe">{name}</span></h1>
              {bio && <p>{bio}</p>}
            </div>
          </div>
        </section>
        <section className="band band-sheet">
          <div className="frame notes-grid">
            <section className="margin-note">
              <h2>{t("Inside a lesson", "داخل الدرس")}</h2>
              <p>{philosophy || t("The sample lessons start with everyday sentences. Students see how the grammar works, listen to the examples, and then try the same pattern for themselves.", "تبدأ الدروس النموذجية بجمل من الحياة اليومية. يشوف الطالب القاعدة وهي بتتطبّق، ويسمع الأمثلة، وبعدها يجرّب نفس النمط بنفسه.")}</p>
            </section>
            <section className="margin-note">
              <h2>{experience ? t("Teaching experience", "خبرة التدريس") : t("Find the right course", "اختار الكورس المناسب")}</h2>
              <p>{experience || t("Each secondary year has its own course, so you can go straight to the lessons for your class.", "لكل سنة في المرحلة الثانوية كورس منفصل عشان تقدر توصل مباشرةً لدروس صفّك.")}</p>
              <a className="ink-link" href={`/${locale}/courses`}>{t("Explore the courses", "استكشف الكورسات")} <ArrowRight className="arrow-icon" size={17} aria-hidden /></a>
            </section>
          </div>
        </section>
      </main>
      <SiteFooter locale={locale} publicPage text={footer} />
    </>
  );
}
