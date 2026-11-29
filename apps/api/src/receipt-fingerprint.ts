import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream } from "pdf-lib";
import sharp from "sharp";

/**
 * Picture fingerprints for payment receipts (Decision 5: flag the same receipt PICTURE used on more than one claim).
 *
 * Two stages, because a plain perceptual hash cannot tell "re-saved or slightly cropped" from "same app, different
 * amount": receipts from one payment app share a layout, and any hash tolerant enough to survive a crop treats them as
 * equal.
 *  1. Candidate search: 64-bit dHash (9x8 grayscale, adjacent-pixel gradient). Stored as a bigint and compared in SQL
 *     with bit_count(a # b). Candidates are within CANDIDATE_DISTANCE bits.
 *  2. Verification: a 192x192 grayscale thumbnail is stored too. The pair is aligned per axis (scale 0.88..1 and offset,
 *     found from row/column brightness profiles), which absorbs a crop or re-framing, then compared block by block.
 *     Identical pictures differ only by compression noise; a different amount, date or name changes whole blocks.
 *
 * PDFs: the largest JPEG or plain Flate image on the first page is fingerprinted like a picture. A PDF whose first page
 * has no extractable image falls back to an exact hash of the PDF bytes (kind "exact"), which only catches the identical file.
 */

export const CANDIDATE_DISTANCE = 14;
const N = 192;
const BLOCK = 6;
const BLOCK_LIMIT = 12;

export type Fingerprint =
  | { kind: "dhash"; phash: bigint; thumb: Buffer }
  | { kind: "exact"; phash: bigint; thumb: null };

/** SQL expression for the Hamming distance between two bigint columns. */
export const hammingSql = (a: string, b: string) => `bit_count((${a} # ${b})::bit(64))`;

export function toSigned(value: bigint) {
  return BigInt.asIntN(64, value);
}

export async function fingerprintImage(bytes: Uint8Array): Promise<Fingerprint> {
  const base = sharp(bytes, { limitInputPixels: 80_000_000, failOn: "none" }).rotate().flatten({ background: "#ffffff" }).grayscale();
  const [{ data: small }, { data: thumb }] = await Promise.all([
    base.clone().resize(9, 8, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer({ resolveWithObject: true }),
    base.clone().resize(N, N, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer({ resolveWithObject: true }),
  ]);
  let bits = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | (small[y * 9 + x] > small[y * 9 + x + 1] ? 1n : 0n);
  return { kind: "dhash", phash: toSigned(bits), thumb: Buffer.from(thumb) };
}

export function exactFingerprint(bytes: Uint8Array): Fingerprint {
  const digest = createHash("sha256").update(bytes).digest();
  return { kind: "exact", phash: toSigned(digest.readBigUInt64BE(0)), thumb: null };
}

/** First-page image of a PDF, when it is a plain JPEG or an unpredicted 8-bit Flate image. */
async function firstPageImage(pdf: PDFDocument): Promise<Buffer | null> {
  const page = pdf.getPage(0);
  const resources = page.node.Resources();
  const xobjects = resources?.lookupMaybe(PDFName.of("XObject"), PDFDict);
  if (!xobjects) return null;
  let best: { area: number; bytes: Buffer } | null = null;
  for (const name of xobjects.keys()) {
    const stream = xobjects.lookup(name);
    if (!(stream instanceof PDFRawStream) || stream.dict.lookup(PDFName.of("Subtype")) !== PDFName.of("Image")) continue;
    const num = (key: string) => { const v = stream.dict.lookup(PDFName.of(key)); return v instanceof PDFNumber ? v.asNumber() : 0; };
    const width = num("Width"), height = num("Height");
    const filter = stream.dict.lookup(PDFName.of("Filter"));
    const filterName = filter instanceof PDFName ? filter.asString() : "";
    let decoded: Buffer | null = null;
    try {
      if (filterName === "/DCTDecode") decoded = Buffer.from(stream.contents);
      else if (filterName === "/FlateDecode" && !stream.dict.lookup(PDFName.of("DecodeParms")) && num("BitsPerComponent") === 8) {
        const raw = inflateSync(stream.contents);
        const channels = Math.round(raw.length / Math.max(1, width * height));
        if ((channels === 1 || channels === 3 || channels === 4) && raw.length === width * height * channels) {
          decoded = await sharp(raw, { raw: { width, height, channels: channels as 1 | 3 | 4 } }).png().toBuffer();
        }
      }
    } catch { decoded = null; }
    if (decoded && (!best || width * height > best.area)) best = { area: width * height, bytes: decoded };
  }
  return best?.bytes ?? null;
}

export async function fingerprintPdf(bytes: Uint8Array, pdf: PDFDocument): Promise<Fingerprint> {
  try {
    const image = await firstPageImage(pdf);
    if (image) return await fingerprintImage(image);
  } catch { /* fall through to the exact hash */ }
  return exactFingerprint(bytes);
}

/* ---------- Verification of a candidate pair ---------- */

function profile(thumb: Float32Array, axis: "x" | "y") {
  const sums = new Float32Array(N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) sums[axis === "x" ? x : y] += thumb[y * N + x] / N;
  return sums;
}

function at(profileValues: Float32Array, offset: number, scale: number, index: number) {
  const position = Math.min(N - 1.001, Math.max(0, (offset + ((index + 0.5) / N) * scale) * N - 0.5));
  const low = Math.floor(position), fraction = position - low;
  return profileValues[low] * (1 - fraction) + profileValues[low + 1] * fraction;
}

type Axis = { offset: number; scale: number };

function bestAxis(from: Float32Array, to: Float32Array): Axis {
  const cost = (offset: number, scale: number) => {
    let sum = 0;
    for (let i = 6; i < N - 6; i++) sum += Math.abs(at(from, offset, scale, i) - to[i]);
    return sum;
  };
  let best = { cost: Infinity, offset: 0, scale: 1 };
  const search = (scales: number[], offsetsFor: (scale: number) => number[]) => {
    for (const scale of scales) for (const offset of offsetsFor(scale)) {
      const c = cost(offset, scale);
      if (c < best.cost) best = { cost: c, offset, scale };
    }
  };
  const range = (from: number, to: number, step: number) => { const out: number[] = []; for (let v = from; v <= to + 1e-9; v += step) out.push(v); return out; };
  search(range(0.88, 1, 0.01), (scale) => range(0, Math.min(0.12, 1 - scale), 0.005));
  const { scale: s0, offset: o0 } = best;
  search(range(Math.max(0.85, s0 - 0.012), Math.min(1, s0 + 0.012), 0.002), (scale) => range(Math.max(0, o0 - 0.007), Math.min(1 - scale, o0 + 0.007), 0.001));
  return { offset: best.offset, scale: best.scale };
}

function warp(source: Float32Array, ax: Axis, ay: Axis) {
  const out = new Float32Array(N * N);
  for (let j = 0; j < N; j++) {
    const py = Math.min(N - 1.001, Math.max(0, (ay.offset + ((j + 0.5) / N) * ay.scale) * N - 0.5));
    const y0 = Math.floor(py), fy = py - y0;
    for (let i = 0; i < N; i++) {
      const px = Math.min(N - 1.001, Math.max(0, (ax.offset + ((i + 0.5) / N) * ax.scale) * N - 0.5));
      const x0 = Math.floor(px), fx = px - x0;
      out[j * N + i] = source[y0 * N + x0] * (1 - fx) * (1 - fy) + source[y0 * N + x0 + 1] * fx * (1 - fy)
        + source[(y0 + 1) * N + x0] * (1 - fx) * fy + source[(y0 + 1) * N + x0 + 1] * fx * fy;
    }
  }
  return out;
}

function blur(source: Float32Array) {
  const out = new Float32Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    let sum = 0, count = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy < 0 || xx < 0 || yy >= N || xx >= N) continue;
      sum += source[yy * N + xx]; count++;
    }
    out[y * N + x] = sum / count;
  }
  return out;
}

