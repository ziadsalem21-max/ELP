"use client";

import { Download, Eye, FileText, Image as ImageIcon, Loader2, NotebookText, Paperclip } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { get } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { courseError, fileSize, kindLabel, pick, studentCourseUrl, type Material } from "./course-model";
import { NoteText } from "./material-text";
import { MaterialViewer } from "./material-viewer";
import "./lesson-materials.css";

const count = (locale: Locale, value: number) => new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(value);

/** The "Materials (3)" button. Shown before the video is opened and stays beside the player while watching. */
export function MaterialsToggle({ locale, total, open, onToggle, panelId }: {
  locale: Locale; total: number; open: boolean; onToggle: () => void; panelId: string;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  return (
    <button type="button" className="button button-outline mat-toggle" aria-expanded={open} aria-controls={panelId} onClick={onToggle}>
      <Paperclip size={17} aria-hidden />{t("Materials", "الملفات والملاحظات")}
      <span className="mat-badge" aria-label={t(`${total} items`, `${count(locale, total)} عنصر`)}>{count(locale, total)}</span>
    </button>
  );
}

function iconFor(kind: Material["kind"]) {
  return kind === "note" ? NotebookText : kind === "pdf" ? FileText : ImageIcon;
}

/** A lesson's notes, PDFs and images for a student with active access. Files are stamped with the student's ID on the server. */
export function MaterialsPanel({ locale, lessonId, publicId, id }: {
  locale: Locale; lessonId: string; publicId: string | null; /** Ignored: the stamp carries the ID and the time only. */ email?: string; id: string;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const heading = useId();
  const root = useRef<HTMLElement>(null);
  const [materials, setMaterials] = useState<Material[] | null>(null);
  const [message, setMessage] = useState("");
  const [viewing, setViewing] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setMaterials(null);
    setMessage("");
    setViewing("");
    get<{ materials: Material[] }>(`${studentCourseUrl}/lessons/${encodeURIComponent(lessonId)}/materials`, { signal: controller.signal })
      .then((result) => setMaterials(result.materials))
      .catch((cause) => {
        if (!controller.signal.aborted) setMessage(courseError(locale, cause, t("The materials could not load. Refresh and try again.", "تعذّر تحميل الملفات. حدّث الصفحة وحاول تاني.")));
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lessonId, locale]);

  useEffect(() => { root.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, []);

  const base = `${studentCourseUrl}/lessons/${encodeURIComponent(lessonId)}/materials`;
  const open = materials?.find((item) => item.id === viewing && item.kind !== "note");
  return (
    <section ref={root} id={id} className="mat-panel" aria-labelledby={heading}>
      <h3 id={heading}>{t("Lesson materials", "ملفات الدرس")}</h3>
      {!materials && !message && <p role="status" className="mat-loading"><Loader2 size={16} className="mat-spin" aria-hidden /> {t("Loading materials…", "جاري تحميل الملفات…")}</p>}
      {message && <p role="alert" className="error">{message}</p>}
      {materials && materials.length === 0 && <p className="st-empty">{t("No materials for this lesson yet.", "مفيش ملفات للدرس ده لسه.")}</p>}
      {materials && materials.length > 0 && (
        <ol className="mat-list">
          {materials.map((item) => {
            const Icon = iconFor(item.kind);
            const body = item.body ? (item.body[locale] ? locale : locale === "ar" ? "en" : "ar") : locale;
            return (
              <li key={item.id} className="mat-item">
                <div className="mat-item-head">
                  <span className="mat-icon" aria-hidden><Icon size={20} /></span>
                  <span className="mat-item-main">
                    <strong><bdi>{pick(item.title, locale)}</bdi></strong>
                    <small>{kindLabel(locale, item.kind)}{item.sizeBytes ? <> · <bdi>{fileSize(locale, item.sizeBytes)}</bdi></> : null}</small>
                  </span>
                  {item.kind !== "note" && (
                    <span className="mat-item-actions">
                      <button type="button" className="button button-small button-primary" aria-pressed={viewing === item.id}
                        onClick={() => setViewing(viewing === item.id ? "" : item.id)}>
                        <Eye size={15} aria-hidden />{t("View", "عرض")}
                      </button>
                      <a className="button button-small button-outline" href={`${base}/${item.id}/file?download=1`} download>
                        <Download size={15} aria-hidden />{t("Download", "تحميل")}
                      </a>
                    </span>
                  )}
                </div>
                {item.kind === "note" && item.body && <NoteText text={item.body[body]} lang={body} />}
                {open?.id === item.id && (item.kind === "pdf" || item.kind === "image") && (
                  <MaterialViewer
                    locale={locale}
                    kind={item.kind}
                    title={pick(item.title, locale)}
                    viewSrc={`${base}/${item.id}/file${item.kind === "image" ? "?viewer=1" : ""}`}
                    downloadSrc={`${base}/${item.id}/file?download=1`}
                    watermark={{ id: publicId ?? "student" }}
                    onClose={() => setViewing("")}
                  />
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
