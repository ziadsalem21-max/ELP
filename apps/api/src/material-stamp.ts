import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { degrees, PDFDict, PDFDocument, PDFName, rgb, StandardFonts } from "pdf-lib";
import sharp from "sharp";
import { DomainError } from "./school.js";

/**
 * Server-side watermarking of lesson materials. Every copy a student views or downloads carries who it was issued
 * to. This is a deterrent that identifies a leak; it cannot stop a determined student from photographing a screen.
 */

export const maxPdfPages = 500;
export const maxImagePixels = 80_000_000;
/** Longest edge of the in-page image viewer copy. Downloads keep the original resolution. */
export const viewerEdge = 2400;

// Stamping is CPU and memory heavy, so only a couple run at once and the queue is bounded.
let running = 0;
const waiting: (() => void)[] = [];
const maxRunning = 2;
const maxWaiting = 8;

export async function limited<T>(job: () => Promise<T>): Promise<T> {
  if (running >= maxRunning) {
    if (waiting.length >= maxWaiting) throw new DomainError(429, "materials_busy");
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    running += 1;
  }
  try {
    return await job();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

/**
 * One student can have one stamp running and at most two more waiting. Anything beyond that gets a quick 429, so a
 * single account cannot fill the global queue above (maxWaiting) and starve everyone else. Waiting here does not hold
 * a global slot: the job only enters the global queue when it is the user's turn.
 */
const perUser = new Map<string, { running: boolean; waiting: (() => void)[] }>();
const maxWaitingPerUser = 2;

export async function limitedForUser<T>(userId: string, job: () => Promise<T>): Promise<T> {
  let slot = perUser.get(userId);
  if (!slot) perUser.set(userId, slot = { running: false, waiting: [] });
  if (slot.running) {
    if (slot.waiting.length >= maxWaitingPerUser) throw new DomainError(429, "materials_busy", new Date(Date.now() + 3000));
    await new Promise<void>((resolve) => slot.waiting.push(resolve));
  } else {
    slot.running = true;
  }
  try {
    return await limited(job);
  } finally {
    const next = slot.waiting.shift();
    if (next) next();
    else { slot.running = false; if (perUser.get(userId) === slot) perUser.delete(userId); }
  }
}

/* ---------- Stamped-output cache ---------- */

/**
 * Stamped copies are cached on local disk per (student, material, material version, variant), so reopening a file is
 * instant and costs no CPU. Bounded by a total size cap (oldest files go first) and a TTL. The cache is only ever read
 * AFTER the request has passed the live access check, so revoking access or deleting a material takes effect at once;
 * invalidation below only frees the space. It is per API instance (single instance today); a second instance would
 * simply keep its own cache.
 */
const cacheDirectory = process.env.STAMP_CACHE_DIR || join(tmpdir(), "ziad-stamp-cache");
const cacheTtlMs = 6 * 3_600_000;
const cacheMaxBytes = 400 * 1024 * 1024;
const cacheMaxFileBytes = 40 * 1024 * 1024;
const inflight = new Map<string, Promise<Buffer>>();
let cacheReady: Promise<unknown> | null = null;

/** Bump when the stamp's look or content changes, so copies cached with the old design are never served. */
export const stampDesign = "balanced-v4";
const safePart = (value: string) => value.replace(/[^A-Za-z0-9-]/g, "");
export type StampCacheKey = { userId: string; materialId: string; version: string; variant: "viewer" | "full" };
const cacheName = (k: StampCacheKey) => `${safePart(k.userId)}_${safePart(k.materialId)}_${createHash("sha256").update(`${stampDesign}|${k.version}`).digest("hex").slice(0, 16)}_${k.variant}.bin`;

async function sweepCache() {
  const entries: { path: string; size: number; at: number }[] = [];
  for (const name of await readdir(cacheDirectory).catch(() => [] as string[])) {
    const path = join(cacheDirectory, name);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) continue;
    if (name.endsWith(".tmp") ? Date.now() - info.mtimeMs > 600_000 : Date.now() - info.mtimeMs > cacheTtlMs) { await rm(path, { force: true }); continue; }
    entries.push({ path, size: info.size, at: info.mtimeMs });
  }
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of entries.sort((a, b) => a.at - b.at)) {
    if (total <= cacheMaxBytes) break;
    await rm(entry.path, { force: true });
    total -= entry.size;
  }
}