/** Stretches contrast so a darker or brighter copy of the same picture compares equal. */
function normalize(bytes: Buffer) {
  const sorted = Uint8Array.from(bytes).sort();
  const low = sorted[Math.floor(sorted.length * 0.02)], high = sorted[Math.floor(sorted.length * 0.98)];
  const span = Math.max(40, high - low);
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = Math.min(255, Math.max(0, ((bytes[i] - low) / span) * 255));
  return out;
}

/** Number of 6x6 blocks that differ strongly, and the strongest block, after the best alignment in either direction. */
export function compareThumbs(a: Buffer, b: Buffer) {
  const ta = normalize(a), tb = normalize(b);
  const profiles = { ax: profile(ta, "x"), ay: profile(ta, "y"), bx: profile(tb, "x"), by: profile(tb, "y") };
  let best = { bad: Infinity, max: Infinity };
  const attempts: [Float32Array, Float32Array, Float32Array, Float32Array, Float32Array, Float32Array][] = [
    [ta, tb, profiles.ax, profiles.ay, profiles.bx, profiles.by],
    [tb, ta, profiles.bx, profiles.by, profiles.ax, profiles.ay],
  ];
  for (const [from, to, fromX, fromY, toX, toY] of attempts) {
    const aligned = blur(warp(from, bestAxis(fromX, toX), bestAxis(fromY, toY)));
    const target = blur(to);
    let bad = 0, max = 0;
    for (let by = 1; by < N / BLOCK - 1; by++) for (let bx = 1; bx < N / BLOCK - 1; bx++) {
      let sum = 0;
      for (let y = 0; y < BLOCK; y++) for (let x = 0; x < BLOCK; x++) {
        const index = (by * BLOCK + y) * N + bx * BLOCK + x;
        sum += Math.abs(aligned[index] - target[index]);
      }
      const mean = sum / (BLOCK * BLOCK);
      if (mean > BLOCK_LIMIT) bad++;
      if (mean > max) max = mean;
    }
    if (bad < best.bad) best = { bad, max };
  }
  return best;
}

export function sameThumbPicture(a: Buffer, b: Buffer) {
  const { bad, max } = compareThumbs(a, b);
  void max;
  return bad <= 1;
}
