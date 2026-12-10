# Production vs development environments

**Rule:** try changes on **development** first; only promote to **production** when happy. Never edit the live production database while staff are working.

## What you already have

Railway project **`lucky-appreciation`** has two environments. Homer uses **development** before merge to `main`.

| | Production | Development (reuse this — do **not** create another service) |
|---|------------|--------------------------------------------------------------|
| Railway project | `lucky-appreciation` | same |
| Railway environment | `production` | **`development`** |
| Service name | (production API) | **`workshop-management`** (Online) |
| Volume | production volume | **`workshop-management-volume`** (or similar) — **already attached** |
| Public API | `https://workshopmanagementproductiona8e5.up.railway.app` | **`https://workshop-management-development-d23a223a.up.railway.app`** |
| Frontend | Vercel Production → `https://workshop-management-psi.vercel.app/` | Vercel **Preview** builds (and Homer’s pre-merge checks) |
| Data today | Full workshop DB (`/data/workshop.db`, MechanicDesk + native jobs) | Almost empty (probe: **2** customers — James + Homer only; no job history) |

Confirmed from a live Preview build: Vercel Preview already bakes in  
`VITE_API_URL=https://workshop-management-development-d23a223a.up.railway.app`  
while Production still uses `workshopmanagementproductiona8e5`.

If the development public hostname ever changes, copy it from Railway → development → service → **Settings → Networking / Public Domain**.

---

## Part A — Confirm the existing development service (checklist, no new service)

