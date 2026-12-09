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
import { normPartText, partTokens } from './partPriceText.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** Descriptions that say the part was second-hand. */
const USED_RE = /second ?hand|2nd ?hand|\bused\b|ex[- ]?jap|recondition|\brecon\b/i;
const HISTORY_FILE = path.join(__dirname, '..', 'data', 'part-price-history.json.gz');

/** Franchise dealers: genuine parts. Everyone else is aftermarket / local. */
const GENUINE_SUPPLIERS = [/toyota kenya/i, /simba colt/i, /subaru k/i, /dt dobie/i, /crown motors/i, /cmc motors/i, /isuzu/i];

export function supplierKind(name) {
  if (!name) return 'unknown';
  if (/^our store$|chequered flag stores/i.test(name)) return 'store';
  if (GENUINE_SUPPLIERS.some((re) => re.test(name))) return 'genuine';
  return 'aftermarket';
}

function supplierLabel(name) {
  if (!name) return 'Supplier not recorded';
  if (/petty cash/i.test(name)) return 'Bought locally (petty cash)';
  if (/chequered flag stores/i.test(name)) return 'Our store';
  return name;
}

let history = null;
function loadHistory() {
  if (history) return history;
  history = [];
  if (!existsSync(HISTORY_FILE)) return history;
  try {
    const rows = JSON.parse(gunzipSync(readFileSync(HISTORY_FILE)).toString('utf8'));
    history = rows.map((r) => ({
      description: r.d,
      make: r.mk || '',
      model: r.md || '',
      date: r.dt || '',
      price: Number(r.p) || 0,
      used: USED_RE.test(r.d),
      cost: Number(r.c) || null,
      supplier: r.s || '',
      source: 'mechanic_desk',
      tokens: partTokens(r.d),
    }));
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
  }));
}

/** 2 = same make and model, 1 = same make, 0 = other cars. */
function vehicleMatch(rec, make, modelTokens) {
  const rm = normPartText(rec.make).split(' ')[0];
  if (!make || !rm || rm !== make) {
    // Some records hold "Toyota Land Cruiser" in the make field.
    return 0;
  }
  if (!modelTokens.length) return 1;
  const recModel = normPartText(`${rec.make} ${rec.model}`);
  return modelTokens.every((t) => recModel.includes(t)) ? 2 : 1;
}

/** Model words that matter for matching ("Land Cruiser Prado TX" → ["prado"] etc.). */
function modelKeyTokens(model) {
  const toks = normPartText(model)
    .split(' ')
    .filter((t) => t.length >= 2 && !/^\d+$/.test(t));
  // Use the most specific word (Prado beats Land / Cruiser), keep at most two.
  const generic = new Set(['land', 'cruiser', 'lc', 'l', 'c', 'gx', 'vx', 'tx', 'auto', 'manual', 'diesel', 'petrol', 'station', 'wagon']);
  const specific = toks.filter((t) => !generic.has(t));
  return (specific.length ? specific : toks).slice(0, 2);
}

/**
 * Search past prices for a part on (ideally) the same car.
 * Returns { query, vehicle, options: [{ supplier, kind, price, date, description, vehicle, cost, matches, level, range }] }.
 */
export function searchPartPrices({ q, make, model, limit = 6 }) {
  const qTokens = partTokens(q);
  if (!qTokens.length) return { query: q, options: [] };
  const mk = normPartText(make).split(' ')[0] || '';
  const modelTokens = modelKeyTokens(model);
  const last = qTokens[qTokens.length - 1];
  const head = qTokens.slice(0, -1);

  const all = [...liveRecords(), ...loadHistory()];
  const hits = [];
  for (const rec of all) {
    if (!(rec.price > 0)) continue;
    const t = rec.tokens;
    if (!head.every((w) => t.includes(w))) continue;
    if (!t.some((w) => w === last || w.startsWith(last))) continue;
    hits.push({ rec, level: vehicleMatch(rec, mk, modelTokens), extra: t.length - qTokens.length });
  }
  if (!hits.length) return { query: q, options: [] };

  // Best record per supplier: closest car, then closest description, then most recent.
  // How closely the name matches: 0 = same words, 1 = one extra word ("front windscreen"), 2 = more.
  const closeness = (h) => Math.min(Math.max(h.extra, 0), 2);
  const cutoff = new Date(Date.now() - 3 * 365 * 864e5).toISOString().slice(0, 10);
  const stale = (date) => (String(date) < cutoff ? 1 : 0);
  // Our own system's prices are newer than the Mechanic Desk history, so they win on an equal match.
  const ours = (rec) => (rec.source === 'workshop' ? 0 : 1);
  const better = (a, b) =>
    b.level - a.level ||
    closeness(a) - closeness(b) ||
    Number(!!a.rec.used) - Number(!!b.rec.used) ||
    ours(a.rec) - ours(b.rec) ||
    stale(a.rec.date) - stale(b.rec.date) ||
    String(b.rec.date).localeCompare(String(a.rec.date));
  const groups = new Map();
  for (const h of hits) {
    const key = supplierLabel(h.rec.supplier);
    const g = groups.get(key) || { hits: [] };
    g.hits.push(h);
    groups.set(key, g);
  }
  const options = [];
  for (const [label, g] of groups) {
    g.hits.sort(better);
    const best = g.hits[0];
    const same = g.hits.filter((h) => h.level === best.level && closeness(h) === closeness(best));
    const recent = same.slice(0, 5).map((h) => h.rec.price);
    options.push({
      supplier: label,
      kind: supplierKind(best.rec.supplier),
      price: best.rec.price,
      date: best.rec.date,
      description: best.rec.description,
      vehicle: [best.rec.make, best.rec.model].filter(Boolean).join(' '),
      cost: best.rec.cost,
      level: best.level,
      exact: best.extra <= 0,
      closeness: closeness(best),
      matches: same.length,
      range: recent.length > 1 ? [Math.min(...recent), Math.max(...recent)] : null,
      source: best.rec.source,
      used: !!best.rec.used,
      ours_count: same.filter((h) => h.rec.source === 'workshop').length,
    });
  }
  options.sort(
    (a, b) =>
      b.level - a.level ||
      a.closeness - b.closeness ||
      Number(a.used) - Number(b.used) ||
      (a.source === 'workshop' ? 0 : 1) - (b.source === 'workshop' ? 0 : 1) ||
      stale(a.date) - stale(b.date) ||
      (a.kind === 'unknown') - (b.kind === 'unknown') ||
      String(b.date).localeCompare(String(a.date)),
  );
  // Keep genuine and aftermarket both visible: up to `limit` overall, at least the best genuine one.
  const top = options.slice(0, limit);
  const genuine = options.find((o) => o.kind === 'genuine' && o.level >= 1);
  if (genuine && !top.includes(genuine)) top[top.length - 1] = genuine;
  return { query: q, options: top };
}
