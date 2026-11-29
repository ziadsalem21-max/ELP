"use client";

import { ArrowDown, ArrowUp, Check, ChevronDown, Eye, EyeOff, GripVertical, Loader2, MoveRight, Paperclip, Pencil, Plus, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState, type DragEvent, type FormEvent } from "react";
import { ApiError, get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import { adminCourseUrl, courseError, pick, type Unit, type YearOutline } from "./course-model";
import { MaterialsManager } from "./materials-manager";
import { lessonStage, yearLabel, type LessonStage, type TeacherLesson, type Translation } from "./media-model";
import "./course-outline.css";

const json = (method: string, body: object): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const years = [1, 2, 3];

function stageName(locale: Locale, stage: LessonStage) {
  const names: Record<LessonStage, [string, string]> = {
    draft: ["Draft", "مسودة"], processing: ["Processing", "جاري المعالجة"], ready: ["Ready", "جاهز"],
    published: ["Published", "منشور"], archived: ["Archived", "في الأرشيف"], failed: ["Failed", "فشل"],
  };
  return localized(locale, ...names[stage]);
}

/** Unit picker for the "New video lesson" form. Loads the year's units itself so the form needs no outline state. */
export function UnitSelect({ locale, year, value, onChange }: { locale: Locale; year: number; value: string; onChange: (unitId: string) => void }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [units, setUnits] = useState<Unit[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    get<{ years: YearOutline[] }>(`${adminCourseUrl}/units`, { signal: controller.signal })
      .then((result) => setUnits(result.years.find((item) => item.year === year)?.units ?? []))
      .catch(() => undefined);
    return () => controller.abort();
  }, [year]);
  return (
    <label>{t("Unit", "الوحدة")}
      <select value={units.some((unit) => unit.id === value) ? value : ""} onChange={(event) => onChange(event.target.value)}>
        <option value="">{t("First unit (default)", "أول وحدة (الافتراضي)")}</option>
        {units.map((unit) => <option key={unit.id} value={unit.id}>{pick(unit.title, locale)}</option>)}
      </select>
    </label>
  );
}

type Drop = { unitId: string; index: number };

