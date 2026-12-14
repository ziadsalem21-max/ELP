"use client";

import { Archive, BookOpen, CheckCircle2, CloudUpload, Eye, Film, Library, Loader2, Pause, Play, Plus, RefreshCw, RotateCw, Settings2, Trash2, Upload, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { ApiError, get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import { LessonPreview } from "./media-preview";
import {
  cancelVideoUpload, checkVideoFile, duration, fileSize, lessonStage, mediaError, reviewAsset, savedUploadPercent, startUpload,
  teacherLessonsUrl, uploadErrorMessage, uploadStatusLine, yearLabel,
  type AssetState, type FileCheck, type LessonDetails, type LessonStage, type TeacherLesson, type UploadController, type UploadSnapshot,
} from "./media-model";
import { ListTree } from "lucide-react";
import { CourseOutline, UnitSelect } from "./course-outline";
import "./media-studio.css";

const years = [1, 2, 3];
type Note = { tone: "ok" | "error"; text: string };

function stageName(locale: Locale, stage: LessonStage) {
  const names: Record<LessonStage, [string, string]> = {
    draft: ["Draft", "مسودة"],
    processing: ["Processing", "جاري المعالجة"],
    ready: ["Ready", "جاهز"],
    published: ["Published", "منشور"],
    archived: ["Archived", "في الأرشيف"],
    failed: ["Failed", "فشل"],
  };
  return localized(locale, ...names[stage]);
}

function assetState(locale: Locale, status: AssetState) {
  const names = {
    uploading: ["Receiving video", "جاري استقبال الفيديو"],
    queued: ["Waiting to process", "في انتظار المعالجة"],
    processing: ["Processing video", "جاري معالجة الفيديو"],
    ready: ["Video ready", "الفيديو جاهز"],
    failed: ["Video processing failed", "تعذّرت معالجة الفيديو"],
  };
  const label = names[status];
  return localized(locale, label[0], label[1]);
}

function failureHint(locale: Locale, code: string | null) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  if (code === "upload_interrupted") return t("The upload stopped. Select the file and upload it again.", "الرفع اتوقف. اختار الملف وارفعه تاني.");
  if (code === "upload_too_large") return t("The file was larger than the 2 GB limit.", "الملف أكبر من حد ٢ جيجابايت.");
  if (code === "worker_media_limit") return t("This video exceeds the supported duration or dimensions.", "مدة الفيديو أو أبعاده أكبر من الحد المسموح.");
  if (code === "worker_invalid_media" || code === "upload_invalid_container") return t("Check that the file plays on your device and export it in a supported format.", "اتأكد إن الفيديو شغّال عندك وصدّره بصيغة مدعومة.");
  if (code === "worker_timeout") return t("Processing took too long. Try processing again or choose a smaller file.", "المعالجة أخدت وقت طويل. جرّب تاني أو اختار ملف أصغر.");
  return t("Try processing again if available, or upload another video.", "أعد المعالجة لو الخيار متاح، أو ارفع فيديو تاني.");
}

function fields(form: HTMLFormElement): LessonDetails {
  const data = new FormData(form);
  const text = (key: string) => String(data.get(key) ?? "").trim();
  return {
    title: { en: text("titleEn"), ar: text("titleAr") },
    description: { en: text("descriptionEn"), ar: text("descriptionAr") },
    position: 1, // ignored by the API: lesson order is set in the Course outline
  };
}

function LessonFields({ locale, lesson, position = 1 }: { locale: Locale; lesson?: TeacherLesson; position?: number }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  return (
    <div className="media-fields">
      <label>{t("Title in English", "العنوان بالإنجليزي")}<input name="titleEn" lang="en" dir="ltr" defaultValue={lesson?.title.en} required maxLength={160} /></label>
      <label>{t("Title in Arabic", "العنوان بالعربي")}<input name="titleAr" lang="ar" dir="rtl" defaultValue={lesson?.title.ar} required maxLength={160} /></label>
      <label>{t("Description in English", "الوصف بالإنجليزي")}<textarea name="descriptionEn" lang="en" dir="ltr" defaultValue={lesson?.description.en} maxLength={1200} rows={2} /></label>
      <label>{t("Description in Arabic", "الوصف بالعربي")}<textarea name="descriptionAr" lang="ar" dir="rtl" defaultValue={lesson?.description.ar} maxLength={1200} rows={2} /></label>
    </div>
  );
}

/** File picker, instant local validation, upload progress and processing status for one lesson. */
function UploadPanel({ locale, lesson, locked, autoPublish, onAutoPublish, onLesson, onRefresh, onRetry, onTransfer, onCanceled, confirm }: {
  locale: Locale;
  confirm: ReturnType<typeof useConfirm>[0];
  /** Called once the pending video was removed; receives the lesson as the server now holds it, when known. */
  onCanceled: (lesson: TeacherLesson | null) => void;
  lesson: TeacherLesson;
  locked: boolean;
  /** Only offered for already-published lessons, where a new upload waits as a replacement. */
  autoPublish: boolean;
  onAutoPublish: (value: boolean) => void;
  onLesson: (lesson: TeacherLesson) => void;
  onRefresh: () => void;
  onRetry: () => void;
  onTransfer: (active: boolean) => void;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const feedbackId = useId();
  const hintId = useId();
  const input = useRef<HTMLInputElement>(null);
  const checking = useRef(0);
  const controller = useRef<UploadController | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [check, setCheck] = useState<FileCheck | null>(null);
  const [transfer, setTransfer] = useState<UploadSnapshot | null>(null);
  const [failure, setFailure] = useState("");
  const [canceling, setCanceling] = useState(false);
  const asset = lesson.pendingAsset;
  const uploading = transfer !== null;
  // After a reload an "uploading" asset has no transfer in this page: the teacher can pick the file again to continue it.
  const unfinished = Boolean(asset?.status === "uploading" && !uploading);
  const running = Boolean(asset && ["queued", "processing"].includes(asset.status)) || Boolean(asset?.status === "uploading" && uploading);
  const archived = lesson.status === "archived";
  const canSend = check?.state === "ready" && !uploading && !running && !locked;

  // Leaving the page keeps the stored parts so the same file can continue later.
  useEffect(() => () => controller.current?.stop(), []);

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const next = event.target.files?.[0] ?? null;
    const id = ++checking.current;
    setFile(next);
    setFailure("");
    if (!next) {
      setCheck(null);
      return;
    }
    setCheck({ state: "checking" });
    const result = await checkVideoFile(locale, next);
    const saved = result.state === "ready" ? savedUploadPercent(lesson.id, next) : null;
    if (saved !== null && result.state === "ready") {
      const percent = new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(saved);
      result.message += t(` · about ${percent}% was uploaded before — it will continue from there`, ` · حوالي ${percent}% اترفع قبل كده — هيكمّل من نفس المكان`);
    }
    if (checking.current === id) setCheck(result);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || !canSend) return;
    setFailure("");
    setTransfer({ phase: "uploading", loaded: 0, total: file.size, percent: 0, etaSeconds: null, stalled: false, resumed: false });
    onTransfer(true);
    try {
      const handle = startUpload(lesson.id, file, setTransfer);
      controller.current = handle;
      const response = await handle.done;
      onLesson(response.lesson);
      checking.current += 1;
      setFile(null);
      setCheck(null);
      if (input.current) input.current.value = "";
    } catch (cause) {
      // A deliberate cancel is reported by cancelUpload(), not as a failure.
      if (!(cause instanceof DOMException && cause.name === "AbortError")) {
        setFailure(uploadErrorMessage(locale, cause));
        onRefresh();
      }
    } finally {
      controller.current = null;
      setTransfer(null);
      onTransfer(false);
    }
  }

  const label = lesson.currentAssetId ? t("Replacement video", "الفيديو البديل") : t("Video file", "ملف الفيديو");
  const pct = transfer?.percent ?? 0;

  /** Decision 7: one obvious way to stop a video at any stage (sending, paused, waiting, processing, or left unfinished). */
  async function cancelUpload() {
    if (!await confirm({
      title: t("Cancel this upload?", "تلغي رفع الفيديو ده؟"),
      body: lesson.currentAssetId
        ? t("The new video will be stopped and removed from the server. Students keep seeing the current published video.",
            "الفيديو الجديد هيتوقف وهيتمسح من السيرفر. الطلاب هيفضلوا يشوفوا الفيديو المنشور حاليًا.")
        : t("The video will be stopped and removed from the server. The lesson stays, without a video.",
            "الفيديو هيتوقف وهيتمسح من السيرفر. الدرس هيفضل موجود من غير فيديو."),
      details: [{ label: t("Lesson", "الدرس"), value: <bdi>{lesson.title[locale]}</bdi> }],
      confirmLabel: t("Yes, cancel and remove", "أيوه، ألغِ وامسح"),
      cancelLabel: t("Keep going", "كمّل"),
      tone: "danger",
    })) return;
    setCanceling(true);
    setFailure("");
    controller.current?.cancel(); // stop sending bytes at once
    let saved: TeacherLesson | null = null;
    try {
      saved = (await cancelVideoUpload(lesson.id)).lesson;
    } catch (cause) {
      // 409: the upload had already been removed (the browser's own abort got there first). Anything else is a real failure.
      if (!(cause instanceof ApiError && cause.code === "lesson_no_pending_upload")) {
        setFailure(mediaError(locale, cause, t("Could not cancel the upload. Try again.", "تعذّر إلغاء الرفع. حاول تاني.")));
        setCanceling(false);
        onRefresh();
        return;
      }
    }
    setFile(null);
    setCheck(null);
    checking.current += 1;
    if (input.current) input.current.value = "";
    setCanceling(false);
    onCanceled(saved);
  }
  const cancelButton = (
    <button type="button" className="button button-small media-cancel" disabled={canceling} onClick={() => void cancelUpload()}>
      {canceling ? <Loader2 size={15} className="media-spin" aria-hidden /> : <X size={15} aria-hidden />}{t("Cancel upload", "ألغِ الرفع")}
    </button>
  );

  return (
    <div className="media-panel">
      {!archived && (
        <form className="media-upload" onSubmit={(event) => void submit(event)}>
          <label>{label}
            <input ref={input} type="file" name="file" accept="video/mp4,video/quicktime,video/webm,video/x-matroska,.mp4,.mov,.webm,.mkv"
              disabled={locked || running || uploading} onChange={(event) => void choose(event)} aria-describedby={`${hintId} ${feedbackId}`} />
          </label>
          <button type="submit" className="button button-outline" disabled={!canSend}>
            {uploading ? <Loader2 size={17} className="media-spin" aria-hidden /> : <Upload size={17} aria-hidden />}
            {uploading ? <>{t("Uploading…", "جاري الرفع…")} <bdi>{pct}%</bdi></> : unfinished ? t("Continue upload", "كمّل الرفع") : t("Upload video", "ارفع الفيديو")}
          </button>
          <p className="media-hint" id={hintId}>{t("MP4, MOV, WebM or MKV · up to 2 GB · up to 3 hours", "MP4 أو MOV أو WebM أو MKV · لحد ٢ جيجابايت · لحد ٣ ساعات")}</p>
          {lesson.status === "published" && (
            <label className="check-label media-autopublish">
              <input type="checkbox" checked={autoPublish} disabled={uploading || running} onChange={(event) => onAutoPublish(event.target.checked)} />
              {t("Show it to students as soon as it's ready", "اعرضه للطلاب أول ما يجهز")}
            </label>
          )}
        </form>
      )}
      <div className="media-feedback" id={feedbackId} aria-live="polite">
        {transfer ? (
          <div className="media-transfer">
            <label><span>{uploadStatusLine(locale, transfer)}</span><progress max={100} value={pct} aria-label={t("Upload progress", "حالة الرفع")} /></label>
            {transfer.phase !== "finishing" && (transfer.phase === "paused"
              ? <button type="button" className="button button-small button-outline" onClick={() => controller.current?.resume()}><Play size={15} aria-hidden />{t("Resume", "كمّل")}</button>
              : <button type="button" className="button button-small button-outline" onClick={() => controller.current?.pause()}><Pause size={15} aria-hidden />{t("Pause", "إيقاف مؤقت")}</button>)}
            {cancelButton}
          </div>
        ) : failure ? (
          <p className="media-check media-check-error">{failure}</p>
        ) : check ? (
          <p className={`media-check media-check-${check.state === "ready" ? "ok" : check.state === "invalid" ? "error" : "pending"}`}>
            {check.state === "checking" ? t("Checking the file…", "جاري فحص الملف…") : check.message}
          </p>
        ) : asset ? (
          <div className={`media-check media-check-${asset.status === "failed" ? "error" : asset.status === "ready" ? "ok" : "pending"}`}>
            {asset.status === "uploading" ? (
              <>
                <strong>{t("An earlier upload of this lesson is unfinished.", "فيه رفع سابق للدرس ده لسه ما خلصش.")}</strong>
                <span>{t("Choose the same file to continue where it stopped.", "اختار نفس الملف عشان يكمّل من نفس المكان.")}</span>
                {cancelButton}
              </>
            ) : asset.status === "queued" ? (
              <><strong><Loader2 size={15} className="media-spin" aria-hidden /> {t("Uploaded ✓ — waiting to process…", "تم الرفع ✓ — في انتظار المعالجة…")}</strong>{cancelButton}</>
            ) : asset.status === "processing" ? (
              <>
                <label>
                  <strong><Loader2 size={15} className="media-spin" aria-hidden /> {asset.progress === null ? t("Processing…", "جاري المعالجة…") : <>{t("Processing", "جاري المعالجة")} <bdi>{asset.progress}%</bdi></>}</strong>
                  {asset.progress !== null && <progress max={100} value={asset.progress} aria-label={t("Processing progress", "تقدّم المعالجة")} />}
                </label>
                {cancelButton}
              </>
            ) : asset.status === "ready" ? (
              <strong><CheckCircle2 size={15} aria-hidden /> {assetState(locale, "ready")}{asset.durationMs !== null && <> · <bdi>{duration(asset.durationMs / 1000)}</bdi></>}</strong>
            ) : (
              <strong>{assetState(locale, asset.status)}</strong>
            )}
            {asset.status === "failed" && (
              <>
                <span>{failureHint(locale, asset.errorCode)}</span>
                {asset.retryable && !archived && <button type="button" className="button button-small button-outline" disabled={locked} onClick={onRetry}><RotateCw size={15} aria-hidden />{t("Retry processing", "أعد المعالجة")}</button>}
              </>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function stamp(locale: Locale, value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(locale === "ar" ? "ar-EG" : "en", { dateStyle: "medium", timeStyle: "short" }).format(date);
}

export function MediaStudio({ locale, visible }: { locale: Locale; visible: boolean }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [confirm, confirmDialog] = useConfirm();
  const [lessons, setLessons] = useState<TeacherLesson[]>([]);
  const [view, setView] = useState<"manage" | "library" | "outline">("manage");
  const [newUnitId, setNewUnitId] = useState("");
  const [filterYear, setFilterYear] = useState(0);
  const [libraryYear, setLibraryYear] = useState(1);
  const [newYear, setNewYear] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [editingId, setEditingId] = useState("");
  const [previewId, setPreviewId] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [notes, setNotes] = useState<Record<string, Note>>({});
  const [transfers, setTransfers] = useState(0);
  // Per lesson: whether a replacement should go live by itself (default on), and which uploads are waiting to do so.
  const [autoChoice, setAutoChoice] = useState<Record<string, boolean>>({});
  const [autoPending, setAutoPending] = useState<string[]>([]);
  // Lessons left with no video after a cancel: offer to delete them too.
  const [offerDelete, setOfferDelete] = useState<string[]>([]);
  const requestVersion = useRef(0);
  const activeJob = lessons.some(({ pendingAsset }) => pendingAsset && ["uploading", "queued", "processing"].includes(pendingAsset.status));

  function note(id: string, tone: Note["tone"] | null, text = "") {
    setNotes((current) => {
      const { [id]: _removed, ...rest } = current;
      return tone ? { ...rest, [id]: { tone, text } } : rest;
    });
  }

  function replaceLesson(lesson: TeacherLesson) {
    requestVersion.current += 1;
    setLessons((items) => {
      const index = items.findIndex((item) => item.id === lesson.id);
      if (index < 0) return [...items, lesson];
      return items.map((item) => item.id === lesson.id ? lesson : item);
    });
  }

  async function refresh(signal?: AbortSignal, quiet = false): Promise<TeacherLesson[] | null> {
    const version = ++requestVersion.current;
    try {
      const response = await get<{ lessons: TeacherLesson[] }>(teacherLessonsUrl, { signal });
      if (requestVersion.current !== version || signal?.aborted) return null;
      setLessons(response.lessons);
      if (!quiet) setError("");
      return response.lessons;
    } catch (cause) {
      if (requestVersion.current === version && !signal?.aborted && !quiet) {
        setError(mediaError(locale, cause, t("Could not load the video studio.", "تعذّر تحميل استوديو الفيديو.")));
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
    return null;
  }

  async function afterCancel(lessonId: string, known: TeacherLesson | null) {
    if (known) replaceLesson(known);
    const current = known ?? (await refresh(undefined, true))?.find((item) => item.id === lessonId) ?? null;
    setAutoPending((ids) => ids.filter((id) => id !== lessonId));
    note(lessonId, "ok", t("Upload canceled and removed.", "اتلغى الرفع واتمسح الفيديو."));
    if (current && !current.currentAssetId && !current.pendingAsset) setOfferDelete((ids) => ids.includes(lessonId) ? ids : [...ids, lessonId]);
  }

  useEffect(() => {
    const cancel = new AbortController();
    if (visible) void refresh(cancel.signal);
    return () => cancel.abort();
  }, [locale, visible]);

  useEffect(() => {
    if (!visible || !activeJob || busy) return;
    const cancel = new AbortController();
    const interval = window.setInterval(() => void refresh(cancel.signal, true), 2500);
    return () => {
      clearInterval(interval);
      cancel.abort();
    };
  }, [activeJob, busy, locale, visible]);

  async function change(key: string, perform: () => Promise<{ lesson: TeacherLesson }>, message: string, noteId: string | null = key) {
    setBusy(key);
    setError("");
    setStatus("");
    if (noteId) note(noteId, null);
    try {
      const response = await perform();
      replaceLesson(response.lesson);
      if (noteId) note(noteId, "ok", message);
      else setStatus(message);
      return response.lesson;
    } catch (cause) {
      const text = authoredError(locale, cause);
      if (noteId) note(noteId, "error", text);
      else setError(text);
      return null;
    } finally {
      setBusy("");
    }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = { ...fields(form), year: newYear, ...(newUnitId ? { unitId: newUnitId } : {}) };
    const lesson = await change("new", () => post(teacherLessonsUrl, values), t("Lesson created. Upload its video when ready.", "تم إنشاء الدرس. ارفع الفيديو لما يكون جاهز."), null);
    if (!lesson) return;
    form.reset();
    setFilterYear(lesson.year);
  }

  async function update(event: FormEvent<HTMLFormElement>, lessonId: string) {
    event.preventDefault();
    const values = fields(event.currentTarget);
    const lesson = await change(lessonId, () => get(`${teacherLessonsUrl}/${lessonId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(values),
    }), t("Lesson details saved.", "تم حفظ تفاصيل الدرس."));
    if (lesson) setEditingId("");
  }

  async function act(lessonId: string, action: "retry" | "publish" | "archive") {
    const descriptions = {
      retry: t("Video queued for another attempt.", "الفيديو في انتظار محاولة جديدة."),
      publish: t("Lesson published for students.", "الدرس منشور للطلاب."),
      archive: t("Lesson archived.", "تم نقل الدرس للأرشيف."),
    };
    if (action === "archive" && !await confirm({
      title: t("Archive this lesson?", "تنقل الدرس للأرشيف؟"),
      body: t("Students will lose access to it. You can publish it again later.", "الطلاب مش هيقدروا يفتحوه. تقدر تنشره تاني بعدين."),
      confirmLabel: t("Archive lesson", "أرشف الدرس"),
      cancelLabel: t("Cancel", "إلغاء"),
    })) return;
    await change(lessonId, () => post(`${teacherLessonsUrl}/${lessonId}/${action}`, {}), descriptions[action]);
  }

  // Publish a replacement the moment processing finishes, when the teacher left "show it as soon as it's ready" ticked.
  useEffect(() => {
    if (!autoPending.length || busy) return;
    const lesson = lessons.find((item) => autoPending.includes(item.id) && item.pendingAsset && ["ready", "failed"].includes(item.pendingAsset.status));
    if (!lesson) return;
    setAutoPending((ids) => ids.filter((id) => id !== lesson.id));
    if (lesson.pendingAsset?.status === "ready") {
      void change(lesson.id, () => post(`${teacherLessonsUrl}/${lesson.id}/publish`, {}), t("The new video is ready and students now see it.", "الفيديو الجديد جاهز والطلاب بيشوفوه دلوقتي."));
    }
  }, [lessons, autoPending, busy]);

  async function remove(lesson: TeacherLesson) {
    if (!await confirm({
      title: t("Delete this lesson?", "تمسح الدرس ده؟"),
      body: t(
        "Students lose access immediately, and the lesson, its video files and the students' watch progress are removed. This can't be undone.",
        "الطلاب هيفقدوا الوصول فورًا، وهيتمسح الدرس وملفات الفيديو بتاعته وتقدّم الطلاب في المشاهدة. مفيش رجوع بعد كده.",
      ),
      details: [
        { label: t("Lesson", "الدرس"), value: <bdi>{lesson.title[locale]}</bdi> },
        { label: t("Year", "السنة"), value: yearLabel(locale, lesson.year) },
      ],
      confirmLabel: t("Delete lesson", "امسح الدرس"),
      cancelLabel: t("Keep lesson", "سيب الدرس"),
      tone: "danger",
    })) return;
    setBusy(lesson.id);
    setError("");
    setStatus("");
    note(lesson.id, null);
    try {
      const result = await get<{ storage: "removed" | "pending_cleanup" }>(`${teacherLessonsUrl}/${encodeURIComponent(lesson.id)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      requestVersion.current += 1;
      setLessons((items) => items.filter((item) => item.id !== lesson.id));
      if (previewId === lesson.id) setPreviewId("");
      if (editingId === lesson.id) setEditingId("");
      setStatus(result.storage === "removed"
        ? t(`Deleted “${lesson.title.en}”.`, `تم مسح «${lesson.title.ar}».`)
        : t(`Deleted “${lesson.title.en}”. Its video files will be cleaned up shortly.`, `تم مسح «${lesson.title.ar}». ملفات الفيديو هتتمسح كمان شوية.`));
    } catch (cause) {
      note(lesson.id, "error", mediaError(locale, cause, t("Could not delete the lesson. Try again.", "تعذّر مسح الدرس. حاول تاني.")));
    } finally {
      setBusy("");
    }
  }

  const transferring = transfers > 0;
  const shown = lessons.filter((lesson) => !filterYear || lesson.year === filterYear).toSorted((a, b) => a.year - b.year || a.position - b.position);
  const nextPosition = lessons.filter((lesson) => lesson.year === newYear).reduce((highest, lesson) => Math.max(highest, lesson.position), 0) + 1;
  const libraryLessons = lessons.filter((lesson) => lesson.year === libraryYear).toSorted((a, b) => a.position - b.position);

  function lessonNote(id: string) {
    const current = notes[id];
    return <div aria-live="polite">{current && <p className={current.tone === "error" ? "error" : "notice"}>{current.text}</p>}</div>;
  }

  return (
    <section className="panel media-studio">
      <div className="media-toolbar">
        <div><span className="form-icon"><Film size={23} aria-hidden /></span><h2>{t("Video studio", "استوديو الفيديو")}</h2><p>{t("Create, upload and publish video lessons for each year.", "أنشئ دروس الفيديو وارفعها وانشرها لكل سنة دراسية.")}</p></div>
        <button className="button button-small button-outline" type="button" onClick={() => void refresh()} disabled={Boolean(busy)}><RefreshCw size={16} aria-hidden />{t("Refresh videos", "حدّث الفيديوهات")}</button>
      </div>
      <div className="media-tabs" role="group" aria-label={t("Video studio views", "عروض استوديو الفيديو")}>
        <button type="button" className="media-tab" aria-pressed={view === "manage"} disabled={transferring} onClick={() => setView("manage")}><Settings2 size={16} aria-hidden />{t("Manage lessons", "إدارة الدروس")}</button>
        <button type="button" className="media-tab" aria-pressed={view === "library"} disabled={transferring} onClick={() => setView("library")}><Library size={16} aria-hidden />{t("Library", "المكتبة")}</button>
        <button type="button" className="media-tab" aria-pressed={view === "outline"} disabled={transferring} onClick={() => setView("outline")}><ListTree size={16} aria-hidden />{t("Course outline", "ترتيب الكورس")}</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {status && <p className="notice" role="status">{status}</p>}
      {view === "outline" ? (
        <CourseOutline locale={locale} lessons={lessons} visible={visible} onLessonsChanged={() => void refresh(undefined, true)} />
      ) : view === "manage" ? (
        <>
          <details className="media-create">
            <summary><Plus size={18} aria-hidden />{t("New video lesson", "درس فيديو جديد")}</summary>
            <form className="form" key={newYear} onSubmit={create}>
              <label>{t("Academic year", "السنة الدراسية")}<select value={newYear} onChange={(event) => { setNewYear(Number(event.target.value)); setNewUnitId(""); }}>{years.map((year) => <option key={year} value={year}>{yearLabel(locale, year)}</option>)}</select></label>
              <UnitSelect locale={locale} year={newYear} value={newUnitId} onChange={setNewUnitId} />
              <LessonFields locale={locale} position={nextPosition} />
              <button type="submit" className="button button-primary" disabled={Boolean(busy)}>{t("Create lesson", "أنشئ الدرس")}</button>
            </form>
          </details>
          <label className="media-filter">{t("Filter by year", "اختار السنة الدراسية")}<select value={filterYear} onChange={(event) => setFilterYear(Number(event.target.value))} disabled={transferring}><option value={0}>{t("All years", "كل السنين")}</option>{years.map((year) => <option key={year} value={year}>{yearLabel(locale, year)}</option>)}</select></label>
          {loading ? <p role="status">{t("Loading video lessons…", "جاري تحميل دروس الفيديو…")}</p> : !shown.length && <p>{t("No video lessons for this year yet.", "لسه مفيش دروس فيديو للسنة دي.")}</p>}
          <ul className="media-list">
            {shown.map((lesson) => {
              const asset = lesson.pendingAsset;
              const jobRunning = asset && ["uploading", "queued", "processing"].includes(asset.status);
              const canPublish = asset?.status === "ready" || (lesson.status !== "published" && !jobRunning && lesson.currentAssetId);
              const disabled = Boolean(busy);
              return (
                <li key={lesson.id} className="media-item">
                  <div className="media-item-heading">
                    <div>
                      <p className="media-kicker">{yearLabel(locale, lesson.year)} <span aria-hidden>·</span> <bdi>{lesson.unitTitle[locale] || lesson.unitTitle.en}</bdi> <span aria-hidden>·</span> {t("Lesson", "الدرس")} <bdi>{lesson.position}</bdi></p>
                      <h3><bdi>{lesson.title[locale]}</bdi></h3>
                    </div>
                    <span className={`status media-stage-${lessonStage(lesson)}`}>{stageName(locale, lessonStage(lesson))}</span>
                  </div>
                  {lesson.description[locale] && <p>{lesson.description[locale]}</p>}
                  {lesson.status === "published" && asset?.status === "ready" && !autoPending.includes(lesson.id) && (
                    <div className="media-waiting" role="status">
                      <strong>{t("New video is ready — students still see the old one.", "الفيديو الجديد جاهز — الطلاب لسه بيشوفوا القديم.")}</strong>
                      <span>{t("Preview it if you like, then publish it to switch every student to the new video.", "اتفرج عليه لو حابب، وبعدين انشره عشان كل الطلاب يشوفوا الفيديو الجديد.")}</span>
                      <button type="button" className="button button-small button-primary" disabled={disabled} onClick={() => void act(lesson.id, "publish")}><CloudUpload size={16} aria-hidden />{t("Publish replacement", "انشر البديل")}</button>
                    </div>
                  )}
                  {lesson.currentAssetId && asset && jobRunning && <p className="media-kicker">{autoPending.includes(lesson.id)
                    ? t("Students keep the earlier video until this one is ready, then it switches automatically.", "الطلاب هيفضلوا يشوفوا الفيديو القديم لحد ما ده يجهز، وبعدين هيتبدّل لوحده.")
                    : t("The earlier video remains attached until you publish the replacement.", "الفيديو القديم يفضل مربوط بالدرس لحد ما تنشر البديل.")}</p>}
                  <UploadPanel
                    locale={locale} lesson={lesson} locked={disabled}
                    autoPublish={autoChoice[lesson.id] ?? true}
                    onAutoPublish={(value) => setAutoChoice((current) => ({ ...current, [lesson.id]: value }))}
                    onLesson={(saved) => {
                      replaceLesson(saved);
                      const auto = saved.status === "published" && (autoChoice[lesson.id] ?? true);
                      if (auto) setAutoPending((ids) => ids.includes(lesson.id) ? ids : [...ids, lesson.id]);
                      note(lesson.id, "ok", auto
                        ? t("Video received. It goes live for students as soon as processing finishes.", "تم استلام الفيديو. هيظهر للطلاب أول ما المعالجة تخلص.")
                        : t("Video received. The status below updates as processing runs.", "تم استلام الفيديو. الحالة بتتحدّث أثناء المعالجة."));
                    }}
                    onRefresh={() => void refresh(undefined, true)}
                    confirm={confirm}
                    onCanceled={(saved) => void afterCancel(lesson.id, saved)}
                    onRetry={() => void act(lesson.id, "retry")}
                    onTransfer={(active) => setTransfers((count) => Math.max(0, count + (active ? 1 : -1)))}
                  />
                  {editingId === lesson.id && (
                    <form className="form media-edit" onSubmit={(event) => void update(event, lesson.id)}>
                      <LessonFields locale={locale} lesson={lesson} />
                      <div className="media-actions">
                        <button type="submit" className="button button-primary" disabled={disabled}>{t("Save lesson details", "احفظ تفاصيل الدرس")}</button>
                        <button type="button" className="button button-outline" disabled={disabled} onClick={() => setEditingId("")}>{t("Cancel", "إلغاء")}</button>
                      </div>
                    </form>
                  )}
                  {previewId === lesson.id && <LessonPreview locale={locale} lesson={lesson} onClose={() => setPreviewId("")} />}
                  {lessonNote(lesson.id)}
                  {offerDelete.includes(lesson.id) && !lesson.currentAssetId && !asset && (
                    <div className="media-offer" role="group" aria-label={t("Lesson without a video", "درس من غير فيديو")}>
                      <strong>{t("Delete this lesson too?", "تمسح الدرس ده كمان؟")}</strong>
                      <span>{t("It has no video now. Keep it as a draft to upload a video later, or delete it.", "مفيش فيديو في الدرس دلوقتي. سيبه مسودة وارفع فيديو بعدين، أو امسحه.")}</span>
                      <div className="media-actions">
                        <button type="button" className="button button-small media-cancel" disabled={disabled} onClick={() => void remove(lesson)}><Trash2 size={16} aria-hidden />{t("Delete this lesson", "امسح الدرس")}</button>
                        <button type="button" className="button button-small button-outline" onClick={() => setOfferDelete((ids) => ids.filter((id) => id !== lesson.id))}>{t("Keep it as a draft", "سيبه مسودة")}</button>
                      </div>
                    </div>
                  )}
                  <div className="media-actions">
                    {lesson.status !== "archived" && editingId !== lesson.id && <button type="button" className="button button-small button-outline" disabled={disabled} onClick={() => setEditingId(lesson.id)}><BookOpen size={16} aria-hidden />{t("Edit details", "عدّل التفاصيل")}</button>}
                    {reviewAsset(lesson).playable && previewId !== lesson.id && <button type="button" className="button button-small button-outline" disabled={disabled} onClick={() => setPreviewId(lesson.id)}><Eye size={16} aria-hidden />{t("Preview", "معاينة")}</button>}
                    {canPublish && !(lesson.status === "published" && asset?.status === "ready") && <button type="button" className="button button-small button-primary" disabled={disabled} onClick={() => void act(lesson.id, "publish")}><CloudUpload size={16} aria-hidden />{lesson.status === "published" ? t("Publish replacement", "انشر البديل") : t("Publish lesson", "انشر الدرس")}</button>}
                    {lesson.status !== "archived" && <button type="button" className="button button-small button-outline" disabled={disabled || Boolean(jobRunning)} onClick={() => void act(lesson.id, "archive")}><Archive size={16} aria-hidden />{t("Archive lesson", "أرشف الدرس")}</button>}
                    <button type="button" className="button button-small button-outline media-delete" disabled={disabled || Boolean(jobRunning)} onClick={() => void remove(lesson)}><Trash2 size={16} aria-hidden />{t("Delete lesson", "امسح الدرس")}</button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <div className="media-library">
          <div className="media-tabs" role="group" aria-label={t("Academic year", "السنة الدراسية")}>
            {years.map((year) => {
              const count = lessons.filter((lesson) => lesson.year === year).length;
              return (
                <button key={year} type="button" className="media-tab" aria-pressed={libraryYear === year} onClick={() => { setLibraryYear(year); setPreviewId(""); }}>
                  {yearLabel(locale, year)} <span className="media-count">{new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(count)}</span>
                </button>
              );
            })}
          </div>
          {loading ? <p role="status">{t("Loading video lessons…", "جاري تحميل دروس الفيديو…")}</p> : !libraryLessons.length && <p>{t("No video lessons for this year yet.", "لسه مفيش دروس فيديو للسنة دي.")}</p>}
          <ul className="media-grid">
            {libraryLessons.map((lesson) => {
              const stage = lessonStage(lesson);
              const video = reviewAsset(lesson);
              const jobRunning = stage === "processing";
              return (
                <li key={lesson.id} className="media-card">
                  <div className="media-item-heading">
                    <div>
                      <h3><bdi lang={locale} dir={locale === "ar" ? "rtl" : "ltr"}>{lesson.title[locale]}</bdi></h3>
                      <p className="media-kicker"><bdi lang={locale === "ar" ? "en" : "ar"} dir={locale === "ar" ? "ltr" : "rtl"}>{lesson.title[locale === "ar" ? "en" : "ar"]}</bdi></p>
                    </div>
                    <span className={`status media-stage-${stage}`}>{stageName(locale, stage)}</span>
                  </div>
                  <dl className="media-meta">
                    <div><dt>{t("Unit", "الوحدة")}</dt><dd><bdi>{lesson.unitTitle[locale] || lesson.unitTitle.en}</bdi> · <bdi>{lesson.position}</bdi></dd></div>
                    <div><dt>{t("Length", "المدة")}</dt><dd>{video.durationMs !== null ? <bdi>{duration(video.durationMs / 1000)}</bdi> : "—"}</dd></div>
                    <div><dt>{t("File size", "حجم الملف")}</dt><dd>{video.sizeBytes !== null ? fileSize(locale, video.sizeBytes) : "—"}</dd></div>
                    <div><dt>{t("Updated", "آخر تحديث")}</dt><dd><bdi>{stamp(locale, lesson.updatedAt) || "—"}</bdi></dd></div>
                  </dl>
                  {previewId === lesson.id && <LessonPreview locale={locale} lesson={lesson} onClose={() => setPreviewId("")} />}
                  {lessonNote(lesson.id)}
                  <div className="media-actions">
                    {previewId !== lesson.id && <button type="button" className="button button-small button-primary" disabled={!video.playable || Boolean(busy)} onClick={() => setPreviewId(lesson.id)}><Eye size={16} aria-hidden />{t("Preview", "معاينة")}</button>}
                    <button type="button" className="button button-small button-outline" onClick={() => { setFilterYear(lesson.year); setView("manage"); }}><Settings2 size={16} aria-hidden />{t("Manage", "إدارة")}</button>
                    <button type="button" className="button button-small button-outline media-delete" disabled={Boolean(busy) || jobRunning} onClick={() => void remove(lesson)}><Trash2 size={16} aria-hidden />{t("Delete", "امسح")}</button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {confirmDialog}
    </section>
  );
}

function authoredError(locale: Locale, cause: unknown) {
  if (cause instanceof DOMException && cause.name === "AbortError") return localized(locale, "Upload canceled.", "تم إلغاء الرفع.");
  return mediaError(locale, cause, localized(locale, "Could not save this change. Review the lesson details and try again.", "تعذّر حفظ التغيير. راجع تفاصيل الدرس وحاول تاني."));
}
