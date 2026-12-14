import { ApiError, get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";

export type Translation = { en: string; ar: string };
export type LessonDetails = { title: Translation; description: Translation; position: number };
export type AssetState = "uploading" | "queued" | "processing" | "ready" | "failed";
export type TeacherLesson = LessonDetails & {
  id: string;
  year: number;
  /** Unit placement. `position` is the lesson's order inside its unit. */
  unitId: string;
  unitTitle: Translation;
  unitPosition: number;
  materialCount: number;
  status: "draft" | "published" | "archived";
  currentAssetId: string | null;
  updatedAt: string;
  pendingAsset: { id: string; status: AssetState; errorCode: string | null; durationMs: number | null; sizeBytes: number | null; retryable: boolean; progress: number | null } | null;
  currentAsset: { id: string; durationMs: number | null; sizeBytes: number | null } | null;
};
export type WatchProgress = { positionSeconds: number; watchedSeconds: number; completed: boolean };
export type StudentLesson = LessonDetails & {
  id: string;
  year: number;
  unit: { id: string; title: Translation; position: number };
  materialCount: number;
  durationMs: number | null;
  progress: WatchProgress | null;
};

export const maxVideoBytes = 2 * 1024 * 1024 * 1024;
export const maxVideoSeconds = 3 * 60 * 60;
export const teacherLessonsUrl = "/api/v1/admin/media/lessons";
export const studentLessonsUrl = "/api/v1/lessons";

export function yearLabel(locale: Locale, year: number) {
  const n = new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(year);
  return localized(locale, `Year ${n}`, `السنة ${n}`);
}

export function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const rest = String(Math.floor(seconds) % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

export function fileSize(locale: Locale, bytes: number) {
  const number = (value: number, digits: number) => new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en", { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(value);
  if (bytes >= 1024 ** 3) {
    const text = number(bytes / 1024 ** 3, 1);
    return localized(locale, `${text} GB`, `${text} جيجابايت`);
  }
  const mb = bytes / (1024 * 1024);
  const text = number(mb, mb < 10 ? 1 : 0);
  return localized(locale, `${text} MB`, `${text} ميجابايت`);
}

const limitText = (locale: Locale) => localized(locale, "2 GB", "٢ جيجابايت");

export type FileCheck =
  | { state: "checking" }
  | { state: "invalid"; message: string }
  | { state: "ready"; bytes: number; seconds: number | null; message: string };

const acceptedExtensions = /\.(?:mp4|mov|webm|mkv)$/i;
const acceptedTypes = new Set(["video/mp4", "video/quicktime", "video/webm", "video/x-matroska"]);

/** Reads the duration with a hidden video element. Resolves to null when the browser cannot decode the container. */
function readDuration(file: File) {
  return new Promise<number | null>((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    let finished = false;
    const finish = (value: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), 8000);
    video.preload = "metadata";
    video.muted = true;
    video.addEventListener("loadedmetadata", () => finish(Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null), { once: true });
    video.addEventListener("error", () => finish(null), { once: true });
    video.src = url;
  });
}

/** Instant, local validation shown beside the file input before anything is sent. */
export async function checkVideoFile(locale: Locale, file: File): Promise<FileCheck> {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const typeOk = acceptedTypes.has(file.type) || (!file.type && acceptedExtensions.test(file.name)) || acceptedExtensions.test(file.name);
  if (!typeOk) {
    return { state: "invalid", message: t("This file type isn't supported. Use MP4, MOV, WebM or MKV.", "نوع الملف ده مش مدعوم. استخدم MP4 أو MOV أو WebM أو MKV.") };
  }
  if (!file.size) return { state: "invalid", message: t("This file is empty. Choose another video.", "الملف فاضي. اختار فيديو تاني.") };
  if (file.size > maxVideoBytes) {
    return {
      state: "invalid",
      message: t(`This file is ${fileSize(locale, file.size)} — the limit is ${limitText(locale)}.`, `حجم الملف ${fileSize(locale, file.size)} — الحد الأقصى ${limitText(locale)}.`),
    };
  }
  const seconds = await readDuration(file);
  if (seconds !== null && seconds > maxVideoSeconds) {
    return {
      state: "invalid",
      message: t(`This video is ${duration(seconds)} long — the limit is 3 hours.`, `مدة الفيديو ${duration(seconds)} — الحد الأقصى ٣ ساعات.`),
    };
  }
  const size = fileSize(locale, file.size);
  const message = seconds === null
    ? t(`Ready to upload · ${size} · this browser can't read the length, so the server will check it`, `جاهز للرفع · ${size} · المتصفح مش قادر يقرا المدة، فالسيرفر هيتأكد منها`)
    : t(`Ready to upload · ${size} · ${duration(seconds)}`, `جاهز للرفع · ${size} · ${duration(seconds)}`);
  return { state: "ready", bytes: file.size, seconds, message };
}

export function mediaError(locale: Locale, cause: unknown, fallback: string) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  if (!(cause instanceof ApiError)) return fallback;
  if (cause.status === 401 || cause.status === 403) {
    return t("Your session needs attention. Sign out and sign in again.", "جلسة الدخول تحتاج تحديث. سجّل الخروج وادخل مرة تانية.");
  }
  if (cause.status === 413) {
    return t("The video exceeds the upload limit.", "الفيديو أكبر من الحد المسموح للرفع.");
  }
  if (cause.status === 415) {
    return t("Choose a supported video file.", "اختار ملف فيديو بصيغة مدعومة.");
  }
  if (cause.code === "lesson_media_busy") {
    return t("This lesson's video is still being received or processed. Wait for it to finish, then try again.", "فيديو الدرس لسه بيتستلم أو بيتعالج. استنى لحد ما يخلص وحاول تاني.");
  }
  if (cause.status === 409) {
    return t("The lesson changed or is busy. Refresh the list and try again.", "حالة الدرس اتغيّرت أو فيه عملية شغّالة. حدّث القائمة وحاول تاني.");
  }
  return fallback;
}

