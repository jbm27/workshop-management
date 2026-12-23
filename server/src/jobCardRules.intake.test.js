import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import test from 'node:test';

const dir = mkdtempSync(path.join(tmpdir(), 'intake-gate-'));
process.env.DB_PATH = path.join(dir, 'workshop.db');
process.env.ADMIN_BOOTSTRAP_PASSWORD = 'unused-bootstrap-password';

const { initDb, db } = await import('./db.js');
const { checkJobIntakeHandover, isHistoricBillingExempt } = await import('./jobCardRules.js');

await initDb();

const customer = db.prepare(`INSERT INTO customers (name) VALUES ('Intake Gate Test')`).run();
const vehicle = db
  .prepare(`INSERT INTO vehicles (customer_id, registration, make, model) VALUES (?, 'KAA 999Z', 'Toyota', 'Corolla')`)
  .run(customer.lastInsertRowid);

function insertJob(overrides = {}) {
  const result = db
    .prepare(
      `INSERT INTO jobs (job_number, vehicle_id, customer_id, status, odometer_in, fuel_in, valuables_in_vehicle)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      overrides.job_number || `J-TEST-${Math.random().toString(16).slice(2, 8)}`,
      vehicle.lastInsertRowid,
      customer.lastInsertRowid,
      overrides.status || 'in_progress',
      overrides.odometer_in ?? null,
      overrides.fuel_in ?? null,
      overrides.valuables_in_vehicle ?? null,
    );
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(result.lastInsertRowid);
}

test('new open job without intake is blocked', () => {
  const job = insertJob({ job_number: 'J-NEW-1' });
  assert.equal(isHistoricBillingExempt(job), false);
  const check = checkJobIntakeHandover(job);
  assert.equal(check.ok, false);
  assert.match(check.error, /Mileage & fuel/);
});

test('new open job with full intake is allowed', () => {
  const job = insertJob({
    job_number: 'J-NEW-2',
    odometer_in: 12000,
    fuel_in: '3/4',
    valuables_in_vehicle: JSON.stringify({ notes: 'Phone charger' }),
  });
  assert.equal(checkJobIntakeHandover(job).ok, true);
});

test('completed historic job without intake is exempt', () => {
  const job = insertJob({ job_number: 'J-OLD-1', status: 'completed' });
  assert.equal(isHistoricBillingExempt(job), true);
  assert.equal(checkJobIntakeHandover(job).ok, true);
});

test('in-progress imported job with existing invoice is exempt', () => {
  const job = insertJob({ job_number: 'J-MD-1', status: 'in_progress', odometer_in: 50000 });
  db.prepare(
    `INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, tax_rate, status)
     VALUES ('INV-37902', ?, ?, ?, 'invoice', 0.16, 'sent')`,
  ).run(job.id, customer.lastInsertRowid, vehicle.lastInsertRowid);
  const refreshed = db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id);
  assert.equal(isHistoricBillingExempt(refreshed), true);
  assert.equal(checkJobIntakeHandover(refreshed).ok, true);
});

test('cancelled job without intake is exempt', () => {
  const job = insertJob({ job_number: 'J-OLD-2', status: 'cancelled' });
  assert.equal(checkJobIntakeHandover(job).ok, true);
});

test('standalone repeat job needs its own intake', () => {
  const job = insertJob({ job_number: 'J-STANDALONE-1' });
  db.prepare(`UPDATE jobs SET is_repeat_job = 1, related_job_id = NULL WHERE id = ?`).run(job.id);
  const refreshed = db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id);
  assert.equal(checkJobIntakeHandover(refreshed).ok, false);
});

test('linked repeat to an in-progress mother uses the mother intake', () => {
  const mother = insertJob({
    job_number: 'J-MOTHER-1',
    odometer_in: 8000,
    fuel_in: '1/2',
    valuables_in_vehicle: JSON.stringify({ notes: 'Laptop' }),
  });
  const child = insertJob({ job_number: 'J-MOTHER-1-1' });
  db.prepare(`UPDATE jobs SET is_repeat_job = 1, related_job_id = ? WHERE id = ?`).run(mother.id, child.id);
  const refreshed = db
    .prepare(
      `SELECT j.*, r.status AS related_job_status FROM jobs j LEFT JOIN jobs r ON r.id = j.related_job_id WHERE j.id = ?`,
    )
    .get(child.id);
  assert.equal(checkJobIntakeHandover(refreshed).ok, true);
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
