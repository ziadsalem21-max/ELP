import type { Metadata } from "next";
import { cache } from "react";
import { courses, localized, pick, type Locale } from "../../lib/content";

type Translation = Partial<Record<Locale, string>>;
type Homepage = {
  teacherName?: Translation;
  headline?: Translation;
  subtitle?: Translation;
  bio?: Translation;
  teacherRole?: Translation;
  eyebrow?: Translation;
  courseCta?: Translation;
  teacherCta?: Translation;
  teachingPhilosophy?: Translation;
  teachingExperience?: Translation;
  footerText?: Translation;
  metaTitle?: Translation;
  metaDescription?: Translation;
};
type CourseCopy = {
  id: string;
  year: number;
  title: Translation;
  description: Translation;
  priceMinor: number;
  yearlyPriceMinor?: number;
  introduction?: Translation;
  curriculumSummary?: Translation;
  learningOutcomes?: Translation;
};
type Published = { homepage: Homepage; courses: CourseCopy[] };
type PublicCourse = { id: string; year: number; titleEn: string; titleAr: string; priceMinor: number; yearlyPriceMinor?: number | null; hasVideo: boolean };

export type PublicContent = Awaited<ReturnType<typeof readPublicContent>>;

async function readApi<T>(path: string): Promise<T | null> {
  const base = process.env.API_INTERNAL_URL;
  if (!base) return null;
  try {
    const response = await fetch(new URL(path, base), { cache: "no-store", signal: AbortSignal.timeout(3500) });
    return response.ok ? await response.json() as T : null;
  } catch {
    return null;
  }
}

export function words(value: Translation | undefined, locale: Locale, fallback = "") {
  return value?.[locale]?.trim() || value?.en?.trim() || value?.ar?.trim() || fallback;
}

export const readPublicContent = cache(async () => {
  const [snapshot, catalog] = await Promise.all([
    readApi<{ published: { content: Published } | null }>("/api/v1/cms"),
    readApi<{ courses: PublicCourse[] }>("/api/v1/courses"),
  ]);
  return { homepage: snapshot?.published?.content?.homepage, courses: snapshot?.published?.content?.courses ?? [], catalog: catalog?.courses ?? null };
});

export function courseInfo(content: PublicContent, locale: Locale, year: number) {
  const original = courses.find((item) => item.year === year);
  if (!original) return null;
  const catalog = content.catalog?.find((item) => item.year === year);
  if (content.catalog && !catalog) return null;
  const copy = content.courses.find((item) => item.year === year);
  return {
    year,
    title: words(copy?.title, locale, catalog ? localized(locale, catalog.titleEn, catalog.titleAr) : pick(locale, original.title)),
    description: words(copy?.description, locale, pick(locale, original.description)),
    introduction: words(copy?.introduction, locale),
    curriculumSummary: words(copy?.curriculumSummary, locale),
    learningOutcomes: words(copy?.learningOutcomes, locale),
    topics: pick(locale, original.topics),
    priceMinor: copy?.priceMinor ?? catalog?.priceMinor,
    yearlyPriceMinor: copy?.yearlyPriceMinor ?? catalog?.yearlyPriceMinor ?? undefined,
    enrollable: catalog?.hasVideo ?? (!content.catalog && year === 1),
  };
}

export function price(locale: Locale, minor: number) {
  return new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en-EG", {
    style: "currency",
    currency: "EGP",
    maximumFractionDigits: 2,
  }).format(minor / 100);
}

export function publicMetadata(locale: Locale, content: PublicContent): Metadata {
  return {
    title: words(content.homepage?.metaTitle, locale, localized(locale, "The English Room | Secondary English in Egypt", "The English Room | اللغة الإنجليزية للثانوي في مصر")),
    description: words(content.homepage?.metaDescription, locale, localized(locale, "English lessons for Egyptian secondary-school students.", "دروس لغة إنجليزية لطلاب المرحلة الثانوية في مصر.")),
    alternates: { languages: { en: "/en", ar: "/ar" } },
  };
}

/** Used only when the CMS is unavailable. */
export function teacherFallback(locale: Locale) {
  return {
    name: localized(locale, "Mr. Salem Saeed", "الأستاذ سالم سعيد"),
    role: localized(locale, "Secondary English teacher", "مدرّس اللغة الإنجليزية للثانوي"),
    bio: localized(
      locale,
      "Mr. Salem Saeed teaches secondary English. His lessons explain grammar and reading through examples you can use in class.",
      "الأستاذ سالم سعيد مدرّس اللغة الإنجليزية للمرحلة الثانوية. دروسه تشرح القواعد والقراءة بأمثلة تقدر تستخدمها في الفصل.",
    ),
    footer: localized(locale, "Demonstration platform. Payment details are fictional.", "منصة تجريبية. بيانات الدفع خيالية."),
  };
}