export async function cachedStamp(key: StampCacheKey, produce: () => Promise<Buffer>): Promise<{ bytes: Buffer; cached: boolean }> {
  const path = join(cacheDirectory, cacheName(key));
  const hit = await readFile(path).then(async (bytes) => {
    const info = await stat(path);
    if (Date.now() - info.mtimeMs > cacheTtlMs) { await rm(path, { force: true }); return null; }
    return bytes;
  }).catch(() => null);
  if (hit) return { bytes: hit, cached: true };
  const running = inflight.get(path);
  if (running) return { bytes: await running, cached: true };
  const made = (async () => {
    const bytes = await produce();
    if (bytes.byteLength <= cacheMaxFileBytes) {
      try {
        cacheReady ??= mkdir(cacheDirectory, { recursive: true }).then(() => {
          void sweepCache().catch(() => {});
          setInterval(() => void sweepCache().catch(() => {}), 600_000).unref();
        });
        await cacheReady;
        const temporary = `${path}.${process.pid}.tmp`;
        await writeFile(temporary, bytes);
        await rename(temporary, path);
        void sweepCache().catch(() => {});
      } catch { console.error(JSON.stringify({ event: "stamp_cache_write_failed" })); }
    }
    return bytes;
  })();
  inflight.set(path, made);
  try { return { bytes: await made, cached: false }; } finally { inflight.delete(path); }
}

async function purge(match: (name: string) => boolean) {
  for (const name of await readdir(cacheDirectory).catch(() => [] as string[])) if (match(name)) await rm(join(cacheDirectory, name), { force: true });
}
/** Material edited or deleted. */
export const invalidateMaterialStamps = (materialId: string) => purge((name) => name.split("_")[1] === safePart(materialId));
/** Student's access revoked, suspended or banned. */
export const invalidateStudentStamps = (userId: string) => purge((name) => name.split("_")[0] === safePart(userId));

/** Keeps only characters both Helvetica (WinAnsi) and the SVG font draw, so a odd email never breaks the stamp. */
function safeText(value: string) {
  return Array.from(value).map((char) => {
    const code = char.codePointAt(0) ?? 63;
    return (code >= 0x20 && code <= 0x7e) || code === 0xb7 ? char : "?";
  }).join("");
}

const stampDate = (now: Date) => now.toISOString().slice(0, 16).replace("T", " ");

/** Decision 8: the student's ID and the time, nothing else (no name, no email). */
export function stampText(publicId: string, now = new Date()) {
  return safeText(`${publicId} · ${stampDate(now)} UTC`);
}

export function teacherStampText(now = new Date()) {
  return safeText(`Teacher preview · ${stampDate(now)} UTC`);
}

/** Opens a PDF only to check it can later be stamped. Throws a DomainError for unreadable, encrypted or huge files. */
export async function inspectPdf(bytes: Uint8Array) {
  try {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    const pages = pdf.getPageCount();
    if (pages < 1) throw new DomainError(422, "invalid_material_file");
    if (pages > maxPdfPages) throw new DomainError(422, "pdf_too_many_pages");
    return pages;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(422, "invalid_material_file");
  }
}

/** Eight copies in staggered rows (fractions of width and height from the top-left of the reader's view). */
const gridSpots = [[0.26, 0.1], [0.74, 0.1], [0.5, 0.26], [0.26, 0.42], [0.74, 0.42], [0.5, 0.58], [0.26, 0.74], [0.74, 0.74]] as const;

