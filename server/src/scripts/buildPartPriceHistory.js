/**
 * Builds server/data/part-price-history.json.gz from the Mechanic Desk export (MechanicDeskData.xls).
 *
 * One record per part we sold (invoice line), with the unit price we charged BEFORE any discount,
 * the car (make / model), the date, and — where the same job has a purchase order line for that
 * part — the supplier and what we paid. Labour lines and zero-priced lines are left out.
 *
 * Run once (or again after a fresh export):
 *   node src/scripts/buildPartPriceHistory.js [path/to/MechanicDeskData.xls]
 * The output file is committed, so the server needs no spreadsheet at run time.
 */
import path from 'path';
import { mkdirSync, writeFileSync } from 'fs';
import { gzipSync } from 'zlib';
import { fileURLToPath } from 'url';
import xlsxPkg from 'xlsx';
import { normPartText, partTokens } from '../partPriceText.js';

const xlsx = xlsxPkg.default || xlsxPkg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = process.argv[2] || path.join(__dirname, '..', '..', '..', 'MechanicDeskData.xls');
const OUT = path.join(__dirname, '..', '..', 'data', 'part-price-history.json.gz');

/** "13-01-2026" → "2026-01-13" */
function isoDate(d) {
  const m = /^(\d{2})-(\d{2})-(\d{4})/.exec(String(d || ''));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}

/** Share of the invoice line's words found in the purchase line (0..1). */
function overlap(a, b) {
  if (!a.length) return 0;
  const set = new Set(b);
  return a.filter((t) => set.has(t)).length / a.length;
}

console.log(`Reading ${SRC} …`);
const wb = xlsx.readFile(SRC, { sheets: ['Invoice Items', 'Purchase Order Items'] });
const rows = (n) => xlsx.utils.sheet_to_json(wb.Sheets[n], { defval: '' });
const invoiceItems = rows('Invoice Items');
const poItems = rows('Purchase Order Items');

const poByJob = new Map();
for (const p of poItems) {
  const job = String(p['Job Number'] || '').trim();
  if (!job) continue;
  const list = poByJob.get(job) || [];
  list.push({ supplier: String(p.Supplier || '').trim(), cost: Number(p['Unit Price']) || 0, tokens: partTokens(p.Description), norm: normPartText(p.Description) });
  poByJob.set(job, list);
}

const out = [];
let withSupplier = 0;
for (const r of invoiceItems) {
  const price = Number(r['Unit Price']);
  if (!(price > 0)) continue;
  const desc = String(r.Description || '').trim();
  if (!desc || /labou?r/i.test(desc) || r.Category === 'Labour' || r['Stock Number'] === 'LAB') continue;
  const tokens = partTokens(desc);
  if (!tokens.length) continue;

  // Which supplier did this part come from? Same job, same (or nearly the same) description.
  let supplier = '';
  let cost = 0;
  const list = poByJob.get(String(r['Job Number'] || '').trim()) || [];
  const exact = list.find((p) => p.norm === normPartText(desc));
  let best = exact;
  if (!best) {
    let score = 0;
    for (const p of list) {
      const s = Math.min(overlap(tokens, p.tokens), overlap(p.tokens, tokens));
      if (s > score) { score = s; best = p; }
    }
    if (score < 0.6) best = null;
  }
  if (best) { supplier = best.supplier; cost = Math.round(best.cost * 100) / 100; withSupplier++; }
  else if (String(r['Stock Number'] || '').trim()) { supplier = 'Our store'; withSupplier++; }

  out.push({
    d: desc,
    mk: String(r['Vehicle Make'] || '').trim(),
    md: String(r['Vehicle Model'] || '').trim(),
    dt: isoDate(r['Issue Date']),
    p: Math.round(price * 100) / 100, // unit price before any discount, ex VAT
    ...(supplier ? { s: supplier } : {}),
    ...(cost > 0 ? { c: cost } : {}),
  });
}

mkdirSync(path.dirname(OUT), { recursive: true });
const gz = gzipSync(Buffer.from(JSON.stringify(out)));
writeFileSync(OUT, gz);
console.log(`Wrote ${out.length} part prices (${withSupplier} with a supplier) → ${OUT} (${(gz.length / 1024).toFixed(0)} KB)`);
