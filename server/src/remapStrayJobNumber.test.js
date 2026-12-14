import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import test from 'node:test';

const dir = mkdtempSync(path.join(tmpdir(), 'remap-stray-'));
process.env.DB_PATH = path.join(dir, 'workshop.db');
process.env.ADMIN_BOOTSTRAP_PASSWORD = 'unused-bootstrap-password';

const { initDb, db } = await import('./db.js');
const {
  remapStrayJ2223271,
  STRAY_JOB_FROM,
  STRAY_JOB_TO,
  STRAY_INV_FROM,
  STRAY_INV_TO,
} = await import('./remapStrayJobNumber.js');

await initDb();

const customer = db.prepare(`INSERT INTO customers (name) VALUES ('Alastair Fison')`).run();
const other = db.prepare(`INSERT INTO customers (name) VALUES ('Historic')`).run();
const vehicle = db
  .prepare(
    `INSERT INTO vehicles (customer_id, registration, make, model) VALUES (?, 'KBM 439E', 'TOYOTA HILUX SURF', 'TRN215W')`,
  )
  .run(customer.lastInsertRowid);
const oldVehicle = db
  .prepare(`INSERT INTO vehicles (customer_id, registration, make, model) VALUES (?, 'KYJ 951', 'Land Rover', 'Defender')`)
  .run(other.lastInsertRowid);

function adapters() {
  return {
    get: (sql, params = []) => db.prepare(sql).get(...params),
    run: (sql, params = []) => db.prepare(sql).run(...params),
  };
}

function insertJob(jobNumber, vehicleId = vehicle.lastInsertRowid, customerId = customer.lastInsertRowid) {
  return db
    .prepare(`INSERT INTO jobs (job_number, vehicle_id, customer_id, status) VALUES (?, ?, ?, 'in_progress')`)
    .run(jobNumber, vehicleId, customerId);
}

function insertInvoice(invoiceNumber, jobId, type = 'invoice') {
  return db
    .prepare(
      `INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, status) VALUES (?, ?, ?, ?, ?, 'draft')`,
    )
    .run(invoiceNumber, jobId, customer.lastInsertRowid, vehicle.lastInsertRowid, type);
}

const historic = insertJob('J18', oldVehicle.lastInsertRowid, other.lastInsertRowid);
insertInvoice('INV-13', historic.lastInsertRowid);
insertInvoice('INV-2223128', historic.lastInsertRowid);

test('remaps J2223271 and its matching invoice only', () => {
  const stray = insertJob(STRAY_JOB_FROM);
  insertInvoice(STRAY_INV_FROM, stray.lastInsertRowid);
  insertInvoice('QUO-2608', stray.lastInsertRowid, 'quote');

  const result = remapStrayJ2223271(adapters());
  assert.equal(result.action, 'remapped');
  assert.equal(result.invoice, 'renamed');

  const job = db.prepare('SELECT job_number FROM jobs WHERE id = ?').get(stray.lastInsertRowid);
  assert.equal(job.job_number, STRAY_JOB_TO);

  const inv = db
    .prepare('SELECT invoice_number FROM invoices WHERE job_id = ? AND type = ?')
    .all(stray.lastInsertRowid, 'invoice');
  assert.equal(inv.length, 1);
  assert.equal(inv[0].invoice_number, STRAY_INV_TO);

  const quote = db
    .prepare('SELECT invoice_number FROM invoices WHERE job_id = ? AND type = ?')
    .get(stray.lastInsertRowid, 'quote');
  assert.equal(quote.invoice_number, 'QUO-2608');

  const j18 = db.prepare('SELECT job_number FROM jobs WHERE id = ?').get(historic.lastInsertRowid);
  assert.equal(j18.job_number, 'J18');
  const inv13 = db.prepare('SELECT invoice_number FROM invoices WHERE invoice_number = ?').get('INV-13');
  assert.equal(inv13.invoice_number, 'INV-13');
  const otherInv = db.prepare('SELECT invoice_number FROM invoices WHERE invoice_number = ?').get('INV-2223128');
  assert.equal(otherInv.invoice_number, 'INV-2223128');
});

test('second run is a no-op once the stray job number is gone', () => {
  const result = remapStrayJ2223271(adapters());
  assert.equal(result.action, 'absent');
  const job = db.prepare('SELECT job_number FROM jobs WHERE job_number = ?').get(STRAY_JOB_TO);
  assert.ok(job);
});

test('does not overwrite an existing J47611', () => {
  const stray = insertJob(STRAY_JOB_FROM);
  insertInvoice(STRAY_INV_FROM, stray.lastInsertRowid);
  const result = remapStrayJ2223271(adapters());
  assert.equal(result.action, 'blocked');
  const still = db.prepare('SELECT job_number FROM jobs WHERE id = ?').get(stray.lastInsertRowid);
  assert.equal(still.job_number, STRAY_JOB_FROM);
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
