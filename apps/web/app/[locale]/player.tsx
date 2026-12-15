"use client";

/*
 * Custom lesson player.
 *
 * PROTECTION MODEL (read this before relying on any of it)
 * --------------------------------------------------------
 * Everything below is a DETERRENT, not a guarantee. It raises the effort for a casual
 * student; it cannot stop a determined one.
 *  - No native controls, no native context menu, no drag, `controlsList="nodownload ..."`,
 *    no PiP / remote playback. Anyone can still use devtools, a proxy or a browser
 *    extension to see network requests.
 *  - We never expose a direct file URL. On Chromium/Firefox playback goes through hls.js and
 *    MSE, so the <video> only has an opaque blob: URL and segments are fetched from the
 *    session-bound gateway. On Safari (native HLS) the lease URL itself is the source; it is
 *    bound to the signed-in session and expires with the playback lease (about 10 minutes),
 *    so a copied URL is useless elsewhere and soon after.
 *  - SCREEN RECORDING CANNOT BE BLOCKED BY A WEB PAGE. Browsers expose no reliable way to
 *    detect or prevent OS-level or hardware capture. Only hardware DRM (Widevine L1,
 *    PlayReady SL3000, FairPlay) negotiated through EME, with a licence server, can make
 *    captures come out black, and only on devices that support it. That needs a multi-DRM
 *    provider and encrypted CENC/CBCS packaging in the media worker. It would plug in here:
 *    hls.js `drmSystems` config (emeEnabled) in `attachHls`, and for Safari an
 *    `webkitneedkey`/`encrypted` handler for FairPlay. Until then the forensic watermark below
 *    is the real defence: a leaked recording identifies the student who made it.
 */

