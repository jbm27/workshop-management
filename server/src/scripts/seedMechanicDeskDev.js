/**
 * Seed a development (or local) workshop.db from MechanicDesk Excel dumps.
 *
 * Order:
 *   1) Ensure DB file exists (init-db semantics via DB_PATH)
 *   2) import:mechanicdesk — customers / vehicles / suppliers
 *   3) import:mechanicdesk:jobs — jobs / invoices / items / payments + KRA PIN backfill
 *
 * Does NOT touch production. Point DB_PATH at the development volume (or a local file).
 *
 * Usage (from server/):
 *   DB_PATH=./db/workshop-dev.db MECHANICDESK_XLS=../MechanicDeskData.xls DRY_RUN=1 \
 *     npm run seed:mechanicdesk:dev
 *   DB_PATH=/data/workshop.db MECHANICDESK_XLS=/data/MechanicDeskData.xls APPLY=1 \
 *     npm run seed:mechanicdesk:dev
 *
 * XLS resolution (first match wins) when MECHANICDESK_XLS is unset:
 *   /data/MechanicDeskData.xls
 *   ./MechanicDeskData.xls
 *   ../MechanicDeskData.xls
 *   ./MechanicDeskCustomerVehcileData.xls (customers only — jobs step still needs full dump)
 */

import { existsSync } from 'fs';
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.join(__dirname, '..', '..');
const PROJECT_ROOT = path.join(SERVER_ROOT, '..');

const apply = String(process.env.APPLY || '') === '1';

function resolveXls() {
  if (process.env.MECHANICDESK_XLS) return path.resolve(process.env.MECHANICDESK_XLS);
  const candidates = [
    '/data/MechanicDeskData.xls',
    path.join(SERVER_ROOT, 'MechanicDeskData.xls'),
    path.join(PROJECT_ROOT, 'MechanicDeskData.xls'),
    path.join(SERVER_ROOT, 'MechanicDeskCustomerVehcileData.xls'),
    path.join(PROJECT_ROOT, 'MechanicDeskCustomerVehcileData.xls'),
  ];
  return candidates.find((p) => existsSync(p)) || null;
}

function runNode(scriptRel, envExtra) {
  const script = path.join(SERVER_ROOT, scriptRel);
  const env = { ...process.env, ...envExtra };
  console.log(`\n→ node ${scriptRel}`);
  const r = spawnSync(process.execPath, [script], {
    cwd: SERVER_ROOT,
    env,
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    process.exit(r.status || 1);
  }
}

function main() {
  const xls = resolveXls();
  if (!xls) {
    console.error(
      'MechanicDesk Excel not found. Set MECHANICDESK_XLS or place MechanicDeskData.xls under /data or the repo root.',
    );
    process.exit(1);
  }

  const dbPath = process.env.DB_PATH || path.join(SERVER_ROOT, 'db', 'workshop.db');

  console.log(apply ? '=== SEED APPLY ===' : '=== SEED DRY RUN (jobs/invoices only) ===');
  console.log(`DB_PATH: ${dbPath}`);
  console.log(`XLS:     ${xls}`);
  console.log(
    'Note: jobs/invoices need the full MechanicDeskData.xls (not the smaller customer/vehicle file).',
  );
  if (!apply) {
    console.log(
      'Dry-run still initialises the DB and imports customers/vehicles so job matching counts are meaningful; only the jobs/invoices step stays read-only.',
    );
  }

  // 1) init DB file at DB_PATH
  runNode('db/init.js', { DB_PATH: dbPath });

  // 2) customers/vehicles/suppliers (smaller file OK; full dump also works)
  const customerXls = existsSync(path.join(SERVER_ROOT, 'MechanicDeskCustomerVehcileData.xls'))
    ? path.join(SERVER_ROOT, 'MechanicDeskCustomerVehcileData.xls')
    : xls;
  runNode('src/scripts/importMechanicDesk.js', {
    DB_PATH: dbPath,
    MECHANICDESK_XLS: customerXls,
  });

  // 3) jobs/invoices — dry-run or apply
  const jobsEnv = {
    DB_PATH: dbPath,
    MECHANICDESK_XLS: xls,
  };
  if (apply) {
    jobsEnv.APPLY = '1';
  } else {
    jobsEnv.DRY_RUN = '1';
    delete jobsEnv.APPLY;
  }

  runNode('src/scripts/importMechanicDeskJobsInvoices.js', jobsEnv);

  console.log(
    apply
      ? '\nSeed APPLY finished. Restart the API (development service only) so sql.js reloads the DB.'
      : '\nSeed dry-run finished. Re-run with APPLY=1 to write jobs/invoices.',
  );
}

main();
