# Security model

What the platform protects, who it protects it from, and the automated test that proves each control.
Test IDs (A01, D03 …) refer to `scripts/attack-suite.mjs`.

## What is worth attacking

| Asset | Why someone wants it | Main controls |
|---|---|---|
| Paid video lessons | Watch or resell without paying | Session + entitlement check on every HLS segment, short playback leases, 2 devices per student, one stream at a time, visible student-ID watermark |
| Teacher console | Approve own payments, read every student | Separate admin host in production, password + authenticator (TOTP) + fresh code within 30 min, 12 h absolute session |
| Payments | Free access, fake or recycled receipts | Server-side prices, one open claim per student, idempotency keys, teacher approval, duplicate-receipt-picture detection |
| Student accounts and data | Take over or impersonate | Hashed passwords (scrypt), email verification, progressive slow-down, impersonation guard on names |
| Lesson materials (PDFs, images) | Leak teacher material | Per-student stamped copies, active PDF content stripped, per-user download limits |

## Controls by layer

```mermaid
flowchart TB
  subgraph Edge["Edge: Caddy"]
    E1[Host allow-list: unknown host 421]
    E2[CSP with per-request nonce, HSTS in production,<br/>Permissions-Policy, CORP, nosniff, frame-deny]
    E3[Strips spoofed X-Forwarded-* headers]
  end
  subgraph Auth["Identity: Better Auth + auth-guard"]
    A1[Progressive slow-down per account and per IP,<br/>never a hard lockout]
    A2[Email-code send caps per recipient and per IP]
    A3[Single-use TOTP codes, enrollment token in production]
    A4[Device limit: 2 browsers per student]
  end
  subgraph App["Application: Hono API"]
    P1[Every route checks session, role and ownership]
    P2[Zod schemas on every body, server-side prices]
    P3[Per-user token buckets on every write]
    P4[Uploads re-encoded: EXIF removed, PDFs sanitised]
  end
  subgraph Data["Data: PostgreSQL + S3"]
    D1[Runtime role ziad_app: data changes only,<br/>no DDL, audit tables append-only]
    D2[Worker role ziad_worker: two queue tables only]
    D3[Private bucket, objects reachable only through the API]
  end
  Edge --> Auth --> App --> Data
```

## Common attack list and status

| Attack | Status | Test |
|---|---|---|
| Admin routes reachable by guests or students | Blocked: all 59 admin routes checked for 401/403 | A01–A10 |
| Changing an ID in the URL (IDOR) | Blocked on claims, receipts, tickets, submissions, materials, leases | B01–B07 |
| Editing the price, ordering -1, racing payments | Server-side prices, 20-way race creates one claim | C01–C05 |
| Password, email-code or TOTP guessing | Progressive slow-down, teacher alert email | D01–D05 |
| TOTP code replay | Each code works once | D03 |
| Account pre-hijack, user enumeration | Closed; identical answers | D06, D07 |
| Weak or common passwords | 12+ characters, local common-password list | E01 |
| Script in names or tickets (XSS), Unicode look-alikes | Escaped output, strict name policy, teacher-name skeleton check | E02–E05 |
| Non-photo uploads, SVG/XXE, polyglots, pixel bombs | Refused or re-encoded | F01–F03 |
| CSRF, open redirect, spoofed IP headers, host header | Blocked | G02, G04–G06 |
| Request smuggling, cache poisoning, exposed files | Tested; private pages never cached | G07–G09 |
| Account sharing | 2 devices, newest stream wins, copied cookies rejected | H01–H05 |
| Flooding writes | 429 with Retry-After on every write path | H08, H09 |
| Reused receipt picture | Flagged to the teacher | I01 |
| Database privilege abuse | 17 privileged statements refused for the app role | J01 |

Not applicable to this design: SAML, OAuth/social login, GraphQL, JWT, WebSockets, database views with row-level
security, CBC padding (AES-GCM only), server-side templates.

## Known limits

- Production-only behaviour (enrollment token, HTTPS-only cookies, HSTS, split admin host) is checked by code
  review and `infra/Caddyfile.production`, not yet by a live run.
- ZAP runs a passive baseline of public pages, not an authenticated scan.
- A watermark discourages screen recording; it cannot prevent it.
