export type Locale = "en" | "ar";

export function localized<T>(locale: Locale, english: T, arabic: T) {
  return locale === "ar" ? arabic : english;
}

export const courses = [
  {
    year: 1,
    title: ["First Secondary", "الصف الأول الثانوي"],
    description: ["Build a solid foundation in grammar, reading and writing.", "أسّس مستواك في القواعد والقراءة والكتابة."],
    topics: [["Sentence structure", "Reading skills", "Paragraph writing"], ["تركيب الجملة", "مهارات القراءة", "كتابة الفقرات"]],
  },
  {
    year: 2,
    title: ["Second Secondary", "الصف الثاني الثانوي"],
    description: ["Strengthen your English and tackle more demanding texts.", "طوّر لغتك الإنجليزية وتدرّب على النصوص الأكثر تقدماً."],
    topics: [["Grammar in context", "Comprehension", "Structured writing"], ["القواعد في السياق", "فهم النصوص", "الكتابة المنظّمة"]],
  },
  {
    year: 3,
    title: ["Third Secondary", "الصف الثالث الثانوي"],
    description: ["Prepare for Thanaweya Amma with focused exam practice.", "استعد للثانوية العامة بتدريبات مركّزة على الامتحان."],
    topics: [["Exam technique", "Timed practice", "Targeted revision"], ["استراتيجيات الامتحان", "تدريب تحت الوقت", "مراجعة مركّزة"]],
  },
];

export function pick<T>(locale: Locale, values: readonly T[]) {
  return values[locale === "ar" ? 1 : 0];
}
