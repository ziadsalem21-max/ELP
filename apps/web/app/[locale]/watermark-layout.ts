/**
 * Layout of the video watermark. Pure functions of the player's measured size, so the look is the same at every window
 * size: the reference is the full-screen look (about 1920 x 1080: eight faint copies, 11.5 px text, one drifting label).
 *
 *   faint font  = clamp(7.5, 0.006 * width, 14) px          (11.5 px at 1920)
 *   label font  = clamp(10, 0.0075 * width, 17) px          (14.4 px at 1920)
 *   copy size   = chars * 0.68 em wide, 1.3 em tall
 *   copy count  = clamp(round(0.0175 * width * height / copy area), 4 (6 from 600 px wide), 14)
 *
 * 0.0175 is the share of the frame the copies cover at 1920 x 1080 with the usual 38-character text ("STU-2026-000001 · 2026-12-15 10:00 UTC"). Below full screen the text cannot shrink in
 * proportion (it would be unreadable), so the count falls instead: a 780 px window gets 6 small copies, not 8 large ones squeezed together.
 * Copies sit on a jittered, staggered grid (one copy per cell, cells cover the whole frame), clamped so the tilted text stays inside.
 */
export const faintTilt = 28;
const em = 0.68;
const lineHeight = 1.3;
export const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export type WatermarkLayout = {
  faintFont: number; tagFont: number; count: number; cols: number; rows: number;
  copyWidth: number; copyHeight: number;
  spots: { x: number; y: number }[]; // centres in px from the frame's top-left
};

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedOf(text: string) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  return hash >>> 0;
}

export function watermarkLayout(width: number, height: number, chars: number, seed: number): WatermarkLayout {
  const faintFont = clamp(0.006 * width, 7.5, 14);
  const tagFont = clamp(0.0075 * width, 10, 17);
  const copyWidth = chars * em * faintFont;
  const copyHeight = lineHeight * faintFont;
  // At least 4 copies (one per quadrant) and, from 600 px up, 6 (a 3 x 2 grid: every third of the width has copies).
  const count = Math.round(clamp((0.0175 * width * height) / (copyWidth * copyHeight), width >= 600 ? 6 : 4, 14));
  // Grid whose cells have about the frame's aspect ratio, with at least `count` cells.
  const rows = Math.max(1, Math.round(Math.sqrt((count * height) / width)));
  const cols = Math.max(1, Math.ceil(count / rows));
  const rad = (faintTilt * Math.PI) / 180;
  const boxWidth = copyWidth * Math.cos(rad) + copyHeight * Math.sin(rad);
  const boxHeight = copyWidth * Math.sin(rad) + copyHeight * Math.cos(rad);
  const next = random(seed);
  const cellWidth = width / cols;
  const cellHeight = height / rows;
  const spots: { x: number; y: number }[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      // Alternate rows lean left and right a little, so the copies read as staggered rows, not a table.
      const jitterX = (next() - 0.5) * cellWidth * 0.3;
      const jitterY = (next() - 0.5) * cellHeight * 0.3;
      const rawX = (col + 0.5) * cellWidth + jitterX + (row % 2 ? 0.12 : -0.12) * cellWidth;
      const x = clamp(rawX, boxWidth / 2 + 2, Math.max(boxWidth / 2 + 2, width - boxWidth / 2 - 2));
      const y = clamp((row + 0.5) * cellHeight + jitterY, boxHeight / 2 + 2, Math.max(boxHeight / 2 + 2, height - boxHeight / 2 - 2));
      spots.push({ x, y });
    }
  }
  return { faintFont, tagFont, count: spots.length, cols, rows, copyWidth, copyHeight, spots };
}

/**
 * Where the drifting label goes next. The frame is cut into a 3 x 3 tour; each hop takes the next unvisited cell (in a
 * shuffled order) and picks a random point in it, so over nine hops the label has crossed the whole frame, right third included.
 * Returns the label's top-left corner in px, kept inside the frame.
 */
export function createTour(seed: number) {
  const next = random(seed ^ 0x9e3779b9);
  let queue: number[] = [];
  return (width: number, height: number, tagWidth: number, tagHeight: number) => {
    if (!queue.length) {
      queue = [0, 1, 2, 3, 4, 5, 6, 7, 8];
      for (let index = queue.length - 1; index > 0; index -= 1) {
        const swap = Math.floor(next() * (index + 1));
        [queue[index], queue[swap]] = [queue[swap], queue[index]];
      }
    }
    const cell = queue.pop() ?? 0;
    const maxX = Math.max(0, width - tagWidth - 4);
    const maxY = Math.max(0, height - tagHeight - 4);
    const x = clamp(((cell % 3) + next()) / 3 * (maxX + tagWidth) - tagWidth / 2, 4, maxX);
    const y = clamp((Math.floor(cell / 3) + next()) / 3 * (maxY + tagHeight) - tagHeight / 2, 4, maxY);
    return { x, y };
  };
}
