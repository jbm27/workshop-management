import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import test from 'node:test';
import express from 'express';

const dir = mkdtempSync(path.join(tmpdir(), 'fleet-'));
process.env.DB_PATH = path.join(dir, 'workshop.db');
process.env.HIRE_FLEET_API_KEY = 'fleet-test-secret-0123456789abcd';
process.env.HIRE_FLEET_CUSTOMER_IDS = '1';
process.env.ADMIN_BOOTSTRAP_PASSWORD = 'unused-bootstrap-password';

const { initDb, db } = await import('./db.js');
const { fleetRouter } = await import('./routes/fleet.js');
const { vehiclesRouter } = await import('./routes/vehicles.js');

await initDb();

const hire = db.prepare(`INSERT INTO customers (name) VALUES ('Chequered Flag Hire')`).run();
const other = db.prepare(`INSERT INTO customers (name) VALUES ('Private Owner')`).run();
assert.equal(hire.lastInsertRowid, 1);

const storedPlate = db
  .prepare(
    `INSERT INTO vehicles (customer_id, registration, make, model, year, next_service_km, next_service_date, updated_at)
     VALUES (?, 'KCF 426V', 'Toyota', 'Hilux', 2018, 150000, '2026-06-01', '2020-01-01 00:00:00')`,
  )
  .run(hire.lastInsertRowid);
const duplicatePlate = db
  .prepare(
    `INSERT INTO vehicles (customer_id, registration, make, model, year, updated_at)
     VALUES (?, 'KCF-426V', 'Nissan', 'Navara', 2020, '2024-06-01 00:00:00')`,
  )
  .run(hire.lastInsertRowid);
const privateCar = db
  .prepare(`INSERT INTO vehicles (customer_id, registration, make, model) VALUES (?, 'KAA 111A', 'Subaru', 'Forester')`)
  .run(other.lastInsertRowid);
const billedToHire = db
  .prepare(`INSERT INTO vehicles (customer_id, registration, make, model) VALUES (?, 'KBB 222B', 'Mazda', 'Demio')`)
  .run(other.lastInsertRowid);

const serviceJob = db
  .prepare(
    `INSERT INTO jobs (job_number, vehicle_id, customer_id, status, description, odometer_in, odometer_out, created_at, completed_at)
     VALUES ('J100', ?, ?, 'completed', 'Full service', 140000, 140020, '2024-01-01 09:00:00', '2024-01-02 16:00:00')`,
  )
  .run(storedPlate.lastInsertRowid, hire.lastInsertRowid);
db.prepare(`INSERT INTO job_tasks (job_id, description, sort_order) VALUES (?, 'Replace engine oil', 1)`).run(serviceJob.lastInsertRowid);
const invoice = db
  .prepare(
    `INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, total)
     VALUES ('INV-100', ?, ?, ?, 'invoice', 18500.456)`,
  )
  .run(serviceJob.lastInsertRowid, hire.lastInsertRowid, storedPlate.lastInsertRowid);
db.prepare(`INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, type, sort_order) VALUES (?, 'Workshop labour', 1, 5000, 'labour', 1)`).run(invoice.lastInsertRowid);
db.prepare(`INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, type, sort_order) VALUES (?, 'Service', 1, 0, 'header', 2)`).run(invoice.lastInsertRowid);
db.prepare(`INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, type, sort_order) VALUES (?, 'Oil filter', 1, 2500, 'part', 3)`).run(invoice.lastInsertRowid);
db.prepare(`INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, type, sort_order) VALUES (?, 'Replace engine oil', 1, 3000, 'part', 4)`).run(invoice.lastInsertRowid);

const laterJob = db
  .prepare(
    `INSERT INTO jobs (job_number, vehicle_id, customer_id, status, description, created_at)
     VALUES ('J200', ?, ?, 'in_progress', 'Brakes', '2025-03-01 10:00:00')`,
  )
  .run(duplicatePlate.lastInsertRowid, hire.lastInsertRowid);
const quote = db
  .prepare(
    `INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, total)
     VALUES ('Q-200', ?, ?, ?, 'quote', 9000)`,
  )
  .run(laterJob.lastInsertRowid, hire.lastInsertRowid, duplicatePlate.lastInsertRowid);
db.prepare(`INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, type, approved) VALUES (?, 'Brake pads', 1, 8000, 'part', 1)`).run(quote.lastInsertRowid);
db.prepare(`INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, type, approved) VALUES (?, 'Not approved part', 1, 1000, 'part', 0)`).run(quote.lastInsertRowid);

db.prepare(
  `INSERT INTO jobs (job_number, vehicle_id, customer_id, status, description, created_at)
   VALUES ('J-PRIVATE', ?, ?, 'completed', 'Private service', '2024-05-01 09:00:00')`,
).run(privateCar.lastInsertRowid, other.lastInsertRowid);

db.prepare(
  `INSERT INTO jobs (job_number, vehicle_id, customer_id, status, description, created_at)
   VALUES ('J-BILLED', ?, ?, 'completed', 'Billed to hire desk', '2024-08-01 09:00:00')`,
).run(billedToHire.lastInsertRowid, hire.lastInsertRowid);

