"use client";

import { Download, ExternalLink, Loader2, Minus, Plus, RotateCcw, X, ZoomIn } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { localized, type Locale } from "../../lib/content";
import "./player.css";
import "./lesson-materials.css";

/** Kept for callers: the stamp itself (ID + time) is drawn by the server into the file, so the viewer adds no second overlay. */
export type ViewerWatermark = { id: string; label?: string };

const maxZoom = 6;
const doubleTapZoom = 2.5;
const keyStep = 1.25;

/**
 * Full-screen zoom view of one image. The picture is the stamped copy the server already made (the stamp is part of
 * the pixels, so there is nothing to overlay). Wheel / pinch to zoom, drag to pan, double-click or double-tap to toggle,
 * keys + - 0 Esc and the arrows. Focus stays inside the dialog and goes back to the thumbnail when it closes.
 * The stage is forced left-to-right: pan maths is in screen pixels and must not flip with the page direction.
 */
function ImageZoom({ locale, src, title, onClose }: { locale: Locale; src: string; title: string; onClose: () => void }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const view = useRef({ scale: 1, x: 0, y: 0 });
  const [shown, setShown] = useState({ scale: 1, x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ distance: number; scale: number } | null>(null);
  const lastTap = useRef({ time: 0, x: 0, y: 0 });
  const moved = useRef(false);
  const lastType = useRef("mouse");

  // Keeps at least part of the picture on screen: when it is smaller than the stage on an axis it stays centred.
  const apply = useCallback((scale: number, x: number, y: number) => {
    const stage = stageRef.current, image = imageRef.current;
    if (!stage || !image) return;
    const next = Math.min(maxZoom, Math.max(1, scale));
    const limitX = Math.max(0, (image.offsetWidth * next - stage.clientWidth) / 2);
    const limitY = Math.max(0, (image.offsetHeight * next - stage.clientHeight) / 2);
    const value = { scale: next, x: Math.min(limitX, Math.max(-limitX, x)), y: Math.min(limitY, Math.max(-limitY, y)) };
    view.current = value;
    setShown(value);
  }, []);

  // Zooms so the point under (clientX, clientY) stays where it is.
  const zoomAt = useCallback((factor: number, clientX?: number, clientY?: number, absolute?: number) => {
    const stage = stageRef.current;
    if (!stage) return;
    const box = stage.getBoundingClientRect();
    const px = (clientX ?? box.left + box.width / 2) - (box.left + box.width / 2);
    const py = (clientY ?? box.top + box.height / 2) - (box.top + box.height / 2);
    const { scale, x, y } = view.current;
    const next = Math.min(maxZoom, Math.max(1, absolute ?? scale * factor));
    const ratio = next / scale;
    apply(next, px - (px - x) * ratio, py - (py - y) * ratio);
  }, [apply]);

  const toggleAt = useCallback((clientX: number, clientY: number) => {
    if (view.current.scale > 1.05) apply(1, 0, 0);
    else zoomAt(1, clientX, clientY, doubleTapZoom);
  }, [apply, zoomAt]);

  useLayoutEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      opener?.focus?.();
    };
  }, []);

  // The wheel listener must be native and non-passive, or the page scrolls behind the dialog.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 33 : 1;
      zoomAt(Math.exp(-event.deltaY * unit * (event.ctrlKey ? 0.01 : 0.0018)), event.clientX, event.clientY);
    };
    stage.addEventListener("wheel", wheel, { passive: false });
    return () => stage.removeEventListener("wheel", wheel);
  }, [zoomAt]);

  // Keep the picture inside the stage when the window turns or resizes.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new ResizeObserver(() => apply(view.current.scale, view.current.x, view.current.y));
    observer.observe(stage);
    return () => observer.disconnect();
  }, [apply]);

  const closeNow = useRef(onClose);
  closeNow.current = onClose;
  // Listens on the document, so the keys work whichever element inside (or after a click on the picture, none) has focus.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
    const pan = 60;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeNow.current(); return; }
    if (event.key === "Tab") {
      const focusable = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>("button:not([disabled]), a[href]") ?? []);
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      else if (!dialogRef.current?.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
      return;
    }
    const { scale, x, y } = view.current;
    if (event.key === "+" || event.key === "=") { event.preventDefault(); zoomAt(keyStep); }
    else if (event.key === "-" || event.key === "_") { event.preventDefault(); zoomAt(1 / keyStep); }
    else if (event.key === "0") { event.preventDefault(); apply(1, 0, 0); }
    else if (event.key === "ArrowLeft" && scale > 1) { event.preventDefault(); apply(scale, x + pan, y); }
    else if (event.key === "ArrowRight" && scale > 1) { event.preventDefault(); apply(scale, x - pan, y); }
    else if (event.key === "ArrowUp" && scale > 1) { event.preventDefault(); apply(scale, x, y + pan); }
    else if (event.key === "ArrowDown" && scale > 1) { event.preventDefault(); apply(scale, x, y - pan); }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [apply, zoomAt]);

  const onPointerDown = (event: React.PointerEvent) => {
    if (event.button > 0) return;
    lastType.current = event.pointerType;
    stageRef.current?.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    moved.current = false;
    if (pointers.current.size === 2) {
      const [a, b] = Array.from(pointers.current.values());
      gesture.current = { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, scale: view.current.scale };
    }
    setDragging(true);
  };
  const onPointerMove = (event: React.PointerEvent) => {
    const old = pointers.current.get(event.pointerId);
    if (!old) return;
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    if (pointers.current.size >= 2 && gesture.current) {
      const [a, b] = Array.from(pointers.current.values());
      const distance = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      moved.current = true;
      zoomAt(1, (a.x + b.x) / 2, (a.y + b.y) / 2, gesture.current.scale * (distance / gesture.current.distance));
      return;
    }
    const dx = point.x - old.x, dy = point.y - old.y;
    if (Math.abs(dx) + Math.abs(dy) > 0) moved.current = moved.current || Math.hypot(dx, dy) > 2;
    if (view.current.scale > 1) apply(view.current.scale, view.current.x + dx, view.current.y + dy);
  };
  const onPointerUp = (event: React.PointerEvent) => {
    const had = pointers.current.delete(event.pointerId);
    if (pointers.current.size < 2) gesture.current = null;
    if (!pointers.current.size) setDragging(false);
    if (!had || event.type === "pointercancel" || moved.current || event.pointerType === "mouse") return;
    // A touch or pen tap that did not drag: two within 320 ms and 30 px toggle the zoom (the mouse uses onDoubleClick).
    const now = event.timeStamp, tap = lastTap.current;
    if (now - tap.time < 320 && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) < 30) {
      lastTap.current = { time: 0, x: 0, y: 0 };
      toggleAt(event.clientX, event.clientY);
    } else {
      lastTap.current = { time: now, x: event.clientX, y: event.clientY };
    }
  };

  return createPortal(
    <div className="mat-zoom" role="dialog" aria-modal="true" aria-label={t(`Zoom: ${title}`, `تكبير: ${title}`)} ref={dialogRef} dir={locale === "ar" ? "rtl" : "ltr"}>
      <div className="mat-zoom-bar">
        <strong className="mat-zoom-title"><bdi>{title}</bdi></strong>
        <span className="mat-zoom-actions">
          <button type="button" className="mat-zoom-btn" onClick={() => zoomAt(1 / keyStep)} aria-label={t("Zoom out", "تصغير")} title={t("Zoom out (−)", "تصغير (−)")}><Minus size={18} aria-hidden /></button>
          <span className="mat-zoom-level" role="status" aria-live="polite">{Math.round(shown.scale * 100)}%</span>
          <button type="button" className="mat-zoom-btn" onClick={() => zoomAt(keyStep)} aria-label={t("Zoom in", "تكبير")} title={t("Zoom in (+)", "تكبير (+)")}><Plus size={18} aria-hidden /></button>
          <button type="button" className="mat-zoom-btn" onClick={() => apply(1, 0, 0)} aria-label={t("Fit to screen", "ضبط على الشاشة")} title={t("Fit to screen (0)", "ضبط على الشاشة (0)")}><RotateCcw size={18} aria-hidden /></button>
          <button type="button" className="mat-zoom-btn mat-zoom-close" ref={closeRef} onClick={onClose} aria-label={t("Close", "إغلاق")} title={t("Close (Esc)", "إغلاق (Esc)")}><X size={18} aria-hidden /></button>
        </span>
      </div>
      <div
        className={`mat-zoom-stage${shown.scale > 1 ? " mat-zoom-zoomed" : ""}${dragging ? " mat-zoom-dragging" : ""}`}
        dir="ltr" ref={stageRef}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
        onDoubleClick={(event) => { if (lastType.current === "mouse") toggleAt(event.clientX, event.clientY); }}
        onContextMenu={(event) => event.preventDefault()}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img ref={imageRef} src={src} alt={title} draggable={false}
          style={{ transform: `translate(${shown.x}px, ${shown.y}px) scale(${shown.scale})` }}
          onLoad={() => apply(1, 0, 0)} />
      </div>
      <p className="mat-zoom-hint">{t("Scroll or pinch to zoom, drag to move, double-click to zoom in or out. Esc closes.", "اسحب بالإصبع أو العجلة للتكبير، واسحب الصورة عشان تحرّكها، ودوس مرتين للتكبير أو التصغير. Esc للإغلاق.")}</p>
    </div>,
    document.body,
  );
}

