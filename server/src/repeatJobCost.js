import { db } from './db.js';
import {
  financialsForInvoice,
  loadInvoiceItemsByInvoiceIds,
  loadUnlinkedLpoIprCostByInvoiceIds,
} from './invoiceFinancials.js';

export function isStandaloneRepeatJob(jobRow) {
  if (Number(jobRow?.is_repeat_job) !== 1) return false;
  const rel = jobRow.related_job_id != null ? Number(jobRow.related_job_id) : 0;
  return !Number.isFinite(rel) || rel <= 0;
}

/** Split `total` equally across n people so shares still sum to the rounded total. */
export function splitEvenly(total, n) {
  const count = Number(n) || 0;
  if (count <= 0) return [];
  const cents = Math.round((Number(total) || 0) * 100);
  const base = Math.trunc(cents / count);
  const rem = cents - base * count;
  return Array.from({ length: count }, (_, i) => (base + (i < rem ? 1 : 0)) / 100);
}

export function parseResponsibleAdminUserIds(raw) {
  return [...new Set((Array.isArray(raw) ? raw : []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
}

export function loadRepeatJobResponsibles(jobId) {
  return db
    .prepare(
      `SELECT au.id, au.display_name, au.username, au.is_mechanic, au.active
       FROM repeat_job_responsibles r
       JOIN admin_users au ON au.id = r.admin_user_id
       WHERE r.job_id = ?
       ORDER BY au.display_name, au.username`,
    )
    .all(jobId);
}

export function assertActiveAdminUsers(ids) {
  for (const id of ids) {
    const u = db.prepare('SELECT id, active FROM admin_users WHERE id = ?').get(id);
    if (!u || Number(u.active) !== 1) {
      return { ok: false, error: 'Choose active employees as responsible for this repeat job' };
    }
  }
  return { ok: true };
}

export function replaceRepeatJobResponsibles(jobId, adminUserIds, assignedById) {
  const ids = parseResponsibleAdminUserIds(adminUserIds);
  if (!ids.length) {
    return { ok: false, error: 'Choose at least one employee responsible for this repeat job' };
  }
  const check = assertActiveAdminUsers(ids);
  if (!check.ok) return check;
  db.prepare('DELETE FROM repeat_job_responsibles WHERE job_id = ?').run(jobId);
  const ins = db.prepare(
    `INSERT INTO repeat_job_responsibles (job_id, admin_user_id, assigned_by_admin_user_id) VALUES (?, ?, ?)`,
  );
  for (const id of ids) ins.run(jobId, id, assignedById ?? null);
  return { ok: true, ids };
}

function invoiceForJob(jobId) {
  return db.prepare(`SELECT * FROM invoices WHERE job_id = ? AND type = 'invoice' ORDER BY id DESC LIMIT 1`).get(jobId);
}

/** Internal spend on a repeat job (invoice lines + unlinked LPO/IPR). */
export function loadRepeatJobInternalCost(jobId) {
  const inv = invoiceForJob(jobId);
  if (!inv) return 0;
  const itemsByInvoice = loadInvoiceItemsByInvoiceIds([inv.id]);
  const unlinkedByInvoice = loadUnlinkedLpoIprCostByInvoiceIds([inv.id]);
  const fin = financialsForInvoice(inv, itemsByInvoice, unlinkedByInvoice);
  return Number(fin.total_cost) || 0;
}

export function financialsForJobInvoice(jobId) {
  const inv = invoiceForJob(jobId);
  if (!inv) return { inv: null, fin: financialsForInvoice(null, new Map(), new Map()) };
  const itemsByInvoice = loadInvoiceItemsByInvoiceIds([inv.id]);
  const unlinkedByInvoice = loadUnlinkedLpoIprCostByInvoiceIds([inv.id]);
  return { inv, fin: financialsForInvoice(inv, itemsByInvoice, unlinkedByInvoice) };
}

/**
 * Closed repeat jobs in the date window, with each responsible employee's equal share.
 * Cost is allocated only once the repeat job is completed (not while it is still open).
 */
export function repeatWorkSharesInRange(fromRaw, toRaw) {
  const jobs = db
    .prepare(
      `
    SELECT j.id, j.job_number, j.completed_at, j.status, j.related_job_id, j.is_repeat_job
    FROM jobs j
    WHERE j.is_repeat_job = 1
      AND j.status = 'completed'
      AND j.completed_at IS NOT NULL
      AND date(j.completed_at) >= date(?)
      AND date(j.completed_at) <= date(?)
    ORDER BY j.completed_at, j.id
  `,
    )
    .all(fromRaw, toRaw);

  const byAdmin = new Map();
  for (const job of jobs) {
    const people = loadRepeatJobResponsibles(job.id);
    if (!people.length) continue;
    const cost = Math.round(loadRepeatJobInternalCost(job.id) * 100) / 100;
    const shares = splitEvenly(cost, people.length);
    people.forEach((person, i) => {
      const uid = Number(person.id);
      if (!byAdmin.has(uid)) byAdmin.set(uid, { total: 0, jobs: [] });
      const share = shares[i] || 0;
      const bucket = byAdmin.get(uid);
      bucket.total = Math.round((bucket.total + share) * 100) / 100;
      bucket.jobs.push({
        job_id: job.id,
        job_number: job.job_number,
        completed_at: job.completed_at,
        standalone: isStandaloneRepeatJob(job),
        related_job_id: job.related_job_id != null ? Number(job.related_job_id) : null,
        total_cost: cost,
        share,
        responsible_count: people.length,
      });
    });
  }
  return byAdmin;
}