/** Friendly inline message for a failed upload request, mapped from HTTP status and error code. */
export function uploadErrorMessage(locale: Locale, cause: unknown) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  if (cause instanceof DOMException && cause.name === "AbortError") return t("Upload canceled.", "تم إلغاء الرفع.");
  if (cause instanceof ApiError) {
    if (cause.status === 413 || cause.code === "upload_too_large") {
      return t(`The server says this file is too large — the limit is ${limitText(locale)}.`, `السيرفر رفض الملف لأنه كبير — الحد الأقصى ${limitText(locale)}.`);
    }
    if (cause.code === "upload_invalid_container" || cause.code === "upload_invalid_mime" || cause.status === 415) {
      return t("This isn't a valid MP4, MOV, WebM or MKV video. Export it again and retry.", "الملف ده مش فيديو MP4 أو MOV أو WebM أو MKV سليم. صدّره تاني وحاول.");
    }
    if (cause.code === "upload_not_found" || cause.code === "upload_expired") {
      return t("This upload expired or was canceled. Choose the file and start again.", "الرفع انتهت صلاحيته أو اتلغى. اختار الملف وابدأ من جديد.");
    }
    if (cause.code === "upload_incomplete" || cause.code === "upload_missing_file") {
      return t("The upload didn't arrive complete. Check your connection and try again.", "الرفع ما وصلش كامل. راجع النت وحاول تاني.");
    }
    if (cause.code === "lesson_media_busy" || cause.code === "lesson_upload_replaced") {
      return t("Another upload or conversion is running for this lesson. Wait for it to finish, then try again.", "فيه رفع أو معالجة شغّالة للدرس ده. استنى لحد ما تخلص وحاول تاني.");
    }
    if (cause.status === 401 || cause.status === 403 || cause.status === 0) return mediaError(locale, cause, "");
    return t("The upload failed. Try again in a moment.", "الرفع فشل. حاول تاني بعد شوية.");
  }
  return t("The connection was interrupted before the upload finished. Check your connection and try again.", "الاتصال انقطع قبل ما الرفع يخلص. راجع النت وحاول تاني.");
}

