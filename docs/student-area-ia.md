# Student area: information architecture

Decided 19 Nov 2026 (Opus), from research into Teachable, Thinkific, Podia, Canvas, Google Classroom, Duolingo and Udemy. This replaces the single long `/learn` page.

## Navigation

Every page under `/[locale]/learn` shares one student shell:
- **Header greeting:** when signed in, the site header shows "Welcome, {name}" / "أهلاً، {name}". The name comes from the session (`/api/v1/me`). When signed out it shows nothing extra.
- **Tabs:** Home · Lessons · Assignments · Support · Account.
  - Arabic: الرئيسية · الدروس · الواجبات والاختبارات · الدعم · حسابي
  - Desktop: a tab row under the page title.
  - Phone (<740px): a bottom tab bar that replaces the public sticky bar, safe-area aware and mirrored in RTL.
  - The active tab has `aria-current="page"`.
- Signed-out visitors to any `/learn/*` route see the existing sign-in / sign-up / recovery flow. After sign-in they return to the page they asked for.

## Pages

| Route | Purpose | Main content | Empty state |
|---|---|---|---|
| `/learn` (Home) | What's next | Greeting, course + student ID, the YearArt illustration, an access status chip with days left, **one "what's next" card** (continue the last lesson at its saved position, or the next deadline, whichever is sooner), the latest 3 announcements, and a renewal banner only when access ends within 7 days or has expired | New student with no course: "Choose your year" → course choice. No access: "Your lessons unlock after payment" → Account |
| `/learn/lessons` | All lessons for the year | Ordered list, each with a state: not started / in progress (watched 0:05 of 0:32) / done, and duration. Locked lessons stay visible with "Renew to watch" → Account | "Lessons will appear here when Mr. Salem publishes them." |
| `/learn/lessons/[id]` | Player only | The protected player with its watermark, resume position, title and summary, previous/next lesson, back to Lessons | Locked: reason + one button to Account |
| `/learn/assignments` | All assessed work | Assignments, quizzes and exams in one list sorted by deadline (undated last). Badges: Due today / in 2 days / Overdue / Submitted / Graded. Opening one shows the assessment (timer, questions, submit) and, after grading, the score and feedback | "No work due right now." / "مافيش واجبات دلوقتي." |
| `/learn/support` | Private requests | Ticket list with status, a new request form, the thread view | "No requests yet." |
| `/learn/account` | Payment and subscription | Plan (monthly / yearly), days left and end date, the payment status card (clock, explanation, edit receipt or reference), the new-payment form only when no claim is pending, and payment history | — |

Announcements live on Home (latest 3, with "All announcements" expanding the rest).

## Rules

- Reuse the existing components and API calls. This is a reorganisation, not a rewrite. The payments, learning and video-studio features built on 19 Nov stay intact.
- Data loading: one shared client context for `me` / profile / access, so tabs don't each refetch identity. Each page loads only its own data.
- Keep the student ID watermark and the playback lease flow exactly as they are.
- Every page is bilingual with RTL, keyboard reachable, and correct at 320px.
- The teacher console (`/teacher`) is out of scope.
