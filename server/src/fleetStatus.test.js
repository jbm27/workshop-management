import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import test from 'node:test';
import express from 'express';

const dir = mkdtempSync(path.join(tmpdir(), 'fleet-status-'));
process.env.DB_PATH = path.join(dir, 'workshop.db');
process.env.HIRE_FLEET_API_KEY = 'fleet-test-secret-0123456789abcd';
process.env.HIRE_FLEET_CUSTOMER_IDS = '1';
process.env.ADMIN_BOOTSTRAP_PASSWORD = 'unused-bootstrap-password';

const { initDb, db } = await import('./db.js');
const { fleetRouter } = await import('./routes/fleet.js');
await initDb();

const hire = db.prepare(`INSERT INTO customers (name) VALUES ('THE CHEQUERED FLAG LTD (CFL)')`).run().lastInsertRowid;
const other = db.prepare(`INSERT INTO customers (name) VALUES ('Private Owner')`).run().lastInsertRowid;
const car = (plate, owner = hire) => db.prepare(`INSERT INTO vehicles (customer_id, registration, make, model) VALUES (?, ?, 'Toyota', 'Axio')`).run(owner, plate).lastInsertRowid;
const job = (vehicle, number, status, extra = {}) =>
  db
    .prepare(
      `INSERT INTO jobs (job_number, vehicle_id, customer_id, status, created_at, odometer_in, odometer_out, due_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(number, vehicle, hire, status, extra.created_at || '2026-12-01 08:00:00', extra.km_in ?? null, extra.km_out ?? null, extra.due ?? null).lastInsertRowid;

const inShop = car('KCF 426V');
const released = car('KCH 310S');
const done = car('KCJ 416Z');
const cancelled = car('KCP 806X');
const privateCar = car('KAA 111A', other); // not under the fleet customer
const unlisted = car('kdy-573m', other); // a hire car the workshop has under someone else

const openJob = job(inShop, 'J1', 'in_progress', { km_in: 120500, due: '2026-12-20' });
db.prepare(`INSERT INTO job_test_drives (job_id, odometer, created_at) VALUES (?, 120512, '2026-12-02 10:00:00')`).run(openJob);
db.prepare(`INSERT INTO job_test_drives (job_id, odometer, created_at) VALUES (?, 9999999, '2026-12-02 11:00:00')`).run(openJob); // typo
job(released, 'J2', 'vehicle_released', { km_in: 80000, km_out: 80010 });
job(done, 'J3', 'completed', { km_in: 50000, km_out: 50030 });
job(cancelled, 'J4', 'cancelled');
job(unlisted, 'J5', 'in_progress', { km_in: 64000 });

const app = express();
app.use('/api/fleet', fleetRouter);
const server = await new Promise((resolve) => {
  const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
});
const base = `http://127.0.0.1:${server.address().port}`;
const get = (auth = 'Bearer fleet-test-secret-0123456789abcd', query = '') =>
  fetch(base + '/api/fleet/status' + query, { headers: auth ? { Authorization: auth } : {} });

test.after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test('needs the hire-desk key', async () => {
  assert.equal((await get(null)).status, 401);
  assert.equal((await get('Bearer wrong-key-wrong-key-wrong-key')).status, 401);
});

test('hire cars are off hire until the vehicle is released', async () => {
  const { vehicles } = await (await get()).json();
  const byPlate = Object.fromEntries(vehicles.map((v) => [v.registration, v]));
  assert.equal(byPlate['KAA 111A'], undefined, 'private cars are not listed');
  assert.equal(byPlate['KCF 426V'].in_workshop, true);
  assert.deepEqual(byPlate['KCF 426V'].jobs.map((j) => [j.job_number, j.due_date]), [['J1', '2026-12-20']]);
  assert.equal(byPlate['KCH 310S'].in_workshop, false, 'free once the vehicle is released, paid or not');
  assert.equal(byPlate['KCJ 416Z'].in_workshop, false);
  assert.equal(byPlate['KCP 806X'].in_workshop, false);
});

test('odometer: highest sensible reading, with where it came from', async () => {
  const { vehicles } = await (await get()).json();
  const byPlate = Object.fromEntries(vehicles.map((v) => [v.registration, v]));
  assert.deepEqual(
    { km: byPlate['KCF 426V'].odometer.km, source: byPlate['KCF 426V'].odometer.source },
    { km: 120512, source: 'test drive' },
  );
  assert.equal(byPlate['KCJ 416Z'].odometer.km, 50030);
  assert.equal(byPlate['KCJ 416Z'].odometer.source, 'check-out');
  assert.equal(byPlate['KCP 806X'].odometer, null);
});

test("the hire site's plates: found whoever the workshop has them under", async () => {
  const { vehicles } = await (await get(undefined, '?plates=KDY573M,KCF426V,KZZ999Z')).json();
  const byPlate = Object.fromEntries(vehicles.map((v) => [v.plate, v]));
  assert.deepEqual(Object.keys(byPlate).sort(), ['KCF426V', 'KDY573M']);
  assert.equal(byPlate.KDY573M.in_workshop, true);
  assert.equal(byPlate.KDY573M.odometer.km, 64000);
  assert.equal(privateCar > 0, true);
});
