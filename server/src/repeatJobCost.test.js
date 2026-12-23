import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import test from 'node:test';

const dir = mkdtempSync(path.join(tmpdir(), 'repeat-cost-'));
process.env.DB_PATH = path.join(dir, 'workshop.db');
process.env.ADMIN_BOOTSTRAP_PASSWORD = 'unused-bootstrap-password';

const { initDb, db } = await import('./db.js');
await initDb();

const { splitEvenly, isStandaloneRepeatJob, replaceRepeatJobResponsibles, repeatWorkSharesInRange } =
  await import('./repeatJobCost.js');

test('splitEvenly divides equally and keeps the remainder', () => {
  assert.deepEqual(splitEvenly(100, 2), [50, 50]);
  assert.deepEqual(splitEvenly(100, 3), [33.34, 33.33, 33.33]);
  assert.deepEqual(splitEvenly(0, 2), [0, 0]);
  assert.deepEqual(splitEvenly(10, 0), []);
});

test('isStandaloneRepeatJob is true only for unlinked repeats', () => {
  assert.equal(isStandaloneRepeatJob({ is_repeat_job: 1, related_job_id: null }), true);
  assert.equal(isStandaloneRepeatJob({ is_repeat_job: 1, related_job_id: 12 }), false);
  assert.equal(isStandaloneRepeatJob({ is_repeat_job: 0, related_job_id: null }), false);
});

const customer = db.prepare(`INSERT INTO customers (name) VALUES ('Repeat Cost Test')`).run();
const vehicle = db
  .prepare(`INSERT INTO vehicles (customer_id, registration) VALUES (?, 'KAA 111A')`)
  .run(customer.lastInsertRowid);
const userA = db
  .prepare(
    `INSERT INTO admin_users (username, display_name, password_salt, password_hash, active, is_mechanic)
     VALUES ('alice', 'Alice', 's', 'h', 1, 1)`,
  )
  .run();
const userB = db
  .prepare(
    `INSERT INTO admin_users (username, display_name, password_salt, password_hash, active, is_mechanic)
     VALUES ('bob', 'Bob', 's', 'h', 1, 1)`,
  )
  .run();

function insertRepeat({ jobNumber, relatedId, status, completedAt }) {
  const result = db
    .prepare(
      `INSERT INTO jobs (job_number, vehicle_id, customer_id, status, is_repeat_job, related_job_id, completed_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(jobNumber, vehicle.lastInsertRowid, customer.lastInsertRowid, status, relatedId, completedAt);
  return result.lastInsertRowid;
}

test('repeat work is allocated only after the job is closed, split equally', () => {
  const openId = insertRepeat({
    jobNumber: 'J-OPEN-1',
    relatedId: null,
    status: 'in_progress',
    completedAt: null,
  });
  replaceRepeatJobResponsibles(openId, [userA.lastInsertRowid, userB.lastInsertRowid], userA.lastInsertRowid);
  db.prepare(
    `INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, tax_rate, status, subtotal)
     VALUES ('INV-OPEN-1', ?, ?, ?, 'invoice', 0.16, 'draft', 0)`,
  ).run(openId, customer.lastInsertRowid, vehicle.lastInsertRowid);
  const openInv = db.prepare(`SELECT id FROM invoices WHERE job_id = ?`).get(openId);
  db.prepare(
    `INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, purchase_price, type)
     VALUES (?, 'labour', 1, 0, 900, 'labour')`,
  ).run(openInv.id);

  const closedId = insertRepeat({
    jobNumber: 'J-CLOSED-1',
    relatedId: null,
    status: 'completed',
    completedAt: '2026-12-20T10:00:00',
  });
  replaceRepeatJobResponsibles(closedId, [userA.lastInsertRowid, userB.lastInsertRowid], userA.lastInsertRowid);
  db.prepare(
    `INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, tax_rate, status, subtotal)
     VALUES ('INV-CLOSED-1', ?, ?, ?, 'invoice', 0.16, 'draft', 0)`,
  ).run(closedId, customer.lastInsertRowid, vehicle.lastInsertRowid);
  const closedInv = db.prepare(`SELECT id FROM invoices WHERE job_id = ?`).get(closedId);
  db.prepare(
    `INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, purchase_price, type)
     VALUES (?, 'labour', 1, 0, 900, 'labour')`,
  ).run(closedInv.id);

  const shares = repeatWorkSharesInRange('2026-12-01', '2026-12-31');
  const alice = shares.get(Number(userA.lastInsertRowid));
  const bob = shares.get(Number(userB.lastInsertRowid));
  assert.ok(alice);
  assert.ok(bob);
  assert.equal(alice.jobs.length, 1);
  assert.equal(alice.jobs[0].job_id, closedId);
  assert.equal(alice.total, 450);
  assert.equal(bob.total, 450);
  assert.equal(alice.jobs[0].standalone, true);
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
