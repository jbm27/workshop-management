/**
 * Close job cards that the Mechanic Desk import left "in progress" by mistake.
 *
 * Mechanic Desk jobs still marked "new" in the export were imported as in_progress with no finish date.
 * Most were finished long ago, but in this app they look open for ever:
 *  - the hire site counts those cars as in the workshop every day since (performance "ws" days);
 *  - with the hire link, it would also stop them being hired.
 * (Homer, 16 Dec 2026: 9 hire cars, about 2,750 extra workshop days in 2026.)
 *
 * For each in_progress job whose number is a Mechanic Desk job that was "new" in the export, and that has had
 * nothing done to it in this app (no time logs, test drives or mechanics assigned, never released), this marks
 * it completed and released at Mechanic Desk's finish time (or the day it came in, if that is missing or later
 * than today). Every other job is left alone.
 *
 * Usage (from server/):
 *   MECHANICDESK_XLS=../MechanicDeskData.xls node src/scripts/closeStaleImportedJobs.js            (report only)
 *   MECHANICDESK_XLS=../MechanicDeskData.xls APPLY=1 node src/scripts/closeStaleImportedJobs.js    (make the changes)
 * Env: DB_PATH (default server/db/workshop.db).
 * Back up the database and STOP the API first: a running API saves its own copy of the data when it stops and
 * would undo these changes. Start it again after APPLY.
 */
import path from 'path';
import { fileURLToPath } from 'url';
import xlsxPkg from 'xlsx';
import { initDb, db, persistDb } from '../db.js';

const xlsx = xlsxPkg.default || xlsxPkg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const XLS = process.env.MECHANICDESK_XLS || path.join(__dirname, '..', '..', '..', 'MechanicDeskData.xls');
const apply = String(process.env.APPLY || '') === '1';

/** Excel serial or "dd-mm-yyyy[ hh:mm]" → "yyyy-mm-dd hh:mm:ss" (UTC as stored by the import). */
function mdDate(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const d = new Date(Date.UTC(1899, 11, 30) + value * 864e5);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 19).replace('T', ' ');
  }
  const m = /^(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{2}):(\d{2}))?/.exec(String(value).trim());
  return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4] || '00'}:${m[5] || '00'}:00` : null;
}

console.log(`Reading ${XLS} …`);
const wb = xlsx.readFile(XLS, { sheets: ['Jobs'] });
const mdJobs = xlsx.utils.sheet_to_json(wb.Sheets.Jobs, { defval: '' });
/** Mechanic Desk job number → finish time, for jobs still "new" in the export. */
const stillNew = new Map();
for (const row of mdJobs) {
  if (String(row.Status || '').trim().toLowerCase() !== 'new') continue;
  const num = String(row['Job Number'] || '').trim();
  if (num) stillNew.set(`J${num}`, { finish: mdDate(row['Finish Time']), start: mdDate(row.Time) || mdDate(row['Created Date']) });
}
console.log(`Mechanic Desk jobs still "new" in the export: ${stillNew.size}`);

await initDb();
const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
const open = db
  .prepare(
    `SELECT j.id, j.job_number, j.created_at, j.description, v.registration, c.name AS customer
     FROM jobs j JOIN vehicles v ON v.id = j.vehicle_id LEFT JOIN customers c ON c.id = j.customer_id
     WHERE COALESCE(j.status, 'in_progress') = 'in_progress' AND j.vehicle_released_at IS NULL`,
  )
  .all();
const touched = (id) =>
  db.prepare('SELECT 1 FROM job_time_logs WHERE job_id = ? LIMIT 1').get(id) ||
  db.prepare('SELECT 1 FROM job_test_drives WHERE job_id = ? LIMIT 1').get(id) ||
  db.prepare('SELECT 1 FROM job_mechanics WHERE job_id = ? LIMIT 1').get(id);

const toClose = [];
const skipped = [];
for (const job of open) {
  const md = stillNew.get(String(job.job_number || '').replace(/-\d+$/, ''));
  if (!md) continue;
  if (touched(job.id)) {
    skipped.push(job);
    continue;
  }
  let at = md.finish && md.finish <= now ? md.finish : null;
  if (!at || at < String(job.created_at)) at = String(job.created_at || md.start || now);
  toClose.push({ ...job, at });
}

console.log(`\nWill close ${toClose.length} job(s):`);
for (const j of toClose) console.log(`  ${j.job_number}  ${j.registration}  ${j.customer || ''}  in ${String(j.created_at).slice(0, 10)} → out ${j.at.slice(0, 10)}  ${String(j.description || '').slice(0, 50)}`);
if (skipped.length) {
  console.log(`\nLeft open (work recorded in this app, check by hand): ${skipped.length}`);
  for (const j of skipped) console.log(`  ${j.job_number}  ${j.registration}  in ${String(j.created_at).slice(0, 10)}`);
}

if (!apply) {
  console.log('\nReport only. Run again with APPLY=1 to make these changes.');
  process.exit(0);
}
const stmt = db.prepare(
  "UPDATE jobs SET status = 'completed', completed_at = ?, vehicle_released_at = ?, updated_at = datetime('now') WHERE id = ? AND COALESCE(status, 'in_progress') = 'in_progress'",
);
for (const j of toClose) stmt.run(j.at, j.at, j.id);
persistDb();
console.log(`\nClosed ${toClose.length} job(s). Start the API again so it loads the change.`);
