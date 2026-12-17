/**
 * Estimated part prices for quotes, from what we charged last time.
 *
 * Sources:
 *  - Mechanic Desk history (data/part-price-history.json.gz, built by scripts/buildPartPriceHistory.js)
 *  - Our own job invoices in this system (their lines, with the supplier from the LPO, or "Our store" for IPRs)
 *
 * Prices are the unit price BEFORE any line discount, ex VAT. Results are grouped by supplier so staff can
 * show genuine (dealer) and aftermarket prices side by side, best match for the customer's car first.
 */
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import { gunzipSync } from 'zlib';
import { fileURLToPath } from 'url';
import { db } from './db.js';
import { partTokens, canonVehicle, historyRecords, buildVocab, rankPartPrices, USED_RE } from './partPriceText.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HISTORY_FILE = path.join(__dirname, '..', 'data', 'part-price-history.json.gz');

let history = null;
function loadHistory() {
  if (history) return history;
  history = [];
  if (!existsSync(HISTORY_FILE)) return history;
  try {
    const rows = JSON.parse(gunzipSync(readFileSync(HISTORY_FILE)).toString('utf8'));
    history = historyRecords(rows);
  } catch (e) {
    console.error('Could not read part price history:', e.message);
  }
  return history;
}

/** Lines from this system's own job invoices (newest data). */
function liveRecords() {
  const rows = db
    .prepare(
      `SELECT ii.id, ii.description, ii.unit_price, ii.type, ii.part_condition, i.created_at AS inv_created,
              COALESCE(j.vehicle_released_at, j.completed_at, ii.created_at, i.created_at) AS dt,
              v.make, v.model,
              (SELECT s.name FROM lpo_lines ll JOIN lpos l ON l.id = ll.lpo_id JOIN suppliers s ON s.id = l.supplier_id
                 WHERE ll.invoice_item_id = ii.id ORDER BY ll.id DESC LIMIT 1) AS supplier,
              (SELECT ll.unit_cost FROM lpo_lines ll WHERE ll.invoice_item_id = ii.id ORDER BY ll.id DESC LIMIT 1) AS cost,
              (SELECT 1 FROM ipr_lines pl WHERE pl.invoice_item_id = ii.id LIMIT 1) AS from_store
       FROM invoice_items ii
       JOIN invoices i ON i.id = ii.invoice_id AND i.type = 'invoice'
       LEFT JOIN jobs j ON j.id = i.job_id
       LEFT JOIN vehicles v ON v.id = COALESCE(j.vehicle_id, i.vehicle_id)
       WHERE COALESCE(ii.type, '') NOT IN ('header', 'labour') AND COALESCE(ii.unit_price, 0) > 0
         AND LOWER(ii.description) NOT LIKE '%labour%'`,
    )
    .all();
  return rows.map((r) => ({
    description: r.description,
    make: r.make || '',
    model: r.model || '',
    date: String(r.dt || '').slice(0, 10),
    price: Number(r.unit_price) || 0,
    cost: Number(r.cost) || null,
    supplier: r.supplier || (r.from_store ? 'Our store' : ''),
    source: 'workshop',
    used: r.part_condition === 'used' || USED_RE.test(r.description),
    tokens: partTokens(r.description),
    car: canonVehicle(r.make, r.model),
  }));
}

let historyVocab = null;

/** Search past prices: this system's own invoices plus the Mechanic Desk history (see rankPartPrices). */
export function searchPartPrices(opts) {
  const live = liveRecords();
  if (!historyVocab) historyVocab = buildVocab(loadHistory());
  return rankPartPrices([...live, ...loadHistory()], buildVocab(live, historyVocab), opts);
}

/**
 * Rough second-hand price for quote lines, from what we charged for second-hand parts before (our own
 * invoices and Mechanic Desk). Returns a function item → { price, low, high, date, vehicle } or null when
 * there is no past second-hand sale of that part on this make (the portal then shows a share of the new price).
 */
let usedCache = { at: 0, records: null };
function usedRecords() {
  // Portal pages can ask for many lines at once: reuse the list of past second-hand sales for 5 minutes.
  if (!usedCache.records || Date.now() - usedCache.at > 5 * 60 * 1000) {
    usedCache = { at: Date.now(), records: [...liveRecords(), ...loadHistory()].filter((r) => r.used) };
  }
  if (!historyVocab) historyVocab = buildVocab(loadHistory());
  return usedCache.records;
}

export function usedPriceEstimator(make, model) {
  return (item) => {
    const records = usedRecords();
    if (!records.length) return null;
    // A rough second-hand guide can use any model of the make; with no make known, any car.
    const out = rankPartPrices(records, historyVocab, { q: item.description, make, model, limit: 3, includeOtherModels: true, includeOther: !make });
    const best = out.options.find((o) => !make || o.level >= 1);
    if (!best) return null;
    const newPrice = Number(item.new_price ?? item.unit_price) || 0;
    // A "second-hand" price at or above the new price quoted is no help to the customer.
    if (newPrice > 0 && best.price >= newPrice) return null;
    const [low, high] = best.range || [best.price, best.price];
    return { price: best.price, low: Math.min(low, best.price), high: Math.min(Math.max(high, best.price), newPrice || Infinity), date: best.date, vehicle: best.vehicle };
  };
}
