/**
 * Merge MechanicDesk jobs, invoices (items + payments), and empty KRA PIN backfill
 * into an existing workshop.db without wiping customers/vehicles.
 *
 * Usage (from server/):
 *   MECHANICDESK_XLS=../MechanicDeskData.xls DRY_RUN=1 npm run import:mechanicdesk:jobs
 *   MECHANICDESK_XLS=../MechanicDeskData.xls APPLY=1 npm run import:mechanicdesk:jobs
 *
 * Env:
 *   MECHANICDESK_XLS  Path to MechanicDeskData.xls (required for jobs/invoices sheets)
 *   DB_PATH            SQLite file (default server/db/workshop.db)
 *   DRY_RUN=1          Report only (default if APPLY is not set)
 *   APPLY=1            Write changes (mutually exclusive with dry-run default)
 *   REPORT_PATH        Optional JSON summary path
 *
 * Idempotent: skips jobs/invoices whose J{n} / INV-{n} (or -2 suffix variants already
 * present) already exist. KRA backfill only fills empty customers.registration_number.
 *
 * Duplicate MechanicDesk job/invoice numbers get suffixes: J38089, J38089-2, …
 *
 * Production: back up workshop.db on the Railway volume first; run APPLY against that
 * path; restart the API (or ALLOW_DB_RELOAD=1 + POST /api/reload-db).
 */

import path from 'path';
import { existsSync, writeFileSync, mkdirSync, statSync } from 'fs';
import { fileURLToPath } from 'url';
import xlsxPkg from 'xlsx';
import { initDb, db, dbPath, transactionSync, persistDb, readDbFileStats } from '../db.js';
import { JOB_INVOICE_SEQUENCE_BASELINE } from '../sequences.js';

const xlsx = xlsxPkg.default || xlsxPkg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.join(__dirname, '..', '..', '..');
const DEFAULT_XLS = path.join(PROJECT_ROOT, 'MechanicDeskData.xls');

const apply = String(process.env.APPLY || '') === '1';
const dryRun = !apply;

function normaliseString(value) {
  if (value == null || value === '') return '';
  return String(value).trim();
}

function buildAddress(row) {
  const parts = [
    normaliseString(row.Address || row['Street Address']),
    normaliseString(row.Suburb || row['Street Address Suburb']),
    normaliseString(row.State || row['Street Address State']),
    normaliseString(row.Postcode || row['Street Address Postcode']),
    normaliseString(row.Country),
  ].filter(Boolean);
  return parts.join(', ');
}

/** Parse MechanicDesk date strings / Excel serials → ISO-ish text for SQLite. */
function parseMdDate(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Excel serial (xlsx sometimes gives Date objects instead)
    const epoch = Date.UTC(1899, 11, 30);
    const d = new Date(epoch + value * 86400000);
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 19).replace('T', ' ');
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 19).replace('T', ' ');
  }
  const s = String(value).trim();
  if (!s) return null;
  const m1 = /^(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m1) {
    const [, dd, mm, yyyy, hh = '00', mi = '00', ss = '00'] = m1;
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
  }
  const m2 = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (m2) {
    const [, yyyy, mm, dd, hh = '00', mi = '00', ss = '00'] = m2;
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
  }
  return s;
}

function toNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function mapJobStatus(mdStatus) {
  const s = normaliseString(mdStatus).toLowerCase();
  if (s === 'finished' || s === 'completed' || s === 'done') return 'completed';
  return 'in_progress';
}

function invoiceStatusFromRow(row) {
  const finalized = normaliseString(row.Finalized).toUpperCase() === 'Y';
  const due = toNumber(row['Amount Due']) ?? 0;
  const paid = toNumber(row['Paid Amount']) ?? 0;
  if (finalized && due <= 0.009) return 'paid';
  if (finalized) return 'sent';
  if (paid > 0) return 'sent';
  return 'draft';
}

function lineTypeFromCategory(category) {
  const c = normaliseString(category).toLowerCase();
  if (c === 'labour' || c === 'labor') return 'labour';
  if (c) return 'part';
  return 'other';
}

function lineVat(row) {
  const taxable = normaliseString(row.Taxable).toUpperCase();
  if (taxable === 'N' || taxable === 'NO') {
    return { vat_rate: 0, vat_exempt: 1 };
  }
  const net = toNumber(row['Net Amount']);
  const tax = toNumber(row['Tax Amount']);
  if (net != null && net > 0 && tax != null && tax >= 0) {
    const rate = Math.round((100 * tax) / net * 100) / 100;
    if (rate >= 0 && rate <= 30) return { vat_rate: rate, vat_exempt: 0 };
  }
  return { vat_rate: 16, vat_exempt: 0 };
}