// ---- Resumable multipart upload -------------------------------------------------------------------------
// The file is cut into ~32 MiB parts that go straight to object storage through short-lived signed URLs
// (served by the proxy under /media-upload). Part numbers already stored are remembered in localStorage and
// confirmed against the server, so choosing the same file after a reload, a crash or a sleeping laptop continues.

export type UploadPhase = "uploading" | "paused" | "offline" | "finishing";
export type UploadSnapshot = {
  phase: UploadPhase;
  loaded: number;
  total: number;
  percent: number;
  etaSeconds: number | null;
  /** True after a connection problem exhausted the automatic retries and the teacher has to press Resume. */
  stalled: boolean;
  resumed: boolean;
};
export type UploadController = {
  pause: () => void;
  resume: () => void;
  /** Aborts and deletes the partly stored upload. */
  cancel: () => void;
  /** Stops sending but keeps the saved progress (used when the page goes away). */
  stop: () => void;
  done: Promise<{ lesson: TeacherLesson }>;
};

type SavedUpload = { lessonId: string; uploadId: string; name: string; size: number; lastModified: number; parts: Record<string, string>; savedAt: number };
type ServerUpload = { uploadId: string; size: number; partSize: number; partCount: number; parts?: { partNumber: number; size: number; etag: string }[] };

const storageKey = (lessonId: string) => `ziad.upload.${lessonId}`;
const savedLifetimeMs = 23 * 60 * 60 * 1000;
const concurrency = 3;
const signBatch = 6;
const attemptsBeforePause = 8;
const stallMs = 45_000;

function readSaved(lessonId: string, file: File): SavedUpload | null {
  try {
    const raw = window.localStorage.getItem(storageKey(lessonId));
    if (!raw) return null;
    const saved = JSON.parse(raw) as SavedUpload;
    const fresh = Date.now() - saved.savedAt < savedLifetimeMs;
    if (fresh && saved.lessonId === lessonId && saved.name === file.name && saved.size === file.size && saved.lastModified === file.lastModified) return saved;
  } catch { /* storage unavailable or corrupt: start over */ }
  return null;
}

function writeSaved(saved: SavedUpload) {
  try { window.localStorage.setItem(storageKey(saved.lessonId), JSON.stringify(saved)); } catch { /* private mode: resume still works inside this page */ }
}

function clearSaved(lessonId: string) {
  try { window.localStorage.removeItem(storageKey(lessonId)); } catch { /* ignore */ }
}

/** Removes whatever unfinished upload the lesson has, whichever browser started it. */
export function discardUnfinishedUpload(lessonId: string) {
  clearSaved(lessonId);
  return get(`${teacherLessonsUrl}/${encodeURIComponent(lessonId)}/uploads`, { method: "DELETE", headers: { "Content-Type": "application/json" } });
}

/** Decision 7: cancel the lesson's pending video at any stage and remove everything stored for it. */
export function cancelVideoUpload(lessonId: string) {
  clearSaved(lessonId);
  return post<{ lesson: TeacherLesson; hasVideo: boolean; storage: "removed" | "pending_cleanup" }>(
    `${teacherLessonsUrl}/${encodeURIComponent(lessonId)}/cancel-upload`, {},
  );
}

/** Percentage already stored for this exact file, or null when a fresh upload would start from zero. */
export function savedUploadPercent(lessonId: string, file: File) {
  const saved = readSaved(lessonId, file);
  const count = saved ? Object.keys(saved.parts).length : 0;
  if (!saved || !count) return null;
  return Math.min(99, Math.floor(100 * Math.min(file.size, count * uploadPartBytes) / file.size));
}

/** Matches the server's part size; the real value comes back from the API and is used for the transfer itself. */
const uploadPartBytes = 32 * 1024 * 1024;

