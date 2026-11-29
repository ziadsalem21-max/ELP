"use client";

import { Download, ExternalLink, Loader2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { localized, type Locale } from "../../lib/content";
import "./player.css";
import "./lesson-materials.css";

export type ViewerWatermark = { id: string; email?: string; label?: string };

function maskEmail(email?: string) {
  const [local, domain] = (email ?? "").split("@");
  if (!local || !domain) return "";
  return `${Array.from(local).slice(0, 2).join("")}***@${Array.from(domain)[0]}***`;
}

/** Same drifting student-ID tag and faint tiled repeat as the video player (its classes live in player.css). */
function Watermark({ info }: { info: ViewerWatermark }) {
  const [now, setNow] = useState(() => new Date());
  const [pos, setPos] = useState({ x: 6, y: 12 });
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  useEffect(() => {
    let timer = 0;
    const hop = () => {
      setPos({ x: 1 + Math.random() * 52, y: 3 + Math.random() * 84 });
      timer = window.setTimeout(hop, 8000 + Math.random() * 4000);
    };
    timer = window.setTimeout(hop, 3000);
    return () => window.clearTimeout(timer);
  }, []);
  const label = info.label ?? info.id;
  const parts = [label, info.label ? "" : maskEmail(info.email)].filter(Boolean);
  const tileText = label.replace(/[&<>"']/g, "");
  const tile = `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns='http://www.w3.org/2000/svg' width='240' height='150'><text x='120' y='80' text-anchor='middle' transform='rotate(-24 120 75)' font-family='monospace' font-size='15' fill='white'>${tileText}</text></svg>`,
  )}")`;
  return (
    <div className="sv-wm" aria-hidden>
      <div className="sv-wm-tile" style={{ backgroundImage: tile }} />
      <bdi dir="ltr" className="sv-wm-tag" style={{ left: `${pos.x}%`, top: `${pos.y}%` }}>
        {parts.join(" · ")}<br />{now.toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" })}
      </bdi>
    </div>
  );
}

/**
 * In-page viewer for one material file. Images load straight from the authorised endpoint (same-origin cookie).
 * PDFs are fetched with the cookie and shown from a blob: URL, because the site forbids framing its own URLs.
 * The server has already stamped the bytes; the overlay is the second, visible layer.
 */
export function MaterialViewer({ locale, kind, title, viewSrc, downloadSrc, watermark, onClose }: {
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

  useEffect(() => {
    setState("loading");
    setBlobUrl("");
    if (kind !== "pdf") return;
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
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={viewSrc} alt={title} draggable={false}
            onLoad={() => setState("ready")} onError={() => setState("failed")} />
          <Watermark info={watermark} />
        </div>
      ) : (
        blobUrl && <iframe className="mat-pdf" src={blobUrl} title={title} />
      )}
      <p className="mat-note">{t("Your name and ID are printed on every copy. Please keep the materials to yourself.", "اسمك ورقمك مطبوعين على كل نسخة. من فضلك خلّي الملفات لنفسك.")}</p>
    </div>
  );
}
