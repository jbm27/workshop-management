import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizePartDescription,
  scorePartMatch,
  suggestPartPrices,
  _setPartPriceIndexForTests,
  invalidatePartPriceIndex,
} from './partPriceSuggest.js';

function group(key, prices, sampleDescription = key) {
  const last = prices[prices.length - 1];
  return {
    key,
    sampleDescription,
    count: prices.length,
    prices: prices.slice(),
    lastUnitPrice: last,
    lastAt: '2024-01-01 00:00:00',
  };
}

function buildIndex(entries) {
  const groups = new Map();
  const tokenIndex = new Map();
  for (const [key, prices, sample] of entries) {
    const g = group(key, prices, sample);
    groups.set(key, g);
    for (const tok of key.split(' ').filter((t) => t.length >= 2)) {
      if (!tokenIndex.has(tok)) tokenIndex.set(tok, new Set());
      tokenIndex.get(tok).add(key);
    }
  }
  return { builtAt: Date.now(), groups, tokenIndex };
}

test('normalizePartDescription collapses punctuation and case', () => {
  assert.equal(normalizePartDescription('AF -006 - Air Filter'), 'af 006 air filter');
  assert.equal(normalizePartDescription("OIl filter element**"), 'oil filter element');
  assert.equal(normalizePartDescription('SIZE-16 - Wiper Blades'), 'size 16 wiper blades');
});

test('scorePartMatch prefers exact and high token overlap', () => {
  assert.equal(scorePartMatch('oil filter', 'oil filter'), 1);
  assert.ok(scorePartMatch('of 012b oil filter', 'of 012b oil filter nissan') >= 0.55);
  assert.ok(scorePartMatch('wheel alignment', 'consumables') < 0.55);
});

test('suggestPartPrices returns median/last/most_common for fuzzy matches', () => {
  invalidatePartPriceIndex();
  _setPartPriceIndexForTests(
    buildIndex([
      ['of 012b oil filter', [850, 850, 900, 850], 'OF-012B Oil Filter'],
      ['of 012b oil filter nissan', [850, 850], 'OF-012B Oil Filter Nissan'],
      ['set front brake pads', [5000, 6000, 6000, 12000], 'Set Front Brake Pads'],
      ['consumables', [1500, 1500, 2000], 'Consumables'],
    ]),
  );

  const exact = suggestPartPrices('OF-012B - Oil Filter');
  assert.equal(exact.normalized, 'of 012b oil filter');
  assert.ok(exact.best);
  assert.equal(exact.best.suggested_unit_price, 850);
  assert.equal(exact.best.most_common, 850);
  assert.equal(exact.best.count, 4);

  const fuzzy = suggestPartPrices('oil filter nissan');
  assert.ok(fuzzy.matches.some((m) => m.normalized_key.includes('nissan')));

  const empty = suggestPartPrices('x');
  assert.deepEqual(empty.matches, []);

  invalidatePartPriceIndex();
});
