# ZIAD Runtime Architecture

The English Room serves three Egyptian secondary-school years through a bilingual public site, a student workspace and a teacher console. The current implementation is a modular monolith backed by PostgreSQL. See the [main README](../README.md) for the overview diagrams and [security](security.md) for the threat model.

## Runtime boundaries

```mermaid
flowchart LR
  Browser -->|HTTP loopback in the demo| Caddy
  Caddy -->|pages and assets| Next[Next.js]
  Caddy -->|API and private media| Hono[Hono API]
  Next -->|uncached published content| Hono
  Hono -->|transactions| PG[(PostgreSQL)]
  Hono -->|authorized receipt and media reads, private uploads| S3[(SeaweedFS or configured S3)]
  Media[Demo media initializer] --> S3
  Worker[FFmpeg worker] -->|leased jobs and status| PG
  Worker -->|originals and immutable HLS outputs| S3
  Outbox[Email dispatcher inside API] --> PG
  Outbox --> Mail[Mailpit in the demo]
```

Caddy is the only application entry point published to the host. Mailpit exposes its web inbox on a separate loopback port. Student and teacher requests use the same origin in the demo, so the browser sends host-only session cookies to the HLS gateway. The API rejects protected admin requests until the session has completed TOTP. API, database and S3 ports stay on Compose networks.

Redis was removed from the stack; the API uses PostgreSQL for its rate-limit state, outbox and coordination. The email dispatcher currently shares the API process. Its message lease and retry state survive API restarts. Moving the dispatcher into a separate process is possible when delivery throughput or isolated scaling requires it.

## Authoritative state

| Boundary | Source and update rule |
| --- | --- |
| Identity | Better Auth owns accounts, sessions and verification. A student receives a stable public ID on registration. Teacher factor completion is tied to the session ID. |
| Student access | PostgreSQL serializes teacher changes, payment approvals, course selection and lease creation through the student profile. Teacher actions use a version and request key, and append before and after snapshots. A grant starts thirty elapsed days when eligible. A renewal preserves the remaining time. Suspension and ban remove sessions, and the session insert checks account status under the same profile lock. Revocation removes both current and legacy playback leases. Learning records and payment ledger entries remain available after permitted access returns. |
| Payments | All writes lock the student profile first, then the claim, then entitlement where needed. A student request key and 72-hour cooldown protect reporting. A separate teacher request namespace protects direct in-person payments. Approval creates a unique ledger record, audit event, notification and course entitlement in one transaction. A clarification request ID makes old replies harmless. |
| Receipts | PostgreSQL binds each claim to one immutable digest-addressed object in private S3. The owner or a TOTP-authenticated teacher reads through the API. Uploads are capped at 4 MiB. When a storage write succeeds but its database commit cannot be confirmed, the object is retained to preserve a possibly committed reference. A repeated upload uses the same digest. An operator retention and reconciliation process remains a release task. |
| Website content | PostgreSQL keeps immutable snapshots for draft, publish and restore. The teacher supplies an expected version. Publication validates EN and AR, advances the public pointer and updates the course catalog and checkout prices in the same transaction. Next.js reads the published version at request time. |
| Learning | A student's chosen course and active entitlement define eligible published material. Assessments carry their bilingual questions and optional deadline. Submissions and grading state remain in PostgreSQL. Support tickets are scoped to their owner and the teacher. |
| Media | PostgreSQL records lessons, current and pending assets, background jobs, leases and progress. An upload streams into private storage. A separate FFmpeg worker claims the job, validates and encodes two renditions, and marks the asset ready. Teacher publication switches the current asset. The gateway checks each media object against the session, year, entitlement and published asset, and forwards valid single byte ranges. The browser submits played intervals and a resume position. |

## Decision record

**Use a modular monolith and one PostgreSQL database.** Claims, entitlements, the course catalog and published prices need atomic updates. Placing these records behind one API keeps the invariants visible and makes a fresh installation feasible for one teacher. Separate processes run Next.js and Caddy. Video encoding has its own worker and resource budget. PostgreSQL persists its queue and job leases across service restarts.

**Use object storage for media.** PostgreSQL retains identities, permissions and storage references. SeaweedFS is the qualified local S3 implementation. Archive and restore must preserve object bytes and metadata. A single-node store depends on its host and disk. Test a separate backup and a restored endpoint before relying on either.

**Keep a separate launch contract for the demo.** The portable launcher generates per-workspace credentials and a verified synthetic student. On real hosting the product needs HTTPS, an admin hostname, deliberate account provisioning, a transactional email provider (Postmark or Amazon SES) and approved privacy controls. Production traffic and minors' data require a separate deployment acceptance run.

## Evidence to collect for release

- Run the clean Compose workflow on both a Docker daemon and Podman with a supported Compose provider.
- Run the integration smoke and actual Chromium journey with EN and AR. Exercise teacher publication, payment approval, student video and learning.
- Exercise teacher suspension and revocation from the browser. Confirm issued playback links cannot be reused after a grant or new sign-in. Media delivered before the change remains in the browser's buffer until it is discarded or played.
- Restore PostgreSQL and S3 from independent backups, compare checksums and permissions, and record recovery time and data loss.
- Verify private S3 on the chosen VM, mail delivery through the chosen provider and teacher cookies on the real admin hostname.
- Record real mobile Safari playback and staged throughput with 25, 100 and 250 viewers. Test CPU, memory, storage latency and network upload while video processing runs.
