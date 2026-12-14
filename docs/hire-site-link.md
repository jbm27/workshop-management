# Workshop ↔ Vehicle Hire link

_Note for Homer and James, 14 Dec 2026. Built on the `development` branch here and on `homer/workshop-link` in `chequered-flag-site`. Nothing is live yet._

## What it does

1. **A hire car in the workshop can't be rented.**
   - As soon as a hire car has a job card in the workshop app, the hire site treats it as booked on every date:
     - the website won't offer it;
     - the desk can't put it on a booking;
     - website bookings and edits skip it when choosing a free car.
   - It becomes available again only when the job card is **Completed** (or **Cancelled**). **Vehicle released** is not enough. That's Homer's choice.
2. **Mileage updates itself.**
   - The hire site's odometer for each car is raised to the workshop's highest reading: test drives, check-in or check-out.
   - It only ever goes up, and readings over 2,000,000 km are ignored as typos.
   - The desk shows where the reading came from, e.g. "235,642 km · from the workshop (test drive, Mon 14 Dec)".

## How it works

- **Workshop app (this repo):** new read-only endpoint `GET /api/fleet/status`.
  - It uses the same key and fleet customers as the existing `/api/fleet/maintenance` (`HIRE_FLEET_API_KEY`, `HIRE_FLEET_CUSTOMER_IDS`).
  - For each hire car it returns the open job cards and the best odometer reading.
  - Code: `server/src/routes/fleet.js`. Tests: `server/src/fleetStatus.test.js`.
- **Hire site (`chequered-flag-site`):**
  - **Sync:** checks that endpoint at most every 2 minutes and stores the result in a new `workshop_status` table. Code: `src/lib/workshopStatus.ts`, plus the sync in `src/lib/db.ts`.
  - **If the workshop can't be reached:** the last known status is kept, so a car in the workshop doesn't suddenly become rentable.
  - **Desk:** the car shows an **In workshop** badge with the job number. If a hire was already booked on it, the desk shows "Booked while in workshop: change the car".
  - **"Back from hire" check:** the automatic odometer update does not change the record's "last updated" time. That time is how the desk knows a car was checked after a hire.

## Which cars count as hire cars

- **Ownership:** hire cars are the vehicles under the customer **THE CHEQUERED FLAG LTD (CFL)** in the workshop app, plus any car whose job card is billed to it. Its customer ID is 1 in the copy of the database used for testing.
- **Production setting:** `HIRE_FLEET_CUSTOMER_IDS` on Railway production must be that customer's ID. It probably already is, because the existing workshop history on the hire desk uses it.
- **Plate matching:** number plates must match between the two systems. Spaces, dashes and capital letters don't matter.

## To switch it on (James)

1. **Workshop:** merge `development` → `main` and deploy, so production has `/api/fleet/status`.
2. **Hire site:** review and merge `homer/workshop-link`. It is built on top of PR #40 (`homer/updates-2026-12-10`), so merge #40 first.
3. **Hire site settings on Vercel:**
   - **Production:** nothing new. It uses the production workshop server, and `HIRE_FLEET_API_KEY` is already set.
   - **Preview (optional, for testing first):** set `WORKSHOP_API_URL=https://workshop-management-development-d23a223a.up.railway.app`. Also make sure the development workshop server has the same `HIRE_FLEET_API_KEY` and `HIRE_FLEET_CUSTOMER_IDS`.
4. The hire site creates the new `workshop_status` table by itself on first start.

## Things to talk about

- **Completing a job needs a paid invoice.** The workshop app won't mark a job Completed until its invoice is created and fully paid. Hire-car jobs are billed to The Chequered Flag itself, so if those invoices aren't settled straight away, the car stays off hire after it's fixed. Options:
  - settle internal invoices on the day;
  - let jobs billed to The Chequered Flag be completed without payment;
  - free the car on **Vehicle released** instead.
- **No override on the desk.** Staff can't book a car that's in the workshop, even if they know it's ready. The fix is to complete the job card. We could add an override button if that's too strict.
- **Hire cars not found in the workshop.** In the copy of the workshop data used for testing, 7 of the 31 hire cars were not found under The Chequered Flag:
  - **KCC 985R** (the workshop has a **KCD 985R**: maybe a typo);
  - **KDY 573M**, **KBP 406F**, **KCB 749H**, **KCC 833T**, **KBW 554A**, **KCE 132P**.

  These won't be blocked or get mileage updates until they're under The Chequered Flag with the same plate. Production may already differ, so check there.
- **Repository access.** Claude was given write access to `chequered-flag-site` for this work, on branch `homer/workshop-link`. No PR has been opened yet.