function isPlaceholderReg(reg) {
  const r = normaliseString(reg).toUpperCase();
  return !r || ['N/A', 'NA', 'NONE', '-', 'PRADO', 'UNKNOWN'].includes(r);
}

/**
 * Allocate document numbers for a raw MD number that may repeat.
 * First → PREFIX+n, second → PREFIX+n-2, third → PREFIX+n-3, …
 * Returns { docs, suffixedCount }.
 */
function allocateSuffixedNumbers(rawNumbers, prefix) {
  const counts = new Map();
  const docs = [];
  let suffixedCount = 0;
  for (const raw of rawNumbers) {
    const base = normaliseString(raw);
    const n = counts.get(base) || 0;
    counts.set(base, n + 1);
    if (!base) {
      docs.push(null);
      continue;
    }
    if (n === 0) {
      docs.push(`${prefix}${base}`);
    } else {
      docs.push(`${prefix}${base}-${n + 1}`);
      suffixedCount += 1;
    }
  }
  return { docs, suffixedCount };
}

function findCustomerDbId(row, maps) {
  const extId = normaliseString(row['Customer ID']);
  if (extId && maps.customerExtToDb.has(extId)) return maps.customerExtToDb.get(extId);

  const email = normaliseString(row.Email || row['Customer Email']).toLowerCase();
  const phone = normaliseString(row.Mobile || row.Phone || row['Customer Phone'] || row['Customer Mobile']);
  const name = normaliseString(row.Name || row['Customer Name']);

  if (email && maps.customerByEmail.has(email)) return maps.customerByEmail.get(email);
  if (phone && maps.customerByPhone.has(phone)) return maps.customerByPhone.get(phone);
  if (name && maps.customerByName.has(name.toLowerCase())) return maps.customerByName.get(name.toLowerCase());
  return null;
}

function rebuildCustomerIndexes(maps) {
  maps.customerByEmail.clear();
  maps.customerByPhone.clear();
  maps.customerByName.clear();
  const rows = db.prepare('SELECT id, name, email, phone FROM customers').all();
  for (const c of rows) {
    if (c.email) maps.customerByEmail.set(String(c.email).trim().toLowerCase(), c.id);
    if (c.phone) maps.customerByPhone.set(String(c.phone).trim(), c.id);
    if (c.name) maps.customerByName.set(String(c.name).trim().toLowerCase(), c.id);
  }
}

function rebuildVehicleIndexes(maps) {
  maps.vehicleByReg.clear();
  maps.vehicleByRegMulti.clear();
  const rows = db.prepare('SELECT id, registration, customer_id FROM vehicles').all();
  for (const v of rows) {
    const reg = normaliseString(v.registration).toUpperCase();
    if (!reg || isPlaceholderReg(reg)) continue;
    if (!maps.vehicleByRegMulti.has(reg)) maps.vehicleByRegMulti.set(reg, []);
    maps.vehicleByRegMulti.get(reg).push(v);
  }
  for (const [reg, list] of maps.vehicleByRegMulti) {
    if (list.length === 1) maps.vehicleByReg.set(reg, list[0].id);
  }
}

function bumpSequencesPastMax(maxJobNum, maxInvNum) {
  const target = Math.max(
    maxJobNum || 0,
    maxInvNum || 0,
    JOB_INVOICE_SEQUENCE_BASELINE,
  );
  if (!Number.isFinite(target) || target <= 0) return;
  for (const name of ['job_number', 'invoice_number']) {
    db.prepare('INSERT OR IGNORE INTO sequences (name, value) VALUES (?, ?)').run(name, JOB_INVOICE_SEQUENCE_BASELINE);
    const row = db.prepare('SELECT value FROM sequences WHERE name = ?').get(name);
    const current = Number(row?.value) || JOB_INVOICE_SEQUENCE_BASELINE;
    if (target > current) {
      db.prepare('UPDATE sequences SET value = ? WHERE name = ?').run(target, name);
    }
  }
}

function extractNumericDocPart(doc, prefix) {
  const m = new RegExp(`^${prefix}(\\d+)(?:-(\\d+))?$`, 'i').exec(String(doc || ''));
  if (!m) return 0;
  return parseInt(m[1], 10) || 0;
}

