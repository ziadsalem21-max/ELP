# Security policy

## Reporting a problem

Please **do not open an issue** for a security problem. Contact the repository owner privately through their GitHub
profile (if this repository is ever made public, GitHub's private vulnerability reporting can be switched on too). Include the steps to reproduce, what you expected and what happened. You will get an answer within 7 days.

## What is protected and how it is tested

The threat model, every control and the test that proves it are in [docs/security.md](docs/security.md).

| Check | Command | Result on 24 Nov 2026 |
|---|---|---|
| Attack suite (64 attacks, attacker's view) | `node scripts/start-local.mjs --engine docker --attack` | 63 PASS, 0 FAIL, 1 SKIP (production-only check) |
| End-to-end smoke | `node scripts/start-local.mjs --engine docker --smoke` | 23 PASS groups |
| Scanners: Semgrep, Trivy (code and images), npm audit, secret grep, OWASP ZAP | `node scripts/security-check.mjs` | 0 HIGH / CRITICAL |

All three run on throw-away, isolated Docker projects and never touch a real database.

## Secrets

This repository contains **no secrets and no personal data**. Every credential is generated per installation into
the git-ignored `.env` and `.local/` by `scripts/start-local.mjs` (local) or `scripts/make-production-env.mjs`
(production). See [docs/credentials-map.md](docs/credentials-map.md). If you ever find a real secret in the history,
treat it as compromised: rotate it first, then remove it.