class PartError extends Error {
  constructor(public status: number) { super(`part_${status}`); }
}
const aborted = () => new DOMException("Upload canceled", "AbortError");

export function startUpload(lessonId: string, file: File, onProgress: (snapshot: UploadSnapshot) => void): UploadController {
  const base = `${teacherLessonsUrl}/${encodeURIComponent(lessonId)}/uploads`;
  let paused = false;
  let stalled = false;
  let stopped = false;
  let canceled = false;
  let finishing = false;
  let resumed = false;
  let session: ServerUpload | null = null;
  const done = new Map<number, string>();
  const inflight = new Map<number, number>();
  const sending = new Map<number, () => void>();
  const urls = new Map<number, Promise<string>>();
  const samples: { at: number; loaded: number }[] = [];
  let waiters: (() => void)[] = [];
  let lastReport = 0;

  const online = () => typeof navigator === "undefined" || navigator.onLine !== false;
  const blocked = () => paused || !online();
  const wake = () => { const list = waiters; waiters = []; list.forEach((fn) => fn()); };
  const nap = (ms: number) => new Promise<void>((resolve) => {
    const timer = window.setTimeout(() => { waiters = waiters.filter((fn) => fn !== finish); resolve(); }, ms);
    const finish = () => { clearTimeout(timer); resolve(); };
    waiters.push(finish);
  });
  async function ready() {
    while (blocked() && !stopped) await new Promise<void>((resolve) => waiters.push(resolve));
    if (stopped) throw aborted();
  }

  const halt = () => { stopped = true; for (const abort of sending.values()) abort(); wake(); };
  const onNetwork = () => { wake(); snapshot(true); };
  const partBytes = (n: number) => session ? Math.min(session.partSize, session.size - (n - 1) * session.partSize) : 0;
  function snapshot(force = false) {
    if (!session) return;
    const now = Date.now();
    if (!force && now - lastReport < 200) return;
    lastReport = now;
    let loaded = 0;
    for (const n of done.keys()) loaded += partBytes(n);
    for (const [n, bytes] of inflight) if (!done.has(n)) loaded += Math.min(bytes, partBytes(n));
    loaded = Math.min(loaded, session.size);
    if (!blocked() && !finishing) {
      samples.push({ at: now, loaded });
      while (samples.length > 2 && now - samples[0].at > 20_000) samples.shift();
    } else samples.length = 0;
    const first = samples[0];
    const span = first ? (now - first.at) / 1000 : 0;
    const rate = first && span >= 3 ? (loaded - first.loaded) / span : 0;
    const phase: UploadPhase = finishing ? "finishing" : paused ? "paused" : !online() ? "offline" : "uploading";
    onProgress({
      phase, loaded, total: session.size, percent: Math.min(100, Math.floor(100 * loaded / session.size)),
      etaSeconds: rate > 0 && phase === "uploading" ? Math.ceil((session.size - loaded) / rate) : null,
      stalled, resumed,
    });
  }

  function persist() {
    if (!session) return;
    writeSaved({
      lessonId, uploadId: session.uploadId, name: file.name, size: file.size, lastModified: file.lastModified,
      parts: Object.fromEntries([...done].map(([n, etag]) => [String(n), etag])), savedAt: Date.now(),
    });
  }

  function adopt(server: ServerUpload) {
    session = server;
    done.clear();
    for (const part of server.parts ?? []) done.set(part.partNumber, part.etag);
    urls.clear();
  }

  async function open() {
    const saved = readSaved(lessonId, file);
    if (saved) {
      try {
        adopt(await get<ServerUpload>(`${base}/${saved.uploadId}`));
        resumed = done.size > 0;
        return;
      } catch (cause) {
        if (!(cause instanceof ApiError) || ![404, 410].includes(cause.status)) throw cause;
        clearSaved(lessonId);
      }
    }
    adopt(await post<ServerUpload>(base, { size: file.size, mime: file.type || "application/octet-stream" }));
    persist();
  }

  function urlFor(n: number, queue: number[]) {
    const known = urls.get(n);
    if (known) return known;
    const batch = [n, ...queue.filter((m) => !urls.has(m))].slice(0, signBatch);
    const request = post<{ urls: Record<string, string> }>(`${base}/${session!.uploadId}/urls`, { partNumbers: batch });
    for (const m of batch) {
      urls.set(m, request.then((result) => {
        const url = result.urls[String(m)];
        if (!url) throw new PartError(0);
        return url;
      }));
    }
    for (const m of batch) urls.get(m)!.catch(() => urls.delete(m));
    return urls.get(n)!;
  }

  function sendPart(n: number, url: string) {
    return new Promise<string>((resolve, reject) => {
      const start = (n - 1) * session!.partSize;
      const xhr = new XMLHttpRequest();
      let beat = Date.now();
      const watchdog = window.setInterval(() => { if (Date.now() - beat > stallMs) xhr.abort(); }, 5000);
      const end = () => { clearInterval(watchdog); sending.delete(n); };
      sending.set(n, () => xhr.abort());
      xhr.upload.addEventListener("progress", ({ loaded }) => { beat = Date.now(); inflight.set(n, loaded); snapshot(); });
      xhr.addEventListener("load", () => {
        end();
        if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.getResponseHeader("ETag") ?? "");
        else reject(new PartError(xhr.status));
      }, { once: true });
      xhr.addEventListener("error", () => { end(); reject(new PartError(0)); }, { once: true });
      xhr.addEventListener("abort", () => { end(); reject(new PartError(-1)); }, { once: true });
      xhr.open("PUT", url);
      xhr.send(file.slice(start, start + partBytes(n)));
    });
  }

  async function transferPart(n: number, queue: number[]) {
    let attempt = 0;
    for (;;) {
      await ready();
      try {
        const etag = await sendPart(n, await urlFor(n, queue));
        inflight.delete(n);
        done.set(n, etag);
        persist();
        snapshot(true);
        return;
      } catch (cause) {
        inflight.delete(n);
        if (stopped) throw aborted();
        if (cause instanceof ApiError) {
          if (cause.status >= 400 && cause.status < 500 && cause.status !== 429) throw cause;
        } else if (cause instanceof PartError) {
          if (cause.status === -1 && blocked()) continue; // paused or offline: not a failed attempt
          if (cause.status === 403 || cause.status === 0) urls.delete(n);
          else if (cause.status >= 400 && cause.status < 500) throw cause;
        }
        attempt += 1;
        if (attempt >= attemptsBeforePause) {
          // The connection is not coming back by itself: keep the progress and wait for the teacher.
          paused = true;
          stalled = true;
          attempt = 0;
          snapshot(true);
          continue;
        }
        snapshot(true);
        await nap(Math.min(30_000, 1000 * 2 ** attempt) * (0.75 + Math.random() * 0.5));
      }
    }
  }

  async function transferAll() {
    const queue = Array.from({ length: session!.partCount }, (_, i) => i + 1).filter((n) => !done.has(n));
    let fatal: unknown;
    const lanes = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      try {
        for (let n = queue.shift(); n !== undefined; n = queue.shift()) await transferPart(n, queue);
      } catch (cause) {
        fatal ??= cause;
        halt(); // the other lanes stop too
      }
    });
    await Promise.all(lanes);
    if (fatal !== undefined) throw fatal;
  }

  async function complete() {
    finishing = true;
    snapshot(true);
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await post<{ lesson: TeacherLesson }>(`${base}/${session!.uploadId}/complete`, {});
      } catch (cause) {
        const network = !(cause instanceof ApiError);
        if (!network || attempt >= 5) throw cause;
        await nap(1000 * 2 ** attempt);
      }
    }
  }

  async function run() {
    try {
      await open();
      snapshot(true);
      for (let round = 0; ; round += 1) {
        await transferAll();
        try {
          const result = await complete();
          clearSaved(lessonId);
          return result;
        } catch (cause) {
          // The server's own part list is the truth: send whatever it is still missing, once more.
          if (!(cause instanceof ApiError) || cause.code !== "upload_incomplete" || round >= 2) throw cause;
          finishing = false;
          adopt(await get<ServerUpload>(`${base}/${session!.uploadId}`));
        }
      }
    } catch (cause) {
      if (canceled) {
        if (session) await get(`${base}/${session.uploadId}`, { method: "DELETE", headers: { "Content-Type": "application/json" } }).catch(() => undefined);
        clearSaved(lessonId);
        throw aborted();
      }
      if (cause instanceof ApiError && [404, 410].includes(cause.status)) clearSaved(lessonId);
      throw cause;
    } finally {
      window.removeEventListener("online", onNetwork);
      window.removeEventListener("offline", onNetwork);
      for (const abort of sending.values()) abort();
    }
  }
  window.addEventListener("online", onNetwork);
  window.addEventListener("offline", onNetwork);

  return {
    pause: () => { paused = true; for (const abort of sending.values()) abort(); snapshot(true); },
    resume: () => { paused = false; stalled = false; wake(); snapshot(true); },
    cancel: () => { canceled = true; halt(); },
    stop: halt,
    done: run(),
  };
}

