# Design direction: "The Marked Page"

Decided 18 Nov 2026 (Opus). This replaces the page-turning book across all public pages.

## Idea

An English teacher's real instrument is the red pen. The site's world is a student's answer sheet: ballpoint-blue writing, red-pen corrections, a highlighter swipe on what matters. The signature moment is the **Marking Desk** hero. A real Thanaweya Amma mistake appears in ballpoint blue, a red pen strikes it out, the correction is handwritten above it, and a short rule appears in the visitor's language. It cycles through common mistakes, and tapping shows the next one. This is what Mr. Salem actually does, shown in one glance, and no other site has it.

## Tokens (`app/styles.css` `:root`)

| Token | Value | Use |
|---|---|---|
| `--paper` | `#f6f7fb` | page ground (cool white, never cream) |
| `--sheet` | `#ffffff` | cards and the answer sheet |
| `--ink` | `#0f1b3d` | text (blue-black ballpoint) |
| `--muted` | `#4d5874` | secondary text |
| `--line` | `#dfe3ee` | rules and borders |
| `--rule` | `#c9d6f5` | faint ruled-paper lines |
| `--pen` | `#2448e0` | primary actions, links, student writing |
| `--pen-deep` | `#1832a8` | hover |
| `--red` | `#e0352b` | corrections, strike-through, the brand tick |
| `--marker` | `#ffe45c` | highlighter swipe (behind text only, never as text colour) |
| `--sage` | `#e8edfb` | soft fills (kept for portal compatibility) |
| `--accent` | `var(--pen)` | kept so portal styles keep working |

Type (self-hosted with `@fontsource`):
- **Readex Pro Variable** for display and body, in both Latin and Arabic. One family gives English and Arabic pages the same voice. Headlines weight 700, tight letter-spacing in Latin, zero in Arabic.
- **Caveat Variable** for red-pen handwriting (Latin), and **Aref Ruqaa** for red-pen handwriting in Arabic. Use it only inside corrections and margin notes.
- Keep Cairo installed for any portal fallback, but public pages use Readex Pro.

## Page structure

**Header:** brand mark = a red tick drawn in SVG plus "The English Room". Nav: Courses, The teacher. Then the language switch and the Student area button.

**Home** (`site.tsx`):
1. Hero, as two columns that stack on phones:
   - **Copy column:** an eyebrow with the teacher's name and role, then the CMS headline with a highlighter swipe animated behind the last word, then the subtitle, then two CTAs. Under the CTAs sits a small teacher chip: a round photo, the name and the role.
   - **Marking Desk column:** a white answer sheet with faint ruled lines and a red margin line on the inline-start side.
     - The top of the sheet has a header row: "Name: ____  Class: 3rd Sec." in ballpoint style.
     - Each mistake shows the wrong sentence, then a red strike animated across the wrong words (stroke-dashoffset), then the handwritten correction in red above it, then the one-line rule in the visitor's language. A small "✓ 1/8" counter sits beside it.
     - Every 5 s it moves to the next mistake. A tap or a "Next mistake" button also advances it.
     - Pause on hover/focus. Under reduced motion there's no auto-advance and no drawing animation; the final state shows directly.
2. **Year picker:** three answer-sheet cards side by side:
   - A big circled year numeral (red-pen circle), the course title, the description, three topics with ticks, the price in EGP with "for 30 days", and a "See the course" link.
   - Cards lift on hover (animate tokens from `research/motion/ter-motion.css`).
3. **How joining works:** four numbered steps, which are the real flow:
   1. Choose your year.
   2. Send the payment and attach the receipt.
   3. Mr. Salem confirms it.
   4. Watch the lessons and take the quizzes.

   The numbers are real sequence information. The steps are drawn as a row of index cards joined by a dashed pen line that stacks on phones.
4. **Teacher band:** a large photo with a red-pen corner note ("Your teacher" / "مدرّسك"), the name, the role, the CMS bio and a link to the profile.
5. Footer.

**Phone:** a sticky bottom bar on public pages under 740px. It holds "Choose your year" (pen-blue) and "Student area". It respects safe-area insets.

**About** (`about/page.tsx`): photo (`/teacher-salem.jpg`), name with a highlighter swipe, role, bio, then the two note sections styled as margin notes. Remove the "Illustrative portrait" caption, because it's a real photo now.

**Courses index and course detail:** replace `BookCover` with `YearMark`, which is the circled numeral component. The detail page shows the full topic list with ticks, the price block and the enroll CTA. Same tokens.

## Borrowed from awesome-claude-design (getdesign.md entries)

- **Wise:** a single brand accent (`--pen`); red is for corrections only and never a CTA colour. Hero weight is never below 700. CTAs are pills (radius 999px), never sharp rectangles.
- **Airtable:** band rhythm. Alternate section grounds `--paper` → `--sheet` → `--ink` (the teacher band is dark, white text) → `--paper`, never two of the same in a row. No gradient hero.
- **Research on comparable sites:** price in EGP visible on each year card; the full topic list per year; a real step-by-step payment explanation; Arabic-first quality with one clear promise; a phone sticky bar.

## Rules

- Remove `book.css`, `book-leaf.tsx`, `word-stage.tsx`, `lib/wisdom.json` and the two `open-book*.webp` files once nothing imports them. Update `scripts/preview-lan.mjs` `publicImages` to `/teacher-salem.jpg`.
- Don't invent numbers, testimonials, results, phone or WhatsApp numbers, or dates.
- RTL: use logical properties throughout. The margin line sits on the inline-start side. Arrows mirror. The strike draws in the reading direction.
- Animate only transform, opacity, clip-path and stroke-dashoffset. Everything is visible at rest without JS (the first mistake is pre-rendered in its corrected state on the server).
- Portal and teacher console pages (`.workspace`, forms, buttons) must keep working. They inherit the new tokens and fonts, so check that they still look coherent.
- Contrast is at least WCAG AA. Marker yellow only ever sits behind ink-coloured text.