const admin = db
  .prepare(
    `INSERT INTO admin_users (username, display_name, password_salt, password_hash, active)
     VALUES ('tester', 'Tester', 'salt', 'hash', 1)`,
  )
  .run();
db.prepare(
  `INSERT INTO admin_sessions (admin_user_id, token, expires_at)
   VALUES (?, 'admin_staff_session', datetime('now', '+1 day'))`,
).run(admin.lastInsertRowid);

const app = express();
app.use(express.json());
app.use('/api/fleet', fleetRouter);
app.use('/api/vehicles', vehiclesRouter);

const server = await new Promise((resolve) => {
  const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
});
const base = `http://127.0.0.1:${server.address().port}`;
const fleetKey = process.env.HIRE_FLEET_API_KEY;

async function get(path, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const res = await fetch(base + path, { headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test('hire desk reads maintenance history by plate, ignoring spaces and case', async () => {
  const { status, body } = await get('/api/fleet/maintenance?registration=kcf426v', fleetKey);
  assert.equal(status, 200);
  assert.equal(body.found, true);
  assert.equal(body.registration, 'KCF-426V');
  assert.equal(body.make, 'Nissan');
  assert.equal(body.model, 'Navara');
  assert.equal(body.year, 2020);
  assert.deepEqual(body.next_service, { km: 150000, date: '2026-06-01' });
  assert.deepEqual(
    body.jobs.map((job) => job.job_number),
    ['J200', 'J100'],
  );
  const service = body.jobs.find((job) => job.job_number === 'J100');
  assert.equal(service.invoice_number, 'INV-100');
  assert.equal(service.invoice_total, 18500.46);
  assert.deepEqual(service.work, ['Replace engine oil', 'Oil filter']);
  assert.equal(service.odometer_in, 140000);
  assert.equal(service.date_out, '2024-01-02 16:00:00');
  const brakes = body.jobs.find((job) => job.job_number === 'J200');
  assert.equal(brakes.invoice_total, null);
  assert.deepEqual(brakes.work, ['Brake pads']);
});

test('a job counts as out of the workshop from the day the car was released, not the later "completed" day', async () => {
  const car = db.prepare(`INSERT INTO vehicles (customer_id, registration, make, model) VALUES (1, 'KCC 300C', 'Toyota', 'Axio')`).run();
  db.prepare(
    `INSERT INTO jobs (job_number, vehicle_id, customer_id, status, description, created_at, vehicle_released_at, completed_at)
     VALUES ('J300', ?, 1, 'completed', 'Clutch', '2026-03-02 08:00:00', '2026-03-04 15:00:00', '2026-03-20 10:00:00')`,
  ).run(car.lastInsertRowid);
  const { body } = await get('/api/fleet/maintenance?registration=KCC300C', fleetKey);
  assert.equal(body.jobs[0].date_out, '2026-03-04 15:00:00');
});

test('a private plate and an unknown plate both look the same', async () => {
  const privateCar = await get('/api/fleet/maintenance?registration=KAA%20111A', fleetKey);
  const missing = await get('/api/fleet/maintenance?registration=KZZ999Z', fleetKey);
  assert.equal(privateCar.status, 200);
  assert.deepEqual(privateCar.body, { found: false, jobs: [] });
  assert.deepEqual(missing.body, { found: false, jobs: [] });
});

test('a car billed to the hire customer is included even when the vehicle owner differs', async () => {
  const { status, body } = await get('/api/fleet/maintenance?registration=KBB222B', fleetKey);
  assert.equal(status, 200);
  assert.equal(body.found, true);
  assert.equal(body.jobs[0].job_number, 'J-BILLED');
});

test('the fleet secret and a staff login do not open each other doors', async () => {
  const noKey = await get('/api/fleet/maintenance?registration=KCF426V');
  const wrongKey = await get('/api/fleet/maintenance?registration=KCF426V', 'not-the-fleet-secret-at-all');
  const staffOnFleet = await get('/api/fleet/maintenance?registration=KCF426V', 'admin_staff_session');
  const fleetOnVehicles = await get('/api/vehicles', fleetKey);
  const openVehicles = await get('/api/vehicles');
  const staffVehicles = await get('/api/vehicles', 'admin_staff_session');

  assert.equal(noKey.status, 401);
  assert.equal(wrongKey.status, 401);
  assert.equal(staffOnFleet.status, 401);
  assert.equal(fleetOnVehicles.status, 401);
  assert.equal(openVehicles.status, 401);
  assert.equal(staffVehicles.status, 200);
  assert.ok(Array.isArray(staffVehicles.body));
});

test('a blank plate is rejected and a missing server secret stays closed', async () => {
  const blank = await get('/api/fleet/maintenance?registration=%20%20', fleetKey);
  assert.equal(blank.status, 400);

  const previous = process.env.HIRE_FLEET_API_KEY;
  delete process.env.HIRE_FLEET_API_KEY;
  const closed = await get('/api/fleet/maintenance?registration=KCF426V', previous);
  process.env.HIRE_FLEET_API_KEY = previous;
  assert.equal(closed.status, 503);
});

test.after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