async function main() {
  const wbPath = process.env.MECHANICDESK_XLS || DEFAULT_XLS;
  if (!existsSync(wbPath)) {
    console.error(`Excel file not found:\n  ${wbPath}\nSet MECHANICDESK_XLS to MechanicDeskData.xls`);
    process.exit(1);
  }

  console.log(dryRun ? '=== DRY RUN (no writes) ===' : '=== APPLY (writing to DB) ===');
  console.log(`XLS: ${wbPath}`);
  console.log(`DB:  ${dbPath}`);
  if (!dryRun) {
    console.log(
      'IMPORTANT: Stop / turn off the Railway API service while APPLY runs.\n' +
        'A running API keeps an old copy in memory and can overwrite this file after import.',
    );
  }
  const sizeBefore = existsSync(dbPath) ? statSync(dbPath).size : 0;
  console.log(`DB size before: ${(sizeBefore / (1024 * 1024)).toFixed(2)} MiB`);

  await initDb();

  console.log('Reading workbook (large file — may take a minute)…');
  const workbook = xlsx.readFile(wbPath, { cellDates: true });
  const need = ['Customers', 'Vehicles', 'Jobs', 'Invoices Summary', 'Invoice Items', 'Invoice Payment'];
  for (const name of need) {
    if (!workbook.Sheets[name]) {
      console.error(`Missing sheet "${name}" in workbook.`);
      process.exit(1);
    }
  }

  const customerRows = xlsx.utils.sheet_to_json(workbook.Sheets.Customers, { defval: '' });
  const vehicleRows = xlsx.utils.sheet_to_json(workbook.Sheets.Vehicles, { defval: '' });
  const jobRows = xlsx.utils.sheet_to_json(workbook.Sheets.Jobs, { defval: '' });
  const invoiceRows = xlsx.utils.sheet_to_json(workbook.Sheets['Invoices Summary'], { defval: '' });
  const itemRows = xlsx.utils.sheet_to_json(workbook.Sheets['Invoice Items'], { defval: '' });
  const paymentRows = xlsx.utils.sheet_to_json(workbook.Sheets['Invoice Payment'], { defval: '' });

  const summary = {
    mode: dryRun ? 'dry_run' : 'apply',
    xls: wbPath,
    db: dbPath,
    counts: {
      customers_xls: customerRows.length,
      vehicles_xls: vehicleRows.length,
      jobs_xls: jobRows.length,
      invoices_xls: invoiceRows.length,
      items_xls: itemRows.length,
      payments_xls: paymentRows.length,
    },
    kra: { would_fill: 0, skipped_already_set: 0, unmatched: 0, nonclassic: 0, filled: 0 },
    jobs: {
      would_insert: 0,
      skipped_exists: 0,
      skipped_no_vehicle: 0,
      skipped_no_customer: 0,
      suffixed: 0,
      inserted: 0,
      placeholder_vehicles: 0,
    },
    invoices: {
      would_insert: 0,
      skipped_exists: 0,
      skipped_no_customer: 0,
      suffixed: 0,
      inserted: 0,
      orphan_no_job: 0,
    },
    items: { would_insert: 0, skipped_no_invoice: 0, skipped_blank: 0, inserted: 0 },
    payments: { would_insert: 0, skipped_no_invoice: 0, inserted: 0 },
    warnings: [],
  };

  const maps = {
    customerExtToDb: new Map(),
    customerByEmail: new Map(),
    customerByPhone: new Map(),
    customerByName: new Map(),
    vehicleByReg: new Map(),
    vehicleByRegMulti: new Map(),
    vehicleNumToDb: new Map(),
    mdJobNumToDbJobId: new Map(), // first assigned doc → later invoices use Job Number raw key with occurrence
    jobDocToId: new Map(),
    invDocToId: new Map(),
    // raw MD invoice number → list of assigned INV docs in encounter order
    invRawAssignments: new Map(),
  };

  rebuildCustomerIndexes(maps);
  rebuildVehicleIndexes(maps);

  // Map MD Customer ID → db id (match only; do not create customers here — merge into live)
  for (const row of customerRows) {
    const extId = normaliseString(row['Customer ID']);
    if (!extId) continue;
    const dbId = findCustomerDbId(row, maps);
    if (dbId) maps.customerExtToDb.set(extId, dbId);
  }

  // Map Vehicle Number → db vehicle via registration
  for (const row of vehicleRows) {
    const vNum = normaliseString(row['Vehicle Number']);
    const reg = normaliseString(row['Registration Number']).toUpperCase();
    const custExt = normaliseString(row['Customer ID']);
    const customerDbId = custExt ? maps.customerExtToDb.get(custExt) : null;
    if (!vNum) continue;
    if (!isPlaceholderReg(reg) && maps.vehicleByReg.has(reg)) {
      maps.vehicleNumToDb.set(vNum, maps.vehicleByReg.get(reg));
      continue;
    }
    if (!isPlaceholderReg(reg) && maps.vehicleByRegMulti.has(reg)) {
      const list = maps.vehicleByRegMulti.get(reg);
      const prefer = customerDbId ? list.find((v) => v.customer_id === customerDbId) : null;
      maps.vehicleNumToDb.set(vNum, (prefer || list[0]).id);
    }
  }

  // --- KRA PIN backfill ---
  const kraUpdates = [];
  const classicPin = /^[A-Z]\d{9}[A-Z]$/i;
  for (const row of customerRows) {
    const pinRaw = normaliseString(row['Tax Registration Number']);
    if (!pinRaw) continue;
    const pin = pinRaw.replace(/\s+/g, '');
    if (!classicPin.test(pin)) {
      summary.kra.nonclassic += 1;
      // Still import non-classic if it looks useful and isn't vehicle-reg-shaped noise
      if (pin.length < 5) continue;
    }
    const dbId = findCustomerDbId(row, maps);
    if (!dbId) {
      summary.kra.unmatched += 1;
      continue;
    }
    const existing = db.prepare('SELECT registration_number FROM customers WHERE id = ?').get(dbId);
    if (existing?.registration_number && String(existing.registration_number).trim()) {
      summary.kra.skipped_already_set += 1;
      continue;
    }
    summary.kra.would_fill += 1;
    kraUpdates.push({ dbId, pin: classicPin.test(pin) ? pin.toUpperCase() : pinRaw });
  }

  // --- Jobs: assign document numbers ---
  const jobAlloc = allocateSuffixedNumbers(
    jobRows.map((r) => normaliseString(r['Job Number'])),
    'J',
  );
  const jobDocs = jobAlloc.docs;
  summary.jobs.suffixed = jobAlloc.suffixedCount;

  const existingJobNumbers = new Set(
    db.prepare('SELECT job_number FROM jobs').all().map((r) => r.job_number),
  );

  const jobsToInsert = [];
  // Track how many times we've seen each raw job number for invoice→job linking
  const rawJobOccurrence = new Map();
  /** Map `${rawJobNumber}#${occurrenceIndex}` → pending job doc / later db id */
  const rawJobOccToDoc = new Map();

  for (let i = 0; i < jobRows.length; i++) {
    const row = jobRows[i];
    const doc = jobDocs[i];
    const raw = normaliseString(row['Job Number']);
    const occ = rawJobOccurrence.get(raw) || 0;
    rawJobOccurrence.set(raw, occ + 1);
    if (doc) rawJobOccToDoc.set(`${raw}#${occ}`, doc);

    if (!doc) continue;
    if (existingJobNumbers.has(doc)) {
      const existing = db.prepare('SELECT id FROM jobs WHERE job_number = ?').get(doc);
      if (existing) {
        maps.jobDocToId.set(doc, existing.id);
        summary.jobs.skipped_exists += 1;
      }
      continue;
    }

    const customerDbId = findCustomerDbId(row, maps);
    if (!customerDbId) {
      summary.jobs.skipped_no_customer += 1;
      summary.warnings.push(`Job ${doc}: no matching customer (${normaliseString(row['Customer Name'])})`);
      continue;
    }

    const vNum = normaliseString(row['Vehicle Number']);
    let vehicleDbId = vNum ? maps.vehicleNumToDb.get(vNum) : null;
    const reg = normaliseString(row['Registration Number']).toUpperCase();
    if (!vehicleDbId && !isPlaceholderReg(reg) && maps.vehicleByReg.has(reg)) {
      vehicleDbId = maps.vehicleByReg.get(reg);
    }

    let needPlaceholder = false;
    let placeholderReg = null;
    if (!vehicleDbId) {
      needPlaceholder = true;
      placeholderReg = !isPlaceholderReg(reg)
        ? normaliseString(row['Registration Number'])
        : `MD-VEH-${vNum || doc}`;
      summary.jobs.placeholder_vehicles += 1;
    }

    summary.jobs.would_insert += 1;
    jobsToInsert.push({
      doc,
      row,
      customerDbId,
      vehicleDbId,
      needPlaceholder,
      placeholderReg,
      raw,
      occ,
    });
  }

  // --- Invoices: assign document numbers ---
  const invAlloc = allocateSuffixedNumbers(
    invoiceRows.map((r) => normaliseString(r['Invoice Number'])),
    'INV-',
  );
  const invDocs = invAlloc.docs;
  summary.invoices.suffixed = invAlloc.suffixedCount;
  for (let i = 0; i < invoiceRows.length; i++) {
    const raw = normaliseString(invoiceRows[i]['Invoice Number']);
    const doc = invDocs[i];
    if (!maps.invRawAssignments.has(raw)) maps.invRawAssignments.set(raw, []);
    maps.invRawAssignments.get(raw).push(doc);
  }

  const existingInvNumbers = new Set(
    db.prepare('SELECT invoice_number FROM invoices').all().map((r) => r.invoice_number),
  );

  // For linking items/payments: raw invoice number occurrence → doc
  const invRawOcc = new Map();
  const invoicesToInsert = [];

  for (let i = 0; i < invoiceRows.length; i++) {
    const row = invoiceRows[i];
    const doc = invDocs[i];
    const raw = normaliseString(row['Invoice Number']);
    const occ = invRawOcc.get(raw) || 0;
    invRawOcc.set(raw, occ + 1);

    if (!doc) continue;
    if (existingInvNumbers.has(doc)) {
      const existing = db.prepare('SELECT id FROM invoices WHERE invoice_number = ?').get(doc);
      if (existing) maps.invDocToId.set(doc, existing.id);
      summary.invoices.skipped_exists += 1;
      continue;
    }

    const customerDbId = findCustomerDbId(
      {
        'Customer ID': row['Customer ID'],
        Email: row['Customer Email'],
        Mobile: row['Customer Mobile'],
        Name: row['Customer Name'],
      },
      maps,
    );
    if (!customerDbId) {
      summary.invoices.skipped_no_customer += 1;
      summary.warnings.push(`Invoice ${doc}: no matching customer (${normaliseString(row['Customer Name'])})`);
      continue;
    }

    const jobRaw = normaliseString(row['Job Number']);
    // Prefer first occurrence linkage for invoice→job (MD usually 1:1; dups rare)
    let jobDoc = jobRaw ? rawJobOccToDoc.get(`${jobRaw}#0`) : null;
    if (!jobDoc && jobRaw) jobDoc = `J${jobRaw}`;

    const reg = normaliseString(row['Vehicle Registration Number']).toUpperCase();
    let vehicleDbId = null;
    if (!isPlaceholderReg(reg) && maps.vehicleByReg.has(reg)) vehicleDbId = maps.vehicleByReg.get(reg);
    const vNum = normaliseString(row['Vehicle Number']);
    if (!vehicleDbId && vNum && maps.vehicleNumToDb.has(vNum)) vehicleDbId = maps.vehicleNumToDb.get(vNum);

    if (!jobRaw) summary.invoices.orphan_no_job += 1;

    summary.invoices.would_insert += 1;
    invoicesToInsert.push({
      doc,
      row,
      customerDbId,
      vehicleDbId,
      jobDoc,
      jobRaw,
      raw,
      occ,
    });
  }

  // Items / payments keyed by raw invoice number — attach to first assigned INV doc that we insert or that exists
  function resolveInvDocForRaw(raw, occurrenceHint = 0) {
    const list = maps.invRawAssignments.get(raw) || [];
    if (!list.length) return raw ? `INV-${raw}` : null;
    return list[Math.min(occurrenceHint, list.length - 1)] || list[0];
  }

  const itemsByInvDoc = new Map();
  const itemRawOcc = new Map();
  for (const row of itemRows) {
    const raw = normaliseString(row['Invoice Number']);
    if (!raw) {
      summary.items.skipped_no_invoice += 1;
      continue;
    }
    const occ = itemRawOcc.get(raw) || 0;
    // Items don't carry duplicate-instance index; attach all lines for raw N to INV-N (first)
    const doc = resolveInvDocForRaw(raw, 0);
    itemRawOcc.set(raw, occ + 1);
    if (!normaliseString(row.Description)) {
      summary.items.skipped_blank += 1;
      continue;
    }
    if (!itemsByInvDoc.has(doc)) itemsByInvDoc.set(doc, []);
    itemsByInvDoc.get(doc).push(row);
    summary.items.would_insert += 1;
  }

  const paymentsByInvDoc = new Map();
  for (const row of paymentRows) {
    const raw = normaliseString(row['Invoice Number']);
    if (!raw) {
      summary.payments.skipped_no_invoice += 1;
      continue;
    }
    const doc = resolveInvDocForRaw(raw, 0);
    if (!paymentsByInvDoc.has(doc)) paymentsByInvDoc.set(doc, []);
    paymentsByInvDoc.get(doc).push(row);
    summary.payments.would_insert += 1;
  }

  // Cap warnings list
  if (summary.warnings.length > 50) {
    summary.warnings = summary.warnings.slice(0, 50).concat([`… ${summary.warnings.length - 50} more`]);
  }

  console.log('\n--- Summary ---');
  console.log('KRA would_fill:', summary.kra.would_fill, 'already_set:', summary.kra.skipped_already_set, 'unmatched:', summary.kra.unmatched, 'nonclassic:', summary.kra.nonclassic);
  console.log('Jobs would_insert:', summary.jobs.would_insert, 'skip_exists:', summary.jobs.skipped_exists, 'no_customer:', summary.jobs.skipped_no_customer, 'suffixed:', summary.jobs.suffixed, 'placeholder_vehicles:', summary.jobs.placeholder_vehicles);
  console.log('Invoices would_insert:', summary.invoices.would_insert, 'skip_exists:', summary.invoices.skipped_exists, 'no_customer:', summary.invoices.skipped_no_customer, 'suffixed:', summary.invoices.suffixed, 'orphan_no_job:', summary.invoices.orphan_no_job);
  console.log('Items would_insert:', summary.items.would_insert, 'blank:', summary.items.skipped_blank);
  console.log('Payments would_insert:', summary.payments.would_insert);

  if (dryRun) {
    const reportPath =
      process.env.REPORT_PATH ||
      path.join(PROJECT_ROOT, 'server', 'db', 'mechanicdesk-import-dry-run.json');
    try {
      mkdirSync(path.dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, JSON.stringify(summary, null, 2));
      console.log(`\nDry-run report written to ${reportPath}`);
    } catch (e) {
      console.warn('Could not write report:', e.message);
    }
    console.log('\nDry-run complete. Re-run with APPLY=1 to write (after backing up workshop.db).');
    return summary;
  }

  // --- APPLY ---
  console.log('\nApplying in transactions…');

  transactionSync((tx) => {
    for (const u of kraUpdates) {
      tx.run('UPDATE customers SET registration_number = ?, updated_at = datetime(\'now\') WHERE id = ? AND (registration_number IS NULL OR trim(registration_number) = \'\')', [
        u.pin,
        u.dbId,
      ]);
      summary.kra.filled += 1;
    }
  });
  console.log(`KRA pins filled: ${summary.kra.filled}`);

  // Insert jobs in chunks
  const JOB_CHUNK = 500;
  for (let start = 0; start < jobsToInsert.length; start += JOB_CHUNK) {
    const chunk = jobsToInsert.slice(start, start + JOB_CHUNK);
    transactionSync((tx) => {
      for (const j of chunk) {
        let vehicleId = j.vehicleDbId;
        if (j.needPlaceholder) {
          const existingPh = tx.get('SELECT id FROM vehicles WHERE registration = ?', [j.placeholderReg]);
          if (existingPh) {
            vehicleId = existingPh.id;
          } else {
            tx.run(
              `INSERT INTO vehicles (customer_id, registration, make, model, year, vin, odometer, notes)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                j.customerDbId,
                j.placeholderReg,
                null,
                null,
                null,
                normaliseString(j.row.VIN) || null,
                toNumber(j.row.Odometer),
                'Created by MechanicDesk job import (vehicle missing from Vehicles sheet or unmatched reg)',
              ],
            );
            vehicleId = tx.lastInsertRowid();
            const regKey = normaliseString(j.placeholderReg).toUpperCase();
            if (regKey && !isPlaceholderReg(regKey)) maps.vehicleByReg.set(regKey, vehicleId);
          }
          const vNum = normaliseString(j.row['Vehicle Number']);
          if (vNum) maps.vehicleNumToDb.set(vNum, vehicleId);
        }

        const status = mapJobStatus(j.row.Status);
        const created = parseMdDate(j.row['Created Date'] || j.row.Time);
        const finished = parseMdDate(j.row['Finish Time']);
        const completedAt = status === 'completed' ? finished || created : null;
        const notesParts = [normaliseString(j.row.Notes), normaliseString(j.row.Comments)].filter(Boolean);
        const desc = normaliseString(j.row.Description) || null;
        const orderNumber = normaliseString(j.row['Order Number']) || null;
        const odo = toNumber(j.row.Odometer);

        tx.run(
          `INSERT INTO jobs (
             job_number, vehicle_id, customer_id, status, description, notes, order_number,
             odometer_in, completed_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), datetime('now'))`,
          [
            j.doc,
            vehicleId,
            j.customerDbId,
            status,
            desc,
            notesParts.length ? notesParts.join('\n') : null,
            orderNumber,
            odo,
            completedAt,
            created,
          ],
        );
        const jobId = tx.lastInsertRowid();
        maps.jobDocToId.set(j.doc, jobId);
        summary.jobs.inserted += 1;
        existingJobNumbers.add(j.doc);
      }
    });
    console.log(`Jobs progress: ${Math.min(start + JOB_CHUNK, jobsToInsert.length)}/${jobsToInsert.length}`);
  }

  // Refresh jobDocToId for any that existed
  for (const row of db.prepare('SELECT id, job_number FROM jobs').all()) {
    maps.jobDocToId.set(row.job_number, row.id);
  }

  const INV_CHUNK = 400;
  for (let start = 0; start < invoicesToInsert.length; start += INV_CHUNK) {
    const chunk = invoicesToInsert.slice(start, start + INV_CHUNK);
    transactionSync((tx) => {
      for (const inv of chunk) {
        let jobId = null;
        if (inv.jobDoc && maps.jobDocToId.has(inv.jobDoc)) {
          jobId = maps.jobDocToId.get(inv.jobDoc);
        } else if (inv.jobRaw) {
          const alt = maps.jobDocToId.get(`J${inv.jobRaw}`);
          if (alt) jobId = alt;
        }

        let vehicleId = inv.vehicleDbId;
        if (!vehicleId && jobId) {
          const jr = tx.get('SELECT vehicle_id FROM jobs WHERE id = ?', [jobId]);
          vehicleId = jr?.vehicle_id || null;
        }

        const status = invoiceStatusFromRow(inv.row);
        const subtotal = toNumber(inv.row['Net Amount']) ?? 0;
        const taxAmount = toNumber(inv.row['Tax Amount']) ?? 0;
        const total = toNumber(inv.row['Total Amount']) ?? subtotal + taxAmount;
        const discountAmount = toNumber(inv.row['Discount Amount']) ?? 0;
        const discountPercent = toNumber(inv.row['Discount Percentage']) ?? 0;
        let taxRate = 0.16;
        if (subtotal > 0 && taxAmount >= 0) {
          taxRate = Math.round((taxAmount / subtotal) * 10000) / 10000;
        }
        const dueDate = parseMdDate(inv.row['Due Date']);
        const created = parseMdDate(inv.row['Created At'] || inv.row['Issue Date']);
        const paidAt = status === 'paid' ? parseMdDate(inv.row['First Payment Date']) || created : null;
        const notesParts = [
          normaliseString(inv.row.Comments),
          normaliseString(inv.row['Internal Notes']),
        ].filter(Boolean);

        tx.run(
          `INSERT INTO invoices (
             invoice_number, job_id, customer_id, vehicle_id, type, status,
             subtotal, tax_rate, tax_amount, total, discount_percent, discount_amount,
             due_date, paid_at, notes, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'invoice', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), datetime('now'))`,
          [
            inv.doc,
            jobId,
            inv.customerDbId,
            vehicleId,
            status,
            subtotal,
            taxRate,
            taxAmount,
            total,
            discountPercent,
            discountAmount,
            dueDate,
            paidAt,
            notesParts.length ? notesParts.join('\n') : null,
            created,
          ],
        );
        const invId = tx.lastInsertRowid();
        maps.invDocToId.set(inv.doc, invId);
        summary.invoices.inserted += 1;

        const lines = itemsByInvDoc.get(inv.doc) || [];
        let sort = 0;
        for (const line of lines) {
          const desc = normaliseString(line.Description) || 'Line';
          const qty = toNumber(line.Quantity) ?? 1;
          const unit = toNumber(line['Unit Price']) ?? 0;
          const purchase = toNumber(line['Unit Cost']) ?? 0;
          const disc = toNumber(line['Discount Percentage']) ?? 0;
          const { vat_rate, vat_exempt } = lineVat(line);
          const type = lineTypeFromCategory(line.Category);
          const subtext = normaliseString(line.Details) || null;
          tx.run(
            `INSERT INTO invoice_items (
               invoice_id, description, quantity, unit_price, purchase_price, type,
               vat_rate, vat_exempt, sort_order, subtext, discount_percent, approved
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [invId, desc, qty, unit, purchase, type, vat_rate, vat_exempt, sort++, subtext, disc],
          );
          summary.items.inserted += 1;
        }

        const pays = paymentsByInvDoc.get(inv.doc) || [];
        for (const pay of pays) {
          const amount = toNumber(pay.Amount);
          if (amount == null) continue;
          const paidAtPay = parseMdDate(pay.Date) || created;
          const payNotes = [
            normaliseString(pay['Payment Type']) && `Type: ${normaliseString(pay['Payment Type'])}`,
            normaliseString(pay.Reference),
          ]
            .filter(Boolean)
            .join(' · ');
          tx.run(
            `INSERT INTO invoice_payments (invoice_id, amount, paid_at, notes) VALUES (?, ?, ?, ?)`,
            [invId, amount, paidAtPay, payNotes || null],
          );
          summary.payments.inserted += 1;
        }
      }
    });
    console.log(`Invoices progress: ${Math.min(start + INV_CHUNK, invoicesToInsert.length)}/${invoicesToInsert.length}`);
  }

  // Bump sequences past max imported numeric parts
  let maxNum = JOB_INVOICE_SEQUENCE_BASELINE;
  for (const doc of [...maps.jobDocToId.keys(), ...jobDocs.filter(Boolean)]) {
    maxNum = Math.max(maxNum, extractNumericDocPart(doc, 'J'));
  }
  for (const doc of [...maps.invDocToId.keys(), ...invDocs.filter(Boolean)]) {
    maxNum = Math.max(maxNum, extractNumericDocPart(doc, 'INV-'));
  }
  bumpSequencesPastMax(maxNum, maxNum);
  console.log(`Sequences bumped to at least ${maxNum}`);

  // Force-flush memory → DB_PATH, then prove the file on disk actually grew / has the rows.
  const flushed = persistDb();
  console.log(`Persisted to ${dbPath} (${(flushed.bytes / (1024 * 1024)).toFixed(2)} MiB written)`);
  const onDisk = readDbFileStats(dbPath);
  summary.persist = {
    path: dbPath,
    bytes_before: sizeBefore,
    bytes_after: onDisk.bytes,
    jobs_on_disk: onDisk.jobs,
    invoices_on_disk: onDisk.invoices,
  };
  console.log(
    `Disk verify: size ${(onDisk.bytes / (1024 * 1024)).toFixed(2)} MiB, jobs=${onDisk.jobs}, invoices=${onDisk.invoices}`,
  );
  const minJobsExpected = summary.jobs.inserted;
  if (onDisk.jobs < minJobsExpected) {
    throw new Error(
      `Persist failed: memory inserted ${summary.jobs.inserted} jobs but ${dbPath} only has ${onDisk.jobs} on disk. ` +
        `Stop the API service and re-run APPLY with DB_PATH=${dbPath}`,
    );
  }
  if (onDisk.bytes <= sizeBefore && summary.jobs.inserted > 0) {
    throw new Error(
      `Persist failed: ${dbPath} did not grow (still ${onDisk.bytes} bytes). Check DB_PATH and that the API is stopped.`,
    );
  }

  const reportPath =
    process.env.REPORT_PATH ||
    path.join(path.dirname(dbPath), 'mechanicdesk-import-apply.json');
  try {
    writeFileSync(reportPath, JSON.stringify(summary, null, 2));
    console.log(`Apply report written to ${reportPath}`);
  } catch (_) {}

  console.log('\n--- Apply complete ---');
  console.log('KRA filled:', summary.kra.filled);
  console.log('Jobs inserted:', summary.jobs.inserted);
  console.log('Invoices inserted:', summary.invoices.inserted);
  console.log('Items inserted:', summary.items.inserted);
  console.log('Payments inserted:', summary.payments.inserted);
  console.log(`On disk: ${onDisk.jobs} jobs, ${onDisk.invoices} invoices @ ${dbPath}`);
  console.log('Start/Restart the API service now so it loads this file.');
  return summary;
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('MechanicDesk jobs/invoices import failed:', err);
    process.exit(1);
  });
