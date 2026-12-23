import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import test from 'node:test';

const dir = mkdtempSync(path.join(tmpdir(), 'inv-fin-'));
process.env.DB_PATH = path.join(dir, 'workshop.db');
process.env.ADMIN_BOOTSTRAP_PASSWORD = 'unused-bootstrap-password';

const { computeInvoiceFinancials } = await import('./invoiceFinancials.js');

test('spares margin uses LPO cost and stores margin uses IPR cost', () => {
  const inv = { subtotal: 1000 };
  const items = [
    {
      type: 'part',
      quantity: 1,
      unit_price: 600,
      purchase_price: 0,
      lpo_allocated_cost: 400,
      ipr_allocated_cost: 0,
    },
    {
      type: 'part',
      quantity: 1,
      unit_price: 400,
      purchase_price: 0,
      lpo_allocated_cost: 0,
      ipr_allocated_cost: 250,
    },
  ];
  const fin = computeInvoiceFinancials(inv, items);
  assert.equal(fin.spares_cost, 400);
  assert.equal(fin.spares_revenue, 600);
  assert.equal(fin.spares_margin_pct, ((600 - 400) / 600) * 100);
  assert.equal(fin.stores_cost, 250);
  assert.equal(fin.stores_revenue, 400);
  assert.equal(fin.stores_margin_pct, ((400 - 250) / 400) * 100);
  assert.equal(fin.total_cost, 650);
  assert.equal(fin.profit, 350);
});

test('unlinked LPO/IPR add to cost and lower the matching margin', () => {
  const inv = { subtotal: 200 };
  const items = [
    {
      type: 'part',
      quantity: 1,
      unit_price: 200,
      purchase_price: 0,
      lpo_allocated_cost: 50,
      ipr_allocated_cost: 0,
    },
  ];
  const fin = computeInvoiceFinancials(inv, items, { unlinked_lpo_cost: 30, unlinked_ipr_cost: 20 });
  assert.equal(fin.spares_cost, 80);
  assert.equal(fin.stores_cost, 20);
  assert.equal(fin.total_cost, 100);
});

test('labour lines stay on labour margin', () => {
  const inv = { subtotal: 500 };
  const items = [
    { type: 'labour', quantity: 1, unit_price: 500, purchase_price: 200, lpo_allocated_cost: 0, ipr_allocated_cost: 0 },
  ];
  const fin = computeInvoiceFinancials(inv, items);
  assert.equal(fin.labour_revenue, 500);
  assert.equal(fin.labour_cost, 200);
  assert.equal(fin.labour_margin_pct, 60);
  assert.equal(fin.spares_margin_pct, null);
  assert.equal(fin.stores_margin_pct, null);
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
