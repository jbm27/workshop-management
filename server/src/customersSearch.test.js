import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import test from 'node:test';
import express from 'express';

const dir = mkdtempSync(path.join(tmpdir(), 'cust-search-'));
process.env.DB_PATH = path.join(dir, 'workshop.db');
process.env.ADMIN_BOOTSTRAP_PASSWORD = 'unused-bootstrap-password';

const { initDb, db } = await import('./db.js');
const { customersRouter } = await import('./routes/customers.js');

await initDb();

const insert = db.prepare('INSERT INTO customers (name) VALUES (?)');
for (let i = 0; i < 1100; i += 1) {
  insert.run(`AAA Customer ${String(i).padStart(4, '0')}`);
}
insert.run('THE CHEQUERED FLAG LTD (CFL)');
insert.run('James Boyd-Moss');

const app = express();
app.use('/api/customers', customersRouter);

function get(url) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, async () => {
      const { port } = server.address();
      try {
        const res = await fetch(`http://127.0.0.1:${port}${url}`);
        const body = await res.json();
        resolve({ status: res.status, body });
      } catch (err) {
        reject(err);
      } finally {
        server.close();
      }
    });
  });
}

test('A–Z page cap of 1000 drops THE CHEQUERED FLAG LTD (same as the old new-job picker)', async () => {
  const { status, body } = await get('/api/customers?limit=1000');
  assert.equal(status, 200);
  assert.equal(body.length, 1000);
  assert.equal(
    body.some((c) => /chequered flag/i.test(c.name)),
    false,
  );
});

test('q=chequered flag returns THE CHEQUERED FLAG LTD regardless of A–Z position', async () => {
  const { status, body } = await get('/api/customers?q=chequered%20flag&limit=50');
  assert.equal(status, 200);
  assert.equal(body.length, 1);
  assert.equal(body[0].name, 'THE CHEQUERED FLAG LTD (CFL)');
});

test('q=flag and q=chequered also match the workshop customer', async () => {
  for (const q of ['flag', 'chequered', 'CFL']) {
    const { body } = await get(`/api/customers?q=${encodeURIComponent(q)}&limit=50`);
    assert.ok(
      body.some((c) => c.name === 'THE CHEQUERED FLAG LTD (CFL)'),
      `missing Chequered Flag for q=${q}`,
    );
  }
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
