/**
 * Copy a workshop.db file onto another path (typically production snapshot → development volume).
 *
 * Safety rails (this script never talks to a remote host — you point it at local/volume paths):
 *   - Dry-run unless APPLY=1
 *   - Requires DEST_IS_DEV=1 (forces an explicit "I am writing the development DB" flag)
 *   - Refuses if source and dest resolve to the same file
 *   - Refuses if DEST_DB looks like the live production path unless ALLOW_PROD_DEST=1
 *     (default blocked paths: /data/workshop.db when APP_ENV=production)
 *
 * Usage:
 *   SOURCE_DB=./workshop-prod-snapshot.db DEST_DB=/data/workshop.db DEST_IS_DEV=1 DRY_RUN=1 \
 *     npm run db:clone
 *   SOURCE_DB=./workshop-prod-snapshot.db DEST_DB=/data/workshop.db DEST_IS_DEV=1 APPLY=1 \
 *     npm run db:clone
 *
 * After APPLY on Railway development: Restart the development API service so sql.js reloads the file.
 */

import { copyFileSync, existsSync, mkdirSync, statSync, renameSync, unlinkSync } from 'fs';
import path from 'path';
import initSqlJs from 'sql.js';
import { readFileSync } from 'fs';

const apply = String(process.env.APPLY || '') === '1';
const destIsDev = String(process.env.DEST_IS_DEV || '') === '1';
const allowProdDest = String(process.env.ALLOW_PROD_DEST || '') === '1';
const source = process.env.SOURCE_DB ? path.resolve(process.env.SOURCE_DB) : '';
const dest = process.env.DEST_DB ? path.resolve(process.env.DEST_DB) : '';

function die(msg) {
  console.error(msg);
  process.exit(1);
}

function looksLikeLiveProductionDest(destPath) {
  if (allowProdDest) return false;
  const appEnv = String(process.env.APP_ENV || '').toLowerCase();
  const nodeEnv = String(process.env.NODE_ENV || '').toLowerCase();
  // Block the usual production volume path when this process itself is labelled production.
  if ((appEnv === 'production' || (nodeEnv === 'production' && !appEnv)) && destPath === '/data/workshop.db') {
    return true;
  }
  return false;
}

async function countRows(filePath) {
  const SQL = await initSqlJs();
  const buf = readFileSync(filePath);
  const db = new SQL.Database(buf);
  const q = (sql) => {
    try {
      const r = db.exec(sql);
      return r.length && r[0].values[0] ? r[0].values[0][0] : 0;
    } catch {
      return null;
    }
  };
  const counts = {
    customers: q('SELECT COUNT(*) FROM customers'),
    vehicles: q('SELECT COUNT(*) FROM vehicles'),
    jobs: q('SELECT COUNT(*) FROM jobs'),
    invoices: q('SELECT COUNT(*) FROM invoices'),
  };
  db.close();
  return counts;
}

async function main() {
  if (!source || !dest) {
    die(
      'Set SOURCE_DB and DEST_DB to absolute or relative SQLite paths.\n' +
        'Example: SOURCE_DB=./workshop-prod-snapshot.db DEST_DB=/data/workshop.db DEST_IS_DEV=1 APPLY=1 npm run db:clone',
    );
  }
  if (!destIsDev) {
    die('Refusing to write: set DEST_IS_DEV=1 to confirm the destination is the development database.');
  }
  if (!existsSync(source)) {
    die(`SOURCE_DB not found: ${source}`);
  }
  if (source === dest) {
    die(`SOURCE_DB and DEST_DB are the same file:\n  ${source}`);
  }
  if (looksLikeLiveProductionDest(dest)) {
    die(
      `Refusing to write to ${dest} while this process looks like production.\n` +
        'Run this on the development service (APP_ENV=development), or set ALLOW_PROD_DEST=1 only if you are sure.',
    );
  }

  const srcStat = statSync(source);
  console.log(apply ? '=== APPLY (will overwrite DEST) ===' : '=== DRY RUN (no writes) ===');
  console.log(`SOURCE: ${source} (${(srcStat.size / (1024 * 1024)).toFixed(2)} MiB)`);
  console.log(`DEST:   ${dest}${existsSync(dest) ? ` (exists, ${(statSync(dest).size / (1024 * 1024)).toFixed(2)} MiB)` : ' (new)'}`);

  const srcCounts = await countRows(source);
  console.log('Source row counts:', srcCounts);

  if (!apply) {
    console.log('\nDry-run OK. Re-run with APPLY=1 DEST_IS_DEV=1 to copy.');
    return;
  }

  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.clone-tmp-${process.pid}`;
  try {
    copyFileSync(source, tmp);
    renameSync(tmp, dest);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch (_) {
      /* ignore */
    }
    throw err;
  }

  const destCounts = await countRows(dest);
  console.log('Dest row counts after copy:', destCounts);
  console.log(`Wrote ${(statSync(dest).size / (1024 * 1024)).toFixed(2)} MiB → ${dest}`);
  console.log('Next: Restart the development API (or POST /api/reload-db) so it loads this file.');
}

main().catch((err) => {
  console.error('cloneWorkshopDb failed:', err);
  process.exit(1);
});
