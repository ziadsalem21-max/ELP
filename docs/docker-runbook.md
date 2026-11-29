# ZIAD on Docker: runbook

This is for running The English Room on this Windows PC with Docker Desktop. Every command runs from `C:\ai\ZIAD` in a normal terminal.

## The five words you need

| Word | What it is | In ZIAD |
|---|---|---|
| **Image** | A frozen package: an operating system layer, the program and its libraries. It's read-only. | `postgres:18.7-alpine`, `caddy:2.11.9-alpine`, plus three images built from this folder: `api`, `web` and `media` |
| **Container** | A running copy of an image. You can delete it and recreate it from the image at any time. | `ziad-db-1`, `ziad-api-1`, `ziad-web-1` … |
| **Volume** | A disk that outlives containers. Deleting a container leaves its volume, and your data, intact. | `pgdata` (database), `storage` (videos, receipts), `maildata` |
| **Network** | A private network that only listed containers can join. | `edge` (proxy, web, api), `data` (db, mailpit, api, migrate, worker), `objects` (storage, api, worker; no internet) |
| **Compose** | One file (`compose.yml`) that describes all of the above, so one command starts everything in the right order. | Project name `ziad`. The `app` profile adds the services built from this folder. |

Docker Desktop runs Linux containers inside a small Linux virtual machine (WSL2). That's why virtualization had to be turned on in the BIOS.

## Start everything

```bash
node scripts/start-local.mjs --engine docker
```

What this does, in order (see `scripts/start-local.mjs`):
1. On the first run it writes `.env` with random passwords for the database, storage and auth, and the teacher's password. A later run reuses that file, so your data stays reachable.
2. `docker compose --profile app up -d --build --wait`:
   - `--build` builds the `api`, `web` and `media` images from `apps/` and `infra/media/`.
   - `up -d` creates the containers and runs them in the background.
   - `--wait` waits until every container's health check passes. The database answers `pg_isready`, and the API answers `/api/v1/health`.
3. `media-init` uploads the demo videos to storage once, then exits. That's expected.
4. It creates demo student accounts and writes the logins to `.local/DEMO-ACCESS.md`.

The first run downloads about 1–2 GB of images and builds the app, so expect 5–15 minutes. Later runs take seconds.

## Look inside

```bash
docker compose -p ziad --profile app ps -a
```
This lists every container, its state (`running`, `exited`) and its health (`healthy`, `starting`).

```bash
docker compose -p ziad --profile app logs -f api
```
This follows the API's logs live. Ctrl+C stops following without stopping the container. Swap `api` for `web`, `db`, `media-worker`, `proxy`, `storage` or `mailpit`.

```bash
docker compose -p ziad exec db psql -U ziad -d ziad
```
This opens a SQL prompt inside the database container. Type `\dt` to list tables and `\q` to quit.

```bash
docker stats
```
This shows live CPU and memory for each container. Ctrl+C exits.

## Stop, start, reset

| Goal | Command | Data kept? |
|---|---|---|
| Stop everything | `docker compose -p ziad --profile app stop` | yes |
| Start again | `node scripts/start-local.mjs --engine docker` | yes |
| Remove containers | `docker compose -p ziad --profile app down` | yes (volumes stay) |
| **Wipe everything** | `docker compose -p ziad --profile app down -v`, then delete `.env` and `.local\` | **no**, every account, payment and video is gone |
| Rebuild after code changes | `docker compose -p ziad --profile app up -d --build --wait` | yes |

## Links

| What | Address |
|---|---|
| Site (EN / AR) | http://localhost:8088/en · http://localhost:8088/ar |
| Teacher console | http://localhost:8088/en/teacher |
| Mailpit (email codes) | http://localhost:8025 |
| Logins | `.local/DEMO-ACCESS.md` |

Ports are bound to `127.0.0.1`, so they're reachable only from this PC. For the phone, run the public-only bridge beside the stack:

```bash
node scripts/preview-lan.mjs --host 192.168.1.50
```
Then open `http://192.168.1.50:8089/en` on the phone, connected to the same Wi‑Fi. If Windows Firewall asks, allow Node.js on **Private** networks only.

## The outside check

```bash
node scripts/start-local.mjs --engine docker --smoke
```
This builds a **separate** throwaway copy on ports 18088/18025. It tests sign-up with an email code, payment and approval, protected video playback, learning, support and a restart, then deletes itself if everything passes. Green means the stack works. You don't need to take my word for it.

## Uploading a container image ("pushing")

You never upload a running container. You upload its **image** to a **registry**, which is an online library of images. Anyone with access can then `pull` it and run it.

### Step by step: Docker Hub (free private repo)

1. Create an account at hub.docker.com and a **private** repository, for example `yourname/ziad-api`.
2. Sign in from the terminal. Use an access token from Account settings → Personal access tokens, not your password:
   ```bash
   docker login -u yourname
   ```
3. Find the image Compose built:
   ```bash
   docker images
   ```
   It shows up as `ziad-api` with tag `latest`.
4. Give it a registry name and a version:
   ```bash
   docker tag ziad-api:latest yourname/ziad-api:0.1.0
   ```
5. Upload it:
   ```bash
   docker push yourname/ziad-api:0.1.0
   ```
6. On any other machine:
   ```bash
   docker pull yourname/ziad-api:0.1.0
   ```

GitHub's registry works the same way. Log in with `docker login ghcr.io -u <github-user>`, using a token with the `write:packages` scope. Then name the image `ghcr.io/<github-user>/ziad-api:0.1.0`.

### Without the internet (USB / sending to a friend)

```bash
docker save ziad-api:latest ziad-web:latest ziad-media:latest -o ziad-images.tar
```
Copy the `.tar` file across, then on the other PC run:
```bash
docker load -i ziad-images.tar
```

### Rules before pushing

- **Secrets aren't in the images.** Passwords come from `.env` when the container starts, which is why `.env` and `.local/` must never be pushed or zipped for others.
- Keep the repository **private** until the code is meant to be public. An image contains the full app code.
- Tag real versions (`0.1.0`, `0.2.0`). Pushing only `latest` makes it impossible to roll back to a known build.

## When something fails

1. `docker compose -p ziad --profile app ps -a` shows which container isn't `healthy`.
2. `docker compose -p ziad --profile app logs <name>` usually explains why on its last lines.
3. If Docker itself won't start, open Docker Desktop and check the bottom-left status. `wsl --status` must not say "unable to start".
