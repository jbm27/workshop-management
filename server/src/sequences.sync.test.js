import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import test from 'node:test';

import {
  maxDenseNumeric,
  reconcileSequenceValue,
  SEQUENCE_OUTLIER_GAP,
} from './sequenceNumbers.js';

const dir = mkdtempSync(path.join(tmpdir(), 'seq-sync-'));
process.env.DB_PATH = path.join(dir, 'workshop.db');
process.env.ADMIN_BOOTSTRAP_PASSWORD = 'unused-bootstrap-password';

const { initDb, db } = await import('./db.js');
const {
  syncDocumentSequencesFromExisting,
  nextJobNumber,
  nextStandaloneInvoiceNumber,
  bumpSequenceFromInvoiceNumber,
  bumpSequenceFromJobNumber,
  JOB_INVOICE_SEQUENCE_BASELINE,
} = await import('./sequences.js');

await initDb();

const customer = db.prepare(`INSERT INTO customers (name) VALUES ('Sequence Test')`).run();
const vehicle = db
  .prepare(`INSERT INTO vehicles (customer_id, registration, make, model) VALUES (?, 'KAA 100A', 'Toyota', 'Hilux')`)
  .run(customer.lastInsertRowid);

function seq(name) {
  return Number(db.prepare('SELECT value FROM sequences WHERE name = ?').get(name)?.value);
}

function setSeq(name, value) {
  db.prepare('INSERT OR REPLACE INTO sequences (name, value) VALUES (?, ?)').run(name, value);
}

function insertJob(jobNumber) {
  return db
    .prepare(`INSERT INTO jobs (job_number, vehicle_id, customer_id, status) VALUES (?, ?, ?, 'completed')`)
    .run(jobNumber, vehicle.lastInsertRowid, customer.lastInsertRowid);
}

function insertInvoice(invoiceNumber, jobId = null) {
  return db
    .prepare(
      `INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, status) VALUES (?, ?, ?, ?, 'invoice', 'paid')`,
    )
    .run(invoiceNumber, jobId, customer.lastInsertRowid, vehicle.lastInsertRowid);
}

test('maxDenseNumeric skips a 2.2M island after the 47xxx series', () => {
  assert.equal(maxDenseNumeric([18, 37902, 47610, 2223271]), 47610);
  assert.equal(maxDenseNumeric([13, 47610, 2223128, 2223271]), 47610);
  assert.equal(maxDenseNumeric([47610]), 47610);
  assert.equal(maxDenseNumeric([]), 0);
});

test('reconcileSequenceValue bumps lag and clamps outliers', () => {
  const bump = reconcileSequenceValue(50, 47610, JOB_INVOICE_SEQUENCE_BASELINE);
  assert.equal(bump.action, 'bump');
  assert.equal(bump.value, 47610);

  const floor = reconcileSequenceValue(100, 46658, JOB_INVOICE_SEQUENCE_BASELINE);
  assert.equal(floor.action, 'bump');
  assert.equal(floor.value, JOB_INVOICE_SEQUENCE_BASELINE);

  const clamp = reconcileSequenceValue(2223271, 47610, JOB_INVOICE_SEQUENCE_BASELINE);
  assert.equal(clamp.action, 'clamp');
  assert.equal(clamp.value, 47610);

  const keep = reconcileSequenceValue(47620, 47610, JOB_INVOICE_SEQUENCE_BASELINE);
  assert.equal(keep.action, 'keep');
  assert.equal(keep.value, 47620);

  assert.ok(2223271 - 47610 > SEQUENCE_OUTLIER_GAP);
});

test('startup sync raises a lagged sequence to MAX dense J/INV without rewriting cards', () => {
  insertJob('J18');
  insertJob('J37902');
  insertJob('J47610');
  const inv13 = insertInvoice('INV-13');
  insertInvoice('INV-47610');
  insertInvoice('INV-2223271');
  insertJob('J2223271');

  setSeq('job_number', 50);
  setSeq('invoice_number', 50);

  const result = syncDocumentSequencesFromExisting();
  assert.equal(result.job_number.action, 'bump');
  assert.equal(result.job_number.value, 47610);
  assert.equal(result.invoice_number.action, 'bump');
  assert.equal(result.invoice_number.value, 47610);
  assert.equal(seq('job_number'), 47610);
  assert.equal(seq('invoice_number'), 47610);

  const numbers = db.prepare('SELECT job_number FROM jobs ORDER BY job_number').all().map((r) => r.job_number);
  assert.ok(numbers.includes('J18'));
  assert.ok(numbers.includes('J37902'));
  assert.ok(numbers.includes('J47610'));
  assert.ok(numbers.includes('J2223271'));
  const inv = db.prepare('SELECT invoice_number FROM invoices WHERE id = ?').get(inv13.lastInsertRowid);
  assert.equal(inv.invoice_number, 'INV-13');
});

test('startup sync clamps a poisoned 2.2M sequence back to the workshop series', () => {
  setSeq('job_number', 2223271);
  setSeq('invoice_number', 2223270);
  const result = syncDocumentSequencesFromExisting();
  assert.equal(result.job_number.action, 'clamp');
  assert.equal(result.invoice_number.action, 'clamp');
  assert.equal(seq('job_number'), 47610);
  assert.equal(seq('invoice_number'), 47610);
});

test('next job after sync is J47611, not J2223272', () => {
  setSeq('job_number', 47610);
  const n = nextJobNumber();
  assert.equal(n, 'J47611');
  assert.equal(seq('job_number'), 47611);
});

test('standalone invoice ignores an outlier invoice sequence', () => {
  setSeq('job_number', 47611);
  setSeq('invoice_number', 2223271);
  const n = nextStandaloneInvoiceNumber();
  assert.equal(n, 'INV-47612');
  assert.equal(seq('job_number'), 47612);
  assert.equal(seq('invoice_number'), 47612);
});

test('pasting INV-2223xxx does not yank the workshop sequence', () => {
  setSeq('invoice_number', 47612);
  bumpSequenceFromInvoiceNumber('INV-2223999');
  assert.equal(seq('invoice_number'), 47612);
  bumpSequenceFromJobNumber('J47650');
  assert.equal(seq('job_number'), 47650);
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
