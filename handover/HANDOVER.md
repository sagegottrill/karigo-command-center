# FleetOpsX — Project Handover

**Date:** 20 November 2026
**Project:** FleetOpsX / Petroline Transport Portal — live at <https://petroline.fleetopsx.com>
**Handover package:** `fleetopsx-code-2026-11-20.tar.gz` (source, 186 MB) · `fleetopsx-db-2026-11-20.sql.gz` (database, 4 MB)

This sheet is the register of what exists, where it lives, and what must change hands. Nothing in it is a password — the secrets themselves travel out of band (see §4).

---

## 1. Source code

| Item | Value |
|---|---|
| Local project folder | `karigo-command-center/` (this archive) |
| Git branch | `main` |
| Remote `origin` | `https://github.com/sagegottrill/karigo-command-center.git` |
| Remote `fleetopsx-frontend` | `https://github.com/sagegottrill/FleetOpsX-Frontend.git` |
| Last commit | `c0cf120 Split one record into the two decisions it always carried.` |
| **Uncommitted work** | **143 changed paths are not committed** — they are inside the archive, but not in Git. Commit before the GitHub account is handed over or those changes exist in one copy only. |
| Stack | React + TanStack Router (Vite) frontend · Express + Prisma API · PostgreSQL |

**Run locally**
```bash
npm install
npm run dev                     # frontend
cd backend && npm install && node index.ts   # API
```
**Production build (frontend)** — must use the node-server preset:
```bash
NITRO_PRESET=node-server npm run build
```

## 2. Live infrastructure

**Server:** `2.28.45.216` (root, SSH key — see §4)

| Service | Where | Managed by |
|---|---|---|
| API | `/var/www/fleetopsx-api` — `127.0.0.1:3001` | pm2 process `fleetopsx-api` |
| Web | `/var/www/fleetopsx-web-releases/<release>` — blue/green on 3100 / 3101 | pm2 `fleetopsx-web-a` / `fleetopsx-web-b` |
| Web deploy | `bash /root/deploy-web.sh /tmp/<release>.tar.gz` | script |
| API deploy | `./backend/sync-api.sh push` (from the project) | script |
| Reverse proxy | nginx: `sites-enabled/fleetopsx-api`, `fleetopsx-web`, `default` | nginx |
| Database | PostgreSQL on `127.0.0.1`, database `fleetopsx`, user `fleetopsx` | local |
| Prisma | `backend/prisma/schema.prisma`; after a schema change run `npx prisma generate` then restart the API | CLI |

**Rollback:** the previous web release folder is kept; `deploy-web.sh` health-checks the idle slot before switching. API rollback is `git`/archive + `sync-api.sh push`.

## 3. Environment variables — names only

The API reads these from `/var/www/fleetopsx-api/.env` (never committed, never in this archive):

- `DATABASE_URL` — PostgreSQL connection string (contains the DB password)
- `JWT_SECRET` — signs every staff and partner session; **rotating it logs everyone out**
- `CORS_ORIGINS` — allowed frontend origins
- `PORT` — 3001
- `NODE_ENV` — production

The frontend has no secrets: it talks to the API with the user's own token.

## 4. Access to transfer (out of band — not in this package)

Send these through a sealed channel (password manager share, encrypted file), **not** email or chat:

- [ ] SSH private key or root password for `2.28.45.216`
- [ ] Database password (inside `DATABASE_URL`) and/or a new DB user created for the client
- [ ] `JWT_SECRET` value
- [ ] GitHub: ownership/transfer of `sagegottrill/karigo-command-center` and `sagegottrill/FleetOpsX-Frontend`
- [ ] Domain/DNS control for `fleetopsx.com` (and the `petroline` subdomain record)
- [ ] Any third-party accounts used for this project (hosting, email, monitoring) — none are currently wired into the app besides the server itself

**Rotate after handover:** SSH key, DB password, `JWT_SECRET`. A returned credential is still a known credential, and `JWT_SECRET` rotation is the only way to invalidate sessions held by people who have left.

## 5. Data

| Item | File / location |
|---|---|
| Full database dump (schema + data, owner/privilege-free) | `fleetopsx-db-2026-11-20.sql.gz` |
| Restore | `gunzip -c fleetopsx-db-2026-11-20.sql.gz \| psql "<target DATABASE_URL>"` |
| Uploaded documents/photos | served by the API from the server's storage path; included in the server filesystem, not in the SQL dump |

## 6. What the archive contains

- Full frontend (`src/`, `public/`, config, `package.json`, lockfile)
- Full API (`backend/index.ts`, `backend/prisma/schema.prisma`, `backend/scripts/`, migrations)
- Build/deploy scripts and the operator docs already in the repo
- **Excluded deliberately:** `node_modules`, `.output` (build output), `.env*` files, chat attachments — restore dependencies with `npm install`.

## 7. Known open items at handover

1. **143 uncommitted files** — everything the last three weeks produced is in the archive but not in Git. Commit and push before the GitHub account changes hands.
2. Seven store shelf lines were re-priced to their ledger average on 20 Nov (net +₦553,148 of stock value); `SP0614 Body Valve` doubled (₦50,000 → ₦100,000) and is worth a sanity check against the purchase receipt.
3. The 46 historical purchase orders still read `Asked by — Part Petroline` (the shared store login). Left as-is on the owner's instruction.
4. Fuel/stock pricing follows the owner's weighted-average rule; do not "simplify" it to last-price, or truck maintenance costs and the dashboard totals will disagree with the store ledger.
