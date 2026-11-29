import Image from "next/image";
import { ArrowRight, Check } from "lucide-react";
import { localized, type Locale } from "../../lib/content";
import mistakes from "../../lib/mistakes.json";
import { HeaderGreeting } from "./header-greeting";
import { LocaleSwitch } from "./locale-switch";
import { ThemeToggle } from "./theme-toggle";
import { MarkingDesk, type Mistake } from "./marking-desk";
import { courseInfo, price, teacherFallback, words, type PublicContent } from "./public-content";
import "./public.css";

function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 34 34" aria-hidden focusable="false">
      <rect className="mark-box" x="3" y="5" width="24" height="24" rx="6" />
      <path className="mark-tick" d="M9 18.5 15 24.5 31 6" />
    </svg>
  );
}

export function SiteHeader({ locale, path = "", publicPage = false, showTeacher = true }: {
  locale: Locale;
  path?: string;
  publicPage?: boolean;
  showTeacher?: boolean;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  return (
    <header className={`site-header${publicPage ? " is-public" : ""}`}>
      <a className="skip-link" href="#main">{t("Skip to content", "تخطَّ إلى المحتوى")}</a>
      <div className="frame nav">
        <a href={`/${locale}`} className="brand">
          <BrandMark />
          <span>The English Room</span>
        </a>
        <nav aria-label={t("Main navigation", "التنقّل الرئيسي")} className="main-nav">
          <a href={`/${locale}/courses`} aria-current={path === "/courses" ? "page" : undefined}>{t("Courses", "الكورسات")}</a>
          {showTeacher && <a href={`/${locale}/about`} aria-current={path === "/about" ? "page" : undefined}>{t("The teacher", "عن المدرّس")}</a>}
        </nav>
        <div className="nav-actions">
          <HeaderGreeting locale={locale} />
          <ThemeToggle locale={locale} />
          <LocaleSwitch locale={locale} path={path} />
          <a className="student-nav" href={`/${locale}/learn`}>{t("Student area", "منصة الطالب")}</a>
        </div>
      </div>
    </header>
  );
}

export function SiteFooter({ locale, text, publicPage = false }: { locale: Locale; text?: string; publicPage?: boolean }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  return (
    <>
      <footer className={`site-footer${publicPage ? " is-public" : ""}`}>
        <div className="frame footer-content">
          <div className="brand"><BrandMark /><span>The English Room</span></div>
          <p>{text ?? teacherFallback(locale).footer}</p>
          <a href={`/${locale}/teacher`}>{t("Teacher console", "لوحة المدرّس")} <ArrowRight className="arrow-icon" size={14} aria-hidden /></a>
        </div>
      </footer>
      {publicPage && (
        <nav className="mobile-bar" aria-label={t("Quick actions", "إجراءات سريعة")}>
          <a className="button button-primary" href={`/${locale}/courses`}>{t("Choose your year", "اختار سنتك")}</a>
          <a className="button button-outline" href={`/${locale}/learn`}>{t("Student area", "منصة الطالب")}</a>
        </nav>
      )}
    </>
  );
}

/** Circled year numeral, as if ringed in red pen. */
export function YearMark({ locale, year, draw = false, size = "md" }: { locale: Locale; year: number; draw?: boolean; size?: "md" | "lg" }) {
  const numeral = new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(year);
  return (
    <span className={`year-mark year-mark-${size}${draw ? " is-drawn" : ""}`} aria-hidden>
      <svg viewBox="0 0 100 100" focusable="false">
        <path pathLength={100} d="M54 7C80 5 95 28 93 53C91 79 68 95 45 93C20 91 5 69 9 45C13 22 35 9 62 12" />
      </svg>
      <span className="year-mark-number">{numeral}</span>
    </span>
  );
}

function DisplayHeadline({ headline }: { headline: string }) {
  const splitAt = headline.lastIndexOf(" ");
  if (splitAt < 0 || headline.length > 80) return <h1 className="hero-title">{headline}</h1>;
  return <h1 className="hero-title">{headline.slice(0, splitAt)}{" "}<span className="swipe">{headline.slice(splitAt + 1)}</span></h1>;
}

export function Home({ locale, content }: { locale: Locale; content: PublicContent }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const page = content.homepage;
  const fallback = teacherFallback(locale);
  const catalog = [1, 2, 3].flatMap((year) => {
    const course = courseInfo(content, locale, year);
    return course ? [course] : [];
  });
  const name = words(page?.teacherName, locale, page ? "" : fallback.name);
  const role = words(page?.teacherRole, locale, fallback.role);
  const bio = words(page?.bio, locale, page ? "" : fallback.bio);
  const showTeacher = Boolean(name);
  const headline = words(page?.headline, locale, t("English, explained clearly.", "تعلّم الإنجليزية بوضوح."));
  const footer = words(page?.footerText, locale, page ? t("Learn English by school year.", "تعلّم الإنجليزية حسب سنتك الدراسية.") : fallback.footer);
  const eyebrow = showTeacher ? `${name} · ${role}` : words(page?.eyebrow, locale, t("For Egyptian secondary students", "لطلاب المرحلة الثانوية في مصر"));
  const steps = [
    [t("Choose your year", "اختار سنتك"), t("Open the course for your secondary year and see what it covers.", "افتح كورس سنتك الدراسية وشوف بيشمل إيه.")],
    [t("Send the payment and attach the receipt", "ابعت الدفع وارفق الإيصال"), t("Follow the payment steps in the student area, then attach your receipt.", "اتبع خطوات الدفع في منصة الطالب، وبعدها ارفق الإيصال.")],
    [showTeacher ? t(`${name} confirms it`, `${name} يؤكّد الدفع`) : t("Your teacher confirms it", "المدرّس يؤكّد الدفع"), t("Once it is confirmed, your course is unlocked.", "أول ما يتأكّد الدفع، الكورس بيتفتح لك.")],
    [t("Watch the lessons and take the quizzes", "شاهد الدروس وحُلّ الاختبارات"), t("Lessons and quizzes are waiting in your student area.", "الدروس والاختبارات في انتظارك في منصة الطالب.")],
  ];
  return (
    <>
      <SiteHeader locale={locale} publicPage showTeacher={showTeacher} />
      <main id="main" className="public-site">
        <section className="band band-paper hero">
          <div className="frame hero-grid">
            <div className="hero-copy">
              <p className="hero-eyebrow ter-in">{eyebrow}</p>
              <DisplayHeadline headline={headline} />
              <p className="hero-sub ter-in">{words(page?.subtitle, locale, t("Build confidence for class and exams with English lessons tailored to your secondary school year.", "ابنِ ثقتك في الفصل والامتحان بدروس لغة إنجليزية مصمّمة لكل سنة دراسية."))}</p>
              <div className="hero-actions">
                <a href={`/${locale}/courses`} className="button button-primary button-lg">{words(page?.courseCta, locale, t("Find your course", "اختار كورسك"))} <ArrowRight className="btn-arrow" size={18} aria-hidden /></a>
                {showTeacher && <a href={`/${locale}/about`} className="button button-outline button-lg">{words(page?.teacherCta, locale, t("Meet your teacher", "اتعرّف على المدرّس"))}</a>}
              </div>
              {showTeacher && (
                <div className="teacher-chip">
                  <Image src="/teacher-salem.jpg" alt="" width={96} height={96} sizes="48px" />
                  <span><strong>{name}</strong><small>{role}</small></span>
                </div>
              )}
            </div>
            <MarkingDesk locale={locale} mistakes={mistakes as Mistake[]} />
          </div>
        </section>

        <section className="band band-sheet" id="courses" aria-labelledby="years-title">
          <div className="frame">
            <header className="section-head">
              <h2 id="years-title">{t("Choose your year", "اختار سنتك الدراسية")}</h2>
              <p>{t("Each secondary year has its own course.", "لكل سنة في الثانوي كورس خاص بيها.")}</p>
            </header>
            {catalog.length ? (
              <div className="year-grid">
                {catalog.map((course) => (
                  <a key={course.year} href={`/${locale}/courses/${course.year}`} className="year-card ter-card">
                    <YearMark locale={locale} year={course.year} />
                    <h3>{course.title}</h3>
                    <p>{course.description}</p>
                    <ul className="tick-list">{course.topics.map((topic) => <li key={topic}><Check size={16} aria-hidden />{topic}</li>)}</ul>
                    <div className="year-card-foot">
                      {course.priceMinor !== undefined && <span className="price"><bdi>{price(locale, course.priceMinor)}</bdi> <small>{t("for 30 days", "لمدة ٣٠ يوماً")}</small></span>}
                      <span className="ink-link">{t("See the course", "شاهد الكورس")} <ArrowRight className="arrow-icon btn-arrow" size={16} aria-hidden /></span>
                    </div>
                  </a>
                ))}
              </div>
            ) : <p className="notice">{t("No courses are published yet.", "لا توجد كورسات منشورة حتى الآن.")}</p>}
          </div>
        </section>

        <section className="band band-paper" aria-labelledby="steps-title">
          <div className="frame">
            <header className="section-head">
              <h2 id="steps-title">{t("How joining works", "إزاي تشترك")}</h2>
            </header>
            <ol className="steps">
              {steps.map(([title, text], index) => (
                <li key={index} className="step-card">
                  <span className="step-num">{new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(index + 1)}</span>
                  <h3>{title}</h3>
                  <p>{text}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        {showTeacher && (
          <section className="band band-ink teacher-band" aria-labelledby="teacher-title">
            <div className="frame teacher-band-grid">
              <figure className="teacher-band-photo">
                <Image src="/teacher-salem.jpg" alt={name} width={666} height={774} sizes="(max-width: 740px) 100vw, 420px" />
                <figcaption className="pen-note">{t("Your teacher", "مدرّسك")}</figcaption>
              </figure>
              <div className="teacher-band-copy">
                <p className="band-eyebrow">{role}</p>
                <h2 id="teacher-title">{name}</h2>
                {bio && <p className="teacher-bio">{bio}</p>}
                <a className="button button-light button-lg" href={`/${locale}/about`}>{t("Read the full profile", "اقرأ الملف الكامل")} <ArrowRight className="btn-arrow" size={18} aria-hidden /></a>
              </div>
            </div>
          </section>
        )}
      </main>
      <SiteFooter locale={locale} publicPage text={footer || undefined} />
    </>
  );
}
