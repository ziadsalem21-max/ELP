# Going live: production checklist

This puts ZIAD on one VPS with HTTPS. The local demo (`node scripts/start-local.mjs`) is unchanged and must never be exposed to the internet.

What production mode does differently (`compose.production.yml`, `infra/Caddyfile.production`):

- Caddy gets and renews Let's Encrypt certificates for two hostnames. Only ports 80 and 443 are published.
- `SITE_DOMAIN` serves the public site and the student area. The teacher console (`/en/teacher`, `/ar/teacher`), `/api/v1/admin/*` and `/media-upload/*` return 404 there.
- `ADMIN_DOMAIN` serves only the teacher console and the API calls it needs. Everything else returns 404. Cookies are per host, so a student session never reaches the admin host.
- HSTS, a strict Content-Security-Policy with per-request nonces, Permissions-Policy and `Cross-Origin-Opener-Policy` are sent on every response.
- `DEMO_MODE=false`, no Mailpit, no demo seed, no Redis. The API refuses to start with `ZIAD_PRODUCTION=true` if the URLs are not https, the admin host equals the site host, Mailpit is selected, or migrations are not split out.
- The database owner (`ziad`) is only used by the one-shot `migrate` container. The API runs as `ziad_app` (data changes only: no CREATE, no COPY PROGRAM, not a superuser) and the media worker as `ziad_worker` (read and update of the two media queue tables only). The roles are created and refreshed by every `migrate` run.
- Restart policies, log rotation (10 MB x 5 files per container) and memory/CPU limits sized for a 4 vCPU / 8 GB VPS.

## 1. Domain and DNS

1. Buy a domain. Pick two names, for example `englishroom.example` (site) and `console.englishroom.example` (teacher console). Use an obscure admin name; it is not a secret, only a smaller target.
2. Create `A` (and `AAAA` if the VPS has IPv6) records for both names pointing at the VPS. Wait until `dig +short <name>` returns the VPS address; Caddy cannot get a certificate before that.
3. Add a CAA record (`0 issue "letsencrypt.org"`) so only Let's Encrypt may issue certificates for the domain.

## 2. VPS hardening (before installing anything)

1. Ubuntu LTS or Debian stable, fully updated.
2. Create a non-root user with sudo. Add your SSH public key to it. Then in `/etc/ssh/sshd_config.d/hardening.conf` set `PermitRootLogin no`, `PasswordAuthentication no`, `KbdInteractiveAuthentication no`; run `sudo systemctl reload ssh`. Keep your current session open and test a second login before closing it.
3. Firewall: allow 22, 80 and 443 only, deny everything else inbound (`ufw default deny incoming; ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 443/tcp; ufw allow 443/udp; ufw enable`). Docker bypasses ufw for published ports, which is fine here because only 80/443 are published. Also close everything else in the provider's cloud firewall.
4. Unattended security upgrades: `sudo apt install unattended-upgrades` and `sudo dpkg-reconfigure -plow unattended-upgrades`. Install `fail2ban` for SSH.
5. Install Docker Engine from Docker's official repository (not a snap).
6. Turn on provider snapshots or backups of the whole VPS as a second layer, in addition to section 5.

## 3. Install and configure

```sh
git clone <your repository> /opt/ziad && cd /opt/ziad
node scripts/make-production-env.mjs --site englishroom.example --admin console.englishroom.example --email teacher@your-real-mailbox
```

This writes `.env.production` (mode 0600) with fresh random secrets for the database owner, `ziad_app`, `ziad_worker`, the auth secret and object storage. Open it and fill in the mail settings (section 6). Back the file up in a password manager; losing `BETTER_AUTH_SECRET` or `POSTGRES_PASSWORD` is a data-loss event.

First teacher account:

1. Put a strong one-time password in `ADMIN_BOOTSTRAP_PASSWORD` (`ADMIN_EMAIL` is the teacher's real mailbox).
2. `docker compose -f compose.production.yml --env-file .env.production up -d --build --wait`
3. Enroll the teacher's authenticator with the one-time enrollment token command from the security round (a CLI run on the server; see the project's security notes for its exact name). Sign in at `https://<ADMIN_DOMAIN>/en/teacher`, set up the authenticator, confirm it works.
4. Delete the `ADMIN_BOOTSTRAP_PASSWORD` value from `.env.production` and run the `up` command again. The password is only used by the migrate container and only when the teacher account does not exist.

Update the teacher's password if the provisioning password was ever sent over chat or email.

What must never be committed or pasted anywhere: `.env`, `.env.production`, anything under `secrets/`, database dumps, the S3 keys, the SMTP password, the TOTP enrollment token, screenshots that show them. `.gitignore` already excludes `.env*`; check `git status` before every commit.

## 4. Verify after the first start