import Hls from "hls.js";
import {
  Check, Captions, Gauge, Loader2, Maximize, Minimize, Pause, Play, RotateCcw, RotateCw,
  Settings2, Volume1, Volume2, VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { ApiError, get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import type { StudentLesson, WatchProgress } from "./media-model";
import { createTour, seedOf, watermarkLayout } from "./watermark-layout";
import "./player.css";

type Lease = { url: string; expiresAt: string; leaseId: string; lessonId: string };
type Level = { index: number; label: string };
export type WatermarkInfo = { id: string; label?: string };

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
const HIDE_AFTER_MS = 2500;

function playbackSnapshot(video: HTMLVideoElement) {
  // Bounded by the lesson's own duration only: lessons of up to 3 h must save and resume at any position.
  const limit = video.duration;
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const bounded = (value: number) => Math.floor(Math.min(limit, Math.max(0, value)) * 1000) / 1000;
  const played = video.played;
  const ranges = Array.from({ length: Math.min(120, played.length) }, (_, index) => ({
    start: bounded(played.start(index)),
    end: bounded(played.end(index)),
  })).filter(({ start, end }) => end > start);
  const positionSeconds = bounded(video.currentTime);
  return ranges.length || positionSeconds > 0 ? { positionSeconds, ranges } : null;
}

function fmt(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/**
 * Forensic overlay, balanced to match the stamp on images and PDFs: one slowly drifting label (student ID + time,
 * ~38 %) and faint (~13 %) static copies spread evenly over the WHOLE frame so cropping a corner does not remove the mark.
 * Size, spacing and the number of copies follow the player's measured size (see watermark-layout.ts), so a small window
 * looks like the full-screen one instead of crowding. Same wording and typography as the materials; no name or email.
 * The label moves with a CSS transform transition and updates its text through a ref; copies re-lay out only on resize.
 */
function ForensicWatermark({ info }: { info: WatermarkInfo }) {
  const frameRef = useRef<HTMLDivElement>(null);
  const tagRef = useRef<HTMLElement>(null);
  const sizeRef = useRef({ width: 0, height: 0 });
  const text = info.label ?? info.id;
  const [faintText] = useState(() => `${text} · ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const seed = useMemo(() => seedOf(text), [text]);
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    // Sizes are rounded to 8 px so a window drag does not re-lay out on every pixel.
    const measure = () => {
      const width = Math.round(frame.clientWidth / 8) * 8, height = Math.round(frame.clientHeight / 8) * 8;
      sizeRef.current = { width: frame.clientWidth, height: frame.clientHeight };
      setSize((old) => (old.width === width && old.height === height ? old : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);
  const layout = useMemo(() => (size.width > 0 && size.height > 0 ? watermarkLayout(size.width, size.height, faintText.length, seed) : null), [size, faintText, seed]);
  const tagFont = layout?.tagFont ?? 14.4;
  useEffect(() => {
    const tag = tagRef.current;
    if (!tag) return;
    let timer = 0;
    const tour = createTour(seed);
    const stamp = () => `${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`;
    const place = () => {
      const { width, height } = sizeRef.current;
      const spot = tour(width, height, tag.offsetWidth, tag.offsetHeight);
      tag.style.setProperty("--wx", `${Math.round(spot.x)}px`);
      tag.style.setProperty("--wy", `${Math.round(spot.y)}px`);
    };
    const hop = () => {
      tag.textContent = `${text} · ${stamp()}`;
      place();
      timer = window.setTimeout(hop, 6000 + Math.random() * 3000);
    };
    tag.textContent = `${text} · ${stamp()}`;
    timer = window.setTimeout(hop, 2500);
    return () => window.clearTimeout(timer);
  }, [text, seed]);
  return (
    <div className="sv-wm" aria-hidden ref={frameRef}>
      {layout?.spots.map((spot, index) => (
        <bdi key={index} dir="ltr" className="sv-wm-faint" style={{ left: `${spot.x}px`, top: `${spot.y}px`, fontSize: `${layout.faintFont}px` }}>{faintText}</bdi>
      ))}
      <bdi ref={tagRef} dir="ltr" className="sv-wm-tag" style={{ fontSize: `${tagFont}px` }} />
    </div>
  );
}

/**
 * The player surface. Owns HLS attachment and all controls; lease and progress logic stay with the
 * caller (`Player`, `LessonPreview`). `resumeRef` is read on every (re)attach.
 */
export function SecureVideo({
  locale, src, title, watermark, resumeRef, videoRef: externalRef, error, onFail, onRetry, completed, superseded, onTakeOver, autoplayRef, children,
}: {
  locale: Locale;
  src: string;
  title: string;
  watermark: WatermarkInfo;
  resumeRef?: RefObject<number>;
  videoRef?: RefObject<HTMLVideoElement | null>;
  error?: string;
  onFail: (message: string) => void;
  onRetry: () => void;
  completed?: boolean;
  /** Another device took over this student's playback: pause and offer "Play here". */
  superseded?: boolean;
  onTakeOver?: () => void;
  /** Set to true before swapping the source to start playing as soon as the new source is ready. */
  autoplayRef?: RefObject<boolean>;
  /** Optional <track> elements, so captions can be added without changing the player. */
  children?: ReactNode;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const ownRef = useRef<HTMLVideoElement>(null);
  const videoRef = (externalRef ?? ownRef) as RefObject<HTMLVideoElement | null>;
  const wrapRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const firstLoad = useRef(true);
  const hideTimer = useRef(0);
  const tapTimer = useRef(0);
  const lastTap = useRef({ time: 0, x: 0 });
  const dragging = useRef(false);

  const [paused, setPaused] = useState(true);
  const [loading, setLoading] = useState(true);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [levels, setLevels] = useState<Level[]>([]);
  const [level, setLevel] = useState(-1);
  const [liveLevel, setLiveLevel] = useState(-1);
  const [menu, setMenu] = useState<"speed" | "quality" | null>(null);
  const [active, setActive] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  // CSS "immersive" mode: fallback where the wrapper cannot use the Fullscreen API (iPhone Safari).
  const [immersive, setImmersive] = useState(false);
  const pushed = useRef(false);
  const [hover, setHover] = useState<{ x: number; time: number } | null>(null);
  const [prompt, setPrompt] = useState(0);
  const [skipFlash, setSkipFlash] = useState<{ side: "back" | "fwd"; n: number } | null>(null);
  const [hasCaptions, setHasCaptions] = useState(false);
  const [captionsOn, setCaptionsOn] = useState(false);

  const video = () => videoRef.current;

  const poke = useCallback(() => {
    setActive(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setActive(false), HIDE_AFTER_MS);
  }, []);
  const lastPoke = useRef(0);
  const pokeThrottled = useCallback(() => {
    const now = performance.now();
    if (now - lastPoke.current < 250) return;
    lastPoke.current = now;
    poke();
  }, [poke]);
  useEffect(() => () => { window.clearTimeout(hideTimer.current); window.clearTimeout(tapTimer.current); }, []);

  // Controls stay visible while paused, while a menu is open and while the seek bar is dragged.
  const showChrome = active || paused || menu !== null || Boolean(error);
  const chromeRef = useRef(showChrome);
  chromeRef.current = showChrome;
  const syncRef = useRef<(force?: boolean) => void>(() => undefined);
  // The seek bar and clock only matter while the controls are visible: refresh them once when they appear.
  useEffect(() => { if (showChrome) syncRef.current(true); }, [showChrome]);
  const localeRef = useRef(locale);
  localeRef.current = locale;

  // ---- source attach (lease + HLS). Behaviour identical to the previous player. ----
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !src) return;
    const failure = () => onFail(localeRef.current === "ar" ? "تعذّر تشغيل الفيديو. افتح الدرس مرة أخرى." : "The video could not play. Open the lesson again.");
    const loaded = () => {
      if (autoplayRef?.current) { autoplayRef.current = false; void el.play().catch(() => undefined); }
      const position = resumeRef?.current ?? 0;
      if (!(position > 0.25 && position < el.duration - 0.5)) return;
      if (firstLoad.current && position > 5) setPrompt(position);
      else el.currentTime = position;
      firstLoad.current = false;
    };
    const markFirst = () => { if (firstLoad.current) firstLoad.current = false; };
    el.addEventListener("loadedmetadata", loaded, { once: true });
    // Prefer hls.js (MSE): the <video> then only holds an opaque blob: URL and the quality menu works.
    // Recent Chrome also answers canPlayType for HLS, so checking native support first would expose the
    // playlist URL there. Native HLS is the fallback for browsers without MSE (iPhone Safari).
    if (!Hls.isSupported() && el.canPlayType("application/vnd.apple.mpegurl")) {
      // Native HLS: the lease URL is the only source. Session-bound and short-lived.
      el.src = src;
      el.addEventListener("error", failure);
      return () => {
        markFirst();
        el.removeEventListener("loadedmetadata", loaded);
        el.removeEventListener("error", failure);
        el.removeAttribute("src");
        el.load();
      };
    }
    if (!Hls.isSupported()) {
      failure();
      return () => el.removeEventListener("loadedmetadata", loaded);
    }
    // DRM would be configured on this constructor (drmSystems / emeEnabled). See file header.
    // Modest buffering keeps memory and network work low on phones; ABR starts automatically and never exceeds
    // the size of the player.
    const hls = new Hls({
      lowLatencyMode: false,
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      maxBufferSize: 30 * 1000 * 1000,
      backBufferLength: 30,
      startLevel: -1,
      capLevelToPlayerSize: true,
    });
    hlsRef.current = hls;
    let recovered = false;
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) { recovered = true; hls.recoverMediaError(); return; }
      failure();
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      const list = hls.levels
        .map((item, index) => ({ index, label: item.height ? `${item.height}p` : `${Math.round(item.bitrate / 1000)} kbps`, height: item.height }))
        .sort((a, b) => b.height - a.height);
      setLevels(list.map(({ index, label }) => ({ index, label })));
    });
    hls.on(Hls.Events.LEVEL_SWITCHED, (_e, data) => setLiveLevel(data.level));
    hls.attachMedia(el);
    hls.loadSource(src);
    return () => {
      markFirst();
      el.removeEventListener("loadedmetadata", loaded);
      hls.destroy();
      hlsRef.current = null;
      setLevels([]);
      setLevel(-1);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  // ---- element state mirrors ----
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    let lastSync = 0;
    const sync = (force = false) => {
      const now = performance.now();
      // timeupdate/progress can burst: keep React updates to about 4 Hz, and none while the controls are hidden.
      if (!force && (!chromeRef.current || now - lastSync < 240)) return;
      lastSync = now;
      setTime(el.currentTime);
      setDuration(Number.isFinite(el.duration) ? el.duration : 0);
      let end = 0;
      for (let i = 0; i < el.buffered.length; i++) if (el.buffered.start(i) <= el.currentTime + 0.5) end = Math.max(end, el.buffered.end(i));
      setBuffered(end);
    };
    const on = (name: string, fn: () => void) => { el.addEventListener(name, fn); return () => el.removeEventListener(name, fn); };
    const offs = [
      on("timeupdate", () => sync()), on("progress", () => sync()), on("durationchange", () => sync(true)), on("loadedmetadata", () => sync(true)), on("seeked", () => sync(true)),
      on("play", () => { setPaused(false); setPrompt(0); poke(); }),
      on("pause", () => setPaused(true)),
      on("ended", () => setPaused(true)),
      on("waiting", () => setLoading(true)),
      on("seeking", () => setLoading(true)),
      on("loadstart", () => setLoading(true)),
      on("canplay", () => setLoading(false)),
      on("playing", () => setLoading(false)),
      on("volumechange", () => { setVolume(el.volume); setMuted(el.muted); }),
      on("ratechange", () => setRate(el.playbackRate)),
    ];
    const tracks = el.textTracks;
    const trackSync = () => setHasCaptions(tracks.length > 0);
    tracks.addEventListener?.("addtrack", trackSync);
    trackSync();
    syncRef.current = sync;
    sync(true);
    return () => { offs.forEach((off) => off()); tracks.removeEventListener?.("addtrack", trackSync); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, poke]);

  useEffect(() => {
    const change = () => setFullscreen(document.fullscreenElement === wrapRef.current);
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, []);

  useEffect(() => {
    if (!immersive) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const popped = () => { pushed.current = false; setImmersive(false); };
    window.addEventListener("popstate", popped);
    try { void (screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }).lock?.("landscape")?.catch(() => undefined); } catch { /* unsupported */ }
    return () => {
      window.removeEventListener("popstate", popped);
      document.body.style.overflow = previous;
      try { screen.orientation.unlock(); } catch { /* unsupported */ }
    };
  }, [immersive]);

  function enterImmersive() {
    // One history entry so the browser back gesture leaves immersive mode instead of the page.
    try { history.pushState({ ...(history.state ?? {}), svImmersive: true }, ""); pushed.current = true; } catch { /* ignore */ }
    setImmersive(true);
  }
  function exitImmersive() {
    if (pushed.current) { history.back(); return; } // popstate handler clears the state
    setImmersive(false);
  }

  useEffect(() => {
    if (!menu) return;
    const close = (event: PointerEvent) => { if (!(event.target as Element).closest?.("[data-sv-menu]")) setMenu(null); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [menu]);

  // ---- actions ----
  function applyResume(to: number) {
    const el = video();
    if (!el) return;
    el.currentTime = to;
    setPrompt(0);
    void el.play().catch(() => undefined);
  }
  function togglePlay() {
    const el = video();
    if (!el) return;
    if (superseded) return;
    if (prompt && el.paused) { applyResume(prompt); return; }
    if (el.paused) void el.play().catch(() => undefined); else el.pause();
  }
  function seekBy(delta: number, flash = true) {
    const el = video();
    if (!el || !Number.isFinite(el.duration)) return;
    el.currentTime = Math.min(el.duration, Math.max(0, el.currentTime + delta));
    setPrompt(0);
    if (flash && Math.abs(delta) >= 10) setSkipFlash({ side: delta < 0 ? "back" : "fwd", n: Date.now() });
  }
  function toggleMute() { const el = video(); if (el) el.muted = !el.muted; }
  function toggleFullscreen() {
    const wrap = wrapRef.current as (HTMLDivElement & { webkitRequestFullscreen?: () => void }) | null;
    if (document.fullscreenElement) { void document.exitFullscreen(); return; }
    if (immersive) { exitImmersive(); return; }
    if (wrap?.requestFullscreen) void wrap.requestFullscreen().catch(() => undefined);
    else if (wrap?.webkitRequestFullscreen) wrap.webkitRequestFullscreen();
    // iPhone Safari: no element fullscreen. Never use video.webkitEnterFullscreen() (it drops the
    // watermark); use the CSS immersive mode instead.
    else enterImmersive();
  }
  function setSpeed(next: number) { const el = video(); if (el) el.playbackRate = next; setMenu(null); }
  function setQuality(index: number) { if (hlsRef.current) hlsRef.current.currentLevel = index; setLevel(index); setMenu(null); }
  function toggleCaptions() {
    const el = video();
    if (!el) return;
    const next = !captionsOn;
    Array.from(el.textTracks).forEach((track, i) => { track.mode = next && i === 0 ? "showing" : "disabled"; });
    setCaptionsOn(next);
  }

  // ---- seek bar ----
  function timeAt(clientX: number) {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect || !duration) return { ratio: 0, x: 0 };
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return { ratio, x: ratio * rect.width };
  }
  function barDown(event: ReactPointerEvent<HTMLDivElement>) {
    dragging.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    barMove(event);
    poke();
  }
  function barMove(event: ReactPointerEvent<HTMLDivElement>) {
    const { ratio, x } = timeAt(event.clientX);
    setHover({ x, time: ratio * duration });
    if (dragging.current && video()) { video()!.currentTime = ratio * duration; setTime(ratio * duration); setPrompt(0); }
  }
  function barUp(event: ReactPointerEvent<HTMLDivElement>) {
    dragging.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  // ---- keyboard ----
  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (target.matches("input")) return;
    if ((event.key === " " || event.key === "Enter") && target.matches("button")) { poke(); return; }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const el = video();
    let handled = true;
    switch (event.key) {
      case " ": case "k": case "K": togglePlay(); break;
      case "f": case "F": toggleFullscreen(); break;
      case "m": case "M": toggleMute(); break;
      case "c": case "C": if (hasCaptions) toggleCaptions(); break;
      case "j": case "J": seekBy(-10); break;
      case "l": case "L": seekBy(10); break;
      // The seek bar is always left-to-right (like YouTube in Arabic), so Left is always "back".
      case "ArrowLeft": seekBy(-5, false); break;
      case "ArrowRight": seekBy(5, false); break;
      case "ArrowUp": if (el) el.volume = Math.min(1, el.volume + 0.05); break;
      case "ArrowDown": if (el) el.volume = Math.max(0, el.volume - 0.05); break;
      case "Home": if (el) el.currentTime = 0; break;
      case "End": if (el && Number.isFinite(el.duration)) el.currentTime = el.duration; break;
      case "Escape": if (menu) setMenu(null); else if (immersive) exitImmersive(); else handled = false; break;
      default: handled = false;
    }
    if (handled) { event.preventDefault(); poke(); }
  }

  // ---- surface taps: click toggles, double click = fullscreen, touch double tap = +/-10 s ----
  function surfaceUp(event: ReactPointerEvent<HTMLDivElement>) {
    wrapRef.current?.focus({ preventScroll: true });
    if (menu) { setMenu(null); return; }
    if (event.pointerType !== "touch") { togglePlay(); return; }
    const rect = event.currentTarget.getBoundingClientRect();
    const now = Date.now();
    const half = event.clientX - rect.left < rect.width / 2 ? "back" : "fwd";
    const prev = lastTap.current;
    const prevHalf = prev.x - rect.left < rect.width / 2 ? "back" : "fwd";
    if (now - prev.time < 300 && prevHalf === half) {
      window.clearTimeout(tapTimer.current);
      lastTap.current = { time: 0, x: 0 };
      seekBy(half === "back" ? -10 : 10);
      poke();
      return;
    }
    lastTap.current = { time: now, x: event.clientX };
    window.clearTimeout(tapTimer.current);
    tapTimer.current = window.setTimeout(() => {
      if (!showChrome || paused) { poke(); if (paused) togglePlay(); } else setActive(false);
    }, 260);
  }

  const percent = (value: number) => (duration > 0 ? Math.min(100, Math.max(0, (value / duration) * 100)) : 0);
  const done = completed || (duration > 0 && time / duration >= 0.9);
  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  const levelLabel = level === -1
    ? `${t("Auto", "تلقائي")}${liveLevel >= 0 && levels.length ? ` (${levels.find((l) => l.index === liveLevel)?.label ?? ""})` : ""}`
    : levels.find((l) => l.index === level)?.label ?? "";
  const valueText = `${fmt(time)} ${t("of", "من")} ${fmt(duration)}`;

  return (
    <div
      ref={wrapRef}
      className={`sv${showChrome ? " sv-active" : ""}${paused ? " sv-paused" : ""}${fullscreen || immersive ? " sv-full" : ""}${immersive ? " sv-immersive" : ""}`}
      role="group"
      aria-label={title}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onPointerMove={(event) => { if (event.pointerType !== "touch") pokeThrottled(); }}
      onPointerLeave={() => { if (!paused) setActive(false); }}
      // Deterrents only: hide the browser menu (no "Save video as"), and block drag-to-desktop.
      onContextMenu={(event) => event.preventDefault()}
      onDragStart={(event) => event.preventDefault()}
    >
      <video
        ref={videoRef as RefObject<HTMLVideoElement>}
        className="sv-video"
        playsInline
        {...{ "webkit-playsinline": "" }}
        preload="metadata"
        controlsList="nodownload noplaybackrate noremoteplayback"
        disablePictureInPicture
        disableRemotePlayback
        draggable={false}
        aria-label={title}
        onContextMenu={(event) => event.preventDefault()}
      >
        {children}
      </video>

      <ForensicWatermark info={watermark} />

      <div className="sv-surface" onPointerUp={surfaceUp} aria-hidden />

      {skipFlash && (
        <div key={skipFlash.n} className={`sv-flash sv-flash-${skipFlash.side}`} aria-hidden>
          {skipFlash.side === "back" ? <RotateCcw size={26} /> : <RotateCw size={26} />}<span>10</span>
        </div>
      )}

      {loading && !error && !superseded && <div className="sv-spinner" role="status" aria-label={t("Loading", "جاري التحميل")}><Loader2 size={44} aria-hidden /></div>}

      {superseded && (
        <div className="sv-error sv-superseded" role="alertdialog" aria-label={t("Playing on another device", "يعمل على جهاز آخر")}>
          <p>{t("This lesson is now playing on another device.", "هذا الدرس يعمل الآن على جهاز آخر.")}</p>
          <button type="button" className="sv-pill sv-pill-main" onClick={onTakeOver} autoFocus><Play size={16} aria-hidden />{t("Play here", "شغّله هنا")}</button>
        </div>
      )}

      {paused && !loading && !error && !prompt && !superseded && (
        <button type="button" className="sv-big" onClick={togglePlay} aria-label={t("Play", "تشغيل")}><Play size={34} aria-hidden /></button>
      )}

      {prompt > 0 && !error && !superseded && (
        <div className="sv-prompt" role="dialog" aria-label={t("Resume playback", "استكمال المشاهدة")}>
          <p>{t("Pick up where you left off?", "تكمّل من حيث وقفت؟")}</p>
          <div>
            <button type="button" className="sv-pill sv-pill-main" onClick={() => applyResume(prompt)} autoFocus>
              {t("Resume from", "كمّل من")} <bdi dir="ltr">{fmt(prompt)}</bdi>
            </button>
            <button type="button" className="sv-pill" onClick={() => applyResume(0)}>{t("Start over", "ابدأ من الأول")}</button>
          </div>
        </div>
      )}

      {error && (
        <div className="sv-error" role="alert">
          <p>{error}</p>
          <button type="button" className="sv-pill sv-pill-main" onClick={onRetry}><RotateCcw size={16} aria-hidden />{t("Retry", "حاول تاني")}</button>
        </div>
      )}

      <div className="sv-controls" data-sv-menu>
        <div
          ref={barRef}
          className="sv-bar"
          dir="ltr"
          role="slider"
          tabIndex={0}
          aria-label={t("Seek", "التقدّم في الفيديو")}
          aria-valuemin={0}
          aria-valuemax={Math.max(0, Math.floor(duration))}
          aria-valuenow={Math.floor(time)}
          aria-valuetext={valueText}
          onPointerDown={barDown}
          onPointerMove={barMove}
          onPointerUp={barUp}
          onPointerCancel={barUp}
          onPointerLeave={() => { if (!dragging.current) setHover(null); }}
        >
          <div className="sv-track">
            <div className="sv-buffered" style={{ width: `${percent(buffered)}%` }} />
            <div className="sv-played" style={{ width: `${percent(time)}%` }} />
            <span className={`sv-tick${done ? " sv-tick-done" : ""}`} style={{ left: "90%" }} title={t("Counts as completed", "يُحسب كمكتمل")}>
              {done && <Check size={10} aria-hidden />}
            </span>
          </div>
          <div className="sv-thumb" style={{ left: `${percent(time)}%` }} />
          {hover && <div className="sv-tip" style={{ left: hover.x }} aria-hidden>{fmt(hover.time)}</div>}
        </div>

        <div className="sv-row">
          <button type="button" className="sv-btn" onClick={togglePlay} aria-label={paused ? t("Play", "تشغيل") : t("Pause", "إيقاف مؤقت")}>
            {paused ? <Play size={22} aria-hidden /> : <Pause size={22} aria-hidden />}
          </button>
          <button type="button" className="sv-btn sv-skip" onClick={() => seekBy(-10)} aria-label={t("Back 10 seconds", "رجوع ١٠ ثواني")}>
            <RotateCcw size={21} aria-hidden /><span aria-hidden>10</span>
          </button>
          <button type="button" className="sv-btn sv-skip" onClick={() => seekBy(10)} aria-label={t("Forward 10 seconds", "تقدّم ١٠ ثواني")}>
            <RotateCw size={21} aria-hidden /><span aria-hidden>10</span>
          </button>
          <div className="sv-volume">
            <button type="button" className="sv-btn" onClick={toggleMute} aria-label={muted ? t("Unmute", "إلغاء الكتم") : t("Mute", "كتم")}>
              <VolumeIcon size={22} aria-hidden />
            </button>
            <input
              type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume}
              aria-label={t("Volume", "مستوى الصوت")}
              onChange={(event) => { const el = video(); if (el) { el.muted = false; el.volume = Number(event.target.value); } }}
            />
          </div>
          <span className="sv-time" dir="ltr"><bdi>{fmt(time)}</bdi> / <bdi>{fmt(duration)}</bdi></span>
          {done && <span className="sv-done"><Check size={13} aria-hidden />{t("Completed", "مكتمل")}</span>}
          <span className="sv-spacer" />

          {hasCaptions && (
            <button type="button" className={`sv-btn${captionsOn ? " sv-on" : ""}`} onClick={toggleCaptions} aria-pressed={captionsOn} aria-label={t("Captions", "الترجمة")}>
              <Captions size={22} aria-hidden />
            </button>
          )}

          <div className="sv-menu-wrap" data-sv-menu>
            <button type="button" className="sv-btn sv-text" onClick={() => setMenu(menu === "speed" ? null : "speed")} aria-haspopup="menu" aria-expanded={menu === "speed"} aria-label={`${t("Playback speed", "سرعة التشغيل")}: ${rate}x`}>
              <Gauge size={20} aria-hidden /><span dir="ltr">{rate}x</span>
            </button>
            {menu === "speed" && (
              <div className="sv-menu" role="menu" aria-label={t("Playback speed", "سرعة التشغيل")}>
                {SPEEDS.map((speed) => (
                  <button key={speed} type="button" role="menuitemradio" aria-checked={rate === speed} onClick={() => setSpeed(speed)} autoFocus={rate === speed}>
                    <span dir="ltr">{speed === 1 ? `1x ${t("Normal", "عادي")}` : `${speed}x`}</span>{rate === speed && <Check size={15} aria-hidden />}
                  </button>
                ))}
              </div>
            )}
          </div>

          {levels.length > 1 && (
            <div className="sv-menu-wrap" data-sv-menu>
              <button type="button" className="sv-btn sv-text" onClick={() => setMenu(menu === "quality" ? null : "quality")} aria-haspopup="menu" aria-expanded={menu === "quality"} aria-label={`${t("Quality", "الجودة")}: ${levelLabel}`}>
                <Settings2 size={20} aria-hidden /><span dir="ltr">{level === -1 ? t("Auto", "تلقائي") : levelLabel}</span>
              </button>
              {menu === "quality" && (
                <div className="sv-menu" role="menu" aria-label={t("Quality", "الجودة")}>
                  {[{ index: -1, label: t("Auto", "تلقائي") }, ...levels].map((item) => (
                    <button key={item.index} type="button" role="menuitemradio" aria-checked={level === item.index} onClick={() => setQuality(item.index)} autoFocus={level === item.index}>
                      <span dir="ltr">{item.label}</span>{level === item.index && <Check size={15} aria-hidden />}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <button type="button" className="sv-btn" onClick={toggleFullscreen} aria-label={fullscreen || immersive ? t("Exit full screen", "إنهاء ملء الشاشة") : t("Full screen", "ملء الشاشة")}>
            {fullscreen || immersive ? <Minimize size={22} aria-hidden /> : <Maximize size={22} aria-hidden />}
          </button>
        </div>
      </div>
    </div>
  );
}

function newPlayerId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Plain-HTTP LAN origins are not secure contexts, where randomUUID is missing.
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const HEARTBEAT_MS = 20_000;

export function Player({ locale, publicId, lesson, onProgress }: {
  locale: Locale;
  publicId: string | null;
  lesson: StudentLesson;
  onProgress: (lessonId: string, progress: WatchProgress) => void;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [lease, setLease] = useState<Lease | null>(null);
  const [message, setMessage] = useState("");
  const [saveError, setSaveError] = useState(false);
  const [busy, setBusy] = useState(false);
  // One video at a time: another device (or tab) holds the newest lease for this student.
  const [superseded, setSuperseded] = useState(false);
  const playerId = useRef("");
  if (!playerId.current && typeof window !== "undefined") playerId.current = newPlayerId();
  const autoplayRef = useRef(false);
  const resumePosition = useRef(lesson.progress?.completed ? 0 : lesson.progress?.positionSeconds ?? 0);
  const progressPath = `/api/v1/lessons/${encodeURIComponent(lesson.id)}/progress`;
  const leaseUrl = lease?.url;
  const leaseId = lease?.leaseId;
  const progressCallback = useRef(onProgress);
  const supersededRef = useRef(false);

  const markSuperseded = useCallback(() => {
    if (supersededRef.current) return;
    supersededRef.current = true;
    videoRef.current?.pause();
    setMessage("");
    setSuperseded(true);
  }, []);
  const isSuperseded = (cause: unknown) => cause instanceof ApiError && cause.status === 403 && cause.code === "lease_superseded";

  async function start() {
    setBusy(true);
    setMessage("");
    setSaveError(false);
    setLease(null);
    supersededRef.current = false;
    setSuperseded(false);
    try {
      setLease(await post<Lease>("/api/v1/playback/lease", { lessonId: lesson.id, playerId: playerId.current }));
    } catch {
      setMessage(t("The lesson could not be opened. Check your access and try again.", "تعذّر فتح الدرس. راجع الاشتراك وحاول مرة أخرى."));
    } finally {
      setBusy(false);
    }
  }

  /** "Play here": take playback back from the other device and continue from where this player stopped. */
  async function takeOver() {
    const position = videoRef.current?.currentTime ?? 0;
    try {
      const next = await post<Lease>("/api/v1/playback/lease", { lessonId: lesson.id, playerId: playerId.current });
      resumePosition.current = position;
      autoplayRef.current = true;
      supersededRef.current = false;
      setSuperseded(false);
      setMessage("");
      setLease(next);
    } catch {
      setMessage(t("The lesson could not be opened. Check your access and try again.", "تعذّر فتح الدرس. راجع الاشتراك وحاول مرة أخرى."));
    }
  }

  // A video failure may really be "a newer device took over" (segments answer 403 lease_superseded).
  async function onFail(text: string) {
    if (leaseId) {
      try { await get(`/api/v1/playback/lease/${leaseId}`); } catch (cause) { if (isSuperseded(cause)) { markSuperseded(); return; } }
    }
    setMessage(text);
  }

  useEffect(() => { progressCallback.current = onProgress; }, [onProgress]);

  // Renewal before expiry. It carries the current lease id, so a superseded player is refused (never takes over silently).
  useEffect(() => {
    if (!lease || superseded) return;
    let stale = false;
    const remaining = Date.parse(lease.expiresAt) - Date.now();
    const timeout = window.setTimeout(async () => {
      try {
        const next = await post<Lease>("/api/v1/playback/lease", { lessonId: lesson.id, playerId: playerId.current, renewLeaseId: lease.leaseId });
        if (stale) return;
        if (next.leaseId !== lease.leaseId) {
          resumePosition.current = videoRef.current?.currentTime ?? 0;
          autoplayRef.current = videoRef.current ? !videoRef.current.paused : false;
        }
        setLease(next);
      } catch (cause) {
        if (stale) return;
        if (isSuperseded(cause)) { markSuperseded(); return; }
        videoRef.current?.pause();
        setMessage(locale === "ar" ? "تعذّر تجديد الوصول للفيديو. افتح الدرس مرة تانية." : "Playback access could not be renewed. Open the lesson again.");
      }
    }, remaining > 45_000 ? remaining - 30_000 : Math.max(1000, remaining + 30));
    return () => { stale = true; clearTimeout(timeout); };
  }, [lease, lesson.id, locale, superseded, markSuperseded]);

  // Heartbeat: one tiny GET every 20 s (and when the tab becomes visible) notices a newer player promptly.
  useEffect(() => {
    if (!leaseId || superseded) return;
    let stale = false;
    const beat = async () => {
      try { await get(`/api/v1/playback/lease/${leaseId}`); } catch (cause) { if (!stale && isSuperseded(cause)) markSuperseded(); }
    };
    const interval = window.setInterval(() => { if (document.visibilityState === "visible" || !videoRef.current?.paused) void beat(); }, HEARTBEAT_MS);
    const visible = () => { if (document.visibilityState === "visible") void beat(); };
    document.addEventListener("visibilitychange", visible);
    return () => { stale = true; clearInterval(interval); document.removeEventListener("visibilitychange", visible); };
  }, [leaseId, superseded, markSuperseded]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !leaseId || superseded) return;
    let saved = "";
    let pending = "";
    let stale = false;

    function body() {
      const snapshot = playbackSnapshot(video!);
      return snapshot ? JSON.stringify({ leaseId, ...snapshot }) : "";
    }

    async function save() {
      const json = body();
      if (!json || json === saved || pending) return;
      pending = json;
      try {
        const { progress } = await post<{ progress: WatchProgress }>(progressPath, JSON.parse(json));
        saved = json;
        if (stale) return;
        resumePosition.current = progress.positionSeconds;
        progressCallback.current(lesson.id, progress);
        setSaveError(false);
      } catch (cause) {
        if (stale) return;
        if (isSuperseded(cause)) markSuperseded();
        else if (!(cause instanceof ApiError && (cause.status === 403 || cause.status === 429))) setSaveError(true);
      } finally {
        pending = "";
      }
    }

    function flush() {
      const json = body();
      if (!json || json === saved || json === pending) return;
      void fetch(progressPath, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: json,
        keepalive: true,
      }).catch(() => undefined);
    }

    const saveEvent = () => void save();
    const interval = window.setInterval(saveEvent, 5000);
    video.addEventListener("pause", saveEvent);
    video.addEventListener("ended", saveEvent);
    video.addEventListener("seeked", saveEvent);
    window.addEventListener("pagehide", flush);
    return () => {
      flush();
      stale = true;
      clearInterval(interval);
      video.removeEventListener("pause", saveEvent);
      video.removeEventListener("ended", saveEvent);
      video.removeEventListener("seeked", saveEvent);
      window.removeEventListener("pagehide", flush);
    };
  }, [lesson.id, leaseId, progressPath, superseded, markSuperseded]);

  return (
    <div>
      {leaseUrl && (
        <SecureVideo
          locale={locale}
          src={leaseUrl}
          title={lesson.title[locale]}
          watermark={{ id: publicId ?? "student" }}
          resumeRef={resumePosition}
          videoRef={videoRef}
          error={message}
          onFail={(text) => void onFail(text)}
          onRetry={start}
          completed={lesson.progress?.completed}
          superseded={superseded}
          onTakeOver={() => void takeOver()}
          autoplayRef={autoplayRef}
        />
      )}
      {saveError && <p className="notice" role="status">{t("Playback is working. Your progress has not saved yet.", "الفيديو شغّال. تقدّمك لسه ما اتحفظش.")}</p>}
      {message && !leaseUrl && <p role="alert" className="error">{message}</p>}
      {!leaseUrl && <button type="button" className="button button-primary" onClick={start} disabled={busy}><Play size={17} aria-hidden />{busy ? t("Opening…", "جاري الفتح…") : t("Open lesson", "افتح الدرس")}</button>}
    </div>
  );
}