/**
 * In-page viewer for one material file. Both kinds are fetched once with the cookie and shown from a blob: URL (PDFs
 * because the site forbids framing its own URLs; images so the page and the zoom view share one download instead of
 * stamping the picture twice). The server has already stamped the bytes; click the image to zoom.
 */
export function MaterialViewer({ locale, kind, title, viewSrc, downloadSrc, onClose }: {
  locale: Locale;
  kind: "pdf" | "image";
  title: string;
  viewSrc: string;
  downloadSrc: string;
  watermark: ViewerWatermark;
  onClose: () => void;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [blobUrl, setBlobUrl] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    setState("loading");
    setBlobUrl("");
    const controller = new AbortController();
    let created = "";
    fetch(viewSrc, { credentials: "same-origin", cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        created = URL.createObjectURL(await response.blob());
        setBlobUrl(created);
        setState("ready");
      })
      .catch(() => { if (!controller.signal.aborted) setState("failed"); });
    return () => {
      controller.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [kind, viewSrc]);

  return (
    <div className="mat-viewer" role="region" aria-label={title}>
      <div className="mat-viewer-bar">
        <strong><bdi>{title}</bdi></strong>
        <span className="mat-viewer-actions">
          {kind === "pdf" && blobUrl && (
            <a className="button button-small button-outline" href={blobUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={15} aria-hidden />{t("Open full screen", "افتح بملء الشاشة")}
            </a>
          )}
          <a className="button button-small button-outline" href={downloadSrc} download>
            <Download size={15} aria-hidden />{t("Download", "تحميل")}
          </a>
          <button type="button" className="button button-small button-outline" onClick={onClose}><X size={15} aria-hidden />{t("Close", "إغلاق")}</button>
        </span>
      </div>
      {state === "loading" && <p role="status" className="mat-loading"><Loader2 size={16} className="mat-spin" aria-hidden /> {t("Preparing your copy…", "جاري تجهيز نسختك…")}</p>}
      {state === "failed" && <p role="alert" className="error">{t("This file could not be opened. Check your connection and try again.", "تعذّر فتح الملف. راجع النت وحاول تاني.")}</p>}
      {kind === "image" ? (
        <div className="mat-stage" hidden={state === "failed"} onContextMenu={(event) => event.preventDefault()}>
          {blobUrl && (
            <button type="button" className="mat-stage-open" onClick={() => setZoomed(true)}
              aria-label={t("Open the picture full screen to zoom", "افتح الصورة بملء الشاشة عشان تكبّرها")}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={blobUrl} alt={title} draggable={false} onError={() => setState("failed")} />
              <span className="mat-zoom-badge" aria-hidden><ZoomIn size={15} />{t("Click to zoom", "دوس للتكبير")}</span>
            </button>
          )}
        </div>
      ) : (
        blobUrl && <iframe className="mat-pdf" src={blobUrl} title={title} />
      )}
      {zoomed && kind === "image" && blobUrl && <ImageZoom locale={locale} src={blobUrl} title={title} onClose={() => setZoomed(false)} />}
      <p className="mat-note">{t("Your ID and the time are printed on every copy. Please keep the materials to yourself.", "رقمك والوقت مطبوعين على كل نسخة. من فضلك خلّي الملفات لنفسك.")}</p>
    </div>
  );
}
