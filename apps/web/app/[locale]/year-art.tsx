import "./year-art.css";

/* Decorative illustration for a course heading. The heading next to it names the course,
   so the SVG is hidden from assistive tech. Colours are CSS classes (see year-art.css). */
export function YearArt({ year, className }: { year: 1 | 2 | 3; className?: string }) {
  return (
    <svg
      className={className ? `year-art ${className}` : "year-art"}
      viewBox="0 0 160 120"
      fill="none"
      strokeWidth={3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {year === 1 ? <Foundations /> : year === 2 ? <BuildingSkills /> : <ThanaweyaAmma />}
    </svg>
  );
}

/* Year 1: a sharpened pencil writing on a ruled page, first word highlighted, a red tick. */
function Foundations() {
  return (
    <>
      {/* notebook page */}
      <rect className="ya-fill-sheet ya-ink ya-draw ya-d0" x="18" y="14" width="110" height="92" rx="4" pathLength={1} strokeWidth={2.5} />
      {[36, 50, 64, 78, 92].map((y) => (
        <line key={y} className="ya-rule" x1="32" y1={y} x2="124" y2={y} strokeWidth={1.5} />
      ))}
      <line className="ya-red" x1="28" y1="14" x2="28" y2="106" strokeWidth={1.5} />

      {/* highlighter swipe behind the first word */}
      <path className="ya-hl ya-draw ya-d0" pathLength={1} d="M33 29 C44 26 55 31 67 28" strokeWidth={10} />

      {/* handwriting */}
      <path className="ya-pen ya-draw ya-d1" pathLength={1} strokeWidth={2.4} d="M36 31 q4 -6 8 0 t8 0 t8 0" />
      <path className="ya-pen ya-draw ya-d2" pathLength={1} strokeWidth={2.4} d="M66 31 q4 -5 8 0 t8 0 t7 0" />
      <path className="ya-pen ya-draw ya-d2" pathLength={1} strokeWidth={2.4} d="M36 45 q3 -5 6 0 t6 0 t6 0 t6 0 t6 0 t6 0 t6 0" />
      <path className="ya-pen ya-draw ya-d3" pathLength={1} strokeWidth={2.4} d="M36 59 q3 -5 6 0 t6 0 t6 0 t6 0 t6 0 t6 0 t6 0 t6 0 t6 0 t4 0" />

      {/* small red tick */}
      <path className="ya-red ya-draw ya-d4" pathLength={1} d="M95 33 L99 38 L108 25" />

      {/* sharpened pencil, tip resting at the end of the last line */}
      <g transform="translate(112 46) rotate(35)">
        <rect x="-6" y="-42" width="12" height="7" rx="2" className="ya-fill-rule ya-ink" strokeWidth={2} />
        <rect x="-6" y="-35" width="12" height="4" className="ya-fill-sage ya-ink" strokeWidth={2} />
        <rect x="-6" y="-31" width="12" height="34" className="ya-fill-marker ya-ink" strokeWidth={2} />
        <path d="M-6 3 L0 14 L6 3 Z" className="ya-fill-sheet ya-ink" strokeWidth={2} />
        <path d="M-1.6 10.4 L0 14 L1.6 10.4 Z" className="ya-fill-ink" />
      </g>
    </>
  );
}

/* Year 2: two overlapping speech bubbles, a red-pen arrow between them, a "+ing" sticky note. */
function BuildingSkills() {
  return (
    <>
      {/* left bubble: "Hi!" and a short squiggle */}
      <path
        className="ya-fill-sheet ya-ink ya-draw ya-d0"
        pathLength={1}
        strokeWidth={2.5}
        d="M26 18 H72 Q86 18 86 32 V44 Q86 58 72 58 H42 L28 69 L30 58 H26 Q14 58 14 44 V32 Q14 18 26 18 Z"
      />
      <path className="ya-pen ya-draw ya-d1" pathLength={1} strokeWidth={2.6} d="M26 28 V42 M26 35 H32 M32 28 V42 M40 33 V42 M40 28 v0.5 M47 27 V37 M47 41 v0.5" />
      <path className="ya-pen ya-draw ya-d2" pathLength={1} strokeWidth={2.2} d="M26 50 q5 -4 10 0 t10 0 t10 0 t10 0" />

      {/* right bubble: connected Arabic-style squiggle with dots */}
      <path
        className="ya-fill-sage ya-ink ya-draw ya-d2"
        pathLength={1}
        strokeWidth={2.5}
        d="M74 50 H134 Q146 50 146 62 V80 Q146 94 134 94 L142 104 L124 94 H74 Q62 94 62 80 V62 Q62 50 74 50 Z"
      />
      <path className="ya-pen ya-draw ya-d3" pathLength={1} strokeWidth={2.4} d="M76 76 c3 -7 6 4 9 -3 c3 -5 6 5 9 0 c3 -4 5 3 8 -2 c2 -2 4 2 6 0" />
      <path className="ya-pen" strokeWidth={3} d="M84 64 v0.5 M92 64 v0.5" />

      {/* red-pen arrow linking the two bubbles */}
      <path className="ya-red ya-draw ya-d4" pathLength={1} d="M92 30 C112 22 124 30 122 46" />
      <path className="ya-red ya-draw ya-d5" pathLength={1} d="M116 41 L122 48 L128 41" />

      {/* sticky note with "+ing" */}
      <g transform="rotate(-7 136 88)">
        <rect x="120" y="76" width="30" height="26" className="ya-fill-marker ya-ink" strokeWidth={2} />
        <text className="ya-note-text" x="126" y="95">+ing</text>
      </g>
    </>
  );
}

/* Year 3: an answer sheet with bubble circles (some filled), a stopwatch, and a red-pen A+ mark. */
const bubbleCols = [30, 44, 58, 72];
const bubbleRows = [42, 54, 66, 78, 90];
const filledBubbles = new Set(["0-0", "2-1", "1-2", "3-3", "0-4", "2-4"]);

function ThanaweyaAmma() {
  return (
    <>
      {/* answer sheet */}
      <rect className="ya-fill-sheet ya-ink ya-draw ya-d0" x="20" y="12" width="84" height="96" rx="3" pathLength={1} strokeWidth={2.5} />
      <path className="ya-rule" strokeWidth={2} d="M30 24 H62 M30 30 H50" />

      {/* bubble-sheet circles, filled rows drawn in ink */}
      {bubbleRows.flatMap((cy, r) =>
        bubbleCols.map((cx, c) => {
          const on = filledBubbles.has(`${c}-${r}`);
          return (
            <circle
              key={`${c}-${r}`}
              cx={cx}
              cy={cy}
              r={4}
              pathLength={1}
              className={`${on ? "ya-fill-pen " : ""}ya-pen ya-draw ya-d${r + 1}`}
              strokeWidth={1.8}
            />
          );
        }),
      )}

      {/* stopwatch overlapping the sheet edge */}
      <rect className="ya-fill-ink" x="116" y="55" width="8" height="5" rx="1" />
      <path className="ya-ink" strokeWidth={2.5} d="M120 60 V63" />
      <circle className="ya-fill-sheet ya-ink ya-draw ya-d5" cx="120" cy="80" r="17" pathLength={1} strokeWidth={2.5} />
      <path className="ya-ink" strokeWidth={2} d="M120 65 V68 M135 80 H132 M120 95 V92 M105 80 H108" />
      <path className="ya-ink ya-draw ya-d6" pathLength={1} strokeWidth={2.4} d="M120 80 V69 M120 80 L129 86" />
      <circle className="ya-fill-ink" cx="120" cy="80" r="1.6" />

      {/* red-pen A+ circle mark */}
      <path className="ya-red ya-draw ya-d4" pathLength={1} d="M86 13 C97 12 101 21 100 27 C99 36 91 40 85 39 C75 39 71 31 72 25 C73 17 79 13 88 14" />
      <path className="ya-red ya-draw ya-d5" pathLength={1} d="M74 33 L78.5 20 L83 33 M75.8 27.5 H81.2" />
      <path className="ya-red ya-draw ya-d6" pathLength={1} d="M92 22 V30 M88 26 H96" />
    </>
  );
}