```sh
curl -sI https://<SITE_DOMAIN>/en | grep -iE "strict-transport|content-security|permissions-policy"
curl -s -o /dev/null -w '%{http_code}\n' https://<SITE_DOMAIN>/en/teacher        # 404
curl -s -o /dev/null -w '%{http_code}\n' https://<ADMIN_DOMAIN>/en               # 404
curl -s -o /dev/null -w '%{http_code}\n' https://<ADMIN_DOMAIN>/en/teacher       # 200
docker compose -f compose.production.yml --env-file .env.production exec db psql -U ziad -d ziad -Atc "select rolname, rolsuper from pg_roles where rolname like 'ziad%'"
```

Run SSL Labs against both hostnames. Sign up a test student, pass the email code, submit a payment claim, approve it as the teacher, play a lesson.

## 5. Backups (Postgres and object storage) and a restore test

Nothing here is automatic yet; set it up before real students pay.

Postgres, nightly, to a different machine or bucket:

```sh
docker compose -f compose.production.yml --env-file .env.production exec -T db pg_dump -U ziad -d ziad -Fc > /var/backups/ziad/db-$(date +%F).dump
```

Object storage (videos, materials, receipts). The `storage` volume is the source of truth: stop nothing, but snapshot it consistently, for example `docker run --rm -v ziad-prod_storage:/data:ro -v /var/backups/ziad:/out alpine tar czf /out/storage-$(date +%F).tgz -C /data .` (use `rclone` or `restic` to push the files off the VPS and to keep versions). Receipts are the legal record of payments: keep them at least as long as your accounting requires.

Encrypt backups before they leave the VPS (`age` or `restic`), keep at least 14 daily copies plus 3 monthly, and store the encryption key separately from the backups.

Restore test (do this once now and every quarter), on a scratch machine or a different Compose project name:

1. Start a clean stack: `docker compose -p ziad-restore -f compose.production.yml --env-file <test env> up -d db`.
2. `docker compose -p ziad-restore ... exec -T db pg_restore -U ziad -d ziad --clean --if-exists < db-YYYY-MM-DD.dump`.
3. Extract the storage archive into the new `storage` volume, start the rest, and open a lesson and a receipt. A backup you have not restored is not a backup.

The `ziad_app` and `ziad_worker` roles are re-created and re-granted by `migrate` on the first start after a restore.

## 6. Email (required: the sign-up codes and teacher alerts depend on it)

Students cannot register without it. Set these in `.env.production`:

| Provider | Settings |
| --- | --- |
| Gmail / Google Workspace (low volume) | `EMAIL_PROVIDER=gmail`, `SMTP_USER=<mailbox>`, `SMTP_PASSWORD=<16-character app password>` (needs 2-step verification), `SMTP_FROM=<same mailbox or an alias>`. Limit is about 500 messages a day; the app caps itself at `SMTP_DAILY_LIMIT` (default 300). |
| Any transactional provider (Brevo, Mailgun, Amazon SES, Postmark) | `EMAIL_PROVIDER=smtp`, `SMTP_HOST=<provider host>`, `SMTP_PORT=587` with `SMTP_SECURE=false` (STARTTLS is then required) or `SMTP_PORT=465` with `SMTP_SECURE=true`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM=study@<SITE_DOMAIN>` |

For a provider on your own domain, add the SPF, DKIM and DMARC records the provider lists, otherwise codes land in spam. Test with a Gmail and an Outlook address and check the headers show SPF/DKIM pass.

## 7. Monitoring and alerts

- Uptime: an external monitor (UptimeRobot, Better Stack, healthchecks.io) on `https://<SITE_DOMAIN>/api/v1/health` and `https://<ADMIN_DOMAIN>/api/v1/health` every minute, alerting by SMS or email you read.
- Disk: alert at 80% (`df`). Videos and receipts grow; Docker logs are already capped.
- Certificates: Caddy renews automatically; the uptime monitor catches a failure. Also watch `docker compose ... logs proxy` after DNS changes.
- Containers: `docker compose -f compose.production.yml --env-file .env.production ps` shows health; all services have restart policies and healthchecks.
- Teacher alert emails (new-device sign-in, repeated failed teacher sign-ins) go to `ADMIN_EMAIL`; use a mailbox that is checked on a phone.
- Look at `docker compose ... logs --since 24h api | grep -i error` weekly.

## 8. Updating

```sh
cd /opt/ziad && git pull
docker compose -f compose.production.yml --env-file .env.production up -d --build --wait
```

`migrate` runs first, applies additive migrations, refreshes roles, and the API only starts after it succeeds. Take a database dump before every update. To update base images, bump the pinned digests in `compose.production.yml` and the Dockerfiles in a reviewed change, rebuild, and run the checks in section 4. Roll back by checking out the previous commit and running the same `up`; migrations are additive so older code keeps working.

## 9. Remaining items to know about

- Mailpit and Redis are gone from production. The local demo still uses Mailpit (bound to 127.0.0.1 only; its UI has no password because the launcher and smoke test read it).
- Object storage is a single SeaweedFS volume on the same VPS. For more safety, switch to an independent S3 bucket (`compose.external-storage.yml` shows the settings; adapt it for production).
- HSTS is set without `includeSubDomains` and without preload. After a few weeks of clean operation consider `max-age=63072000; includeSubDomains` if nothing else lives on the domain.
