"use client";

import { useEffect, useState, type FormEvent } from "react";
import { ApiError, get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import "./cms-editor.css";

type Translation = Record<Locale, string>;
type Homepage = Record<string, Translation | undefined>;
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
type Content = { homepage: Homepage; courses: CourseCopy[] };
type Revision = {
  id: string;
  version: number;
  createdAt: string;
  kind: "seed" | "draft" | "publish" | "rollback";
  restoredFromId: string | null;
  content: Content;
};
type CmsState = {
  version: number;
  published: Revision;
  draft: Revision | null;
  history: Omit<Revision, "content">[];
};

const homepageFields = [
  ["teacherName", "Teacher name", "اسم المدرّس", false],
  ["headline", "Headline", "العنوان الرئيسي", false],
  ["subtitle", "Subtitle", "العنوان الفرعي", true],
  ["bio", "Biography", "نبذة عن المدرّس", true],
  ["teacherRole", "Teacher role", "تخصص المدرّس", false],
  ["eyebrow", "Audience line", "وصف الجمهور", false],
  ["courseCta", "Course button", "زر الكورسات", false],
  ["teacherCta", "Teacher profile link", "رابط صفحة المدرّس", false],
  ["teachingPhilosophy", "Teaching approach", "أسلوب التدريس", true],
  ["teachingExperience", "Teaching experience", "خبرة التدريس", true],
  ["footerText", "Footer text", "نص التذييل", true],
  ["metaTitle", "Browser and search title", "عنوان المتصفح والبحث", false],
  ["metaDescription", "Search description", "وصف نتائج البحث", true],
] as const;

const courseFields = [
  ["title", "Course title", "اسم الكورس", false],
  ["description", "Course description", "وصف الكورس", true],
  ["introduction", "Introduction", "مقدمة", true],
  ["curriculumSummary", "Syllabus summary", "ملخص المنهج", true],
  ["learningOutcomes", "Learning goals", "أهداف التعلم", true],
] as const;

const endpoint = "/api/v1/admin/cms";
const empty = { en: "", ar: "" };
const languages = ["en", "ar"] as const;

function LanguageFields({ locale, label, value, long, onChange }: {
  locale: Locale;
  label: string;
  value: Translation;
  long: boolean;
  onChange: (value: Translation) => void;
}) {
  return (
    <div className="cms-pair">
      {languages.map((language) => {
        const name = language === "en" ? localized(locale, "English", "الإنجليزية") : localized(locale, "Arabic", "العربية");
        const attributes = {
          lang: language,
          dir: language === "ar" ? "rtl" as const : "ltr" as const,
          maxLength: long ? 3000 : 200,
          value: value[language],
          onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
            onChange({ ...value, [language]: event.target.value }),
        };
        return <label key={language}>{label} ({name}){long ? <textarea rows={3} {...attributes} /> : <input {...attributes} />}</label>;
      })}
    </div>
  );
}

export function CmsEditor({ locale }: { locale: Locale }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [snapshot, setSnapshot] = useState<CmsState | null>(null);
  const [form, setForm] = useState<Content | null>(null);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [yearlyPrices, setYearlyPrices] = useState<Record<string, string>>({});
  const [catalogYearly, setCatalogYearly] = useState<Record<string, number>>({});
  const [confirm, dialog] = useConfirm();
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<Locale | null>(null);

  function load(state: CmsState, fallback = catalogYearly) {
    const editable = state.draft?.content ?? state.published.content;
    setSnapshot(state);
    setForm(editable);
    setPrices(Object.fromEntries(editable.courses.map((course) => [course.id, (course.priceMinor / 100).toFixed(2)])));
    // Older revisions have no yearly price. The live catalog value is the one students are charged.
    setYearlyPrices(Object.fromEntries(editable.courses.flatMap((course) => {
      const minor = course.yearlyPriceMinor ?? fallback[course.id];
      return minor ? [[course.id, (minor / 100).toFixed(2)]] : [];
    })));
    setDirty(false);
  }

  function showError(cause: unknown) {
    const code = cause instanceof ApiError ? cause.code : "";
    switch (code) {
      case "admin_totp_required":
        setError(t("Sign out and sign in again with your authenticator.", "سجّل الخروج ثم ادخل مرة أخرى بكود المصادقة."));
        break;
      case "cms_version_conflict":
        setError(t("Someone saved a newer version. Copy any unsaved text before you reload.", "تم حفظ نسخة أحدث. انسخ النص غير المحفوظ قبل إعادة التحميل."));
        break;
      case "cms_translation_required":
        setError(t("Complete all required fields in English and Arabic before publishing.", "أكمل الحقول المطلوبة بالإنجليزية والعربية قبل النشر."));
        break;
      default:
        setError(t("The website editor could not complete that action. Check the fields and try again.", "تعذّر تنفيذ الإجراء. راجع الحقول وحاول مرة أخرى."));
    }
  }

  useEffect(() => {
    let open = true;
    Promise.all([
      get<CmsState>(endpoint),
      get<{ courses: { id: string; yearlyPriceMinor: number | null }[] }>("/api/v1/courses").catch(() => ({ courses: [] })),
    ])
      .then(([state, catalog]) => {
        if (!open) return;
        const fallback = Object.fromEntries(catalog.courses.flatMap((course) => course.yearlyPriceMinor ? [[course.id, course.yearlyPriceMinor]] : []));
        setCatalogYearly(fallback);
        load(state, fallback);
      })
      .catch(() => { if (open) setError(localized(locale, "Could not load the website editor. Check your teacher session and reload.", "تعذّر تحميل محرر الموقع. راجع جلسة المدرّس وأعد التحميل.")); })
      .finally(() => { if (open) setPending(false); });
    return () => { open = false; };
  }, [locale]);

  async function update(task: () => Promise<CmsState>, success: string) {
    setPending(true);
    setError("");
    setNotice("");
    try {
      load(await task());
      setNotice(success);
    } catch (cause) {
      showError(cause);
    } finally {
      setPending(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form || !snapshot) return;
    const content = {
      ...form,
      courses: form.courses.map(({ yearlyPriceMinor: _previous, ...course }) => {
        const yearly = yearlyPrices[course.id]?.trim();
        return {
          ...course,
          priceMinor: Math.round(Number(prices[course.id]) * 100),
          ...(yearly ? { yearlyPriceMinor: Math.round(Number(yearly) * 100) } : {}),
        };
      }),
    };
    void update(() => get<CmsState>(`${endpoint}/draft`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedVersion: snapshot.version, content }),
    }), t("Draft saved.", "تم حفظ المسودة."));
  }

  function publish() {
    if (!snapshot?.draft || dirty) return;
    void update(() => post<CmsState>(`${endpoint}/publish`, { expectedVersion: snapshot.version }),
      t("Published. Open the public site to review your changes.", "تم النشر. افتح الموقع لمراجعة التغييرات."));
  }

  async function rollback(revisionId: string, version: number) {
    if (!snapshot || dirty) return;
    const ok = await confirm({
      title: t("Restore this version?", "تستعيد النسخة دي؟"),
      body: t(`Version ${version} goes live on the public website now. Your unsaved draft is not replaced.`, `النسخة ${version} هتظهر على الموقع العام فوراً. مسودتك مش هتتغيّر.`),
      confirmLabel: t("Restore and publish", "استعد وانشر"),
      cancelLabel: t("Cancel", "إلغاء"),
    });
    if (!ok) return;
    void update(() => post<CmsState>(`${endpoint}/rollback`, { expectedVersion: snapshot.version, revisionId }),
      t("Published content restored.", "تمت استعادة المحتوى المنشور."));
  }

  return (
    <section className="panel cms-editor" aria-labelledby="cms-title">
      {dialog}
      <div className="split-title">
        <div><h2 id="cms-title">{t("Website editor", "محرر الموقع")}</h2>
          {snapshot && <p>{t("Live version", "النسخة المنشورة")} {snapshot.published.version}
            {snapshot.draft && <> · {t("Draft version", "نسخة المسودة")} {snapshot.draft.version}</>}</p>}
        </div>
        <button type="button" className="button button-small button-outline" disabled={pending} onClick={async () => {
          const ok = !dirty || await confirm({
            title: t("Discard unsaved changes?", "تتجاهل التغييرات غير المحفوظة؟"),
            body: t("Reloading replaces what you typed with the latest saved version.", "إعادة التحميل هتستبدل اللي كتبته بآخر نسخة محفوظة."),
            confirmLabel: t("Discard and reload", "تجاهل وإعادة تحميل"),
            cancelLabel: t("Keep editing", "كمّل تعديل"),
            tone: "danger",
          });
          if (ok) void update(() => get<CmsState>(endpoint), t("Latest version loaded.", "تم تحميل أحدث نسخة."));
        }}>{t("Reload", "إعادة التحميل")}</button>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {form && snapshot && (
        <>
          <form onSubmit={save} className="form">
            <fieldset disabled={pending}>
              <legend>{t("Home page", "الصفحة الرئيسية")}</legend>
              {homepageFields.map(([key, en, ar, long]) => (
                <LanguageFields key={key} locale={locale} label={t(en, ar)} long={long} value={form.homepage[key] ?? empty}
                  onChange={(value) => { setForm({ ...form, homepage: { ...form.homepage, [key]: value } }); setDirty(true); }} />
              ))}
            </fieldset>
            {form.courses.map((course) => (
              <details className="cms-course" key={course.id}>
                <summary>{t(`Course ${course.year}`, `الكورس ${course.year}`)} · {course.title[locale]}</summary>
                <fieldset disabled={pending}>
                  {courseFields.map(([key, en, ar, long]) => (
                    <LanguageFields key={key} locale={locale} label={t(en, ar)} long={long} value={course[key] ?? empty}
                      onChange={(value) => {
                        setForm({ ...form, courses: form.courses.map((entry) => entry.id === course.id ? { ...entry, [key]: value } : entry) });
                        setDirty(true);
                      }} />
                  ))}
                  <div className="cms-pair">
                    <label>{t("Monthly price in EGP (30 days)", "سعر الشهر بالجنيه المصري (٣٠ يوم)")}
                      <input type="number" dir="ltr" min="0.01" max="1000000" step="0.01" required value={prices[course.id]}
                        onChange={(event) => { setPrices({ ...prices, [course.id]: event.target.value }); setDirty(true); }} />
                    </label>
                    <label>{t("Yearly price in EGP (365 days)", "سعر السنة بالجنيه المصري (٣٦٥ يوم)")}
                      <input type="number" dir="ltr" min="0.01" max="1000000" step="0.01" value={yearlyPrices[course.id] ?? ""}
                        onChange={(event) => { setYearlyPrices({ ...yearlyPrices, [course.id]: event.target.value }); setDirty(true); }} />
                    </label>
                  </div>
                </fieldset>
              </details>
            ))}
            <div className="cms-actions">
              <button type="submit" className="button button-primary" disabled={pending || !dirty}>{t("Save draft", "احفظ المسودة")}</button>
              <button type="button" className="button button-outline" disabled={pending || !snapshot.draft || dirty} onClick={publish}>{t("Publish draft", "انشر المسودة")}</button>
              <button type="button" className="button button-outline" onClick={() => setPreview(preview ? null : locale)}>{preview ? t("Close preview", "أغلق المعاينة") : t("Preview content", "معاينة المحتوى")}</button>
            </div>
          </form>
          {preview && (
            <section className="cms-preview" aria-label={t("Content preview", "معاينة المحتوى")}>
              <div className="cms-actions">
                <button type="button" className="button button-small button-outline" aria-pressed={preview === "en"} onClick={() => setPreview("en")}>English</button>
                <button type="button" className="button button-small button-outline" aria-pressed={preview === "ar"} onClick={() => setPreview("ar")}>العربية</button>
              </div>
              <div lang={preview} dir={preview === "ar" ? "rtl" : "ltr"}>
                <h3>{form.homepage.headline?.[preview]}</h3>
                <p>{form.homepage.subtitle?.[preview]}</p>
                <h4>{form.homepage.teacherName?.[preview]}</h4>
                <p>{form.homepage.bio?.[preview]}</p>
                <ul>{form.courses.map((course) => <li key={course.id}>{course.title[preview]} · <bdi>{prices[course.id]} EGP</bdi>{yearlyPrices[course.id] && <> · <bdi>{yearlyPrices[course.id]} EGP</bdi> {t("yearly", "سنوي")}</>}</li>)}</ul>
              </div>
            </section>
          )}
          <details className="cms-history">
            <summary>{t("Published version history", "سجل النسخ المنشورة")}</summary>
            <ul>
              {snapshot.history.filter((item) => item.kind !== "draft").map((item) => (
                <li key={item.id}>
                  <span>{t("Version", "النسخة")} {item.version} · {new Intl.DateTimeFormat(locale === "ar" ? "ar-EG" : "en-GB", {
                    dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Cairo",
                  }).format(new Date(item.createdAt))}</span>
                  {item.id === snapshot.published.id ? <strong>{t("Live", "منشورة")}</strong> :
                    <button type="button" className="button button-small button-outline" disabled={dirty || pending}
                      onClick={() => void rollback(item.id, item.version)}>{t("Restore version", "استعادة النسخة")} {item.version}</button>}
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </section>
  );
}
