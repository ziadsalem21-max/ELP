"use client";

import { ArrowDown, ArrowUp, CheckCircle2, Eye, FileText, Image as ImageIcon, Loader2, NotebookText, Pencil, Plus, Trash2, Upload, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import {
  adminCourseUrl, checkMaterialFile, courseError, fileSize, kindLabel, pick, uploadMaterial, type Material, type MaterialCheck,
} from "./course-model";
import { NoteText } from "./material-text";
import { MaterialViewer } from "./material-viewer";
import type { Translation } from "./media-model";
import "./course-outline.css";

const json = (method: string, body: object): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

function iconFor(kind: Material["kind"]) {
  return kind === "note" ? NotebookText : kind === "pdf" ? FileText : ImageIcon;
}

function stripExtension(name: string) {
  return name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim().slice(0, 120);
}

type Editing = { id: string; title: Translation; body: Translation | null };

/** Teacher management of one lesson's materials: notes, PDFs and images, with order, titles, preview and delete. */
export function MaterialsManager({ locale, lessonId, lessonTitle, onChanged }: {
  locale: Locale; lessonId: string; lessonTitle: string; onChanged: () => void;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [confirm, confirmDialog] = useConfirm();
  const [materials, setMaterials] = useState<Material[] | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [previewing, setPreviewing] = useState("");
  const [stamped, setStamped] = useState(false);
  const base = `${adminCourseUrl}/lessons/${encodeURIComponent(lessonId)}/materials`;

  async function load(quiet = false) {
    try {
      const result = await get<{ materials: Material[] }>(base);
      setMaterials(result.materials);
      if (!quiet) setError("");
    } catch (cause) {
      setError(courseError(locale, cause, t("Could not load the materials.", "تعذّر تحميل الملفات.")));
    }
  }
  useEffect(() => { void load(); }, [lessonId]); // eslint-disable-line react-hooks/exhaustive-deps

  async function run<T>(perform: () => Promise<T>, success: string, failure: string) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const result = await perform();
      setStatus(success);
      onChanged();
      return result;
    } catch (cause) {
      setError(courseError(locale, cause, failure));
      await load(true);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function move(index: number, delta: number) {
    if (!materials) return;
    const order = materials.map((item) => item.id);
    [order[index], order[index + delta]] = [order[index + delta], order[index]];
    const result = await run(() => post<{ materials: Material[] }>(`${base}/reorder`, { order }), t("Order saved.", "تم حفظ الترتيب."), t("Could not reorder.", "تعذّر تغيير الترتيب."));
    if (result) setMaterials(result.materials);
  }

  async function remove(item: Material) {
    if (!await confirm({
      title: t("Delete this material?", "تمسح الملف ده؟"),
      body: t("Students lose access to it immediately and the stored file is deleted. This can't be undone.", "الطلاب هيفقدوا الوصول ليه فورًا والملف المخزّن هيتمسح. مفيش رجوع بعد كده."),
      details: [
        { label: t("Lesson", "الدرس"), value: <bdi>{lessonTitle}</bdi> },
        { label: t("Material", "الملف"), value: <bdi>{pick(item.title, locale)}</bdi> },
      ],
      confirmLabel: t("Delete material", "امسح الملف"),
      cancelLabel: t("Keep it", "سيبه"),
      tone: "danger",
    })) return;
    const done = await run(() => get(`${adminCourseUrl}/materials/${item.id}`, json("DELETE", {})), t("Material deleted.", "تم مسح الملف."), t("Could not delete the material.", "تعذّر مسح الملف."));
    if (done) {
      if (previewing === item.id) setPreviewing("");
      await load(true);
    }
  }

  async function saveEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing) return;
    const body: { title: Translation; body?: Translation } = { title: editing.title };
    if (editing.body) body.body = editing.body;
    const result = await run(() => get<{ material: Material }>(`${adminCourseUrl}/materials/${editing.id}`, json("PUT", body)), t("Saved.", "تم الحفظ."), t("Could not save. Each title needs at least one language.", "تعذّر الحفظ. لازم عنوان بلغة واحدة على الأقل."));
    if (result) {
      setEditing(null);
      await load(true);
    }
  }

  return (
    <div className="co-materials" role="group" aria-label={t("Materials", "الملفات")}>
      <p className="co-hint">{t("Students with active access see these once the lesson and its unit are published. Every PDF and image they open is stamped with their ID.", "الطلاب اللي اشتراكهم شغّال بيشوفوها لما الدرس ووحدته يتنشروا. كل PDF وصورة بيفتحوها بتتختم برقمهم.")}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {status && <p className="notice" role="status">{status}</p>}
      {!materials && !error && <p role="status"><Loader2 size={15} className="co-spin" aria-hidden /> {t("Loading…", "جاري التحميل…")}</p>}
      {materials && materials.length === 0 && <p className="co-empty">{t("No materials yet. Add notes, a PDF or a whiteboard photo below.", "مفيش ملفات لسه. ضيف ملاحظات أو PDF أو صورة سبورة من تحت.")}</p>}
      {materials && materials.length > 0 && (
        <ol className="co-mat-list">
          {materials.map((item, index) => {
            const Icon = iconFor(item.kind);
            const isEditing = editing?.id === item.id;
            return (
              <li key={item.id} className="co-mat">
                <div className="co-mat-row">
                  <span className="co-mat-icon" aria-hidden><Icon size={18} /></span>
                  <span className="co-mat-main">
                    <strong><bdi>{pick(item.title, locale)}</bdi></strong>
                    <small>{kindLabel(locale, item.kind)}{item.sizeBytes ? <> · <bdi>{fileSize(locale, item.sizeBytes)}</bdi></> : null}</small>
                  </span>
                  <span className="co-mat-actions">
                    <button type="button" className="co-icon-button" disabled={busy || index === 0} onClick={() => void move(index, -1)} aria-label={t("Move up", "تحريك لفوق")}><ArrowUp size={16} aria-hidden /></button>
                    <button type="button" className="co-icon-button" disabled={busy || index === materials.length - 1} onClick={() => void move(index, 1)} aria-label={t("Move down", "تحريك لتحت")}><ArrowDown size={16} aria-hidden /></button>
                    {item.kind !== "note" && <button type="button" className="co-icon-button" aria-pressed={previewing === item.id} onClick={() => setPreviewing(previewing === item.id ? "" : item.id)} aria-label={t("Preview", "معاينة")}><Eye size={16} aria-hidden /></button>}
                    <button type="button" className="co-icon-button" disabled={busy} onClick={() => setEditing(isEditing ? null : { id: item.id, title: item.title, body: item.body })} aria-label={t("Edit", "تعديل")} aria-pressed={isEditing}><Pencil size={16} aria-hidden /></button>
                    <button type="button" className="co-icon-button co-danger" disabled={busy} onClick={() => void remove(item)} aria-label={t("Delete", "مسح")}><Trash2 size={16} aria-hidden /></button>
                  </span>
                </div>
                {item.kind === "note" && item.body && !isEditing && <NoteText text={item.body[locale] || item.body[locale === "ar" ? "en" : "ar"]} lang={item.body[locale] ? locale : locale === "ar" ? "en" : "ar"} />}
                {isEditing && editing && (
                  <form className="co-form" onSubmit={(event) => void saveEdit(event)}>
                    <TitleFields locale={locale} value={editing.title} onChange={(title) => setEditing({ ...editing, title })} />
                    {editing.body && <BodyFields locale={locale} value={editing.body} onChange={(body) => setEditing({ ...editing, body })} />}
                    <div className="co-actions">
                      <button type="submit" className="button button-small button-primary" disabled={busy}>{t("Save", "حفظ")}</button>
                      <button type="button" className="button button-small button-outline" onClick={() => setEditing(null)}>{t("Cancel", "إلغاء")}</button>
                    </div>
                  </form>
                )}
                {previewing === item.id && item.kind !== "note" && (
                  <div className="co-preview">
                    <label className="check-label">
                      <input type="checkbox" checked={stamped} onChange={(event) => setStamped(event.target.checked)} />
                      {t("Show it stamped, as a student receives it", "اعرضه مختوم زي ما الطالب بيستلمه")}
                    </label>
                    <MaterialViewer
                      locale={locale}
                      kind={item.kind}
                      title={pick(item.title, locale)}
                      viewSrc={`${adminCourseUrl}/materials/${item.id}/file?viewer=1${stamped ? "&stamped=1" : ""}`}
                      downloadSrc={`${adminCourseUrl}/materials/${item.id}/file?download=1${stamped ? "&stamped=1" : ""}`}
                      watermark={{ id: "Teacher preview", label: t("Teacher preview", "معاينة المدرّس") }}
                      onClose={() => setPreviewing("")}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <NoteForm locale={locale} base={base} busy={busy} run={run} onAdded={() => void load(true)} />
      <FileForm locale={locale} lessonId={lessonId} locked={busy} onUploaded={() => { onChanged(); void load(true); }} />
      {confirmDialog}
    </div>
  );
}

function TitleFields({ locale, value, onChange }: { locale: Locale; value: Translation; onChange: (value: Translation) => void }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  return (
    <div className="co-fields">
      <label>{t("Title in English", "العنوان بالإنجليزي")}<input lang="en" dir="ltr" maxLength={120} value={value.en} onChange={(event) => onChange({ ...value, en: event.target.value })} /></label>
      <label>{t("Title in Arabic", "العنوان بالعربي")}<input lang="ar" dir="rtl" maxLength={120} value={value.ar} onChange={(event) => onChange({ ...value, ar: event.target.value })} /></label>
    </div>
  );
}

function BodyFields({ locale, value, onChange }: { locale: Locale; value: Translation; onChange: (value: Translation) => void }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const hint = useId();
  const shown = value[locale] || value[locale === "ar" ? "en" : "ar"];
  return (
    <>
      <div className="co-fields">
        <label>{t("Notes in English", "الملاحظات بالإنجليزي")}<textarea lang="en" dir="ltr" rows={5} maxLength={8000} aria-describedby={hint} value={value.en} onChange={(event) => onChange({ ...value, en: event.target.value })} /></label>
        <label>{t("Notes in Arabic", "الملاحظات بالعربي")}<textarea lang="ar" dir="rtl" rows={5} maxLength={8000} aria-describedby={hint} value={value.ar} onChange={(event) => onChange({ ...value, ar: event.target.value })} /></label>
      </div>
      <p className="co-hint" id={hint}>{t("Plain text. Use **bold**, lines starting with “- ” for bullets, “1. ” for numbered steps, and a blank line between paragraphs. HTML is not supported and is shown as typed.", "نص عادي. استخدم **غامق**، وسطر يبدأ بـ «- » للنقط، و«1. » للخطوات المرقّمة، وسطر فاضي بين الفقرات. الـ HTML مش مدعوم وبيظهر زي ما اتكتب.")}</p>
      {shown.trim() && <div className="co-note-preview"><small>{t("Preview", "معاينة")}</small><NoteText text={shown} lang={value[locale] ? locale : locale === "ar" ? "en" : "ar"} /></div>}
    </>
  );
}

function NoteForm({ locale, base, busy, run, onAdded }: {
  locale: Locale; base: string; busy: boolean; onAdded: () => void;
  run: <T>(perform: () => Promise<T>, success: string, failure: string) => Promise<T | null>;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState<Translation>({ en: "", ar: "" });
  const [body, setBody] = useState<Translation>({ en: "", ar: "" });
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const done = await run(() => post(`${base}/note`, { title, body }), t("Notes added.", "تمت إضافة الملاحظات."),
      t("Could not add the notes. Give them a title and some text in at least one language.", "تعذّرت إضافة الملاحظات. اكتب عنوان ونص بلغة واحدة على الأقل."));
    if (done) {
      setTitle({ en: "", ar: "" });
      setBody({ en: "", ar: "" });
      setOpen(false);
      onAdded();
    }
  }
  if (!open) return <button type="button" className="button button-small button-outline co-add" onClick={() => setOpen(true)}><Plus size={15} aria-hidden />{t("Add notes", "ضيف ملاحظات")}</button>;
  return (
    <form className="co-form co-card" onSubmit={(event) => void submit(event)}>
      <strong>{t("New notes", "ملاحظات جديدة")}</strong>
      <TitleFields locale={locale} value={title} onChange={setTitle} />
      <BodyFields locale={locale} value={body} onChange={setBody} />
      <div className="co-actions">
        <button type="submit" className="button button-small button-primary" disabled={busy}>{t("Add notes", "ضيف الملاحظات")}</button>
        <button type="button" className="button button-small button-outline" onClick={() => setOpen(false)}>{t("Cancel", "إلغاء")}</button>
      </div>
    </form>
  );
}

function FileForm({ locale, lessonId, locked, onUploaded }: { locale: Locale; lessonId: string; locked: boolean; onUploaded: () => void }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const input = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const hint = useId();
  const [file, setFile] = useState<File | null>(null);
  const [check, setCheck] = useState<MaterialCheck | null>(null);
  const [title, setTitle] = useState<Translation>({ en: "", ar: "" });
  const [percentage, setPercentage] = useState<number | null>(null);
  const [failure, setFailure] = useState("");
  const [done, setDone] = useState("");
  const uploading = percentage !== null;
  const hasTitle = title.en.trim() !== "" || title.ar.trim() !== "";
  const canSend = check?.state === "ready" && hasTitle && !uploading && !locked;

  useEffect(() => () => controller.current?.abort(), []);

  function choose(event: ChangeEvent<HTMLInputElement>) {
    const next = event.target.files?.[0] ?? null;
    setFile(next);
    setFailure("");
    setDone("");
    if (!next) { setCheck(null); return; }
    setCheck(checkMaterialFile(locale, next));
    const name = stripExtension(next.name);
    setTitle((current) => current.en || current.ar ? current : { en: name, ar: name });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || check?.state !== "ready" || !canSend) return;
    const abort = new AbortController();
    controller.current = abort;
    setFailure("");
    setDone("");
    setPercentage(0);
    try {
      await uploadMaterial(lessonId, file, check.mediaType, { en: title.en.trim(), ar: title.ar.trim() }, setPercentage, abort.signal);
      setDone(t(`Uploaded ✓ “${title.en.trim() || title.ar.trim()}” is attached to the lesson.`, `تم الرفع ✓ «${title.ar.trim() || title.en.trim()}» اتضاف للدرس.`));
      setFile(null);
      setCheck(null);
      setTitle({ en: "", ar: "" });
      if (input.current) input.current.value = "";
      onUploaded();
    } catch (cause) {
      setFailure(courseError(locale, cause, t("The upload failed. Try again in a moment.", "الرفع فشل. حاول تاني بعد شوية.")));
    } finally {
      controller.current = null;
      setPercentage(null);
    }
  }

  return (
    <form className="co-form co-card" onSubmit={(event) => void submit(event)}>
      <strong>{t("Add a PDF or image", "ضيف PDF أو صورة")}</strong>
      <label className="co-file">{t("File", "الملف")}
        <input ref={input} type="file" accept="application/pdf,image/png,image/jpeg,image/webp,.pdf,.png,.jpg,.jpeg,.webp"
          disabled={uploading || locked} onChange={choose} aria-describedby={hint} />
      </label>
      <p className="co-hint" id={hint}>{t("PDF up to 25 MB · PNG, JPEG or WebP image up to 15 MB", "PDF لحد ٢٥ ميجابايت · صورة PNG أو JPEG أو WebP لحد ١٥ ميجابايت")}</p>
      <TitleFields locale={locale} value={title} onChange={setTitle} />
      <div className="co-feedback" aria-live="polite">
        {uploading ? (
          <div className="co-progress">
            <label><span>{t("Uploading…", "جاري الرفع…")} <bdi>{percentage}%</bdi></span><progress max={100} value={percentage ?? 0} /></label>
            <button type="button" className="button button-small button-outline" onClick={() => controller.current?.abort()}><X size={15} aria-hidden />{t("Cancel upload", "ألغِ الرفع")}</button>
          </div>
        ) : failure ? <p className="error">{failure}</p>
          : check ? <p className={check.state === "ready" ? "notice" : "error"}>{check.message}{check.state === "ready" && !hasTitle ? ` — ${t("add a title", "اكتب عنوان")}` : ""}</p>
          : done ? <p className="notice"><CheckCircle2 size={15} aria-hidden /> {done}</p> : null}
      </div>
      <div className="co-actions">
        <button type="submit" className="button button-small button-primary" disabled={!canSend}>
          {uploading ? <Loader2 size={15} className="co-spin" aria-hidden /> : <Upload size={15} aria-hidden />}{t("Upload", "ارفع")}
        </button>
      </div>
    </form>
  );
}
