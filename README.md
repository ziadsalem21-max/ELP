# ELP: The English Room

A bilingual (English / Arabic, right-to-left aware) learning platform for Egyptian secondary-school English. One
teacher runs everything from a console: protected video lessons for three school years, manual payment review,
assignments and exams, announcements, lesson materials and private student support.

> **Licence:** proprietary, source-available for review only. See [LICENSE](LICENSE). No secrets or personal data
> are stored in this repository; every installation generates its own (see [Security](#security)).

## Contents

- [What it does](#what-it-does)
- [Architecture](#architecture)
  - [System overview](#system-overview)
  - [Network isolation](#network-isolation)
  - [Watching a lesson](#watching-a-lesson)
  - [Payments](#payments)
  - [Video processing](#video-processing)
  - [Data model](#data-model)
- [Repository layout](#repository-layout)
- [Run it locally](#run-it-locally)
- [Testing](#testing)
- [Security](#security)
- [Going online](#going-online)
- [Documentation](#documentation)

## What it does

| Area | For students | For the teacher |
|---|---|---|
| Public site | Home, course catalog per year, teacher profile, EN/AR with saved language and dark mode | Edit all public text and prices with draft, preview, publish and restore |
| Accounts | Sign up with email code, a stable student ID (`STU-2026-000123`), up to 2 devices | Search students, grant, extend, revoke, suspend, ban, reset password or devices, correct names |
| Payments | Choose a year and plan (monthly or yearly), report an InstaPay or Vodafone Cash payment, attach a receipt, answer questions | Review claims with the receipt, approve, reject or ask for clarification, record in-person payments, duplicate-receipt warning |
| Lessons | Units and lessons, adaptive HLS video with resume, stamped PDF/image materials and notes | Upload large videos (resumable, up to 2 GB / 3 h), background encoding, publish, replace, reorder units by drag and drop |
| Learning | Assignments, quizzes and exams with deadlines, grades and feedback | Build assessments, mark submissions, year-scoped announcements |
| Support | Private tickets with the teacher | Reply to tickets |

## Architecture

The platform is a **modular monolith**: one API process owns all business rules on top of one PostgreSQL database,
so claims, entitlements and prices change together in single transactions. Video encoding runs in a separate
worker with its own CPU and memory budget. Everything runs as Docker containers behind one reverse proxy.

### System overview

```mermaid
flowchart LR
  Student([Student browser])
  Teacher([Teacher browser])

  subgraph Host["Server (Docker Compose)"]
    Caddy["Caddy reverse proxy<br/>host guard, security headers"]
    Web["Next.js 16 web<br/>React 19 pages, EN/AR"]
    API["Hono API<br/>Better Auth, business rules,<br/>HLS gateway, mail outbox"]
    Migrate["migrate<br/>one-shot schema step"]
    Worker["Media worker<br/>Python + FFmpeg"]
    PG[("PostgreSQL 18<br/>accounts, payments,<br/>lessons, jobs, audit")]
    S3[("SeaweedFS S3<br/>videos, receipts,<br/>materials")]
    Mail["Mail server<br/>Mailpit locally,<br/>Postmark / SES online"]
  end

  Student -->|HTTPS| Caddy
  Teacher -->|"HTTPS (admin host online)"| Caddy
  Caddy -->|"/ pages"| Web
  Caddy -->|"/api/*"| API
  Caddy -->|"/media-upload/* (signed part PUT only)"| S3
  Web -->|published content| API
  API -->|"SQL as ziad_app"| PG
  API -->|private objects| S3
  API -->|"SMTP (durable outbox)"| Mail
  Migrate -->|"DDL as owner, then exits"| PG
  Worker -->|"job queue as ziad_worker"| PG
  Worker -->|"originals in, HLS out"| S3
```

| Container | Code | Responsibility |
|---|---|---|
| `proxy` | [`infra/Caddyfile`](infra/Caddyfile) | Single entry point. Refuses unknown hosts, sets security headers, routes pages, API and signed upload parts |
| `web` | [`apps/web`](apps/web) | Next.js pages for the public site, student area (`/learn`) and teacher console (`/teacher`). CSP nonce per request in [`proxy.ts`](apps/web/proxy.ts) |
| `api` | [`apps/api`](apps/api) | Authentication, students, payments, lessons, learning, support, media gateway, rate limits, mail outbox |
| `migrate` | [`apps/api`](apps/api) (`DB_MIGRATE=only`) | The only container with database owner rights. Applies additive migrations, refreshes runtime roles, exits |
| `media-worker` | [`infra/media`](infra/media) | Claims encoding jobs, validates the source, writes two HLS renditions. Read-only filesystem, no capabilities |
| `db` | PostgreSQL 18 | Source of truth for everything except file bytes |
| `storage` | SeaweedFS | S3-compatible private bucket. Replaceable by any S3 service ([`infra/storage`](infra/storage)) |
| `mailpit` | Mailpit | Local inbox for verification codes. Replaced by a real provider online |

### Network isolation

Each container only joins the networks it needs. The object store sits on an **internal** network with no route
to the internet, and only the proxy publishes a port, bound to loopback locally.

```mermaid
flowchart LR
  Browser((Browser)) -->|"only published port:<br/>127.0.0.1:8088 locally, 443 online"| proxy
  proxy[proxy] --- edge{{edge}}
  web[web] --- edge
  api[api] --- edge
  api --- data{{data}}
  migrate[migrate] --- data
  worker[media-worker] --- data
  db[(db)] --- data
  mailpit[mailpit] --- data
  api --- objects{{"objects<br/>internal, no internet"}}
  worker --- objects
  migrate --- objects
  proxy --- objects
  init[media-init] --- objects
  storage[(storage)] --- objects
```

### Watching a lesson

Video is never served as a public file. Each segment request is checked against the student's session, year,
paid access and the current playback lease. A student can watch on one device at a time: the newest player wins.

```mermaid
sequenceDiagram
  autonumber
  participant B as Student browser (hls.js)
  participant C as Caddy
  participant A as API
  participant P as PostgreSQL
  participant S as S3 storage

  B->>C: POST /api/v1/playback/lease (lesson id)
  C->>A: forward (session + device cookie)
  A->>P: check session, device, year, active entitlement, published asset
  A->>P: create lease, mark older lease of this student superseded
  A-->>B: lease id + manifest URL
  loop every segment
    B->>A: GET manifest / segment (lease id)
    A->>P: lease valid and not superseded or revoked?
    A->>S: read object (byte range)
    S-->>A: bytes
    A-->>B: bytes, Cache-Control: private, no-store
  end
  B->>A: GET /api/v1/playback/lease/:id heartbeat, POST /api/v1/lessons/:id/progress (rate limited)
  A->>P: save resume position and progress
  Note over B,A: If another device starts the lesson, the next heartbeat<br/>returns lease_superseded and this player pauses with "Play here".
```

A drifting watermark with the student ID and time is drawn over the video, and material downloads are stamped with
the student ID, so leaked copies can be traced.

### Payments

Payments are manual (InstaPay, Vodafone Cash or in person). The server owns every price, and approval creates the
ledger entry, the audit event, the notification and the access grant in one transaction.

```mermaid
stateDiagram-v2
  [*] --> pending: student reports payment<br/>(price checked on the server, one open claim)
  pending --> clarification_requested: teacher asks a question
  clarification_requested --> pending: student answers
  pending --> approved: teacher approves<br/>(ledger + 30 or 365 days of access)
  pending --> rejected: teacher rejects
  rejected --> [*]: student may report again after 72 h
  approved --> [*]: student may renew at any time,<br/>remaining days are kept
  note right of pending
    Receipt picture is re-encoded (EXIF/GPS removed)
    and fingerprinted. A picture used before shows
    "Possible duplicate receipt" to the teacher.
  end note
```

The teacher can also record an in-person payment by student ID. It is idempotent: repeating the same request never
pays twice.

### Video processing

```mermaid
flowchart LR
  T([Teacher]) -->|"1. start upload"| API
  API -->|"2. presigned part URLs"| T
  T -->|"3. 32 MiB parts, resumable"| S3[(S3: originals)]
  T -->|"4. complete"| API
  API -->|"5. queue job"| PG[(media_job)]
  W[Media worker] -->|"6. lease job"| PG
  W -->|"7. ffprobe checks, encode 2 renditions"| S3b[(S3: immutable HLS)]
  W -->|"8. asset ready"| PG
  T -->|"9. publish"| API
  API -->|"10. switch current asset"| PG
```

Limits: 2 GiB and 3 hours per source, 4 hours per job. Jobs survive restarts because the queue and its leases live
in PostgreSQL.

### Data model

The main tables (simplified; many more columns, audit tables and indexes exist):

```mermaid
erDiagram
  USER ||--|| SCHOOL_PROFILE : has
  USER ||--o{ SESSION : signs_in
  USER ||--o{ USER_DEVICE : "max 2 active (students)"
  SCHOOL_PROFILE }o--o| COURSE : "chooses year"
  SCHOOL_PROFILE ||--o{ PAYMENT_CLAIM : reports
  PAYMENT_CLAIM ||--o| PAYMENT_RECEIPT : attaches
  PAYMENT_CLAIM ||--o| PAYMENT_APPROVAL : "approved once"
  SCHOOL_PROFILE ||--o{ ENTITLEMENT : "paid access"
  COURSE ||--o{ COURSE_UNIT : contains
  COURSE_UNIT ||--o{ LESSON : orders
  LESSON ||--o{ MEDIA_ASSET : "current and pending"
  MEDIA_ASSET ||--o{ MEDIA_JOB : "encoded by"
  LESSON ||--o{ LESSON_MATERIAL : has
  LESSON ||--o{ LESSON_PLAYBACK_LEASE : "watched through"
  SCHOOL_PROFILE ||--o{ LEARNING_SUBMISSION : submits
  LEARNING_ASSIGNMENT ||--o{ LEARNING_SUBMISSION : receives
  SCHOOL_PROFILE ||--o{ LEARNING_TICKET : opens
```

Migrations are additive SQL run by the `migrate` service at start-up. The API connects as `ziad_app` (data changes
only, audit tables append-only) and the worker as `ziad_worker` (two queue tables only).

## Repository layout

```text
ELP/
├── apps/
│   ├── api/                  Hono + Better Auth API (TypeScript, Node 24)
│   │   ├── src/
│   │   │   ├── index.ts              routes and wiring
│   │   │   ├── auth.ts               Better Auth setup, sessions, TOTP
│   │   │   ├── auth-guard.ts         slow-down, send caps, teacher alerts, pre-hijack fix
│   │   │   ├── devices.ts            2-device limit, reset and self-removal
│   │   │   ├── school.ts             courses, claims, approvals, entitlements
│   │   │   ├── payment-receipts.ts   receipt storage, re-encoding, duplicate detection
│   │   │   ├── lessons.ts, units.ts, lesson-schema.ts, media.ts   video catalog and HLS gateway
│   │   │   ├── materials.ts, material-stamp.ts                    stamped PDFs and images
│   │   │   ├── learning*.ts          assignments, quizzes, exams, grading, tickets
│   │   │   ├── cms*.ts               website content with draft/publish/restore
│   │   │   ├── student-access.ts     teacher actions on student access
│   │   │   ├── user-rate-limit.ts    per-user token buckets
│   │   │   ├── mail.ts               durable encrypted SMTP outbox
│   │   │   └── database.ts, config.ts, storage.ts
│   │   └── Dockerfile
│   └── web/                  Next.js 16 / React 19 front end
│       ├── app/[locale]/             public site, /learn (student), /teacher (console)
│       ├── lib/                      API client, content helpers
│       ├── proxy.ts                  per-request CSP nonce
│       └── Dockerfile
├── infra/
│   ├── Caddyfile                     local reverse proxy
│   ├── Caddyfile.production          HTTPS, HSTS, separate admin host
│   ├── media/                        FFmpeg worker and demo lesson generator (Python)
│   └── storage/                      SeaweedFS config, S3 export / verify / restore tools
├── scripts/
│   ├── start-local.mjs               launcher: --smoke, --attack, --infra-only
│   ├── smoke.mjs                     end-to-end test
│   ├── attack-suite.mjs              64 attacker's-eye security tests
│   ├── security-check.mjs            Semgrep, Trivy, npm audit, secret grep, ZAP
│   ├── make-production-env.mjs       generates production secrets
│   ├── make-test-accounts.mjs        15 synthetic students for manual testing
│   ├── preview-lan.mjs               public pages on a phone over Wi-Fi
│   └── visual-smoke.mjs              Chromium screenshots (needs Playwright)
├── docs/                             architecture, security, going live, runbooks, product brief
├── compose.yml                       local stack
├── compose.production.yml            production overrides
├── compose.external-storage.yml      use an external S3 service
├── LICENSE, THIRD-PARTY-NOTICES.md, SECURITY.md
└── .trivyignore                      documented scanner exceptions (each with an expiry date)
```

## Run it locally

Requirements: Node.js 22+ and Docker Desktop (or Podman with a Compose provider that supports `--wait`).

```bash
node scripts/start-local.mjs --engine docker
```

The first run generates `.env` with random secrets and writes the local teacher login to `.local/DEMO-ACCESS.md`.
Both are git-ignored. Then open:

| Page | URL |
|---|---|
| Site (English / Arabic) | http://localhost:8088/en, http://localhost:8088/ar |
| Student area | http://localhost:8088/en/learn |
| Teacher console | http://localhost:8088/en/teacher |
| Local inbox (verification codes) | http://localhost:8025 |

The teacher enrolls an authenticator app on first sign-in. Students sign up, take their code from the local inbox,
choose a year and report a (fictional) payment for the teacher to approve. `docs/env.example` lists every setting.

## Testing

Each command builds a **separate, throw-away** Docker project on other ports and removes it afterwards.

| Command | What it proves |
|---|---|
| `node scripts/start-local.mjs --engine docker --smoke` | Full journeys: sign-up, payments, approval, video playback, learning, support, revocation, restart persistence |
| `node scripts/start-local.mjs --engine docker --attack` | 64 attacks from an attacker's view (access control, IDOR, payments, brute force, uploads, headers, smuggling, device sharing, DB privileges) |
| `node scripts/security-check.mjs` | Semgrep, Trivy on code and all images, npm audit, secret grep and an OWASP ZAP baseline; fails on any HIGH or CRITICAL |
| `npx tsc --noEmit` in `apps/api` and `apps/web` | Type safety |

## Security

Main controls, in short:

- **Accounts:** scrypt-hashed passwords (12+ characters, common passwords refused), email verification, progressive
  slow-down instead of lockouts, single-use authenticator codes for the teacher, 12-hour teacher sessions, alerts
  to the teacher on a new device or repeated failed sign-ins.
- **Access:** every route checks session, role and ownership. Two devices per student, one stream at a time.
- **Input:** strict schemas on every request, server-side prices, uploads re-encoded and sanitised, per-user rate
  limits on every write.
- **Infrastructure:** content security policy with a per-request nonce, host allow-list, least-privilege database
  roles, isolated internal network for storage, hardened containers.

Details and test mapping: [docs/security.md](docs/security.md). Reporting a problem: [SECURITY.md](SECURITY.md).

## Going online

[docs/going-live.md](docs/going-live.md) covers the production compose file, HTTPS, the separate admin hostname,
secret generation, transactional email and backups. For about 5,000 students the recommended setup is one dedicated
server for the app, database and encoding, with video segments in Cloudflare R2 (no download fees). Serving
segments from R2 needs a planned change: the gateway would hand out short-lived presigned URLs instead of streaming
bytes itself.

## Documentation

| Document | Contents |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Runtime boundaries, authoritative state per area, decision record |
| [docs/security.md](docs/security.md) | Threat model, controls by layer, attack list and test IDs |
| [docs/going-live.md](docs/going-live.md) | Production deployment |
| [docs/docker-runbook.md](docs/docker-runbook.md) | Day-to-day Docker operations |
| [docs/credentials-map.md](docs/credentials-map.md) | Where each generated credential lives and what it unlocks |
| [docs/colleague-test-guide.md](docs/colleague-test-guide.md) | Guided manual test of the whole product |
| [docs/project-brief.md](docs/project-brief.md) | Product specification |
| [docs/design-direction.md](docs/design-direction.md), [docs/design-research.md](docs/design-research.md), [docs/student-area-ia.md](docs/student-area-ia.md) | Visual design and information architecture |
| [infra/media/README.md](infra/media/README.md), [infra/storage/README.md](infra/storage/README.md) | Media worker and storage tools |
