import test from 'node:test';
import assert from 'node:assert/strict';
import { historyRecords, buildVocab, rankPartPrices, priceAgeTier } from './partPriceText.js';

const NOW = new Date('2026-12-15T12:00:00Z').getTime();
const daysAgo = (n, from = NOW) => new Date(from - n * 864e5).toISOString().slice(0, 10);
// The ranking uses today's date, so the sales in those tests are dated from today.
const recent = (n) => daysAgo(n, Date.now());

test('price age tiers: last 12 months, last 3 years, older', () => {
  assert.equal(priceAgeTier(daysAgo(30), NOW), 0);
  assert.equal(priceAgeTier(daysAgo(400), NOW), 1);
  assert.equal(priceAgeTier(daysAgo(2000), NOW), 2);
  assert.equal(priceAgeTier('', NOW), 2);
});

test('the most recent sale of the same part on the same car sets the price', () => {
  const recs = historyRecords([
    { d: 'Front brake pads', mk: 'Toyota', md: 'Axio', dt: '2020-03-01', p: 3000, s: 'Supplier A' },
    { d: 'Front brake pads', mk: 'Toyota', md: 'Axio', dt: recent(40), p: 4500, s: 'Supplier A' },
    { d: 'Front brake pads', mk: 'Toyota', md: 'Axio', dt: '2023-06-01', p: 3800, s: 'Supplier A' },
  ]);
  const out = rankPartPrices(recs, buildVocab(recs), { q: 'front brake pads', make: 'Toyota', model: 'Axio' });
  assert.equal(out.options[0].price, 4500);
  assert.equal(out.options[0].age, 0);
});

test('a supplier with a recent price is listed before one with only an old price', () => {
  const recs = historyRecords([
    { d: 'Radiator', mk: 'Toyota', md: 'Axio', dt: '2019-05-01', p: 9000, s: 'Old Supplier' },
    { d: 'Radiator', mk: 'Toyota', md: 'Axio', dt: recent(60), p: 14000, s: 'New Supplier' },
  ]);
  const out = rankPartPrices(recs, buildVocab(recs), { q: 'radiator', make: 'Toyota', model: 'Axio' });
  assert.equal(out.options[0].price, 14000);
  assert.equal(out.options[1].age, 2);
});
