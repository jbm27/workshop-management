import initSqlJs from 'sql.js';
import { readFileSync, writeFileSync, existsSync, unlinkSync, statSync, renameSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { syncDocumentSequences } from './sequenceNumbers.js';
import { remapStrayJ2223271, STRAY_JOB_FROM, STRAY_JOB_TO } from './remapStrayJobNumber.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'db', 'workshop.db');

let _db = null;
/** sql.js module (used to open a new Database when reloading from disk) */
let _SQL = null;
/** mtime of dbPath after this process last loaded or saved it — used to avoid clobbering another process's write */
let _diskMtimeMs = 0;
/** Debounced persistence: mutations mark dirty; export+disk write runs on a short timer (or flush). */
let _persistDirty = false;
let _persistTimer = null;
const PERSIST_DEBOUNCE_MS = Number(process.env.DB_PERSIST_DEBOUNCE_MS || 400);

function getDb() {
  if (!_db) throw new Error('Database not initialised. Call initDb() first.');
  return _db;
}

function noteDiskMtime() {
  try {
    if (existsSync(dbPath)) _diskMtimeMs = statSync(dbPath).mtimeMs;
  } catch (_) {
    /* ignore */
  }
}

function all(sql, params = []) {
  const d = getDb();
  const stmt = d.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

function get(sql, params = []) {
  const rows = all(sql, params);
  return rows[0] ?? null;
}

function run(sql, params = []) {
  const d = getDb();
  d.run(sql, params);
  const lastId = d.exec("SELECT last_insert_rowid() as id");
  const lastInsertRowid = lastId.length && lastId[0].values[0] ? lastId[0].values[0][0] : 0;
  return { lastInsertRowid, changes: d.getRowsModified() };
}

/**
 * Persist in-memory sql.js DB to DB_PATH (atomic write).
 * If another process updated the file since we last loaded/saved (e.g. a Shell import),
 * reload that file instead of overwriting it with stale memory — unless force=true.
 */
function save(options = {}) {
  const force = Boolean(options.force);
  if (!_db) return { bytes: 0, skippedClobber: false };
  try {
    if (!force && existsSync(dbPath) && _diskMtimeMs) {
      const st = statSync(dbPath);
      if (st.mtimeMs > _diskMtimeMs + 50) {
        console.warn(
          `[workshop-db] Disk DB was updated by another process (${dbPath}). Reloading instead of overwriting with stale memory.`,
        );
        if (!_SQL) throw new Error('Cannot reload DB: sql.js module missing');
        const buf = readFileSync(dbPath);
        try {
          _db.close();
        } catch (_) {}
        _db = new _SQL.Database(buf);
        migrate(_db);
        noteDiskMtime();
        _persistDirty = false;
        return { bytes: st.size, skippedClobber: true };
      }
    }
  } catch (e) {
    console.warn('[workshop-db] save pre-check failed:', e?.message || e);
  }

  const data = _db.export();
  const buf = Buffer.from(data);
  const tmp = `${dbPath}.tmp`;
  writeFileSync(tmp, buf);
  renameSync(tmp, dbPath);
  noteDiskMtime();
  _persistDirty = false;
  return { bytes: buf.length, skippedClobber: false };
}

/** Schedule a disk flush soon — coalesces bursts of writes (login session, line edits, etc.). */
function scheduleSave() {
  _persistDirty = true;
  if (_persistTimer != null) return;
  const delay = Number.isFinite(PERSIST_DEBOUNCE_MS) && PERSIST_DEBOUNCE_MS >= 0 ? PERSIST_DEBOUNCE_MS : 400;
  _persistTimer = setTimeout(() => {
    _persistTimer = null;
    if (!_persistDirty) return;
    try {
      save();
    } catch (e) {
      console.error('[workshop-db] Debounced save failed:', e?.message || e);
    }
  }, delay);
  _persistTimer.unref?.();
}

/** Flush any pending debounced write immediately (shutdown / import APPLY). */
export function flushPersist(options = {}) {
  if (_persistTimer != null) {
    clearTimeout(_persistTimer);
    _persistTimer = null;
  }
  if (_persistDirty || options.force) {
    return save({ force: Boolean(options.force) });
  }
  return { bytes: 0, skippedClobber: false, flushed: false };
}

/** Force-flush memory → DB_PATH (used by import APPLY). */
export function persistDb() {
  if (_persistTimer != null) {
    clearTimeout(_persistTimer);
    _persistTimer = null;
  }
  return save({ force: true });
}

/** Re-open DB_PATH from disk and return basic counts (does not replace in-memory db). */
export function readDbFileStats(filePath = dbPath) {
  if (!existsSync(filePath)) return { path: filePath, exists: false, bytes: 0, jobs: 0, invoices: 0 };
  const bytes = statSync(filePath).size;
  if (!_SQL) throw new Error('initDb() must run before readDbFileStats');
  const probe = new _SQL.Database(readFileSync(filePath));
  try {
    const jobs = Number(sqlJsGet(probe, 'SELECT COUNT(*) AS c FROM jobs')?.c || 0);
    const invoices = Number(sqlJsGet(probe, 'SELECT COUNT(*) AS c FROM invoices')?.c || 0);
    return { path: filePath, exists: true, bytes, jobs, invoices };
  } finally {
    try {
      probe.close();
    } catch (_) {}
  }
}

/** One row from a raw sql.js `Database` (not the `db` proxy — Statement has no `.get()`). */
function sqlJsGet(database, sql, params = []) {
  const stmt = database.prepare(sql);
  stmt.bind(params);
  if (!stmt.step()) {
    stmt.free();
    return null;
  }
  const row = stmt.getAsObject();
  stmt.free();
  return row;
}

function sqlJsAll(database, sql, params = []) {
  const stmt = database.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

/** Must match sequences.js JOB_INVOICE_SEQUENCE_BASELINE / QUOTE_SEQUENCE_BASELINE (no import — cycle). */
const MIGRATE_JOB_INVOICE_BASELINE = 47092;
const MIGRATE_QUOTE_BASELINE = 2437;

function syncSequencesDuringMigrate(database) {
  const result = syncDocumentSequences({
    all: (sql, params = []) => sqlJsAll(database, sql, params),
    get: (sql, params = []) => sqlJsGet(database, sql, params),
    run: (sql, params = []) => {
      database.run(sql, params);
    },
    jobInvoiceBaseline: MIGRATE_JOB_INVOICE_BASELINE,
    quoteBaseline: MIGRATE_QUOTE_BASELINE,
  });
  const changed = Object.entries(result).filter(([, r]) => r.action !== 'keep');
  if (changed.length) {
    console.log(
      '[workshop-db] Document sequences synced:',
      changed.map(([name, r]) => `${name} ${r.previous} → ${r.value} (${r.action})`).join('; '),
    );
  }
  return result;
}

function migrate(db) {
  const info = db.exec("PRAGMA table_info(jobs)");
  const names = (info[0]?.values || []).map((row) => row[1]);
  const has = (n) => names.includes(n);
  if (!has('customer_id')) {
    try {
      db.run('ALTER TABLE jobs ADD COLUMN customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL');
      db.run('UPDATE jobs SET customer_id = (SELECT customer_id FROM vehicles WHERE vehicles.id = jobs.vehicle_id)');
    } catch (e) {
      if (!e.message?.includes('duplicate column')) throw e;
    }
  }
  ['odometer_in', 'odometer_out', 'fuel_in', 'fuel_out'].forEach((col) => {
    if (!has(col)) {
      try {
        const type = col.startsWith('odometer') ? 'INTEGER' : 'TEXT';
        db.run(`ALTER TABLE jobs ADD COLUMN ${col} ${type}`);
      } catch (e) {
        if (!e.message?.includes('duplicate column')) throw e;
      }
    }
  });
  if (has('odometer_at_job') && has('odometer_in')) {
    try {
      db.run('UPDATE jobs SET odometer_in = odometer_at_job WHERE odometer_in IS NULL AND odometer_at_job IS NOT NULL');
    } catch (_) {}
  }
  try {
    const jobInfo = db.exec('PRAGMA table_info(jobs)');
    const jobCols = (jobInfo[0]?.values || []).map((row) => row[1]);
    if (jobCols.length && !jobCols.includes('valuables_in_vehicle')) {
      db.run('ALTER TABLE jobs ADD COLUMN valuables_in_vehicle TEXT');
    }
    // Photos / documents attached to a job (files live on disk next to the database)
    db.run(`
      CREATE TABLE IF NOT EXISTS job_attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        original_name TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        mime_type TEXT,
        size_bytes INTEGER,
        note TEXT,
        uploaded_by_admin_user_id INTEGER REFERENCES admin_users(id),
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_job_attachments_job ON job_attachments(job_id)');
    // Team Stats: positives (praise / good work) logged for a team member, shown in the weekly report
    db.run(`
      CREATE TABLE IF NOT EXISTS team_member_positives (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admin_user_id INTEGER NOT NULL REFERENCES admin_users(id),
        description TEXT NOT NULL,
        job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
        occurred_on TEXT NOT NULL,
        logged_by_admin_user_id INTEGER REFERENCES admin_users(id),
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_team_member_positives_user ON team_member_positives(admin_user_id, occurred_on)');
    // Customer portal: tips for the mechanics on a job (M-Pesa code confirmed by the office, split between them)
    db.run(`
      CREATE TABLE IF NOT EXISTS job_tips (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        customer_id INTEGER REFERENCES customers(id),
        amount REAL NOT NULL,
        mpesa_code TEXT NOT NULL,
        message TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
        reject_reason TEXT,
        reviewed_by_admin_user_id INTEGER REFERENCES admin_users(id),
        reviewed_at TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_job_tips_job ON job_tips(job_id, status)');
    db.run(`
      CREATE TABLE IF NOT EXISTS job_tip_allocations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tip_id INTEGER NOT NULL REFERENCES job_tips(id) ON DELETE CASCADE,
        admin_user_id INTEGER NOT NULL REFERENCES admin_users(id),
        amount REAL NOT NULL
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_job_tip_allocations_user ON job_tip_allocations(admin_user_id)');
    // Outside / external mechanics who worked on a job (name only; they have no login)
    db.run(`
      CREATE TABLE IF NOT EXISTS job_external_mechanics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        added_by_admin_user_id INTEGER REFERENCES admin_users(id),
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_job_external_mechanics_job ON job_external_mechanics(job_id)');
    // Mechanics a supervisor has assigned to a job (they can only log hours on these while in progress)
    db.run(`
      CREATE TABLE IF NOT EXISTS job_mechanics (
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        admin_user_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
        assigned_by_admin_user_id INTEGER REFERENCES admin_users(id),
        assigned_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (job_id, admin_user_id)
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_job_mechanics_user ON job_mechanics(admin_user_id)');
    db.run(`
      CREATE TABLE IF NOT EXISTS repeat_job_responsibles (
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        admin_user_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
        assigned_by_admin_user_id INTEGER REFERENCES admin_users(id),
        assigned_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (job_id, admin_user_id)
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_repeat_job_responsibles_user ON repeat_job_responsibles(admin_user_id)');
    // Customer portal: M-Pesa confirmation codes customers submit; staff confirm them into real payments
    db.run(`
      CREATE TABLE IF NOT EXISTS portal_payment_claims (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        customer_id INTEGER REFERENCES customers(id),
        amount REAL NOT NULL,
        mpesa_code TEXT NOT NULL,
        payer_phone TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
        reject_reason TEXT,
        payment_id INTEGER REFERENCES invoice_payments(id) ON DELETE SET NULL,
        reviewed_by_admin_user_id INTEGER REFERENCES admin_users(id),
        reviewed_at TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_portal_payment_claims_invoice ON portal_payment_claims(invoice_id, status)');
    // Team Stats: minor / major errors made by team members (so repeated or serious mistakes are tracked)
    db.run(`
      CREATE TABLE IF NOT EXISTS team_member_errors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admin_user_id INTEGER NOT NULL REFERENCES admin_users(id),
        severity TEXT NOT NULL CHECK (severity IN ('minor', 'major')),
        description TEXT NOT NULL,
        job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
        occurred_on TEXT NOT NULL,
        logged_by_admin_user_id INTEGER REFERENCES admin_users(id),
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_team_member_errors_user ON team_member_errors(admin_user_id, occurred_on)');
    // Next service due (set by staff; the customer portal shows it with a "Book it" button)
    const vehInfo = db.exec('PRAGMA table_info(vehicles)');
    const vehCols = (vehInfo[0]?.values || []).map((row) => row[1]);
    if (vehCols.length && !vehCols.includes('next_service_km')) {
      db.run('ALTER TABLE vehicles ADD COLUMN next_service_km INTEGER');
    }
    if (vehCols.length && !vehCols.includes('next_service_date')) {
      db.run('ALTER TABLE vehicles ADD COLUMN next_service_date TEXT');
    }
    // "Vehicle tested" is one tick for the whole job (shown next to the quote total)
    if (jobCols.length && !jobCols.includes('vehicle_tested_at')) {
      db.run('ALTER TABLE jobs ADD COLUMN vehicle_tested_at TEXT');
    }
    if (jobCols.length && !jobCols.includes('vehicle_tested_by')) {
      db.run('ALTER TABLE jobs ADD COLUMN vehicle_tested_by TEXT');
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS job_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        description TEXT NOT NULL,
        sort_order INTEGER DEFAULT 0,
        completed INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_job_tasks_job ON job_tasks(job_id)');
  } catch (e) {
    if (!e.message?.includes('already exists')) throw e;
  }
  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS job_test_drives (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        admin_user_id INTEGER REFERENCES admin_users(id),
        odometer INTEGER NOT NULL,
        fuel TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_job_test_drives_job ON job_test_drives(job_id)');
  } catch (e) {
    if (!e.message?.includes('already exists')) throw e;
  }
  try {
    const tdInfo = db.exec('PRAGMA table_info(job_test_drives)');
    const tdCols = (tdInfo[0]?.values || []).map((row) => row[1]);
    if (tdCols.length && !tdCols.includes('admin_user_id')) {
      db.run('ALTER TABLE job_test_drives ADD COLUMN admin_user_id INTEGER REFERENCES admin_users(id)');
    }
    // Test drive notes (what the driver noticed), shown on the job page and in the customer portal
    if (tdCols.length && !tdCols.includes('notes')) {
      db.run('ALTER TABLE job_test_drives ADD COLUMN notes TEXT');
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS job_time_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        admin_user_id INTEGER NOT NULL REFERENCES admin_users(id),
        hours REAL NOT NULL,
        notes TEXT,
        worked_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_job_time_logs_job ON job_time_logs(job_id)');
  } catch (e) {
    if (!e.message?.includes('already exists')) throw e;
  }
  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS mechanic_idle_time_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admin_user_id INTEGER NOT NULL REFERENCES admin_users(id),
        reason TEXT NOT NULL, -- waiting_spares, no_work, annual_leave, sick_leave, compassionate_leave
        hours REAL NOT NULL,
        notes TEXT,
        worked_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_mechanic_idle_time_logs_admin ON mechanic_idle_time_logs(admin_user_id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_mechanic_idle_time_logs_worked_at ON mechanic_idle_time_logs(worked_at)');
  } catch (e) {
    if (!e.message?.includes('already exists')) throw e;
  }
  // Ensure job_tasks has a completed flag for checklist behaviour
  try {
    const jtInfo = db.exec("PRAGMA table_info(job_tasks)");
    const jtCols = (jtInfo[0]?.values || []).map((row) => row[1]);
    if (!jtCols.includes('completed')) {
      db.run('ALTER TABLE job_tasks ADD COLUMN completed INTEGER DEFAULT 0');
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  // Ensure customers have a portal_token for customer portal links
  try {
    const custInfo = db.exec("PRAGMA table_info(customers)");
    const custCols = (custInfo[0]?.values || []).map((row) => row[1]);
    if (!custCols.includes('portal_token')) {
      db.run('ALTER TABLE customers ADD COLUMN portal_token TEXT');
    }
    if (!custCols.includes('company_name')) {
      db.run('ALTER TABLE customers ADD COLUMN company_name TEXT');
    }
    if (!custCols.includes('registration_number')) {
      db.run('ALTER TABLE customers ADD COLUMN registration_number TEXT');
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  // Ensure jobs have customer_rating and customer_feedback
  try {
    const jobInfo = db.exec("PRAGMA table_info(jobs)");
    const jobCols = (jobInfo[0]?.values || []).map((row) => row[1]);
    if (!jobCols.includes('customer_rating')) {
      db.run('ALTER TABLE jobs ADD COLUMN customer_rating INTEGER');
    }
    if (!jobCols.includes('customer_feedback')) {
      db.run('ALTER TABLE jobs ADD COLUMN customer_feedback TEXT');
    }
    if (!jobCols.includes('customer_rated_at')) {
      db.run('ALTER TABLE jobs ADD COLUMN customer_rated_at TEXT');
    }
    if (!jobCols.includes('labour_hours_frozen')) {
      db.run('ALTER TABLE jobs ADD COLUMN labour_hours_frozen REAL');
    }
    if (!jobCols.includes('labour_rate_frozen')) {
      db.run('ALTER TABLE jobs ADD COLUMN labour_rate_frozen REAL');
    }
    if (!jobCols.includes('labour_cost_frozen')) {
      db.run('ALTER TABLE jobs ADD COLUMN labour_cost_frozen REAL');
    }
    if (!jobCols.includes('quote_prepared_at')) {
      db.run('ALTER TABLE jobs ADD COLUMN quote_prepared_at TEXT');
    }
    if (!jobCols.includes('vehicle_released_at')) {
      db.run('ALTER TABLE jobs ADD COLUMN vehicle_released_at TEXT');
    }
    if (!jobCols.includes('is_repeat_job')) {
      db.run('ALTER TABLE jobs ADD COLUMN is_repeat_job INTEGER NOT NULL DEFAULT 0');
    }
    if (!jobCols.includes('related_job_id')) {
      db.run('ALTER TABLE jobs ADD COLUMN related_job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL');
    }
    // Why a repeat (goodwill) job happened: workmanship / faulty_part / misdiagnosis / not_our_fault / other
    if (!jobCols.includes('repeat_reason')) {
      db.run('ALTER TABLE jobs ADD COLUMN repeat_reason TEXT');
    }
    if (!jobCols.includes('repeat_reason_notes')) {
      db.run('ALTER TABLE jobs ADD COLUMN repeat_reason_notes TEXT');
    }
    if (!jobCols.includes('order_number')) {
      db.run('ALTER TABLE jobs ADD COLUMN order_number TEXT');
    }
    // Customer follow-up after the car has gone home (dashboard list): when, who, and a short note.
    for (const col of ['followed_up_at', 'followed_up_by', 'follow_up_note']) {
      if (!jobCols.includes(col)) db.run(`ALTER TABLE jobs ADD COLUMN ${col} TEXT`);
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  const invItemsInfo = db.exec("PRAGMA table_info(invoice_items)");
  const invItemNames = (invItemsInfo[0]?.values || []).map((row) => row[1]);
  if (invItemNames.length && !invItemNames.includes('purchase_price')) {
    try {
      db.run('ALTER TABLE invoice_items ADD COLUMN purchase_price REAL DEFAULT 0');
    } catch (e) {
      if (!e.message?.includes('duplicate column')) throw e;
    }
  }
  if (invItemNames.length && !invItemNames.includes('approved')) {
    try {
      db.run('ALTER TABLE invoice_items ADD COLUMN approved INTEGER DEFAULT 0');
    } catch (e) {
      if (!e.message?.includes('duplicate column')) throw e;
    }
  }
  try {
    db.run("UPDATE jobs SET status = 'in_progress' WHERE status = 'pending'");
  } catch (_) {}
  try {
    const ii = db.exec('PRAGMA table_info(invoice_items)');
    const iiCols = (ii[0]?.values || []).map((row) => row[1]);
    if (iiCols.length && !iiCols.includes('lpo_ref')) {
      db.run('ALTER TABLE invoice_items ADD COLUMN lpo_ref TEXT');
    }
    if (iiCols.length && !iiCols.includes('ipr_ref')) {
      db.run('ALTER TABLE invoice_items ADD COLUMN ipr_ref TEXT');
    }
    if (iiCols.length && !iiCols.includes('supplier_id')) {
      db.run('ALTER TABLE invoice_items ADD COLUMN supplier_id INTEGER REFERENCES suppliers(id)');
    }
    if (iiCols.length && !iiCols.includes('vat_rate')) {
      db.run('ALTER TABLE invoice_items ADD COLUMN vat_rate REAL DEFAULT 16');
    }
    if (iiCols.length && !iiCols.includes('vat_exempt')) {
      db.run('ALTER TABLE invoice_items ADD COLUMN vat_exempt INTEGER DEFAULT 0');
    }
    if (iiCols.length && !iiCols.includes('stock_deducted_qty')) {
      db.run('ALTER TABLE invoice_items ADD COLUMN stock_deducted_qty REAL DEFAULT 0');
      db.run('UPDATE invoice_items SET stock_deducted_qty = 0 WHERE stock_deducted_qty IS NULL');
    }
    if (iiCols.length && !iiCols.includes('sort_order')) {
      db.run('ALTER TABLE invoice_items ADD COLUMN sort_order INTEGER DEFAULT 0');
      db.run('UPDATE invoice_items SET sort_order = id WHERE sort_order IS NULL OR sort_order = 0');
    }
    if (iiCols.length && !iiCols.includes('subtext')) {
      db.run('ALTER TABLE invoice_items ADD COLUMN subtext TEXT');
    }
    if (iiCols.length && !iiCols.includes('discount_percent')) {
      db.run('ALTER TABLE invoice_items ADD COLUMN discount_percent REAL DEFAULT 0');
      db.run('UPDATE invoice_items SET discount_percent = 0 WHERE discount_percent IS NULL');
    }
    // Invoice line progress (approved → LPO issued → received → fitted → vehicle tested).
    // *_at/*_by are manual ticks by staff; LPO/IPR part ticks also count (see invoiceLineProgress.js).
    for (const col of [
      'approved_at',
      'lpo_issued_at',
      'lpo_issued_by',
      'received_at',
      'received_by',
      'fitted_at',
      'fitted_by',
      'tested_at',
      'tested_by',
      // Quote line → invoice line hand-off: set on the quote line once moved, so it moves only once.
      'moved_to_invoice_at',
      // Customer declined this quote item in the portal (they can change their mind later)
      'declined_at',
      // Quote line priced from what we charged last time (an estimate, not a supplier quote): where it came from
      'price_estimate_note',
    ]) {
      if (iiCols.length && !iiCols.includes(col)) {
        db.run(`ALTER TABLE invoice_items ADD COLUMN ${col} TEXT`);
      }
    }
    // Invoice line → the approved quote line it came from (null for items typed straight onto the invoice).
    // Second-hand option on a quote line: used_price (ex VAT), new_price (the new price, kept so the customer
    // can switch back) and part_condition ('new' | 'used'), which the customer chooses in the portal.
    for (const [col, type] of [['used_price', 'REAL'], ['new_price', 'REAL'], ['part_condition', "TEXT NOT NULL DEFAULT 'new'"]]) {
      if (iiCols.length && !iiCols.includes(col)) db.run(`ALTER TABLE invoice_items ADD COLUMN ${col} ${type}`);
    }
    // Customer asked for a second-hand part from the portal (used_requested_at); staff either add a
    // second-hand price (used_price) or mark that none is available (used_unavailable_at).
    for (const col of ['used_requested_at', 'used_unavailable_at']) {
      if (iiCols.length && !iiCols.includes(col)) db.run(`ALTER TABLE invoice_items ADD COLUMN ${col} TEXT`);
    }
    // 1 = the unit price is an estimate from past prices (shown as "(est.)" with a "prices may vary" note)
    if (iiCols.length && !iiCols.includes('price_estimated')) {
      db.run('ALTER TABLE invoice_items ADD COLUMN price_estimated INTEGER NOT NULL DEFAULT 0');
    }
    if (iiCols.length && !iiCols.includes('quote_item_id')) {
      db.run('ALTER TABLE invoice_items ADD COLUMN quote_item_id INTEGER');
    }
    if (iiCols.includes('vat_rate')) {
      db.run('UPDATE invoice_items SET vat_rate = 16 WHERE vat_rate IS NULL');
      db.run('UPDATE invoice_items SET vat_exempt = 0 WHERE vat_exempt IS NULL');
      const vatExpr =
        'CASE WHEN IFNULL(vat_exempt, 0) = 1 THEN 0 ELSE quantity * unit_price * IFNULL(vat_rate, 0) / 100.0 END';
      db.run(`
        UPDATE invoices SET
          subtotal = (SELECT COALESCE(SUM(quantity * unit_price), 0) FROM invoice_items WHERE invoice_id = invoices.id),
          tax_amount = (SELECT COALESCE(SUM(${vatExpr}), 0) FROM invoice_items WHERE invoice_id = invoices.id),
          total =
            (SELECT COALESCE(SUM(quantity * unit_price), 0) FROM invoice_items WHERE invoice_id = invoices.id) +
            (SELECT COALESCE(SUM(${vatExpr}), 0) FROM invoice_items WHERE invoice_id = invoices.id)
      `);
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  try {
    const invInfo = db.exec('PRAGMA table_info(invoices)');
    const invCols = (invInfo[0]?.values || []).map((row) => row[1]);
    if (invCols.length && !invCols.includes('discount_percent')) {
      db.run('ALTER TABLE invoices ADD COLUMN discount_percent REAL DEFAULT 0');
      db.run('UPDATE invoices SET discount_percent = 0 WHERE discount_percent IS NULL');
    }
    if (invCols.length && !invCols.includes('discount_amount')) {
      db.run('ALTER TABLE invoices ADD COLUMN discount_amount REAL DEFAULT 0');
      db.run('UPDATE invoices SET discount_amount = 0 WHERE discount_amount IS NULL');
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS supplier_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
        amount REAL NOT NULL,
        paid_at TEXT NOT NULL DEFAULT (datetime('now')),
        notes TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_supplier_payments_supplier ON supplier_payments(supplier_id)');
  } catch (e) {
    if (!e.message?.includes('already exists')) throw e;
  }
  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS lpos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
        ref TEXT NOT NULL,
        notes TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_lpos_invoice ON lpos(invoice_id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_lpos_supplier ON lpos(supplier_id)');
    db.run(`
      CREATE TABLE IF NOT EXISTS lpo_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lpo_id INTEGER NOT NULL REFERENCES lpos(id) ON DELETE CASCADE,
        invoice_item_id INTEGER NOT NULL REFERENCES invoice_items(id) ON DELETE CASCADE,
        description TEXT NOT NULL,
        quantity REAL NOT NULL DEFAULT 1,
        unit_cost REAL NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_lpo_lines_lpo ON lpo_lines(lpo_id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_lpo_lines_invoice_item ON lpo_lines(invoice_item_id)');
  } catch (e) {
    if (!e.message?.includes('already exists')) throw e;
  }
  try {
    const llInfo = db.exec('PRAGMA table_info(lpo_lines)');
    const llCols = (llInfo[0]?.values || []).map((row) => row[1]);
    if (llCols.length && !llCols.includes('vat_rate')) {
      db.run('ALTER TABLE lpo_lines ADD COLUMN vat_rate REAL NOT NULL DEFAULT 0');
    }
    if (llCols.length && !llCols.includes('vat_exempt')) {
      db.run('ALTER TABLE lpo_lines ADD COLUMN vat_exempt INTEGER NOT NULL DEFAULT 0');
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  try {
    const li = db.exec('PRAGMA table_info(lpo_lines)');
    const lpoLineNames = (li[0]?.values || []).map((row) => row[1]);
    if (lpoLineNames.length > 0) {
      const pi = db.exec('PRAGMA table_info(lpos)');
      const pRows = pi[0]?.values || [];
      const invoiceIdInfo = pRows.find((r) => r[1] === 'invoice_id');
      const invoiceItemInfo = (li[0].values || []).find((r) => r[1] === 'invoice_item_id');
      const hasStockItemId = lpoLineNames.includes('stock_item_id');
      const needRebuild =
        (invoiceIdInfo && invoiceIdInfo[3] === 1) || (invoiceItemInfo && invoiceItemInfo[3] === 1);

      if (needRebuild) {
        db.run('CREATE TABLE lpo_lines__mig AS SELECT * FROM lpo_lines');
        db.run('DROP TABLE lpo_lines');
        db.run('CREATE TABLE lpos__mig AS SELECT * FROM lpos');
        db.run('DROP TABLE lpos');
        db.run(`
          CREATE TABLE lpos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            invoice_id INTEGER REFERENCES invoices(id) ON DELETE CASCADE,
            supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
            ref TEXT NOT NULL,
            notes TEXT,
            created_at TEXT DEFAULT (datetime('now')),
            updated_at TEXT DEFAULT (datetime('now'))
          )
        `);
        db.run('INSERT INTO lpos SELECT * FROM lpos__mig');
        db.run('DROP TABLE lpos__mig');
        db.run('CREATE INDEX IF NOT EXISTS idx_lpos_invoice ON lpos(invoice_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_lpos_supplier ON lpos(supplier_id)');

        const migInfo = db.exec('PRAGMA table_info(lpo_lines__mig)');
        const migColNames = (migInfo[0]?.values || []).map((r) => r[1]);
        const vatR = migColNames.includes('vat_rate') ? 'COALESCE(vat_rate, 0)' : '0';
        const vatE = migColNames.includes('vat_exempt') ? 'COALESCE(vat_exempt, 0)' : '0';
        db.run(`
          CREATE TABLE lpo_lines (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            lpo_id INTEGER NOT NULL REFERENCES lpos(id) ON DELETE CASCADE,
            invoice_item_id INTEGER REFERENCES invoice_items(id) ON DELETE CASCADE,
            stock_item_id INTEGER REFERENCES stock_items(id),
            description TEXT NOT NULL,
            quantity REAL NOT NULL DEFAULT 1,
            unit_cost REAL NOT NULL DEFAULT 0,
            vat_rate REAL NOT NULL DEFAULT 0,
            vat_exempt INTEGER NOT NULL DEFAULT 0,
            created_at TEXT DEFAULT (datetime('now'))
          )
        `);
        db.run(`INSERT INTO lpo_lines (id, lpo_id, invoice_item_id, stock_item_id, description, quantity, unit_cost, vat_rate, vat_exempt, created_at)
          SELECT id, lpo_id, invoice_item_id, NULL, description, quantity, unit_cost, ${vatR}, ${vatE}, created_at FROM lpo_lines__mig`);
        db.run('DROP TABLE lpo_lines__mig');
        db.run('CREATE INDEX IF NOT EXISTS idx_lpo_lines_lpo ON lpo_lines(lpo_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_lpo_lines_invoice_item ON lpo_lines(invoice_item_id)');
      } else if (!hasStockItemId) {
        db.run('ALTER TABLE lpo_lines ADD COLUMN stock_item_id INTEGER REFERENCES stock_items(id)');
      }
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column') && !e.message?.includes('already exists')) throw e;
  }
  try {
    const supInfo = db.exec('PRAGMA table_info(suppliers)');
    const supCols = (supInfo[0]?.values || []).map((row) => row[1]);
    if (supCols.length && !supCols.includes('pin')) {
      db.run('ALTER TABLE suppliers ADD COLUMN pin TEXT');
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  try {
    db.run("INSERT OR IGNORE INTO sequences (name, value) VALUES ('lpo', 1000)");
    db.run("INSERT OR IGNORE INTO sequences (name, value) VALUES ('ipr', 1000)");
  } catch (_) {}
  try {
    db.run("INSERT OR IGNORE INTO sequences (name, value) VALUES ('quote_number', 2437)");
  } catch (_) {}
  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS invoice_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        amount REAL NOT NULL,
        paid_at TEXT NOT NULL DEFAULT (datetime('now')),
        notes TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_invoice_payments_invoice ON invoice_payments(invoice_id)');
  } catch (e) {
    if (!e.message?.includes('already exists')) throw e;
  }
  try {
    db.run(`
      INSERT INTO invoice_payments (invoice_id, amount, paid_at, notes)
      SELECT i.id, i.total, COALESCE(i.paid_at, datetime('now')), 'Recorded as paid (existing invoice)'
      FROM invoices i
      WHERE i.type = 'invoice' AND i.status = 'paid' AND IFNULL(i.total, 0) > 0
        AND NOT EXISTS (SELECT 1 FROM invoice_payments p WHERE p.invoice_id = i.id)
    `);
  } catch (_) {}
  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS iprs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        ref TEXT NOT NULL,
        notes TEXT,
        finalized INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_iprs_invoice ON iprs(invoice_id)');
    db.run(`
      CREATE TABLE IF NOT EXISTS ipr_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ipr_id INTEGER NOT NULL REFERENCES iprs(id) ON DELETE CASCADE,
        invoice_item_id INTEGER NOT NULL REFERENCES invoice_items(id) ON DELETE CASCADE,
        stock_item_id INTEGER NOT NULL REFERENCES stock_items(id),
        description TEXT NOT NULL,
        quantity REAL NOT NULL DEFAULT 1,
        unit_cost REAL NOT NULL DEFAULT 0,
        vat_rate REAL NOT NULL DEFAULT 0,
        vat_exempt INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_ipr_lines_ipr ON ipr_lines(ipr_id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_ipr_lines_invoice_item ON ipr_lines(invoice_item_id)');
  } catch (e) {
    if (!e.message?.includes('already exists')) throw e;
  }
  const mig = db.prepare(`
    SELECT ii.id AS item_id, ii.invoice_id, ii.ipr_ref, ii.stock_item_id, ii.quantity, ii.description
    FROM invoice_items ii
    WHERE ii.ipr_ref IS NOT NULL AND TRIM(ii.ipr_ref) != ''
  `);
  const legacyRows = [];
  while (mig.step()) legacyRows.push(mig.getAsObject());
  mig.free();
  for (const row of legacyRows) {
    const sid = row.stock_item_id;
    if (sid == null || sid === '') {
      db.run('UPDATE invoice_items SET ipr_ref = NULL WHERE id = ?', [row.item_id]);
      continue;
    }
    const st = db.prepare('SELECT code, name, cost_price FROM stock_items WHERE id = ?');
    st.bind([sid]);
    let stock = null;
    if (st.step()) stock = st.getAsObject();
    st.free();
    const desc = stock
      ? `${String(stock.code || '').trim() ? String(stock.code).trim() + ' — ' : ''}${String(stock.name || '').trim() || 'Stock'}`.trim()
      : String(row.description || 'Stock issue').slice(0, 200);
    const uc = stock != null && Number(stock.cost_price) >= 0 ? Number(stock.cost_price) : 0;
    const qty = Number(row.quantity) > 0 ? Number(row.quantity) : 1;
    db.run('INSERT INTO iprs (invoice_id, ref, notes, finalized) VALUES (?, ?, NULL, 1)', [row.invoice_id, row.ipr_ref]);
    const lid = db.exec('SELECT last_insert_rowid() AS id');
    const iprId = lid[0]?.values[0]?.[0];
    db.run(
      'INSERT INTO ipr_lines (ipr_id, invoice_item_id, stock_item_id, description, quantity, unit_cost, vat_rate, vat_exempt) VALUES (?, ?, ?, ?, ?, ?, 0, 0)',
      [iprId, row.item_id, sid, desc || 'Stock', qty, uc],
    );
    db.run('UPDATE invoice_items SET ipr_ref = NULL WHERE id = ?', [row.item_id]);
  }
  try {
    const pi = db.exec('PRAGMA table_info(lpos)');
    const pcols = (pi[0]?.values || []).map((row) => row[1]);
    if (pcols.length && !pcols.includes('finalized')) {
      db.run('ALTER TABLE lpos ADD COLUMN finalized INTEGER NOT NULL DEFAULT 0');
    }
    if (pcols.length && !pcols.includes('approved')) {
      db.run('ALTER TABLE lpos ADD COLUMN approved INTEGER NOT NULL DEFAULT 0');
    }
    if (pcols.length && !pcols.includes('approved_at')) {
      db.run('ALTER TABLE lpos ADD COLUMN approved_at TEXT');
    }
    if (pcols.length && !pcols.includes('approved_by_admin_user_id')) {
      db.run('ALTER TABLE lpos ADD COLUMN approved_by_admin_user_id INTEGER REFERENCES admin_users(id)');
    }
    if (pcols.length && !pcols.includes('public_verify_token')) {
      db.run('ALTER TABLE lpos ADD COLUMN public_verify_token TEXT');
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  try {
    const piTok = db.exec('PRAGMA table_info(lpos)');
    const colsTok = (piTok[0]?.values || []).map((row) => row[1]);
    if (colsTok.includes('public_verify_token')) {
      const needTok = all(
        `SELECT id FROM lpos WHERE public_verify_token IS NULL OR TRIM(IFNULL(public_verify_token,'')) = ''`,
      );
      for (const row of needTok) {
        let tok;
        let ok = false;
        for (let i = 0; i < 25; i++) {
          tok = crypto.randomBytes(24).toString('hex');
          const clash = get('SELECT 1 AS x FROM lpos WHERE public_verify_token = ?', [tok]);
          if (!clash) {
            ok = true;
            break;
          }
        }
        if (!ok) throw new Error('Failed to allocate unique LPO public_verify_token');
        run('UPDATE lpos SET public_verify_token = ? WHERE id = ?', [tok, row.id]);
      }
      db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_lpos_public_verify_token ON lpos(public_verify_token)');
    }
  } catch (e) {
    console.error('[workshop-db] lpos public_verify_token migration:', e?.message || e);
    throw e;
  }
  try {
    const ll = db.exec('PRAGMA table_info(lpo_lines)');
    const cols = (ll[0]?.values || []).map((row) => row[1]);
    if (cols.length && !cols.includes('assigned_admin_user_id')) {
      db.run('ALTER TABLE lpo_lines ADD COLUMN assigned_admin_user_id INTEGER REFERENCES admin_users(id)');
    }
    if (cols.length && !cols.includes('received_confirmed')) {
      db.run('ALTER TABLE lpo_lines ADD COLUMN received_confirmed INTEGER NOT NULL DEFAULT 0');
    }
    if (cols.length && !cols.includes('received_confirmed_at')) {
      db.run('ALTER TABLE lpo_lines ADD COLUMN received_confirmed_at TEXT');
    }
    if (cols.length && !cols.includes('received_confirmed_by_admin_user_id')) {
      db.run('ALTER TABLE lpo_lines ADD COLUMN received_confirmed_by_admin_user_id INTEGER REFERENCES admin_users(id)');
    }
    if (cols.length && !cols.includes('fitted_confirmed')) {
      db.run('ALTER TABLE lpo_lines ADD COLUMN fitted_confirmed INTEGER NOT NULL DEFAULT 0');
    }
    if (cols.length && !cols.includes('fitted_confirmed_at')) {
      db.run('ALTER TABLE lpo_lines ADD COLUMN fitted_confirmed_at TEXT');
    }
    if (cols.length && !cols.includes('fitted_confirmed_by_admin_user_id')) {
      db.run('ALTER TABLE lpo_lines ADD COLUMN fitted_confirmed_by_admin_user_id INTEGER REFERENCES admin_users(id)');
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  try {
    const ip = db.exec('PRAGMA table_info(iprs)');
    const cols = (ip[0]?.values || []).map((row) => row[1]);
    if (cols.length && !cols.includes('approved')) {
      db.run('ALTER TABLE iprs ADD COLUMN approved INTEGER NOT NULL DEFAULT 0');
    }
    if (cols.length && !cols.includes('approved_at')) {
      db.run('ALTER TABLE iprs ADD COLUMN approved_at TEXT');
    }
    if (cols.length && !cols.includes('approved_by_admin_user_id')) {
      db.run('ALTER TABLE iprs ADD COLUMN approved_by_admin_user_id INTEGER REFERENCES admin_users(id)');
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }
  try {
    const il = db.exec('PRAGMA table_info(ipr_lines)');
    const cols = (il[0]?.values || []).map((row) => row[1]);
    if (cols.length && !cols.includes('assigned_admin_user_id')) {
      db.run('ALTER TABLE ipr_lines ADD COLUMN assigned_admin_user_id INTEGER REFERENCES admin_users(id)');
    }
    if (cols.length && !cols.includes('received_confirmed')) {
      db.run('ALTER TABLE ipr_lines ADD COLUMN received_confirmed INTEGER NOT NULL DEFAULT 0');
    }
    if (cols.length && !cols.includes('received_confirmed_at')) {
      db.run('ALTER TABLE ipr_lines ADD COLUMN received_confirmed_at TEXT');
    }
    if (cols.length && !cols.includes('received_confirmed_by_admin_user_id')) {
      db.run('ALTER TABLE ipr_lines ADD COLUMN received_confirmed_by_admin_user_id INTEGER REFERENCES admin_users(id)');
    }
  } catch (e) {
    if (!e.message?.includes('duplicate column')) throw e;
  }

  // One-time: legacy stock intake LPOs had already increased stock; mark lines received so new deferred-receipt rules apply.
  try {
    db.run(`CREATE TABLE IF NOT EXISTS _migration_stock_intake_receipt_v1 (id INTEGER PRIMARY KEY)`);
    const mig = sqlJsGet(db, 'SELECT COUNT(*) AS c FROM _migration_stock_intake_receipt_v1');
    if (!Number(mig?.c)) {
      db.run(`UPDATE lpo_lines SET received_confirmed = 1, received_confirmed_at = COALESCE(received_confirmed_at, datetime('now'))
              WHERE lpo_id IN (SELECT id FROM lpos WHERE invoice_id IS NULL)`);
      db.run(`INSERT INTO _migration_stock_intake_receipt_v1 (id) VALUES (1)`);
    }
  } catch (e) {
    console.error('[workshop-db] stock intake receipt migration:', e?.message || e);
  }

  // Admin auth + permissions tables (team members)
  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS admin_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        is_mechanic INTEGER NOT NULL DEFAULT 0,

        can_create_lpos INTEGER NOT NULL DEFAULT 0,
        can_create_iprs INTEGER NOT NULL DEFAULT 0,
        can_finalize_lpos INTEGER NOT NULL DEFAULT 0,
        can_finalize_iprs INTEGER NOT NULL DEFAULT 0,
        can_approve_lpo_ipr INTEGER NOT NULL DEFAULT 0,
        can_assign_lpo_ipr_receivers INTEGER NOT NULL DEFAULT 0,
        can_record_invoice_payments INTEGER NOT NULL DEFAULT 0,
        can_record_supplier_payments INTEGER NOT NULL DEFAULT 0,

        can_manage_team_members INTEGER NOT NULL DEFAULT 0,
        can_view_statistics_reports INTEGER NOT NULL DEFAULT 1,
        can_view_lpo_ipr INTEGER NOT NULL DEFAULT 1,
        can_view_stores INTEGER NOT NULL DEFAULT 1,
        can_log_test_drives INTEGER NOT NULL DEFAULT 1,
        can_reopen_completed_jobs INTEGER NOT NULL DEFAULT 0,

        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
    `);
  } catch (_) {}

  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS admin_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admin_user_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        created_at TEXT DEFAULT (datetime('now')),
        expires_at TEXT
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions(admin_user_id)');
  } catch (_) {}

  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_real REAL,
        updated_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run(`INSERT OR IGNORE INTO app_settings (key, value_real) VALUES ('average_labour_cost_per_hour', 0)`);
  } catch (e) {
    if (!e.message?.includes('already exists')) throw e;
  }
  try {
    db.run(`
      UPDATE jobs
      SET labour_hours_frozen = (SELECT COALESCE(SUM(hours), 0) FROM job_time_logs tl WHERE tl.job_id = jobs.id),
          labour_rate_frozen = COALESCE(
            (SELECT value_real FROM app_settings WHERE key = 'average_labour_cost_per_hour' LIMIT 1),
            0
          ),
          labour_cost_frozen = ROUND(
            (SELECT COALESCE(SUM(hours), 0) FROM job_time_logs tl WHERE tl.job_id = jobs.id) *
            COALESCE(
              (SELECT value_real FROM app_settings WHERE key = 'average_labour_cost_per_hour' LIMIT 1),
              0
            ) * 100
          ) / 100.0
      WHERE status = 'completed' AND labour_cost_frozen IS NULL
    `);
  } catch (e) {
    console.error('[workshop-db] jobs labour freeze backfill:', e?.message || e);
  }

  // Quotes no longer carry purchase estimates; clear any legacy values.
  try {
    db.run(
      `UPDATE invoice_items SET purchase_price = 0 WHERE invoice_id IN (SELECT id FROM invoices WHERE type = 'quote')`,
    );
  } catch (e) {
    console.error('[workshop-db] quote purchase_price zero migration:', e?.message || e);
  }

  // Labour lines: fixed title and quantity 1 (sale is manual; cost syncs from hours × rate on next update).
  try {
    db.run(`UPDATE invoice_items SET quantity = 1, description = 'Labour' WHERE type = 'labour'`);
  } catch (e) {
    console.error('[workshop-db] labour line qty/description migration:', e?.message || e);
  }

  // Backfill missing columns (in case an older DB exists without the latest schema additions)
  try {
    const info = db.exec('PRAGMA table_info(admin_users)');
    const cols = (info[0]?.values || []).map((row) => row[1]);
    const ensureCol = (name, sql) => {
      if (!cols.includes(name)) {
        try {
          db.run(sql);
        } catch (e) {
          if (!e.message?.includes('duplicate column')) throw e;
        }
      }
    };
    ensureCol('can_create_lpos', 'ALTER TABLE admin_users ADD COLUMN can_create_lpos INTEGER NOT NULL DEFAULT 0');
    ensureCol('can_create_iprs', 'ALTER TABLE admin_users ADD COLUMN can_create_iprs INTEGER NOT NULL DEFAULT 0');
    ensureCol('can_finalize_lpos', 'ALTER TABLE admin_users ADD COLUMN can_finalize_lpos INTEGER NOT NULL DEFAULT 0');
    ensureCol('can_finalize_iprs', 'ALTER TABLE admin_users ADD COLUMN can_finalize_iprs INTEGER NOT NULL DEFAULT 0');
    ensureCol('can_approve_lpo_ipr', 'ALTER TABLE admin_users ADD COLUMN can_approve_lpo_ipr INTEGER NOT NULL DEFAULT 0');
    ensureCol(
      'can_assign_lpo_ipr_receivers',
      'ALTER TABLE admin_users ADD COLUMN can_assign_lpo_ipr_receivers INTEGER NOT NULL DEFAULT 0',
    );
    ensureCol(
      'can_record_invoice_payments',
      'ALTER TABLE admin_users ADD COLUMN can_record_invoice_payments INTEGER NOT NULL DEFAULT 0',
    );
    ensureCol(
      'can_record_supplier_payments',
      'ALTER TABLE admin_users ADD COLUMN can_record_supplier_payments INTEGER NOT NULL DEFAULT 0',
    );
    ensureCol('can_manage_team_members', 'ALTER TABLE admin_users ADD COLUMN can_manage_team_members INTEGER NOT NULL DEFAULT 0');
    ensureCol(
      'can_view_statistics_reports',
      'ALTER TABLE admin_users ADD COLUMN can_view_statistics_reports INTEGER NOT NULL DEFAULT 1',
    );
    ensureCol('can_view_lpo_ipr', 'ALTER TABLE admin_users ADD COLUMN can_view_lpo_ipr INTEGER NOT NULL DEFAULT 1');
    ensureCol('can_view_stores', 'ALTER TABLE admin_users ADD COLUMN can_view_stores INTEGER NOT NULL DEFAULT 1');
    ensureCol('is_mechanic', 'ALTER TABLE admin_users ADD COLUMN is_mechanic INTEGER NOT NULL DEFAULT 0');
    // Askari (gate) account: sees only the Gate log page, to write down mileage and fuel when a car comes back from a test drive.
    ensureCol('is_askari', 'ALTER TABLE admin_users ADD COLUMN is_askari INTEGER NOT NULL DEFAULT 0');
    ensureCol(
      'can_log_test_drives',
      'ALTER TABLE admin_users ADD COLUMN can_log_test_drives INTEGER NOT NULL DEFAULT 1',
    );
    ensureCol(
      'can_reopen_completed_jobs',
      'ALTER TABLE admin_users ADD COLUMN can_reopen_completed_jobs INTEGER NOT NULL DEFAULT 0',
    );
    ensureCol('biometric_pin', 'ALTER TABLE admin_users ADD COLUMN biometric_pin TEXT');
    db.run('UPDATE admin_users SET can_approve_lpo_ipr = 1 WHERE can_manage_team_members = 1');
    db.run('UPDATE admin_users SET can_reopen_completed_jobs = 1 WHERE can_manage_team_members = 1');
  } catch (_) {}

  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS attendance_events (
        id TEXT PRIMARY KEY,
        admin_user_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        device_id TEXT,
        source_event_id TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_attendance_admin ON attendance_events(admin_user_id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_attendance_occurred ON attendance_events(occurred_at DESC)');
    db.run(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_biometric_pin ON admin_users(biometric_pin) WHERE biometric_pin IS NOT NULL AND biometric_pin != \'\'',
    );
  } catch (e) {
    if (!e.message?.includes('already exists')) {
      console.error('[workshop-db] attendance_events migration:', e?.message || e);
    }
  }

  // Seed a bootstrap admin user for first run / existing DB upgrades.
  try {
    const countRow = sqlJsGet(db, 'SELECT COUNT(*) as c FROM admin_users');
    const count = Number(countRow?.c || 0);
    if (!count) {
      const username = process.env.ADMIN_BOOTSTRAP_USERNAME || 'admin';
      const password = process.env.ADMIN_BOOTSTRAP_PASSWORD || 'admin';
      const displayName = process.env.ADMIN_BOOTSTRAP_DISPLAY_NAME || 'Admin';
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
      db.run(
        `
        INSERT INTO admin_users
          (username, display_name, password_salt, password_hash, active,
           can_create_lpos, can_create_iprs, can_finalize_lpos, can_finalize_iprs,
           can_approve_lpo_ipr, can_assign_lpo_ipr_receivers,
           can_record_invoice_payments, can_record_supplier_payments,
           can_manage_team_members, can_view_statistics_reports, can_view_lpo_ipr, can_view_stores,
           can_log_test_drives, can_reopen_completed_jobs)
        VALUES (?, ?, ?, ?, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1)
      `,
        [username, displayName, salt, hash],
      );
    }
  } catch (e) {
    console.error('[workshop-db] Bootstrap admin seed (migrate) failed:', e?.message || e);
  }

  // One-time floor: continue job/invoice numbering from MechanicDesk (next = 47093).
  // Never lower a higher value already on disk (import bump / live workshop series).
  try {
    const migrated = sqlJsGet(db, "SELECT key FROM app_settings WHERE key = 'sequences_baseline_47093'");
    if (!migrated) {
      const baseline = MIGRATE_JOB_INVOICE_BASELINE;
      for (const name of ['job_number', 'invoice_number']) {
        db.run('INSERT OR IGNORE INTO sequences (name, value) VALUES (?, ?)', [name, baseline]);
        const row = sqlJsGet(db, 'SELECT value FROM sequences WHERE name = ?', [name]);
        const current = Number(row?.value) || 0;
        if (current < baseline) {
          db.run('UPDATE sequences SET value = ? WHERE name = ?', [baseline, name]);
        }
      }
      db.run("INSERT INTO app_settings (key, value_real) VALUES ('sequences_baseline_47093', 1)");
      console.log(`[workshop-db] Sequences floor — next job at least J${baseline + 1}`);
    }
  } catch (e) {
    console.error('[workshop-db] sequences_baseline_47093 migration:', e?.message || e);
  }

  // Quote numbers: next QUO-2438 (stored value 2437), independent of job/invoice sequences.
  try {
    const quoteMigrated = sqlJsGet(db, "SELECT key FROM app_settings WHERE key = 'quote_sequence_baseline_2438'");
    if (!quoteMigrated) {
      const quoteBaseline = MIGRATE_QUOTE_BASELINE;
      db.run('INSERT OR IGNORE INTO sequences (name, value) VALUES (?, ?)', ['quote_number', quoteBaseline]);
      const row = sqlJsGet(db, "SELECT value FROM sequences WHERE name = 'quote_number'");
      const current = Number(row?.value) || 0;
      if (current < quoteBaseline) {
        db.run('UPDATE sequences SET value = ? WHERE name = ?', [quoteBaseline, 'quote_number']);
      }
      db.run("INSERT INTO app_settings (key, value_real) VALUES ('quote_sequence_baseline_2438', 1)");
      console.log(`[workshop-db] Quote sequence floor — next quote at least QUO-${quoteBaseline + 1}`);
    }
  } catch (e) {
    console.error('[workshop-db] quote_sequence_baseline_2438 migration:', e?.message || e);
  }

  // List / join indexes for post-import scale (jobs ~9k, invoices ~10k, invoice_items ~50k+)
  try {
    db.run('CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items(invoice_id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_jobs_customer ON jobs(customer_id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC)');
    db.run('CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs(status, created_at DESC)');
    db.run('CREATE INDEX IF NOT EXISTS idx_jobs_related ON jobs(related_job_id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_invoices_type_created ON invoices(type, created_at DESC)');
    db.run('CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status)');
    db.run('CREATE INDEX IF NOT EXISTS idx_invoices_created ON invoices(created_at DESC)');
    db.run('CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name)');
    db.run('CREATE INDEX IF NOT EXISTS idx_vehicles_registration ON vehicles(registration)');
  } catch (e) {
    console.error('[workshop-db] list-perf indexes:', e?.message || e);
  }

  // One stray job (J2223271) — remap before sequence sync so dense MAX includes J47611.
  try {
    const remap = remapStrayJ2223271({
      get: (sql, params = []) => sqlJsGet(db, sql, params),
      run: (sql, params = []) => {
        db.run(sql, params);
      },
    });
    if (remap.action === 'remapped') {
      console.log(
        `[workshop-db] Remapped ${STRAY_JOB_FROM} → ${STRAY_JOB_TO} (job id ${remap.jobId}, invoice ${remap.invoice})`,
      );
    } else if (remap.action === 'blocked') {
      console.warn(`[workshop-db] Remap ${STRAY_JOB_FROM} skipped: ${remap.reason}`);
    }
  } catch (e) {
    console.error('[workshop-db] remap J2223271:', e?.message || e);
  }

  // Every startup: sequences = max(current, MAX dense J/INV/QUO). Clamps isolated 2.2M outliers.
  try {
    syncSequencesDuringMigrate(db);
  } catch (e) {
    console.error('[workshop-db] document sequence sync:', e?.message || e);
  }
}

/** Run work in one SQLite transaction without saving until commit (avoids partial writes mid-tx). */
export function transactionSync(fn) {
  const d = getDb();
  d.run('BEGIN IMMEDIATE');
  try {
    const tx = {
      run(sql, params = []) {
        d.run(sql, params);
        return { changes: d.getRowsModified() };
      },
      get(sql, params = []) {
        const stmt = d.prepare(sql);
        stmt.bind(params);
        if (!stmt.step()) {
          stmt.free();
          return null;
        }
        const row = stmt.getAsObject();
        stmt.free();
        return row;
      },
      all(sql, params = []) {
        const stmt = d.prepare(sql);
        stmt.bind(params);
        const rows = [];
        while (stmt.step()) rows.push(stmt.getAsObject());
        stmt.free();
        return rows;
      },
      lastInsertRowid() {
        const r = d.exec('SELECT last_insert_rowid() as id');
        return r[0]?.values[0]?.[0] ?? 0;
      },
    };
    fn(tx);
    d.run('COMMIT');
  } catch (e) {
    try {
      d.run('ROLLBACK');
    } catch (_) {}
    throw e;
  } finally {
    scheduleSave();
  }
}

export async function initDb() {
  const SQL = await initSqlJs();
  _SQL = SQL;

  if (existsSync(dbPath)) {
    try {
      const st = statSync(dbPath);
      if (st.size === 0) {
        console.warn(
          `[workshop-db] Database file is empty (0 bytes), likely truncated. Removing it and creating a new database.\n` +
            `  Path: ${dbPath}\n` +
            '  If you had customers, jobs, or vehicles before, restore workshop.db from a backup copy.',
        );
        unlinkSync(dbPath);
      }
    } catch (e) {
      console.warn('[workshop-db] Could not check database file:', e.message);
    }
  }

  if (existsSync(dbPath)) {
    const buf = readFileSync(dbPath);
    const probe = new SQL.Database(buf);
    let hasCustomersTable = false;
    try {
      const chk = probe.exec(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='customers' LIMIT 1",
      );
      hasCustomersTable = Boolean(chk?.length && chk[0]?.values?.length);
    } catch (_) {
      hasCustomersTable = false;
    }
    if (!hasCustomersTable) {
      console.warn(
        `[workshop-db] Database file has no usable schema (e.g. empty or corrupt). Replacing with a new database.\n` +
          `  Path: ${dbPath}\n` +
          '  Rename or back up the old file if you need to recover data.',
      );
      try {
        probe.close();
      } catch (_) {}
      unlinkSync(dbPath);
    } else {
      _db = probe;
      noteDiskMtime();
      migrate(_db);
      save();
      return _db;
    }
  }

  _db = new SQL.Database();
  const { readFileSync: read } = await import('fs');
  const schemaPath = path.join(__dirname, '..', 'db', 'schema.sql');
  const schema = read(schemaPath, 'utf8');
  _db.run(schema);
  _db.run(`
    CREATE TABLE IF NOT EXISTS sequences (name TEXT PRIMARY KEY, value INTEGER DEFAULT 0);
    INSERT OR IGNORE INTO sequences (name, value) VALUES ('job_number', 47092);
    INSERT OR IGNORE INTO sequences (name, value) VALUES ('invoice_number', 47092);
    INSERT OR IGNORE INTO sequences (name, value) VALUES ('quote_number', 2437);
    INSERT OR IGNORE INTO sequences (name, value) VALUES ('lpo', 1000);
    INSERT OR IGNORE INTO sequences (name, value) VALUES ('ipr', 1000);
  `);
  _db.run(`INSERT OR IGNORE INTO job_types (id, name, description, default_labour_hours, default_labour_rate) VALUES (1, 'General Service', 'Standard service', 1.5, 2500)`);

  // Seed bootstrap admin user for a brand new database
  try {
    const countRow = sqlJsGet(_db, 'SELECT COUNT(*) as c FROM admin_users');
    const count = Number(countRow?.c || 0);
    if (!count) {
      const username = process.env.ADMIN_BOOTSTRAP_USERNAME || 'admin';
      const password = process.env.ADMIN_BOOTSTRAP_PASSWORD || 'admin';
      const displayName = process.env.ADMIN_BOOTSTRAP_DISPLAY_NAME || 'Admin';
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
      _db.run(
        `
        INSERT INTO admin_users
          (username, display_name, password_salt, password_hash, active,
           can_create_lpos, can_create_iprs, can_finalize_lpos, can_finalize_iprs,
           can_approve_lpo_ipr, can_assign_lpo_ipr_receivers,
           can_record_invoice_payments, can_record_supplier_payments,
           can_manage_team_members, can_view_statistics_reports, can_view_lpo_ipr, can_view_stores,
           can_log_test_drives, can_reopen_completed_jobs)
        VALUES (?, ?, ?, ?, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1)
      `,
        [username, displayName, salt, hash],
      );
    }
  } catch (e) {
    console.error('[workshop-db] Bootstrap admin seed (new db) failed:', e?.message || e);
  }
  try {
    syncSequencesDuringMigrate(_db);
  } catch (e) {
    console.error('[workshop-db] document sequence sync (new db):', e?.message || e);
  }
  save();
  return _db;
}

/**
 * Replace in-memory DB with the current contents of workshop.db on disk.
 * Use after running import scripts while the API stays running (sql.js does not auto-refresh the file).
 */
export async function reloadDbFromDisk() {
  if (!_SQL) throw new Error('initDb() must run before reloadDbFromDisk()');
  if (!existsSync(dbPath)) throw new Error(`Database file not found: ${dbPath}`);
  const buf = readFileSync(dbPath);
  if (_db) {
    try {
      _db.close();
    } catch (_) {}
  }
  _db = new _SQL.Database(buf);
  noteDiskMtime();
  migrate(_db);
  save();
}

export { dbPath };

// Proxy that wraps the db to schedule a disk flush after mutations (debounced).
export const db = {
  prepare(sql) {
    return {
      get(...params) { return get(sql, params); },
      all(...params) { return all(sql, params); },
      run(...params) {
        const out = run(sql, params);
        scheduleSave();
        return out;
      },
    };
  },
};
