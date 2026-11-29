import { z } from "zod";

function localized(max: number) {
  return z.strictObject({
    en: z.string().trim().max(max),
    ar: z.string().trim().max(max),
  });
}

export const cmsContent = z.strictObject({
  homepage: z.strictObject({
    teacherName: localized(100),
    headline: localized(180),
    subtitle: localized(400),
    bio: localized(2200),
    teacherRole: localized(100).optional(),
    eyebrow: localized(120).optional(),
    courseCta: localized(100).optional(),
    teacherCta: localized(100).optional(),
    teachingPhilosophy: localized(1000).optional(),
    teachingExperience: localized(1000).optional(),
    footerText: localized(300).optional(),
    metaTitle: localized(120).optional(),
    metaDescription: localized(300).optional(),
  }),
  courses: z.array(z.strictObject({
    id: z.uuid(),
    year: z.int().min(1).max(3),
    title: localized(140),
    description: localized(1000),
    priceMinor: z.int().min(1).max(100_000_000),
    yearlyPriceMinor: z.int().min(1).max(100_000_000).optional(),
    introduction: localized(1000).optional(),
    curriculumSummary: localized(1000).optional(),
    learningOutcomes: localized(1000).optional(),
  })).max(3),
});

export type CmsContent = z.infer<typeof cmsContent>;

const expectedVersion = z.int().positive();
export const cmsDraftInput = z.strictObject({ expectedVersion, content: cmsContent });
export const cmsPublishInput = z.strictObject({ expectedVersion });
export const cmsRollbackInput = z.strictObject({ expectedVersion, revisionId: z.uuid() });

export const demoHomepage: CmsContent["homepage"] = {
  teacherName: { en: "Mr. Salem Saeed", ar: "الأستاذ سالم سعيد" },
  headline: { en: "English, explained clearly.", ar: "تعلّم الإنجليزية بوضوح." },
  subtitle: {
    en: "Build confidence for class and exams with English lessons tailored to your secondary school year.",
    ar: "ابنِ ثقتك في الفصل والامتحان بدروس لغة إنجليزية مصمّمة لكل سنة دراسية.",
  },
  bio: {
    en: "Mr. Salem Saeed teaches English to secondary-school students in Egypt. His lessons explain grammar and reading through clear examples you can use in class and in the exam.",
    ar: "الأستاذ سالم سعيد بيدرّس اللغة الإنجليزية لطلاب المرحلة الثانوية في مصر. دروسه بتشرح القواعد والقراءة بأمثلة واضحة تقدر تستخدمها في الفصل وفي الامتحان.",
  },
  teacherRole: { en: "Secondary English teacher", ar: "مدرّس اللغة الإنجليزية للثانوي" },
  eyebrow: { en: "For Egyptian secondary students", ar: "لطلاب المرحلة الثانوية في مصر" },
  courseCta: { en: "Find your course", ar: "اختار كورسك" },
  teacherCta: { en: "Meet your teacher", ar: "اتعرّف على المدرّس" },
  footerText: {
    en: "Demonstration platform. Payment details are fictional.",
    ar: "منصة تجريبية. بيانات الدفع خيالية.",
  },
  metaTitle: { en: "The English Room", ar: "ذا إنجلش روم" },
  metaDescription: {
    en: "English lessons and practice for the three years of Egyptian secondary school.",
    ar: "دروس وتدريبات في اللغة الإنجليزية للسنوات الثلاث من المرحلة الثانوية في مصر.",
  },
};

export const demoDescriptions = [
  { en: "Build a solid foundation in grammar, reading and writing.", ar: "أسّس مستواك في القواعد والقراءة والكتابة." },
  { en: "Strengthen your English and tackle more demanding texts.", ar: "طوّر لغتك الإنجليزية وتدرّب على النصوص الأكثر تقدماً." },
  { en: "Prepare for Thanaweya Amma with focused exam practice.", ar: "استعد للثانوية العامة بتدريبات مركّزة على الامتحان." },
];