/** Course outline: year → units → lessons, with drag-and-drop and a keyboard-friendly "Move to…" for every lesson. */
export function CourseOutline({ locale, lessons, visible, onLessonsChanged }: {
  locale: Locale;
  lessons: TeacherLesson[];
  visible: boolean;
  onLessonsChanged: () => void;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [confirm, confirmDialog] = useConfirm();
  const [outline, setOutline] = useState<YearOutline[] | null>(null);
  const [year, setYear] = useState(1);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState("");
  const [drop, setDrop] = useState<Drop | null>(null);
  const [moving, setMoving] = useState("");
  const [materialsFor, setMaterialsFor] = useState("");
  const [renaming, setRenaming] = useState("");
  const [renameValue, setRenameValue] = useState<Translation>({ en: "", ar: "" });
  const [newUnit, setNewUnit] = useState<Translation>({ en: "", ar: "" });
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const byId = useMemo(() => new Map(lessons.map((lesson) => [lesson.id, lesson])), [lessons]);
  const lessonKey = lessons.map((lesson) => lesson.id).join(",");
  const current = outline?.find((item) => item.year === year);

  const load = useCallback(async (quiet = false) => {
    try {
      const result = await get<{ years: YearOutline[] }>(`${adminCourseUrl}/units`);
      setOutline(result.years);
      if (!quiet) setError("");
    } catch (cause) {
      setError(courseError(locale, cause, t("Could not load the course outline.", "تعذّر تحميل ترتيب الكورس.")));
    }
  }, [locale]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (visible) void load(true); }, [visible, lessonKey, load]);

  /** One request that returns the year's fresh outline. On failure the outline is reloaded so the screen never lies. */
  async function apply(perform: () => Promise<{ outline: YearOutline }>, success: string, failure: string) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const result = await perform();
      setOutline((years) => years?.map((item) => item.year === result.outline.year ? result.outline : item) ?? null);
      setStatus(success);
      onLessonsChanged();
      return true;
    } catch (cause) {
      setError(courseError(locale, cause, failure));
      await load(true);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function createUnit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const ok = await apply(() => post<{ outline: YearOutline }>(`${adminCourseUrl}/units`, { year, title: newUnit }),
      t("Unit created. It stays hidden from students until you publish it.", "تم إنشاء الوحدة. هتفضل مخفية عن الطلاب لحد ما تنشرها."),
      t("Could not create the unit. Give it a title in both languages.", "تعذّر إنشاء الوحدة. اكتب عنوان بالعربي والإنجليزي."));
    if (ok) setNewUnit({ en: "", ar: "" });
  }

  async function saveRename(event: FormEvent<HTMLFormElement>, unit: Unit) {
    event.preventDefault();
    const ok = await apply(() => get(`${adminCourseUrl}/units/${unit.id}`, json("PUT", { title: renameValue })),
      t("Unit renamed.", "تم تغيير اسم الوحدة."), t("Could not rename the unit. Both titles are required.", "تعذّر تغيير الاسم. العنوانين مطلوبين."));
    if (ok) setRenaming("");
  }

  async function togglePublished(unit: Unit) {
    await apply(() => get(`${adminCourseUrl}/units/${unit.id}`, json("PUT", { published: !unit.published })),
      unit.published ? t("Unit hidden from students.", "الوحدة اتخفت عن الطلاب.") : t("Unit published. Students see its published lessons.", "الوحدة اتنشرت. الطلاب بيشوفوا دروسها المنشورة."),
      t("Could not change the unit.", "تعذّر تغيير الوحدة."));
  }

  async function removeUnit(unit: Unit) {
    if (unit.lessonIds.length) {
      setStatus("");
      setError(courseError(locale, new ApiError(409, "unit_not_empty"), ""));
      return;
    }
    if (!await confirm({
      title: t("Delete this unit?", "تمسح الوحدة دي؟"),
      body: t("The unit is empty, so no lessons are affected.", "الوحدة فاضية فمفيش دروس هتتأثر."),
      details: [{ label: t("Unit", "الوحدة"), value: <bdi>{pick(unit.title, locale)}</bdi> }],
      confirmLabel: t("Delete unit", "امسح الوحدة"), cancelLabel: t("Keep unit", "سيب الوحدة"), tone: "danger",
    })) return;
    await apply(() => get(`${adminCourseUrl}/units/${unit.id}`, json("DELETE", {})), t("Unit deleted.", "تم مسح الوحدة."), t("Could not delete the unit.", "تعذّر مسح الوحدة."));
  }

  async function shiftUnit(index: number, delta: number) {
    if (!current) return;
    const order = current.units.map((unit) => unit.id);
    [order[index], order[index + delta]] = [order[index + delta], order[index]];
    await apply(() => post<{ outline: YearOutline }>(`${adminCourseUrl}/units/reorder`, { year, order }),
      t("Unit order saved.", "تم حفظ ترتيب الوحدات."), t("Could not reorder the units.", "تعذّر ترتيب الوحدات."));
  }

  /** `index` is the slot among the target unit's other lessons, which is what the API expects. */
  async function moveLesson(lessonId: string, unitId: string, index: number) {
    const ok = await apply(() => post<{ outline: YearOutline }>(`${adminCourseUrl}/units/move-lesson`, { lessonId, unitId, index }),
      t("Lesson moved. Its video and every student's progress are untouched.", "تم نقل الدرس. الفيديو وتقدّم كل الطلاب زي ما هم."),
      t("Could not move the lesson.", "تعذّر نقل الدرس."));
    if (ok) setMoving("");
  }

  function endDrag() {
    setDragging("");
    setDrop(null);
  }

  function overLesson(event: DragEvent<HTMLLIElement>, unit: Unit, position: number) {
    if (!dragging) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const box = event.currentTarget.getBoundingClientRect();
    const after = event.clientY > box.top + box.height / 2;
    const index = position + (after ? 1 : 0);
    if (drop?.unitId !== unit.id || drop.index !== index) setDrop({ unitId: unit.id, index });
  }

  function dropOn(event: DragEvent<HTMLElement>, unit: Unit) {
    event.preventDefault();
    const lessonId = dragging || event.dataTransfer.getData("text/plain");
    const at = drop?.unitId === unit.id ? drop.index : unit.lessonIds.length;
    endDrag();
    if (!lessonId || !byId.has(lessonId)) return;
    const from = unit.lessonIds.indexOf(lessonId);
    // The slot was measured with the dragged lesson still in the list; the API counts the others only.
    const index = from >= 0 && from < at ? at - 1 : at;
    if (from === index) return;
    void moveLesson(lessonId, unit.id, index);
  }

  const number = (value: number) => new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(value);
  const heading = useId();

  return (
    <div className="co" aria-labelledby={heading}>
      <h3 id={heading} className="co-title">{t("Course outline", "ترتيب الكورس")}</h3>
      <p className="co-hint">{t("Group each year's lessons into units. Drag a lesson by its handle, or use Move to… on a phone or keyboard. Students only see published units that hold published lessons.", "قسّم دروس كل سنة لوحدات. اسحب الدرس من المقبض، أو استخدم «انقل إلى…» على الموبايل أو الكيبورد. الطلاب بيشوفوا الوحدات المنشورة اللي فيها دروس منشورة بس.")}</p>
      <div className="media-tabs" role="group" aria-label={t("Academic year", "السنة الدراسية")}>
        {years.map((item) => (
          <button key={item} type="button" className="media-tab" aria-pressed={year === item} onClick={() => { setYear(item); setMoving(""); setMaterialsFor(""); }}>
            {yearLabel(locale, item)}
          </button>
        ))}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {status && <p className="notice" role="status">{status}</p>}
      {!outline && !error && <p role="status"><Loader2 size={15} className="co-spin" aria-hidden /> {t("Loading…", "جاري التحميل…")}</p>}
      {current && (
        <>
          <ol className="co-units">
            {current.units.map((unit, unitIndex) => {
              const open = !collapsed[unit.id];
              const isRenaming = renaming === unit.id;
              return (
                <li key={unit.id} className="co-unit" data-published={unit.published}>
                  <div className="co-unit-head">
                    <button type="button" className="co-icon-button" aria-expanded={open} onClick={() => setCollapsed((state) => ({ ...state, [unit.id]: open }))} aria-label={open ? t("Collapse unit", "اطوي الوحدة") : t("Expand unit", "افتح الوحدة")}>
                      <ChevronDown size={18} aria-hidden className={open ? "" : "co-closed"} />
                    </button>
                    {isRenaming ? (
                      <form className="co-rename" onSubmit={(event) => void saveRename(event, unit)}>
                        <input aria-label={t("Title in English", "العنوان بالإنجليزي")} lang="en" dir="ltr" maxLength={120} required value={renameValue.en} onChange={(event) => setRenameValue({ ...renameValue, en: event.target.value })} />
                        <input aria-label={t("Title in Arabic", "العنوان بالعربي")} lang="ar" dir="rtl" maxLength={120} required value={renameValue.ar} onChange={(event) => setRenameValue({ ...renameValue, ar: event.target.value })} />
                        <button type="submit" className="co-icon-button" disabled={busy} aria-label={t("Save name", "احفظ الاسم")}><Check size={16} aria-hidden /></button>
                        <button type="button" className="co-icon-button" onClick={() => setRenaming("")} aria-label={t("Cancel", "إلغاء")}><X size={16} aria-hidden /></button>
                      </form>
                    ) : (
                      <div className="co-unit-name">
                        <strong><bdi>{pick(unit.title, locale)}</bdi></strong>
                        <small><bdi lang={locale === "ar" ? "en" : "ar"} dir={locale === "ar" ? "ltr" : "rtl"}>{unit.title[locale === "ar" ? "en" : "ar"]}</bdi> · {t("Lessons", "الدروس")} <bdi>{number(unit.lessonIds.length)}</bdi></small>
                      </div>
                    )}
                    <span className={`status ${unit.published ? "media-stage-published" : "media-stage-draft"}`}>{unit.published ? t("Published", "منشورة") : t("Hidden", "مخفية")}</span>
                    <span className="co-unit-actions">
                      <button type="button" className="co-icon-button" disabled={busy || unitIndex === 0} onClick={() => void shiftUnit(unitIndex, -1)} aria-label={t("Move unit up", "حرّك الوحدة لفوق")}><ArrowUp size={16} aria-hidden /></button>
                      <button type="button" className="co-icon-button" disabled={busy || unitIndex === current.units.length - 1} onClick={() => void shiftUnit(unitIndex, 1)} aria-label={t("Move unit down", "حرّك الوحدة لتحت")}><ArrowDown size={16} aria-hidden /></button>
                      <button type="button" className="co-icon-button" disabled={busy} onClick={() => { setRenaming(unit.id); setRenameValue(unit.title); }} aria-label={t("Rename unit", "غيّر اسم الوحدة")}><Pencil size={16} aria-hidden /></button>
                      <button type="button" className="co-icon-button" disabled={busy} onClick={() => void togglePublished(unit)} aria-label={unit.published ? t("Hide unit from students", "اخفي الوحدة عن الطلاب") : t("Publish unit", "انشر الوحدة")}>{unit.published ? <EyeOff size={16} aria-hidden /> : <Eye size={16} aria-hidden />}</button>
                      <button type="button" className="co-icon-button co-danger" disabled={busy} onClick={() => void removeUnit(unit)} aria-label={t("Delete unit", "امسح الوحدة")}><Trash2 size={16} aria-hidden /></button>
                    </span>
                  </div>
                  {open && (
                    <ol
                      className="co-lessons"
                      data-empty={unit.lessonIds.length === 0}
                      onDragOver={(event) => {
                        if (!dragging) return;
                        event.preventDefault();
                        if (event.target === event.currentTarget && (drop?.unitId !== unit.id || drop.index !== unit.lessonIds.length)) setDrop({ unitId: unit.id, index: unit.lessonIds.length });
                      }}
                      onDrop={(event) => dropOn(event, unit)}
                      aria-label={t("Lessons in this unit", "دروس الوحدة دي")}
                    >
                      {unit.lessonIds.length === 0 && <li className="co-empty">{t("No lessons here. Drag one in, or use Move to… on a lesson.", "مفيش دروس هنا. اسحب درس هنا، أو استخدم «انقل إلى…» على درس.")}</li>}
                      {unit.lessonIds.map((lessonId, position) => {
                        const lesson = byId.get(lessonId);
                        if (!lesson) return null;
                        const before = drop?.unitId === unit.id && drop.index === position;
                        const after = drop?.unitId === unit.id && drop.index === position + 1 && position === unit.lessonIds.length - 1;
                        return (
                          <li
                            key={lessonId}
                            className={`co-lesson${dragging === lessonId ? " co-dragging" : ""}${before ? " co-drop-before" : ""}${after ? " co-drop-after" : ""}`}
                            onDragOver={(event) => overLesson(event, unit, position)}
                          >
                            <div className="co-lesson-row">
                              <span
                                className="co-handle"
                                draggable={!busy}
                                onDragStart={(event) => {
                                  event.dataTransfer.effectAllowed = "move";
                                  event.dataTransfer.setData("text/plain", lessonId);
                                  const row = event.currentTarget.closest("li");
                                  if (row) event.dataTransfer.setDragImage(row, 16, 16);
                                  setDragging(lessonId);
                                }}
                                onDragEnd={endDrag}
                                title={t("Drag to reorder", "اسحب للترتيب")}
                                aria-hidden
                              ><GripVertical size={18} /></span>
                              <span className="co-index" aria-hidden>{number(position + 1)}</span>
                              <span className="co-lesson-main">
                                <strong><bdi>{lesson.title[locale] || lesson.title[locale === "ar" ? "en" : "ar"]}</bdi></strong>
                                <small>{yearLabel(locale, lesson.year)}</small>
                              </span>
                              <span className={`status media-stage-${lessonStage(lesson)}`}>{stageName(locale, lessonStage(lesson))}</span>
                              <span className="co-lesson-actions">
                                <button type="button" className="button button-small button-outline" aria-expanded={moving === lessonId} disabled={busy} onClick={() => setMoving(moving === lessonId ? "" : lessonId)}>
                                  <MoveRight size={15} aria-hidden /><span>{t("Move to…", "انقل إلى…")}</span>
                                </button>
                                <button type="button" className="button button-small button-outline" aria-expanded={materialsFor === lessonId} onClick={() => setMaterialsFor(materialsFor === lessonId ? "" : lessonId)}>
                                  <Paperclip size={15} aria-hidden /><span>{t("Materials", "الملفات")} (<bdi>{number(lesson.materialCount)}</bdi>)</span>
                                </button>
                              </span>
                            </div>
                            {moving === lessonId && (
                              <MoveMenu locale={locale} lessonId={lessonId} units={current.units} fromUnit={unit.id} fromIndex={position} busy={busy}
                                onMove={(unitId, index) => void moveLesson(lessonId, unitId, index)} onCancel={() => setMoving("")} />
                            )}
                            {materialsFor === lessonId && (
                              <MaterialsManager locale={locale} lessonId={lessonId} lessonTitle={lesson.title[locale] || lesson.title.en} onChanged={onLessonsChanged} />
                            )}
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </li>
              );
            })}
          </ol>
          <form className="co-form co-card" onSubmit={(event) => void createUnit(event)}>
            <strong><Plus size={16} aria-hidden /> {t(`New unit in ${yearLabel("en", year)}`, `وحدة جديدة في ${yearLabel("ar", year)}`)}</strong>
            <div className="co-fields">
              <label>{t("Title in English", "العنوان بالإنجليزي")}<input lang="en" dir="ltr" required maxLength={120} value={newUnit.en} onChange={(event) => setNewUnit({ ...newUnit, en: event.target.value })} placeholder="Unit 2" /></label>
              <label>{t("Title in Arabic", "العنوان بالعربي")}<input lang="ar" dir="rtl" required maxLength={120} value={newUnit.ar} onChange={(event) => setNewUnit({ ...newUnit, ar: event.target.value })} placeholder="الوحدة ٢" /></label>
            </div>
            <div className="co-actions"><button type="submit" className="button button-small button-primary" disabled={busy}>{t("Create unit", "أنشئ الوحدة")}</button></div>
          </form>
        </>
      )}
      {confirmDialog}
    </div>
  );
}

/** Keyboard and phone friendly alternative to dragging: pick a unit and a position, then move. */
function MoveMenu({ locale, lessonId, units, fromUnit, fromIndex, busy, onMove, onCancel }: {
  locale: Locale; lessonId: string; units: Unit[]; fromUnit: string; fromIndex: number; busy: boolean;
  onMove: (unitId: string, index: number) => void; onCancel: () => void;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [unitId, setUnitId] = useState(fromUnit);
  const [position, setPosition] = useState(fromIndex + 1);
  const target = units.find((unit) => unit.id === unitId);
  const others = target ? target.lessonIds.filter((id) => id !== lessonId).length : 0;
  const slots = Array.from({ length: others + 1 }, (_, slot) => slot + 1);
  const chosen = Math.min(position, others + 1);
  const unchanged = unitId === fromUnit && chosen === fromIndex + 1;
  const idUnit = useId();
  const idPos = useId();
  return (
    <div className="co-move" role="group" aria-label={t("Move lesson", "نقل الدرس")}>
      <label htmlFor={idUnit}>{t("Unit", "الوحدة")}
        <select id={idUnit} value={unitId} onChange={(event) => { setUnitId(event.target.value); setPosition(1); }}>
          {units.map((unit) => <option key={unit.id} value={unit.id}>{pick(unit.title, locale)}</option>)}
        </select>
      </label>
      <label htmlFor={idPos}>{t("Position", "الترتيب")}
        <select id={idPos} value={chosen} onChange={(event) => setPosition(Number(event.target.value))}>
          {slots.map((slot) => <option key={slot} value={slot}>{new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en").format(slot)}{slot === 1 ? ` · ${t("first", "الأول")}` : slot === slots.length ? ` · ${t("last", "الأخير")}` : ""}</option>)}
        </select>
      </label>
      <div className="co-actions">
        <button type="button" className="button button-small button-primary" disabled={busy || unchanged} onClick={() => onMove(unitId, chosen - 1)}>{t("Move", "انقل")}</button>
        <button type="button" className="button button-small button-outline" onClick={onCancel}>{t("Cancel", "إلغاء")}</button>
      </div>
    </div>
  );
}
