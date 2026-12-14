# Launch plan: first public test from Egypt

Written 14 Dec 2026 for the first public test (a few dozen students, the teacher uploading real lessons). It builds on
[going-live.md](going-live.md), which holds the full production checklist. Prices were read on the providers' sites on
14 Dec 2026; check them again when you buy.

## Decision: rent a server in Europe, not a computer at home

| | Old computer at home in Egypt | Rented cloud server in Germany or Finland |
|---|---|---|
| Upload speed (what students download from) | About 6–8 Mbps measured averages, enough for about 5–8 students watching at once | 1 Gbps or more, hundreds of students |
| Monthly data | Home quota (≈100–140 GB) would be used up in days by students streaming video | 20 TB included with Hetzner cloud plans |
| Power and line cuts | Load shedding up to 3 h a day happened in 2023–2024; every cut takes the site down | Data-centre power and network, with redundancy |
| Reachable from outside | Home lines usually have changing or shared addresses; port 80/443 policy unknown | Fixed public address, HTTPS just works |
| Cost | "Free" but adds quota top-ups and electricity, and risks the home line | About €17–20 a month for the test |

The only thing that still uses the home internet is the teacher **uploading** lessons (each upload counts once against the
home quota). The site's uploader resumes after a dropped connection, so an unstable line only slows it down.
Tip: export lessons at **720p** (about 0.5–1 GB per hour of video). The site converts every video to two qualities anyway,
so 1080p only makes the upload longer.

Latency from Egypt to Germany is fine for a website (the page loads and the video buffers ahead).

## What we use

| Piece | Choice | Cost (14 Dec 2026) |
|---|---|---|
| Server | Hetzner Cloud **CX43** (8 vCPU, 16 GB RAM, 160 GB disk, 20 TB traffic), Nuremberg or Helsinki. If that plan is unavailable: **CPX32** (4 vCPU, 8 GB, 160 GB) | CX43 from €16.49/month; CPX32 from €30.49/month (excl. VAT) |
| Server backups | Hetzner's daily backup option | +20 % of the server price |
| Domain | **mr-salem.com** (free on 14 Dec 2026) at Cloudflare Registrar, which sells at cost | about US$10–11 per year |
| DNS | Cloudflare (free plan), records set to "DNS only" (grey cloud) | free |
| Email (sign-up codes) | Brevo free plan (about 300 emails/day), with your domain verified | free for the test |
| Code | The private GitHub repository `ELP`, read by the server with a read-only deploy key | free |

**Test total: roughly €20–25 a month plus about $11 a year for the domain.**

Later, at about 5,000 students: keep the server and move videos to Cloudflare R2 (no download fees). That needs a planned
code change (presigned video URLs), described in the README.

**If Hetzner won't take the order** (on 14 Dec 2026 its pages showed new cloud orders as "currently unavailable", which
is usually temporary, and new accounts can be asked for ID): use the same size of server at another European provider
with Ubuntu, such as DigitalOcean (Frankfurt), OVHcloud or Netcup. Every step below stays the same.

## Step by step

### Step 1 — Buy the domain (15 minutes)
1. Create a free account at **dash.cloudflare.com** with an email you check.
2. Go to *Domain Registration → Register Domains*, search `mr-salem.com`, pay with the card that works abroad.
3. Turn on auto-renew. The domain is now managed in Cloudflare's DNS.

### Step 2 — Rent the server (20 minutes)
1. Create an account at **hetzner.com → Cloud**. Have your ID ready in case they ask for verification. Pay by card or PayPal.
2. Create a project "english-room" → *Add Server*:
   - Location: **Nuremberg** (or Helsinki).
   - Image: **Ubuntu 24.04**.
   - Type: **CX43** (or CPX32).
   - Networking: public IPv4 + IPv6.
   - SSH key: on your PC run `ssh-keygen -t ed25519` and paste the `.pub` file's content. No password logins.
   - Enable **Backups**.
   - Name: `english-room-1`.
3. Note the server's IPv4 address.
4. In Hetzner *Firewalls*, create one that allows only TCP 22, 80, 443 and UDP 443 inbound, and apply it to the server.

