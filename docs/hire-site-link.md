# Workshop ↔ Vehicle Hire link

_Note for Homer and James, 14 Dec 2026. Built on the `development` branch here and on `homer/workshop-link` in `chequered-flag-site`. Nothing is live yet._

## What it does

1. **A hire car in the workshop can't be rented.**
   - As soon as a hire car has an open job card in the workshop app, the hire site treats it as booked on every date:
     - the website won't offer it;
     - the desk won't put it on a booking;
     - website bookings and edits skip it when choosing a free car.
   - It becomes available again as soon as the job card is **Vehicle released** (or Completed or Cancelled). The invoice doesn't need to be paid first. That's Homer's choice.
2. **Owner override on the desk.** Homer, James and Joyce (and nobody else) can still put an in-workshop car on a booking.
   - Where: **Change vehicle** on the booking.
   - How: tick "Use it anyway (I've checked it's ready)" and type a reason.
   - What's recorded: the reason is added to the booking's staff note, e.g. "KCH 310S allocated by homer.johnstone on 2026-12-14; still in the workshop, used anyway: Brakes done, workshop to release later."
   - Elsewhere: **Add booking** has no override. It refuses an in-workshop plate with a clear message; add the booking with another car, then use Change vehicle.
   - The server enforces the same rule, so other staff can't get round it.
3. **Mileage updates itself.**
   - The hire site's odometer for each car is raised to the workshop's highest reading: test drives, check-in or check-out.
   - It only ever goes up, and readings over 2,000,000 km are ignored as typos.
   - The desk shows where the reading came from, e.g. "235,642 km · from the workshop (test drive, Mon 14 Dec)".

## Which cars count as hire cars

- **The hire site's list is the master list.** The hire site sends the workshop its own number plates and asks about exactly those cars.
- **Plate matching:** spaces, dashes and capital letters don't matter.
- **Ownership doesn't matter.** A car is matched whichever customer it is filed under in the workshop app. In testing, KDY 573M was under a different customer and was still picked up.
- **New cars:** a hire car that isn't in the workshop app yet needs nothing doing. It is linked automatically the first time it shows up on a job card.
- **Plates must still match.** The test data has **KCD 985R** in the workshop while the hire site has **KCC 985R**, which is probably a typo on one side. Worth checking.

## How it works

- **Workshop app (this repo):** new read-only endpoint `GET /api/fleet/status?plates=…`.
  - It uses the same key as the existing `/api/fleet/maintenance` (`HIRE_FLEET_API_KEY`).
  - For each plate it returns the open job cards (not yet released) and the best odometer reading.
  - Called without `plates`, it falls back to the cars under `HIRE_FLEET_CUSTOMER_IDS`.
  - Code: `server/src/routes/fleet.js`. Tests: `server/src/fleetStatus.test.js`.
- **Hire site (`chequered-flag-site`):**
  - **Sync:** checks that endpoint at most every 2 minutes and stores the result in a new `workshop_status` table. Code: `src/lib/workshopStatus.ts`, plus the sync in `src/lib/db.ts`.
  - **Who can override:** `src/lib/access.ts` (`WORKSHOP_OVERRIDE_USERS`: homer.johnstone, james.boyd.moss, joyce.wanjiru).
  - **If the workshop can't be reached:** the last known status is kept, so a car in the workshop doesn't suddenly become rentable.
  - **Desk:** the car shows an **In workshop** badge with the job number. If a hire was already booked on it, the desk shows "Booked while in workshop: change the car".
  - **"Back from hire" check:** the automatic odometer update does not change the record's "last updated" time. That time is how the desk knows a car was checked after a hire.

## Workshop days were wrong: fix before switching on (16 Dec 2026)

- **The problem.** Mechanic Desk jobs that were still **new** in the export were imported as **in progress** with no finish date. In this app they look open for ever:
  - the hire site counts those cars as in the workshop every day since, so the performance "ws" days are far too high;
  - with this link, those cars would also be blocked from hire.
- **Size.** On a copy rebuilt from the export the same way, 2026 shows **2,840** workshop days for the hire cars, against **87** in Mechanic Desk. 9 hire cars were affected (KBP 406F, KCJ 394G, KCJ 442Z, KCX 776J, KCB 722E, KDG 235D, KBW 212C, KAU 675F, KBW 554A), plus KCD 985R and 22 customers' jobs. After the repair it is 90 against 87; the difference is this week's test jobs.
- **The repair (James, on production).** `server/src/scripts/closeStaleImportedJobs.js` closes each such job at Mechanic Desk's finish time. It skips any job with work recorded in this app.
  1. Back up `workshop.db` and **stop the API**. A running API saves its own copy when it stops and would undo the repair.
  2. `MECHANICDESK_XLS=../MechanicDeskData.xls node src/scripts/closeStaleImportedJobs.js` lists what it would close.
  3. The same command with `APPLY=1` makes the changes. Then start the API.
- **Also fixed:**
  - the history sent to the hire site now counts the car as out on the day it was **released**, not the later "completed" day;
  - the hire site ignores cancelled job cards;
  - a future Mechanic Desk import closes "new" jobs whose finish time is before the export.
- **Plate typo.** The workshop has the Chequered Flag Bluebird as **KCD 985R**; the hire site lists **KCC 985R**. One of them needs correcting, or that car gets no history or blocking.

## To switch it on (James)

1. **Workshop:** merge `development` → `main` and deploy, so production has `/api/fleet/status`. Then run the repair above.
2. **Hire site:** review and merge `homer/workshop-link`. It is built on top of PR #40 (`homer/updates-2026-12-10`), so merge #40 first.
3. **Hire site settings on Vercel:**
   - **Production:** nothing new. It uses the production workshop server, and `HIRE_FLEET_API_KEY` is already set.
   - **Preview (optional, for testing first):** set `WORKSHOP_API_URL=https://workshop-management-development-d23a223a.up.railway.app`, and make sure the development workshop server has the same `HIRE_FLEET_API_KEY` and some value for `HIRE_FLEET_CUSTOMER_IDS`. The endpoint won't answer without one, even though the plates now decide which cars count.
4. The hire site creates the new `workshop_status` table by itself on first start.

## Things to talk about

- **Staff logins for the override.** The override works by desk username, so Joyce and James need desk logins named `joyce.wanjiru` and `james.boyd.moss`, the same names already used for the calendar link.
- **Repository access.** Claude was given write access to `chequered-flag-site` for this work, on branch `homer/workshop-link`. No PR has been opened yet.
