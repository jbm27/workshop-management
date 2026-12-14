/**
 * Pure helpers for J / INV / QUO numeric parts.
 * Kept separate from db.js / sequences.js so migrate() can reuse them
 * without a circular import.
 */

/** Ignore a document number this far above the previous dense value (KRA / mistype outliers). */
export const SEQUENCE_OUTLIER_GAP = 100_000;

export function extractDocumentNumeric(value, prefix) {
  const p = String(prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^${p}(\\d+)(?:-\\d+)?$`, 'i').exec(String(value || '').trim());
  if (!m) return 0;
  return parseInt(m[1], 10) || 0;
}

/**
 * Highest number in the contiguous workshop series.
 * Sorted unique positives; skip a value more than `gap` above the last kept number
 * so five INV-2223xxx rows cannot yank next-job to 2.2 million.
 */
export function maxDenseNumeric(nums, gap = SEQUENCE_OUTLIER_GAP) {
  const sorted = [...new Set((nums || []).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  let maxKept = sorted[0];
  for (const n of sorted) {
    if (n - maxKept <= gap) maxKept = n;
  }
  return maxKept;
}

/**
 * Target stored sequence (last issued number, next allocation is +1).
 * Bump when behind extracted/baseline; clamp when current is an isolated outlier.
 */
export function reconcileSequenceValue(current, extractedMax, baseline, gap = SEQUENCE_OUTLIER_GAP) {
  const floor = Math.max(Number(extractedMax) || 0, Number(baseline) || 0);
  const cur = Number(current);
  const currentVal = Number.isFinite(cur) ? cur : 0;
  if (currentVal < floor) return { value: floor, action: 'bump' };
  if (currentVal - floor > gap) return { value: floor, action: 'clamp' };
  return { value: currentVal, action: 'keep' };
}

/**
 * Scan jobs/invoices and raise or clamp sequences.
 * `all` / `get` / `run` match the workshop db wrapper (or sql.js adapters).
 */
export function syncDocumentSequences({
  all,
  get,
  run,
  jobInvoiceBaseline,
  quoteBaseline,
  gap = SEQUENCE_OUTLIER_GAP,
}) {
  const jobNums = (all('SELECT job_number AS n FROM jobs') || [])
    .map((r) => extractDocumentNumeric(r?.n, 'J'))
    .filter(Boolean);
  const invRows = all('SELECT invoice_number AS n FROM invoices') || [];
  const invNums = [];
  const quoteNums = [];
  for (const r of invRows) {
    const inv = extractDocumentNumeric(r?.n, 'INV-');
    if (inv) invNums.push(inv);
    const quo = extractDocumentNumeric(r?.n, 'QUO-');
    if (quo) quoteNums.push(quo);
  }

  const specs = [
    { name: 'job_number', extracted: maxDenseNumeric(jobNums, gap), baseline: jobInvoiceBaseline },
    { name: 'invoice_number', extracted: maxDenseNumeric(invNums, gap), baseline: jobInvoiceBaseline },
    { name: 'quote_number', extracted: maxDenseNumeric(quoteNums, gap), baseline: quoteBaseline },
  ];

  const result = {};
  for (const spec of specs) {
    run('INSERT OR IGNORE INTO sequences (name, value) VALUES (?, ?)', [spec.name, spec.baseline]);
    const row = get('SELECT value FROM sequences WHERE name = ?', [spec.name]);
    const current = Number(row?.value);
    const next = reconcileSequenceValue(current, spec.extracted, spec.baseline, gap);
    result[spec.name] = {
      previous: Number.isFinite(current) ? current : null,
      extracted: spec.extracted,
      value: next.value,
      action: next.action,
    };
    if (next.action !== 'keep') {
      run('UPDATE sequences SET value = ? WHERE name = ?', [next.value, spec.name]);
    }
  }
  return result;
}