1. Open [Railway](https://railway.com/dashboard) → project **`lucky-appreciation`**.
2. Switch the environment toggle to **`development`** (not production).
3. Open service **`workshop-management`** (should show Online).
4. **Variables** — check / set:

   | Name | Expected |
   |------|----------|
   | `APP_ENV` | `development` (add if missing — health will show which site this is after this PR is deployed) |
   | `DB_PATH` | `/data/workshop.db` (or whatever path the volume uses; must match the mount) |
   | `PUBLIC_BASE_URL` | `https://workshop-management-development-d23a223a.up.railway.app` |
   | `PORTAL_BASE_URL` | your Preview / development frontend URL |

   Leave production’s variables alone.

5. **Volumes** — confirm a volume is attached (mount usually `/data`). Do **not** attach the production volume here.
6. Open in a browser:  
   `https://workshop-management-development-d23a223a.up.railway.app/api/health`  
   - Should return JSON with `"ok":true`.  
   - After this PR is on the development deploy: also `"appEnv":"development"` and `"db":"…"`.

**Production check (leave alone):**  
`https://workshopmanagementproductiona8e5.up.railway.app/api/health`

---

## Part B — Clone production data onto **this** development volume (recommended)

This copies **everything** in production SQLite: MechanicDesk imports **and** jobs created in the app. You only **read** production and **write** development.

### B1 — Download a snapshot from production

#### Option 1 — Temporary API download (after this PR is on production)

1. Railway → environment **`production`** → API service → Variables → add `ALLOW_DB_SNAPSHOT=1` → wait for redeploy.
2. Log into the **production** website as an admin who can manage the team.
3. On your laptop:

   ```bash
   # Replace TOKEN with localStorage admin_token from the production site
   curl -L -H "Authorization: Bearer TOKEN" \
     -o workshop-prod-snapshot.db \
     "https://workshopmanagementproductiona8e5.up.railway.app/api/admin/db-snapshot"
   ```

4. **Immediately** delete `ALLOW_DB_SNAPSHOT` from **production** Variables and redeploy.

#### Option 2 — Railway Shell on production (works today)

1. Railway → **`production`** → API service → **Shell**.
2. Run:

   ```bash
   echo "$DB_PATH"
   ls -lh "$DB_PATH"
   cp "$DB_PATH" "/data/workshop-prod-snapshot-$(date +%Y%m%d).db"
   ls -lh /data/workshop-prod-snapshot-*.db
   ```

3. Download that snapshot file to your laptop (Railway volume / file download). You are only **copying**; do not run import/APPLY on production.

### B2 — Load the snapshot onto the **existing** development volume

1. Switch Railway to environment **`development`** → service **`workshop-management`**.
2. **Stop** (or turn off) this development service so it cannot overwrite the file from memory.
3. Put `workshop-prod-snapshot.db` onto the **development** volume (upload under `/data/…`).
4. **Shell** on development:

   ```bash
   echo "$DB_PATH"
   # After this PR’s code is deployed to development:
   SOURCE_DB=/data/workshop-prod-snapshot.db DEST_DB="${DB_PATH:-/data/workshop.db}" DEST_IS_DEV=1 npm run db:clone
   SOURCE_DB=/data/workshop-prod-snapshot.db DEST_DB="${DB_PATH:-/data/workshop.db}" DEST_IS_DEV=1 APPLY=1 npm run db:clone
   ```

   **Fallback if `npm run db:clone` is not on the image yet** (old deploy):

   ```bash
   cp /data/workshop-prod-snapshot.db "${DB_PATH:-/data/workshop.db}"
   ls -lh "${DB_PATH:-/data/workshop.db}"
   ```

5. **Start / Restart** the development service only.
6. Confirm:  
   `https://workshop-management-development-d23a223a.up.railway.app/api/health`  
   Spot-check customers/jobs (including a job that was typed in the app, not only in MechanicDesk Excel).

`db:clone` refuses to run without `DEST_IS_DEV=1`. Never run it in the **production** environment.

---

## Part C — Optional: seed development from MechanicDesk Excel only

Use only if you cannot get a production snapshot. This **misses** jobs created in the app after the Excel export.

1. Upload `MechanicDeskData.xls` to the **development** volume as `/data/MechanicDeskData.xls`  
   (Railway Root Directory is `server`, so the big XLS at the repo root is **not** in the image).
2. Stop the development service.
3. Shell on **development**:

   ```bash
   DB_PATH="${DB_PATH:-/data/workshop.db}" MECHANICDESK_XLS=/data/MechanicDeskData.xls DRY_RUN=1 npm run seed:mechanicdesk:dev
   DB_PATH="${DB_PATH:-/data/workshop.db}" MECHANICDESK_XLS=/data/MechanicDeskData.xls APPLY=1 npm run seed:mechanicdesk:dev
   ```

4. Restart development. Spot-check J18 / INV-13 / a customer KRA PIN.

---

## Part D — How the frontend points at each API (already mostly set)

| Vercel target | `VITE_API_URL` | Site |
|---------------|----------------|------|
| **Production** | `https://workshopmanagementproductiona8e5.up.railway.app` | https://workshop-management-psi.vercel.app/ |
| **Preview** | `https://workshop-management-development-d23a223a.up.railway.app` | Each PR Preview (e.g. from Vercel’s Preview link on the PR) |

1. Vercel → project **workshop-management** → **Settings → Environment Variables**.
2. Confirm **Production** vs **Preview** (and Development) values match the table. Preview should **not** use the production Railway host.
3. Env is baked in at **build** time — after changing a var, redeploy Preview.
4. Quick check: open a Preview URL → browser Network tab → API calls must go to `workshop-management-development-d23a223a…`, not `workshopmanagementproductiona8e5…`.

Committed `client/.env.production` still lists production (used when no Vercel override). Preview overrides via the Vercel dashboard are what keep Homer’s previews on development.

Optional: a second Vercel project always built from branch `development` with the same Preview API URL.

---

## Confirm you are on the right site

| Check | Production | Development |
|-------|------------|-------------|
| Railway environment | `production` | `development` |
| Frontend | https://workshop-management-psi.vercel.app/ | Vercel Preview URL |
| API host | `workshopmanagementproductiona8e5…` | `workshop-management-development-d23a223a…` |
| Experiments / DB clone / imports | **Do not** | Yes |

---

## npm scripts (server/)

| Script | Purpose |
|--------|---------|
| `npm run db:clone` | Copy a snapshot file onto the development DB path (`DEST_IS_DEV=1`, `APPLY=1`) |
| `npm run seed:mechanicdesk:dev` | Init + MechanicDesk customers + jobs/invoices into `DB_PATH` |
| `npm run import:mechanicdesk` | Customers/vehicles/suppliers only |
| `npm run import:mechanicdesk:jobs` | Jobs/invoices + KRA backfill |
| `npm run init-db` | Create/migrate schema at `DB_PATH` |

---

## Safety reminders

- Do **not** create a second development service — reuse `lucky-appreciation` → `development` → `workshop-management`.
- Never attach the production volume to the development service.
- Never run `APPLY=1` import or `db:clone` in the **production** environment while users work.
- After any file replace on a Railway service, **Restart** that service (sql.js keeps the DB in memory).
- Turn `ALLOW_DB_SNAPSHOT` **off** on production after downloading.
- Tips / unfinished features stay off until James says otherwise (`FEATURE_TIPS`).
