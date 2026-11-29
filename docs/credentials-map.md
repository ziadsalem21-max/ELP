# Where every credential lives

This file contains no secret values. It tells you which file holds each one and what it unlocks. The values are generated per copy on the first `node scripts/start-local.mjs` run. Never zip, push or paste `.env` or `.local/`.

## `.env` (project root): server secrets read by the containers

| Key | Used by | What it unlocks | Change it? |
|---|---|---|---|
| `POSTGRES_PASSWORD` | db, api, media-worker | The whole database: accounts, payments, grades | Only together with a fresh database volume. Changing it alone locks the app out of existing data |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | storage, api, media-worker, media-init | Every private video and receipt | Same rule: it must match the existing `storage` volume |
| `BETTER_AUTH_SECRET` | api | Signs every login session. Anyone with it can forge sessions | Rotating it signs everyone out |
| `ADMIN_EMAIL` | api | The teacher account's email (default `teacher@ziad.test`) | Safe before first launch |
| `ADMIN_PASSWORD` | api | The teacher console's first-login password | The teacher then sets up an authenticator app; both are needed after that |
| `ZIAD_PORT` / `ZIAD_MAIL_PORT` | proxy, mailpit | Not secret. Ports 8088 and 8025 | Yes, then rerun the launcher |

## `.local/DEMO-ACCESS.md`: logins for people

- Teacher email and password, and the generated demo student accounts, with the links.
- Open this file to sign in. It's the only place UI passwords are written down.

## Only in your authenticator app

- The teacher's two-factor (TOTP) secret. It's shown once on the first teacher login and never stored in a file. If the authenticator entry is lost, the teacher account must be reset through the database.

## Codes that arrive by "email"

- Sign-up verification and password-reset codes go to **Mailpit** at http://localhost:8025. They're short-lived and safe to discard.

## Backing up a working copy

Keep these three together, or the data can't be opened again:
1. `.env`
2. `.local/`
3. The Docker volumes `ziad_pgdata` and `ziad_storage`

Store them somewhere private, never in a shared zip.