export async function stampPdf(bytes: Uint8Array, text: string) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  // A student's copy never carries document-level scripts or launch actions, whoever uploaded the original.
  for (const key of ["OpenAction", "AA"]) pdf.catalog.delete(PDFName.of(key));
  pdf.catalog.lookupMaybe(PDFName.of("Names"), PDFDict)?.delete(PDFName.of("JavaScript"));
  const font = await pdf.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.2, 0.2, 0.24);
  const halo = rgb(1, 1, 1);
  for (const page of pdf.getPages()) {
    const box = page.getCropBox();
    const turn = ((page.getRotation().angle % 360) + 360) % 360;
    const sideways = turn === 90 || turn === 270;
    const viewWidth = sideways ? box.height : box.width;
    const viewHeight = sideways ? box.width : box.height;
    const shortSide = Math.min(viewWidth, viewHeight);
    // View coordinates are what the reader sees (origin bottom-left, upright). Map them back into page space.
    const place = (vx: number, vy: number) => {
      if (turn === 90) return { x: box.x + box.width - vy, y: box.y + vx };
      if (turn === 180) return { x: box.x + box.width - vx, y: box.y + box.height - vy };
      if (turn === 270) return { x: box.x + vy, y: box.y + box.height - vx };
      return { x: box.x + vx, y: box.y + vy };
    };
    // Text centred on a view point and turned by `tilt` degrees counter-clockwise as the reader sees it. A white halo
    // under the dark ink keeps it readable on dark scans and on white paper alike.
    const draw = (centreX: number, centreY: number, size: number, tilt: number, opacity: number) => {
      const half = font.widthOfTextAtSize(text, size) / 2;
      const rad = (tilt * Math.PI) / 180;
      const shift = Math.max(0.5, size / 16);
      for (const [dx, dy, color, alpha] of [[-shift, -shift, halo, opacity * 0.9], [shift, shift, halo, opacity * 0.9], [0, 0, ink, opacity]] as const) {
        const at = place(centreX - half * Math.cos(rad) + dx, centreY - half * Math.sin(rad) + dy);
        page.drawText(text, { x: at.x, y: at.y, size, font, color, opacity: alpha, rotate: degrees(tilt + turn) });
      }
    };
    const fit = (size: number, share: number) => Math.min(size, (viewWidth * share) / Math.max(1, font.widthOfTextAtSize(text, 1)));
    // One main label, lower centre, clearly readable; its size follows the page.
    const main = fit(Math.max(9, shortSide / 38), 0.8);
    draw(viewWidth / 2, Math.max(main * 1.8, viewHeight * 0.045), main, 0, 0.34);
    // Eight small, faint copies spread over the whole page, so a crop still carries the mark.
    const small = fit(Math.max(7.5, shortSide / 52), 0.46);
    for (const [fx, fy] of gridSpots) draw(viewWidth * fx, viewHeight * (1 - fy), small, 28, 0.14);
  }
  return pdf.save({ useObjectStreams: false });
}

