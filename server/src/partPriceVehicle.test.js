import test from 'node:test';
import assert from 'node:assert/strict';
import { historyRecords, buildVocab, rankPartPrices, canonVehicle } from './partPriceText.js';

const recs = historyRecords([
  { d: 'Front brake pads', mk: 'Toyota', md: 'Land Cruiser Prado', dt: '2026-01-10', p: 9000, s: 'Toyota Kenya' },
  { d: 'Front brake pads', mk: 'Toyota', md: 'Hilux', dt: '2026-01-12', p: 7000, s: 'Impala Auto Spares' },
  { d: 'Front brake pads', mk: 'Land Rover', md: 'Defender 110', dt: '2026-01-15', p: 12000, s: 'RMA Motors' },
  { d: 'Front brake pads', mk: 'Land Rover', md: 'Discovery 3', dt: '2026-01-16', p: 15000, s: 'Bought locally' },
]);
const vocab = buildVocab(recs);
const search = (opts) => rankPartPrices(recs, vocab, { q: 'front brake pads', ...opts });
const cars = (out) => out.options.map((o) => o.vehicle).sort();

test('a Prado only gets Prado prices: no Land Rover, and other Toyotas only on request', () => {
  const out = search({ make: 'Toyota', model: 'Prado' });
  assert.deepEqual(cars(out), ['Toyota Land Cruiser Prado']);
  assert.equal(out.other_models, 1);
  assert.equal(out.other_makes, 2);
  assert.deepEqual(cars(search({ make: 'Toyota', model: 'Prado', includeOtherModels: true })), ['Toyota Hilux', 'Toyota Land Cruiser Prado']);
});

test('a Prado typed in with the wrong make is still a Toyota Prado', () => {
  assert.deepEqual(canonVehicle('Land Rover', 'Prado'), { make: 'toyota', family: 'prado' });
  assert.deepEqual(cars(search({ make: 'Land Rover', model: 'Prado' })), ['Toyota Land Cruiser Prado']);
  assert.deepEqual(canonVehicle('Land Rover', 'Defender 110'), { make: 'land rover', family: 'defender' });
});

test('no car picked: nothing is shown until the vehicle is chosen, unless all makes are asked for', () => {
  const out = search({});
  assert.equal(out.needs_vehicle, true);
  assert.deepEqual(out.options, []);
  assert.equal(search({ includeOther: true }).options.length, 4);
});

test('when the model has no prices of its own, the same make is shown', () => {
  const out = rankPartPrices(recs, vocab, { q: 'front brake pads', make: 'Toyota', model: 'Axio' });
  assert.deepEqual(cars(out), ['Toyota Hilux', 'Toyota Land Cruiser Prado']);
});
