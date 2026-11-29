import { ApiError } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import type { Translation } from "./media-model";

export const adminCourseUrl = "/api/v1/admin/course";
export const studentCourseUrl = "/api/v1/course";

export type Unit = { id: string; title: Translation; position: number; published: boolean; lessonIds: string[] };
export type YearOutline = { year: number; courseId: string; units: Unit[] };
export type MaterialKind = "note" | "pdf" | "image";
export type Material = {
  id: string;
  kind: MaterialKind;
  title: Translation;
  body: Translation | null;
  mediaType: string | null;
  sizeBytes: number | null;
  position: number;
  createdAt: string;
};

const MiB = 1024 * 1024;

/** File size for small attachments: kilobytes below 1 MB, so a 40 KB worksheet never reads "0.0 MB". */
export function fileSize(locale: Locale, bytes: number) {
  const number = (value: number, digits: number) => new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en", { maximumFractionDigits: digits }).format(value);
  if (bytes < MiB) return localized(locale, `${number(Math.max(1, bytes / 1024), 0)} KB`, `${number(Math.max(1, bytes / 1024), 0)} كيلوبايت`);
  const mb = bytes / MiB;
  return localized(locale, `${number(mb, mb < 10 ? 1 : 0)} MB`, `${number(mb, mb < 10 ? 1 : 0)} ميجابايت`);
}
export const maxPdfBytes = 25 * MiB;
export const maxImageBytes = 15 * MiB;
const imageTypes = ["image/png", "image/jpeg", "image/webp"];

/** Title in the reader's language, falling back to the other one so a one-language title never shows blank. */
export function pick(value: Translation | null | undefined, locale: Locale) {
  if (!value) return "";
  return value[locale] || value[locale === "ar" ? "en" : "ar"];
}

export function kindLabel(locale: Locale, kind: MaterialKind) {
  const labels: Record<MaterialKind, [string, string]> = { note: ["Notes", "ملاحظات"], pdf: ["PDF", "PDF"], image: ["Image", "صورة"] };
  return localized(locale, ...labels[kind]);
}

export type MaterialCheck =
  | { state: "invalid"; message: string }
  | { state: "ready"; kind: "pdf" | "image"; mediaType: string; message: string };

/** Instant, local check before anything is uploaded. The server checks the real bytes again. */
export function checkMaterialFile(locale: Locale, file: File): MaterialCheck {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const name = file.name.toLowerCase();
  const mediaType = file.type || (name.endsWith(".pdf") ? "application/pdf" : name.endsWith(".png") ? "image/png"
    : /\.jpe?g$/.test(name) ? "image/jpeg" : name.endsWith(".webp") ? "image/webp" : "");
  const isPdf = mediaType === "application/pdf";
  const isImage = imageTypes.includes(mediaType);
  if (!isPdf && !isImage) {
    return { state: "invalid", message: t("This file type isn't supported. Use a PDF, PNG, JPEG or WebP image.", "نوع الملف ده مش مدعوم. استخدم PDF أو صورة PNG أو JPEG أو WebP.") };
  }
  if (!file.size) return { state: "invalid", message: t("This file is empty. Choose another one.", "الملف فاضي. اختار ملف تاني.") };
  const limit = isPdf ? maxPdfBytes : maxImageBytes;
  if (file.size > limit) {
    const mb = new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(limit / MiB);
    return {
      state: "invalid",
      message: t(`This file is ${fileSize(locale, file.size)} — the limit for ${isPdf ? "a PDF" : "an image"} is ${mb} MB.`,
        `حجم الملف ${fileSize(locale, file.size)} — الحد الأقصى ${isPdf ? "لملف PDF" : "للصورة"} ${mb} ميجابايت.`),
    };
  }
  return {
    state: "ready", kind: isPdf ? "pdf" : "image", mediaType,
    message: t(`Ready to upload · ${isPdf ? "PDF" : "image"} · ${fileSize(locale, file.size)}`, `جاهز للرفع · ${isPdf ? "PDF" : "صورة"} · ${fileSize(locale, file.size)}`),
  };
}