const xml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function overlay(width: number, height: number, text: string) {
  const short = Math.min(width, height);
  const safe = xml(text);
  const advance = 0.64; // average glyph width of the bold sans face, in em
  const fit = (size: number, share: number) => Math.min(size, (width * share) / (Math.max(1, text.length) * advance));
  // Light text with a dark outline, drawn as one group so the opacity applies to the pair: readable on white and on black.
  const label = (x: number, y: number, size: number, opacity: number, rotate = 0) => {
    const turn = rotate ? ` transform="rotate(${rotate} ${x} ${y})"` : "";
    const attrs = `x="${x}" y="${y}" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-weight="700" font-size="${size}"`;
    const outline = Math.max(1.2, size / 7);
    return `<g opacity="${opacity}"${turn}>`
      + `<text ${attrs} fill="#000" fill-opacity="0.6" stroke="#000" stroke-opacity="0.6" stroke-width="${outline}" stroke-linejoin="round">${safe}</text>`
      + `<text ${attrs} fill="#fff">${safe}</text></g>`;
  };
  const parts: string[] = [];
  // Eight small, faint copies spread over the whole picture (a crop still shows the mark).
  const small = fit(Math.max(11, Math.round(short / 38)), 0.46);
  for (const [fx, fy] of gridSpots) parts.push(label(Math.round(width * fx), Math.round(height * fy), Math.round(small), 0.14, -28));
  // One main label, lower centre, clearly readable; its size follows the picture.
  const main = Math.round(fit(Math.max(14, short / 30), 0.84));
  parts.push(label(Math.round(width / 2), Math.round(height - main * 1.5), main, 0.34));
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${parts.join("")}</svg>`);
}

export type ImageType = "image/png" | "image/jpeg" | "image/webp";

/** Decodes the image to check its real format and size. Throws a DomainError when it is not what it claims to be. */
export async function inspectImage(bytes: Uint8Array, declared: ImageType) {
  try {
    const meta = await sharp(bytes, { limitInputPixels: maxImagePixels, failOn: "error" }).metadata();
    const format = meta.format === "jpeg" ? "image/jpeg" : meta.format === "png" ? "image/png" : meta.format === "webp" ? "image/webp" : "";
    if (format !== declared || !meta.width || !meta.height) throw new DomainError(422, "invalid_material_signature");
    if (meta.pages && meta.pages > 1) throw new DomainError(422, "invalid_material_file");
    return { width: meta.width, height: meta.height };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(422, "invalid_material_file");
  }
}

/** Pictures smaller than this on the long side are enlarged (with a high-quality kernel, no AI) before the stamp is drawn. */
export const enlargeToEdge = 2000;
/** Enlarging never takes a picture past this many pixels, so the copy and its cache file stay a sensible size. */
export const enlargeMaxPixels = 4_000_000;
/** A tiny icon is not blown up more than this many times. */
export const enlargeMaxScale = 8;

/** The size the stamped copy is drawn at: enlarged when small, reduced to maxEdge (viewer copy) when large, else untouched. */
export function stampedSize(sourceWidth: number, sourceHeight: number, maxEdge?: number) {
  const long = Math.max(sourceWidth, sourceHeight);
  let scale = 1;
  if (long < enlargeToEdge) {
    const wanted = Math.min(enlargeMaxScale, enlargeToEdge / long, Math.sqrt(enlargeMaxPixels / (sourceWidth * sourceHeight)));
    if (wanted >= 1.05) scale = wanted; // below ~5 % the resample would only soften the picture
  } else if (maxEdge) {
    scale = Math.min(1, maxEdge / long);
  }
  return { scale, width: Math.max(1, Math.round(sourceWidth * scale)), height: Math.max(1, Math.round(sourceHeight * scale)) };
}

export async function stampImage(bytes: Uint8Array, type: ImageType, text: string, maxEdge?: number) {
  const meta = await sharp(bytes, { limitInputPixels: maxImagePixels }).metadata();
  const sideways = (meta.orientation ?? 1) >= 5;
  const sourceWidth = (sideways ? meta.height : meta.width) ?? 0;
  const sourceHeight = (sideways ? meta.width : meta.height) ?? 0;
  if (!sourceWidth || !sourceHeight) throw new DomainError(422, "invalid_material_file");
  const { scale, width, height } = stampedSize(sourceWidth, sourceHeight, maxEdge);
  let pipeline = sharp(bytes, { limitInputPixels: maxImagePixels }).rotate();
  // Resize first and stamp second: the overlay is drawn at the final pixel size, so its letters are crisp, not enlarged.
  if (scale !== 1) pipeline = pipeline.resize(width, height, { fit: "fill", kernel: sharp.kernel.lanczos3 });
  pipeline = pipeline.composite([{ input: overlay(width, height, text), top: 0, left: 0 }]);
  // Re-encoding drops EXIF (GPS, device) so the copy carries nothing but the picture and the stamp.
  // Photos: high-quality lossy. An enlarged copy keeps full chroma resolution (4:4:4) so the stamp's coloured edge stays
  // clean; a picture already large enough uses the usual 4:2:0 at quality 90 (mozjpeg), which keeps the file small.
  // PNG sources (screenshots, graphics) stay lossless PNG.
  if (type === "image/jpeg") return pipeline.jpeg(scale > 1 ? { quality: 92, chromaSubsampling: "4:4:4", mozjpeg: true } : { quality: 90, mozjpeg: true }).toBuffer();
  if (type === "image/webp") return pipeline.webp({ quality: scale > 1 ? 92 : 90, smartSubsample: true }).toBuffer();
  return pipeline.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
}