### Step 3 — Point the domain at the server (5 minutes, then a few minutes to spread)
In Cloudflare → `mr-salem.com` → *DNS*:
- `A  mr-salem.com  → <server IPv4>` (DNS only, grey cloud)
- `A  desk-<something only you know>.mr-salem.com → <server IPv4>` (DNS only): the teacher console's address
- `AAAA` records for both with the server's IPv6
- `CAA mr-salem.com 0 issue "letsencrypt.org"`

Keep them **grey (DNS only)**: Cloudflare's free proxy is not allowed to carry video, and the server gets its own HTTPS
certificate automatically.

### Step 4 — Prepare the server (30 minutes)
Follow [going-live.md section 2](going-live.md#2-vps-hardening-before-installing-anything): non-root user, SSH keys
only, firewall, automatic security updates, fail2ban, Docker Engine from Docker's repository. Also install Node.js 22
(`curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt install -y nodejs`).

### Step 5 — Get the code onto the server (10 minutes)
1. On the server: `ssh-keygen -t ed25519 -f ~/.ssh/elp_deploy -N ""`, then `cat ~/.ssh/elp_deploy.pub`.
2. On GitHub → `ELP` → *Settings → Deploy keys → Add* → paste it, **read-only**.
3. `GIT_SSH_COMMAND="ssh -i ~/.ssh/elp_deploy" git clone git@github.com:<owner>/ELP.git /opt/ziad`
4. Put the real teacher photo in `apps/web/public/teacher-salem.jpg` (the repository only has a placeholder).

### Step 6 — Email (20 minutes)
1. Create a free **Brevo** account → *Senders & Domains* → add `mr-salem.com`.
2. Add the SPF, DKIM and DMARC records Brevo shows into Cloudflare DNS. Wait until Brevo says "authenticated".
3. Brevo → *SMTP & API* → create an SMTP key. You need: host, port 587, login, key.

### Step 7 — Configure and start (20 minutes)
```sh
cd /opt/ziad
node scripts/make-production-env.mjs --site mr-salem.com --admin desk-<something>.mr-salem.com --email <teacher's real mailbox>
nano .env.production   # fill EMAIL_PROVIDER=smtp, SMTP_HOST, SMTP_PORT=587, SMTP_SECURE=false, SMTP_USER, SMTP_PASSWORD,
                       # SMTP_FROM=study@mr-salem.com, and a strong one-time ADMIN_BOOTSTRAP_PASSWORD
docker compose -f compose.production.yml --env-file .env.production up -d --build --wait
```
Then enroll the teacher's authenticator: `docker compose -f compose.production.yml --env-file .env.production exec api node dist/admin-enroll-token.js <teacher email>`,
sign in at `https://desk-<something>.mr-salem.com/en/teacher`, scan the code with the authenticator app, and remove
`ADMIN_BOOTSTRAP_PASSWORD` from `.env.production` (run the same `up` command again).
Save `.env.production` in a password manager: losing it means losing access to the data.

### Step 8 — Check it (15 minutes)
Run the four checks in [going-live.md section 4](going-live.md#4-verify-after-the-first-start), then:
1. On a phone on mobile data: open `https://mr-salem.com/ar`, sign up as a test student, receive the email code.
2. Teacher: upload a short lesson video from home, watch it process, publish it.
3. Approve the test student's payment, play the video on the phone. Try the 2-device limit with a third browser.
4. Add a free uptime monitor (UptimeRobot) on `https://mr-salem.com/api/v1/health`.

### Step 9 — Invite the test students
Share `https://mr-salem.com`. Watch `docker compose ... logs --since 1h api` the first evening and the server graphs in
Hetzner (CPU while videos process, traffic).

### Updating after the teacher's next tweaks
Changes are made in the local copy, synced into `ELP`, pushed, then on the server:
`cd /opt/ziad && git pull && docker compose -f compose.production.yml --env-file .env.production up -d --build --wait`
(take a database dump first; see going-live.md section 8).

### Before real paying students
Nightly encrypted database and storage backups off the server, plus one restore test (going-live.md section 5).