const minutesText = (locale: Locale, seconds: number) => {
  const number = (value: number) => new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(value);
  if (seconds < 60) return localized(locale, "less than a minute", "أقل من دقيقة");
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 90) return localized(locale, `${number(minutes)} min`, `${number(minutes)} دقيقة`);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return localized(locale, `${number(hours)} h ${number(rest)} min`, `${number(hours)} ساعة و${number(rest)} دقيقة`);
};

/** "Uploading… 42% · 860 MB of 2.0 GB · ~12 min left" in the teacher's language. */
export function uploadStatusLine(locale: Locale, snapshot: UploadSnapshot) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const percent = new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(snapshot.percent);
  const sizes = t(`${fileSize(locale, snapshot.loaded)} of ${fileSize(locale, snapshot.total)}`, `${fileSize(locale, snapshot.loaded)} من ${fileSize(locale, snapshot.total)}`);
  const lead = {
    uploading: t("Uploading…", "جاري الرفع…"),
    paused: snapshot.stalled ? t("Connection problem — paused", "مشكلة في الاتصال — متوقف مؤقتًا") : t("Paused", "متوقف مؤقتًا"),
    offline: t("Waiting for the connection…", "في انتظار الاتصال بالنت…"),
    finishing: t("Finishing…", "جاري إنهاء الرفع…"),
  }[snapshot.phase];
  const rest = snapshot.phase === "uploading" && snapshot.etaSeconds !== null
    ? ` · ${t(`~${minutesText(locale, snapshot.etaSeconds)} left`, `متبقي حوالي ${minutesText(locale, snapshot.etaSeconds)}`)}` : "";
  return `${lead} ${percent}% · ${sizes}${rest}`;
}

export type LessonStage = "draft" | "processing" | "ready" | "published" | "archived" | "failed";

/** One display status per lesson, combining publication state and the newest upload's progress. */
export function lessonStage(lesson: TeacherLesson): LessonStage {
  if (lesson.status === "archived") return "archived";
  const asset = lesson.pendingAsset;
  if (asset && ["uploading", "queued", "processing"].includes(asset.status)) return "processing";
  if (asset?.status === "failed" && lesson.status !== "published") return "failed";
  if (lesson.status === "published") return "published";
  return asset?.status === "ready" || lesson.currentAssetId ? "ready" : "draft";
}

/** The video a teacher would review: the newest ready upload, else the attached one. */
export function reviewAsset(lesson: TeacherLesson) {
  const pending = lesson.pendingAsset;
  if (pending?.status === "ready") return { durationMs: pending.durationMs, sizeBytes: pending.sizeBytes, playable: true };
  if (lesson.currentAsset) return { durationMs: lesson.currentAsset.durationMs, sizeBytes: lesson.currentAsset.sizeBytes, playable: true };
  return { durationMs: null, sizeBytes: null, playable: false };
}
