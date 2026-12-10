# Production vs development environments

**Rule James wants:** try changes on **development** first; only promote to **production** when happy. Never edit the live production database while staff are working.

## What exists today

| Piece | Production | Development (before you finish the clicks below) |
|-------|------------|--------------------------------------------------|
| Frontend | Vercel `https://workshop-management-psi.vercel.app/` | Git branch `development` only — **no separate hosted site** (preview URLs were not configured) |
| API | Railway `https://workshopmanagementproductiona8e5.up.railway.app` | **No second Railway service** |
| Database | Volume file `/data/workshop.db` (~14.7 MB after MechanicDesk + native jobs) | Empty / local-only if you run `npm run dev` on a laptop |
| Client API URL | `client/.env.production` → production Railway | Same file — so any “dev” frontend that was built without overrides still hit **production** |

That is why editing “development” while pointing at the production API disrupted live users.

## Target setup (parallel sites)

1. **Production API** — existing Railway service + existing volume (`/data/workshop.db`). Leave it alone for experiments.
2. **Development API** — **new** Railway service + **its own** volume at `/data/workshop.db` (different volume = safe).
3. **Development frontend** — Vercel **Preview** (or a second Vercel project) with `VITE_API_URL` = the **development** Railway URL.
4. **Data on development** — prefer a **one-time copy of production’s `workshop.db`** (includes MechanicDesk history **and** jobs created natively in the app). Optionally re-seed from `MechanicDeskData.xls` on the development volume only.

---

## Part A — Create the development Railway API (click-by-click)

