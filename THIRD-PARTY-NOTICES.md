# Third-party notices

The English Room's own code is covered by [LICENSE](LICENSE). The components below keep their own licences.

## Bundled data

| Component | Where | Licence |
|---|---|---|
| [SecLists](https://github.com/danielmiessler/SecLists) common-password lists (`10k-most-common.txt`, `xato-net-10-million-passwords-1000000.txt`) | `apps/api/src/common-passwords.ts` (lower-cased, filtered extract) | MIT, Copyright (c) 2018 Daniel Miessler |

## Runtime dependencies (installed at build time, not stored in this repository)

| Area | Main packages | Licences |
|---|---|---|
| API (`apps/api`) | Hono, Better Auth, node-postgres, Zod, Nodemailer, AWS SDK for JavaScript, sharp (libvips), pdf-lib | MIT, MIT-0, Apache-2.0, LGPL-3.0 (libvips, dynamically linked) |
| Web (`apps/web`) | Next.js, React, hls.js, lucide-react | MIT, ISC |
| Fonts (`apps/web`, via Fontsource) | Cairo, Caveat, Readex Pro, Aref Ruqaa | SIL Open Font License 1.1 |
| Media worker (`infra/media`) | FFmpeg (from Debian), psycopg, boto3 | LGPL/GPL (FFmpeg, as a separate program), LGPL-3.0, Apache-2.0 |
| Containers | PostgreSQL, Caddy, SeaweedFS, Mailpit, Node.js, Python base images | PostgreSQL Licence, Apache-2.0, Apache-2.0, MIT, MIT, PSF |

The exact versions are pinned in each `package-lock.json`, `requirements*.txt`, `Dockerfile` and `compose*.yml`. Run
`npm ls --all` inside an app folder, or a licence scanner such as `trivy fs --scanners license .`, for the full list.