export function courseError(locale: Locale, cause: unknown, fallback: string) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  if (cause instanceof DOMException && cause.name === "AbortError") return t("Upload canceled.", "تم إلغاء الرفع.");
  if (!(cause instanceof ApiError)) return fallback;
  const byCode: Record<string, string> = {
    unit_not_empty: t("Move its lessons first. A unit can only be deleted when it has no lessons.", "انقل دروسها الأول. الوحدة مبتتمسحش وفيها دروس."),
    order_stale: t("The outline changed in the meantime. It was refreshed — try again.", "الترتيب اتغيّر في الأثناء. اتحدّث — حاول تاني."),
    unit_year_mismatch: t("A lesson can only move to a unit of its own year.", "الدرس بيتنقل لوحدات نفس السنة بس."),
    unit_not_found: t("This unit no longer exists. The outline was refreshed.", "الوحدة دي مبقتش موجودة. الترتيب اتحدّث."),
    lesson_not_found: t("This lesson no longer exists. The outline was refreshed.", "الدرس ده مبقاش موجود. الترتيب اتحدّث."),
    material_not_found: t("This item no longer exists. The list was refreshed.", "العنصر ده مبقاش موجود. القائمة اتحدّثت."),
    materials_limit: t("A lesson can have up to 60 materials.", "الدرس ممكن يحتوي لحد ٦٠ ملف."),
    invalid_material_type: t("Only PDF, PNG, JPEG and WebP files are allowed.", "مسموح بملفات PDF وصور PNG وJPEG وWebP بس."),
    invalid_material_signature: t("The file's content doesn't match its type. Export it again and retry.", "محتوى الملف مش مطابق لنوعه. صدّره تاني وحاول."),
    invalid_material_file: t("The file could not be read. Make sure it opens on your device, is not password protected, then retry.", "الملف مش بيتقرا. اتأكد إنه بيفتح عندك ومش محمي بكلمة سر وحاول تاني."),
    pdf_too_many_pages: t("This PDF has more than 500 pages. Split it and upload the parts.", "ملف PDF فيه أكتر من ٥٠٠ صفحة. قسّمه وارفع الأجزاء."),
    materials_busy: t("The server is busy preparing other files. Try again in a moment.", "السيرفر مشغول بملفات تانية. حاول بعد شوية."),
    learning_access_required: t("Your access to this course has ended or is not active.", "اشتراكك في الكورس ده منتهي أو غير مفعّل."),
  };
  if (byCode[cause.code]) return byCode[cause.code];
  if (cause.status === 413) return t("The server says this file is too large.", "السيرفر رفض الملف لأنه كبير.");
  if (cause.status === 401 || cause.status === 403) return t("Your session needs attention. Sign out and sign in again.", "جلسة الدخول تحتاج تحديث. سجّل الخروج وادخل مرة تانية.");
  return fallback;
}

export function uploadMaterial(
  lessonId: string, file: File, mediaType: string, titles: Translation,
  onProgress: (percentage: number) => void, signal: AbortSignal,
) {
  return new Promise<{ material: Material }>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Upload canceled", "AbortError"));
      return;
    }
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal.addEventListener("abort", abort, { once: true });
    xhr.addEventListener("loadend", () => signal.removeEventListener("abort", abort), { once: true });
    xhr.upload.addEventListener("progress", ({ lengthComputable, loaded, total }) => {
      if (lengthComputable) onProgress(Math.min(100, Math.floor(100 * loaded / total)));
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.material) resolve(xhr.response);
      else reject(new ApiError(xhr.status, xhr.response?.error?.code ?? ""));
    }, { once: true });
    xhr.addEventListener("error", () => reject(new Error("Upload connection interrupted")), { once: true });
    xhr.addEventListener("abort", () => reject(new DOMException("Upload canceled", "AbortError")), { once: true });
    const query = new URLSearchParams({ titleEn: titles.en, titleAr: titles.ar });
    xhr.open("PUT", `${adminCourseUrl}/lessons/${encodeURIComponent(lessonId)}/materials/file?${query}`);
    xhr.responseType = "json";
    xhr.setRequestHeader("Content-Type", mediaType);
    xhr.send(file);
  });
}