Do this in [Railway](https://railway.com/dashboard). You need a second service; do **not** reuse the production volume.

1. Open the **same project** that already has the production workshop API.
2. Click **New** → **GitHub Repo** → `jbm27/workshop-management`  
   (or **Duplicate** / **+ Service** from the same repo if you prefer).
3. Name it clearly, e.g. **`workshop-api-development`**.
4. Service **Settings**:
   - **Root Directory:** `server`
   - **Watch Paths:** leave default / `server/**` is fine
   - **Healthcheck Path:** leave **blank** (same as production)
5. **Variables** (Variables tab) — set at least:

   | Name | Value |
   |------|--------|
   | `APP_ENV` | `development` |
   | `DB_PATH` | `/data/workshop.db` |
   | `NODE_ENV` | `production` (Railway runtime; `APP_ENV` is what marks this as the dev site) |
   | `PUBLIC_BASE_URL` | the public HTTPS URL Railway gives this service (set after first deploy) |
   | `PORTAL_BASE_URL` | your development frontend URL (set after Vercel preview exists) |

   Optional while seeding: `ALLOW_DB_RELOAD=1` (remove after).

6. **Volume** (critical):
   - Open the **development** service → **Volumes** → **Add Volume**
   - Mount path: `/data`
   - This must be a **new** volume. Do **not** attach the production volume.
7. Deploy. Open the service **Settings → Networking / Public Domain** and copy the URL  
   (something like `https://….up.railway.app`).
8. Check: open `https://YOUR-DEV-API/api/health`  
   You should see `"appEnv":"development"` and `"db":"/data/workshop.db"`.

**Production check (should still say production / unknown and the same prod host):**  
`https://workshopmanagementproductiona8e5.up.railway.app/api/health`

---

## Part B — Put production data onto development (recommended)

This copies **everything** in production SQLite: MechanicDesk imports **and** jobs/customers/invoices created in the app. It does **not** write to production if you only **download** from prod and **upload/clone** onto the development service.

### B1 — Download a snapshot from production (pick one)

#### Option 1 — Temporary API download (easiest)

1. On the **production** Railway service → Variables → add `ALLOW_DB_SNAPSHOT=1` → wait for redeploy.
2. Log into the **production** website as an admin who can manage the team.
3. In the browser developer console (or any HTTP client), call:

   ```bash
   # Replace TOKEN with your admin bearer token from localStorage key admin_token
   curl -L -H "Authorization: Bearer TOKEN" \
     -o workshop-prod-snapshot.db \
     "https://workshopmanagementproductiona8e5.up.railway.app/api/admin/db-snapshot"
   ```

4. **Immediately** delete `ALLOW_DB_SNAPSHOT` from production Variables and redeploy.
5. Keep `workshop-prod-snapshot.db` on your computer (or upload it to the **development** volume — next step).

#### Option 2 — Railway Shell copy on production (read-only of live file)

1. Production service → **Shell**.
2. Run:

   ```bash
   echo "$DB_PATH"
   ls -lh "$DB_PATH"
   cp "$DB_PATH" "/data/workshop-prod-snapshot-$(date +%Y%m%d).db"
   ls -lh /data/workshop-prod-snapshot-*.db
   ```

3. Download that snapshot file from the volume / your laptop using whatever Railway file download path you use.  
   You are only **copying**; do not run import/APPLY on production.

### B2 — Load the snapshot onto the development volume

1. **Stop** (or turn off) the **development** API service so it cannot overwrite the file from memory.
2. Put `workshop-prod-snapshot.db` on the **development** volume (upload, or Shell + `curl`/`cp`).
3. Development service → **Shell**:

   ```bash
   # Dry-run
   SOURCE_DB=/data/workshop-prod-snapshot.db DEST_DB=/data/workshop.db DEST_IS_DEV=1 npm run db:clone

   # Apply (overwrites development DB only)
   SOURCE_DB=/data/workshop-prod-snapshot.db DEST_DB=/data/workshop.db DEST_IS_DEV=1 APPLY=1 npm run db:clone
   ```

   If the snapshot is only on your laptop, copy it into the Shell environment first, or set `SOURCE_DB` to wherever you placed it under `/data`.

4. **Start / Restart** the development API.
5. Confirm: `https://YOUR-DEV-API/api/health` → `appEnv: development`.  
   Spot-check jobs (including ones created in the app, not only MechanicDesk numbers).

The clone script refuses to run without `DEST_IS_DEV=1`, and blocks writing `/data/workshop.db` when the process looks like production unless you override (do not override on production).

---

## Part C — Seed development from MechanicDesk Excel only (optional)

Use this if the development DB is empty and you do **not** have a production snapshot. This does **not** include jobs that were typed into the app after the Excel export — for those, use Part B.

Railway root directory is `server`, so the big `MechanicDeskData.xls` at the **repo root is not on the server image**. Put it on the **development volume** once:

1. Upload `MechanicDeskData.xls` to the development volume as `/data/MechanicDeskData.xls`  
   (the smaller `server/MechanicDeskCustomerVehcileData.xls` is enough for customers/vehicles only).
2. **Stop** the development API.
3. Shell on **development**:

   ```bash
   DB_PATH=/data/workshop.db MECHANICDESK_XLS=/data/MechanicDeskData.xls DRY_RUN=1 npm run seed:mechanicdesk:dev
   DB_PATH=/data/workshop.db MECHANICDESK_XLS=/data/MechanicDeskData.xls APPLY=1 npm run seed:mechanicdesk:dev
   ```

4. Restart development API. Spot-check J18 / INV-13 / a customer KRA PIN.

Same scripts work locally with `DB_PATH=./db/workshop-dev.db`.

---

## Part D — Point the development website at the development API

1. Open the Vercel project for `workshop-management`.
2. **Settings → Environment Variables**:
   - **Production:** `VITE_API_URL` = `https://workshopmanagementproductiona8e5.up.railway.app`  
     (same as today’s `client/.env.production`)
   - **Preview** (and/or **Development**): `VITE_API_URL` = `https://YOUR-DEV-API`  
     (no trailing `/api` needed; the client adds `/api`)
3. Redeploy Preview after changing vars (env is baked in at build time).
4. Open a Preview deployment (from a PR or the `development` branch).  
   In the browser network tab, API calls must go to the **development** Railway host — not production.

Optional: create a second Vercel project “workshop-management-dev” always built from branch `development` with only the development `VITE_API_URL`.

---

## Confirm you are on the right site

| Check | Production | Development |
|-------|------------|-------------|
| Frontend URL | `https://workshop-management-psi.vercel.app/` | Vercel Preview / dedicated dev project |
| `GET …/api/health` → `appEnv` | `production` or unset | `development` |
| `GET …/api/health` → `db` | `/data/workshop.db` on **prod** volume | `/data/workshop.db` on **dev** volume |
| Experiments / imports | **Do not** | Yes |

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

- Never run `APPLY=1` import or `db:clone` against production while users are working.
- Never attach the production volume to the development service.
- After any APPLY on a Railway service, **Restart** that service (sql.js keeps the DB in memory).
- Turn `ALLOW_DB_SNAPSHOT` **off** on production after downloading.
- Tips / unfinished features stay off until James says otherwise (`FEATURE_TIPS`).
