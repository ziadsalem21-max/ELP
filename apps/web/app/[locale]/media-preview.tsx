"use client";

import { Play, X } from "lucide-react";
import { useEffect, useState } from "react";
import { post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { mediaError, teacherLessonsUrl, type TeacherLesson } from "./media-model";
import { SecureVideo } from "./player";

type PreviewLease = { url: string; leaseId: string; expiresAt: string };

/** Teacher-only inline preview. Plays through the protected admin gateway with a short-lived lease. */
export function LessonPreview({ locale, lesson, onClose }: { locale: Locale; lesson: TeacherLesson; onClose: () => void }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [url, setUrl] = useState("");
  const [message, setMessage] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let stale = false;
    setUrl("");
    setMessage("");
    post<PreviewLease>(`${teacherLessonsUrl}/${encodeURIComponent(lesson.id)}/preview`, {})
      .then((lease) => { if (!stale) setUrl(lease.url); })
      .catch((cause) => {
        if (!stale) setMessage(mediaError(locale, cause, t("The preview could not be opened. Try again.", "تعذّر فتح المعاينة. حاول تاني.")));
      });
    return () => { stale = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lesson.id, locale, attempt]);

  return (
    <div className="media-preview" role="group" aria-label={t("Lesson preview", "معاينة الدرس")}>
      {url && (
        <SecureVideo
          locale={locale}
          src={url}
          title={lesson.title[locale]}
          watermark={{ id: "Teacher preview", label: t("Teacher preview", "معاينة المدرّس") }}
          error={message}
          onFail={setMessage}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      )}
      {!url && !message && <p role="status">{t("Opening preview…", "جاري فتح المعاينة…")}</p>}
      {message && !url && <p className="error" role="alert">{message}</p>}
      <div className="media-actions">
        {message && !url && <button type="button" className="button button-small button-outline" onClick={() => setAttempt((n) => n + 1)}><Play size={15} aria-hidden />{t("Try again", "حاول تاني")}</button>}
        <button type="button" className="button button-small button-outline" onClick={onClose}><X size={15} aria-hidden />{t("Close preview", "اقفل المعاينة")}</button>
      </div>
    </div>
  );
}
