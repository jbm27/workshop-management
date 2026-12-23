import { Router } from 'express';
import { config } from '../config.js';
import { db } from '../db.js';
import { requireAdminAuth, requireAdminPermission } from '../auth.js';
import { parseFleetCustomerIds } from '../fleetAccess.js';
import { allocateRepeatJobNumber } from '../repeatJobFamily.js';
import {
  assertActiveAdminUsers,
  isStandaloneRepeatJob,
  loadRepeatJobResponsibles,
  parseResponsibleAdminUserIds,
  replaceRepeatJobResponsibles,
} from '../repeatJobCost.js';
import { REPEAT_REASONS, isValidRepeatReason, repeatReasonLabel } from '../repeatReasons.js';
import { getAverageLabourCostPerHour } from '../workshopSettings.js';
import { syncLabourLinesForJob } from '../jobInvoiceLabour.js';
import { moveApprovedQuoteLinesToInvoice } from '../quoteToInvoice.js';
import { streamJobSummaryPdf } from '../jobSummaryPdf.js';
import { streamJobTasksPdf } from '../jobTasksPdf.js';
import { deductOutstandingStockForJob } from '../invoiceStockDeduction.js';
import {
  QUOTE_SEQUENCE_BASELINE,
  normalizeDocumentNumber,
  isJobNumberTaken,
  bumpSequenceFromJobNumber,
  invoiceNumberForJobOrNext,
  nextJobNumber,
} from '../sequences.js';
import {
  checkJobIntakeHandover,
  checkVehicleReleasedAllowed,
  checkJobInvoiceFullyPaid,
  countUnfinalizedLpoIprForJob,
  checkRepeatVisitsFinishedForMother,
  loadJobForCardRules,
} from '../jobCardRules.js';
import { appendLimitOffset, parseLimitOffset } from '../listQuery.js';

export const jobsRouter = Router();

/** Workshop jobs mechanics may open (test drives, etc.). */
const MECHANIC_ALLOWED_JOB_STATUSES = ['in_progress', 'vehicle_released'];
const JOB_DESCRIPTION_MAX_LEN = 60;

function stripJobForMechanic(job) {
  if (!job) return job;
  const out = { ...job };
  delete out.customer_phone;
  delete out.customer_email;
  return out;
}

function assertNotMechanic(req, res) {
  if (req.admin?.is_mechanic) {
    res.status(403).json({ error: 'Your account cannot perform this action' });
    return false;
  }
  return true;
}

const jobDetailSql = `
  SELECT j.*, v.registration, v.make, v.model, v.vin, v.next_service_km, v.next_service_date,
    c.name as customer_name, c.company_name as customer_company_name, c.registration_number as customer_registration_number,
    c.phone as customer_phone, c.email as customer_email,
    rj.job_number as related_job_number,
    rj.status as related_job_status
  FROM jobs j
  JOIN vehicles v ON j.vehicle_id = v.id
  LEFT JOIN customers c ON j.customer_id = c.id
  LEFT JOIN jobs rj ON rj.id = j.related_job_id
  WHERE j.id = ?
`;

/**
 * Repeat visit tied to a mother job that is not yet completed: no own vehicle handover
 * (mileage/fuel in or out, valuables, test drives) — that is recorded on the mother job.
 */
function repeatVisitHandoverSuppressed(jobRow) {
  if (Number(jobRow?.is_repeat_job) !== 1) return false;
  const relId = jobRow.related_job_id != null ? Number(jobRow.related_job_id) : 0;
  if (!Number.isFinite(relId) || relId <= 0) return false;
  return String(jobRow?.related_job_status) !== 'completed';
}

/** Repeat whose linked mother is not completed: job status is driven by the mother. */
function repeatStatusMirrorsMother(relatedJobStatus) {
  return relatedJobStatus != null && String(relatedJobStatus) !== 'completed';
}

function applyLabourCostFreezeSideEffects(jobId) {
  const fresh = db.prepare('SELECT status, labour_cost_frozen FROM jobs WHERE id = ?').get(jobId);
  if (!fresh) return;
  const nowCompleted = fresh?.status === 'completed';
  if (!nowCompleted) {
    db.prepare(
      `UPDATE jobs SET labour_hours_frozen = NULL, labour_rate_frozen = NULL, labour_cost_frozen = NULL WHERE id = ?`,
    ).run(jobId);
  } else if (fresh.labour_cost_frozen == null) {
    const sumRow = db.prepare('SELECT COALESCE(SUM(hours), 0) AS h FROM job_time_logs WHERE job_id = ?').get(jobId);
    const totalH = Number(sumRow?.h) || 0;
    const rate = getAverageLabourCostPerHour();
    const cost = Math.round(totalH * rate * 100) / 100;
    db.prepare(
      `UPDATE jobs SET labour_hours_frozen = ?, labour_rate_frozen = ?, labour_cost_frozen = ? WHERE id = ?`,
    ).run(totalH, rate, cost, jobId);
  }
}

function applyMotherStatusSnapshotToRepeatJob(childId, motherRow) {
  const m = motherRow;
  db.prepare(
    `
    UPDATE jobs SET
      status = ?,
      completed_at = ?,
      vehicle_released_at = ?,
      updated_at = datetime('now')
    WHERE id = ?
  `,
  ).run(m.status, m.completed_at ?? null, m.vehicle_released_at ?? null, childId);
}

/**
 * Push mother status (and matching lifecycle timestamps) to repeat visits.
 * Once the mother is already completed, further edits to the mother do not change repeat statuses.
 */
function syncMirroredRepeatJobsToMother(motherId, motherBeforeStatus, motherAfterRow) {
  const children = db
    .prepare(`SELECT id FROM jobs WHERE related_job_id = ? AND is_repeat_job = 1`)
    .all(motherId);
  if (!children.length) return;
  const mst = String(motherAfterRow.status);
  const prev = String(motherBeforeStatus ?? '');
  if (mst === 'completed' && prev === 'completed') return;
  for (const { id: cid } of children) {
    applyMotherStatusSnapshotToRepeatJob(cid, motherAfterRow);
    applyLabourCostFreezeSideEffects(cid);
    syncLabourLinesForJob(cid);
  }
}

function fullJob(jobId) {
  const job = db.prepare(jobDetailSql).get(jobId);
  if (!job) return null;
  const tasks = db
    .prepare('SELECT id, description, sort_order, completed FROM job_tasks WHERE job_id = ? ORDER BY sort_order, id')
    .all(jobId);
  const test_drives = db
    .prepare(
      `
      SELECT td.id, td.job_id, td.admin_user_id, td.odometer, td.fuel, td.notes, td.created_at,
        au.display_name AS logged_by_display_name, au.username AS logged_by_username
      FROM job_test_drives td
      LEFT JOIN admin_users au ON au.id = td.admin_user_id
      WHERE td.job_id = ?
      ORDER BY td.id ASC
    `,
    )
    .all(jobId);
  const time_logs = db
    .prepare(
      `
      SELECT tl.*, au.display_name AS admin_display_name, au.username AS admin_username
      FROM job_time_logs tl
      JOIN admin_users au ON au.id = tl.admin_user_id
      WHERE tl.job_id = ?
      ORDER BY tl.worked_at DESC, tl.id DESC
    `,
    )
    .all(jobId);
  const frozenCost = job.labour_cost_frozen;
  const hasFrozen = frozenCost != null && Number.isFinite(Number(frozenCost));
  let average_labour_cost_per_hour;
  let total_labour_hours;
  let total_labour_cost;
  if (hasFrozen) {
    total_labour_hours = Number(job.labour_hours_frozen) || 0;
    average_labour_cost_per_hour = Number(job.labour_rate_frozen) || 0;
    total_labour_cost = Math.round(Number(frozenCost) * 100) / 100;
  } else {
    average_labour_cost_per_hour = getAverageLabourCostPerHour();
    total_labour_hours = time_logs.reduce((s, tl) => s + (Number(tl.hours) || 0), 0);
    total_labour_cost = Math.round(total_labour_hours * average_labour_cost_per_hour * 100) / 100;
  }
  const assigned_mechanics = db
    .prepare(
      `SELECT au.id, au.display_name, au.username, jm.assigned_at
       FROM job_mechanics jm JOIN admin_users au ON au.id = jm.admin_user_id
       WHERE jm.job_id = ? ORDER BY au.display_name, au.username`,
    )
    .all(jobId);
  const repeat_responsibles = Number(job.is_repeat_job) === 1 ? loadRepeatJobResponsibles(jobId) : [];
  const tips = !config.features.tips ? [] : db
    .prepare(
      `SELECT t.id, t.amount, t.mpesa_code, t.message, t.status, t.reject_reason, t.created_at, t.reviewed_at,
         COALESCE(au.display_name, au.username) AS reviewed_by,
         (SELECT GROUP_CONCAT(COALESCE(m.display_name, m.username) || ': ' || CAST(a.amount AS INTEGER), ', ')
            FROM job_tip_allocations a JOIN admin_users m ON m.id = a.admin_user_id WHERE a.tip_id = t.id) AS split
       FROM job_tips t LEFT JOIN admin_users au ON au.id = t.reviewed_by_admin_user_id
       WHERE t.job_id = ? ORDER BY t.id DESC`,
    )
    .all(jobId);
  const external_mechanics = db
    .prepare('SELECT id, name, created_at FROM job_external_mechanics WHERE job_id = ? ORDER BY id')
    .all(jobId);
  let out = {
    ...job,
    tasks,
    assigned_mechanics,
    external_mechanics,
    tips,
    test_drives,
    time_logs,
    average_labour_cost_per_hour,
    total_labour_hours,
    total_labour_cost,
    labour_cost_locked: hasFrozen,
    is_standalone_repeat: isStandaloneRepeatJob(job),
    repeat_responsibles,
  };
  if (repeatVisitHandoverSuppressed(out)) {
    out = {
      ...out,
      odometer_in: null,
      odometer_out: null,
      fuel_in: null,
      fuel_out: null,
      valuables_in_vehicle: null,
      test_drives: [],
      repeat_parent_completed: false,
    };
  } else {
    out = {
      ...out,
      repeat_parent_completed: Number(out.is_repeat_job) === 1 ? String(out.related_job_status) === 'completed' : null,
    };
  }
  out.intake_handover_complete = checkJobIntakeHandover(job).ok;
  out.has_billing_documents = Boolean(
    db.prepare(`SELECT 1 AS ok FROM invoices WHERE job_id = ? LIMIT 1`).get(jobId),
  );
  out.unfinalized_lpo_ipr_count = countUnfinalizedLpoIprForJob(jobId);
  if (Number(out.is_repeat_job) === 1) {
    out.repeat_reason_label = out.repeat_reason ? repeatReasonLabel(out.repeat_reason) : null;
  } else {
    // Repeat visits hanging off this job, with what is still open on each (blocks release / completion).
    out.repeat_visits = db
      .prepare(
        `SELECT id, job_number, status, description, repeat_reason, repeat_reason_notes, created_at
         FROM jobs WHERE related_job_id = ? AND is_repeat_job = 1 ORDER BY id`,
      )
      .all(jobId)
      .map((c) => ({
        ...c,
        repeat_reason_label: c.repeat_reason ? repeatReasonLabel(c.repeat_reason) : null,
        open_tasks:
          Number(
            db.prepare('SELECT COUNT(*) AS c FROM job_tasks WHERE job_id = ? AND COALESCE(completed, 0) = 0').get(c.id)?.c,
          ) || 0,
        open_lpo_ipr: countUnfinalizedLpoIprForJob(c.id),
      }));
  }
  return out;
}

const TEST_DRIVE_FUEL_LEVELS = ['Empty', '1/8', '1/4', '3/8', '1/2', '5/8', '3/4', '7/8', 'Full'];

/** For repeat-job setup: searchable list of workshop jobs (any status). */
/** How far back the follow-up list looks: cars that went home in the last 30 days. */
const FOLLOW_UP_DAYS = 30;

/**
 * Customers to follow up with: jobs completed or released (the car has gone home) in the last 30 days that
 * nobody has marked as followed up yet. Our own hire cars (HIRE_FLEET_CUSTOMER_IDS) are left out.
 */
jobsRouter.get('/follow-ups', requireAdminAuth, (req, res) => {
  const fleetIds = parseFleetCustomerIds(process.env.HIRE_FLEET_CUSTOMER_IDS);
  const rows = db
    .prepare(
      `SELECT j.id, j.job_number, j.status, j.description,
              COALESCE(j.vehicle_released_at, j.completed_at, j.updated_at) AS went_home_at,
              v.registration, v.make, v.model,
              c.id AS customer_id, c.name AS customer_name, c.company_name, c.phone
       FROM jobs j
       JOIN vehicles v ON v.id = j.vehicle_id
       LEFT JOIN customers c ON c.id = COALESCE(j.customer_id, v.customer_id)
       WHERE j.status IN ('vehicle_released', 'completed')
         AND j.followed_up_at IS NULL
         AND COALESCE(j.vehicle_released_at, j.completed_at, j.updated_at) >= datetime('now', ?)
       ORDER BY went_home_at ASC`,
    )
    .all(`-${FOLLOW_UP_DAYS} days`)
    .filter((r) => !fleetIds.includes(Number(r.customer_id)));
  const taskStmt = db.prepare('SELECT description FROM job_tasks WHERE job_id = ? ORDER BY sort_order, id');
  res.json({
    days: FOLLOW_UP_DAYS,
    jobs: rows.map((r) => ({ ...r, tasks: taskStmt.all(r.id).map((t) => t.description).filter(Boolean) })),
  });
});

/** Mark a job as followed up ({ note }), or undo it ({ undo: true }). */
jobsRouter.post('/:id/follow-up', requireAdminAuth, (req, res) => {
  const job = db.prepare('SELECT id FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (req.body?.undo) {
    db.prepare('UPDATE jobs SET followed_up_at = NULL, followed_up_by = NULL, follow_up_note = NULL WHERE id = ?').run(job.id);
  } else {
    const by = req.admin?.display_name || req.admin?.username || null;
    const note = String(req.body?.note || '').trim().slice(0, 500) || null;
    db.prepare("UPDATE jobs SET followed_up_at = datetime('now'), followed_up_by = ?, follow_up_note = ? WHERE id = ?").run(by, note, job.id);
  }
  res.json(db.prepare('SELECT id, followed_up_at, followed_up_by, follow_up_note FROM jobs WHERE id = ?').get(job.id));
});

jobsRouter.get('/for-repeat-link', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const q = (req.query.q || '').trim();
  const like = q ? `%${q}%` : '%';
  const rows = db
    .prepare(
      `
    SELECT j.id, j.job_number, j.status, j.created_at, j.customer_id, j.vehicle_id,
      v.registration, v.make, v.model, c.name AS customer_name
    FROM jobs j
    JOIN vehicles v ON v.id = j.vehicle_id
    LEFT JOIN customers c ON c.id = j.customer_id
    WHERE IFNULL(j.is_repeat_job, 0) = 0
      AND (j.job_number LIKE ? OR IFNULL(v.registration,'') LIKE ? OR IFNULL(v.make,'') LIKE ?
      OR IFNULL(v.model,'') LIKE ? OR IFNULL(c.name,'') LIKE ? OR CAST(j.id AS TEXT) LIKE ?)
    ORDER BY j.created_at DESC, j.id DESC
    LIMIT 80
  `,
    )
    .all(like, like, like, like, like, like);
  res.json(rows);
});

jobsRouter.get('/', requireAdminAuth, (req, res) => {
  const isM = req.admin.is_mechanic;
  const status = req.query.status;
  const q = (req.query.q || '').trim();
  const scope = String(req.query.scope || '').trim().toLowerCase();
  const paging = parseLimitOffset(req.query, { defaultLimit: 200, maxLimit: 2000 });
  // Board/list only needs these columns — avoid SELECT j.* + per-row task_count (unused by client, expensive).
  const listSelect = `
    SELECT j.id, j.job_number, j.status, j.description, j.is_repeat_job, j.related_job_id, j.created_at, j.customer_id, j.vehicle_id,
      v.registration, v.make, v.model, c.name as customer_name
  `;
  let sql;
  let params = [];
  const mechanicStatusFilter = isM ? `AND j.status IN ('in_progress','vehicle_released')` : '';
  if (isM && status && !MECHANIC_ALLOWED_JOB_STATUSES.includes(String(status))) {
    return res.json([]);
  }
  const searchSql = q
    ? `(j.job_number LIKE ? OR IFNULL(j.description, '') LIKE ? OR jtk.description LIKE ? OR v.registration LIKE ? OR IFNULL(c.name, '') LIKE ? OR IFNULL(c.company_name, '') LIKE ?)`
    : '';
  const searchJoin = q ? `LEFT JOIN job_tasks jtk ON jtk.job_id = j.id` : '';
  const like = q ? `%${q}%` : '';
  const searchParams = q ? [like, like, like, like, like, like] : [];
  if (status) {
    sql = `
      ${listSelect}
      FROM jobs j
      JOIN vehicles v ON j.vehicle_id = v.id
      LEFT JOIN customers c ON j.customer_id = c.id
      ${searchJoin}
      WHERE j.status = ? ${mechanicStatusFilter}
        ${q ? `AND ${searchSql}` : ''}
      ${q ? 'GROUP BY j.id' : ''}
      ORDER BY j.created_at DESC
    `;
    params = [status, ...searchParams];
  } else if (q) {
    sql = `
      ${listSelect}
      FROM jobs j
      JOIN vehicles v ON j.vehicle_id = v.id
      LEFT JOIN customers c ON j.customer_id = c.id
      ${searchJoin}
      WHERE ${searchSql}
        ${isM ? `AND j.status IN ('in_progress','vehicle_released')` : ''}
      GROUP BY j.id
      ORDER BY j.created_at DESC
    `;
    params = searchParams;
  } else {
    const activeOnly = scope === 'active' || (!scope && !isM);
    sql = `
      ${listSelect}
      FROM jobs j
      JOIN vehicles v ON j.vehicle_id = v.id
      LEFT JOIN customers c ON j.customer_id = c.id
      WHERE 1=1 ${mechanicStatusFilter}
        ${activeOnly ? `AND j.status NOT IN ('completed','cancelled')` : ''}
      ORDER BY j.created_at DESC
    `;
    params = [];
  }
  const paged = appendLimitOffset(sql, params, paging);
  const rows = db.prepare(paged.sql).all(...paged.params);
  res.json(isM ? rows.map(stripJobForMechanic) : rows);
});

/** Reasons a car comes back, for the repeat-job forms. */
jobsRouter.get('/repeat-reasons', requireAdminAuth, (req, res) => res.json(REPEAT_REASONS));

/** Set / change why a repeat job happened. Body: { repeat_reason, repeat_reason_notes } */
jobsRouter.put('/:id/repeat-reason', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const job = db.prepare('SELECT id, is_repeat_job FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (Number(job.is_repeat_job) !== 1) return res.status(400).json({ error: 'Only repeat jobs have a repeat reason' });
  const reason = String(req.body?.repeat_reason || '').trim();
  const notes = String(req.body?.repeat_reason_notes || '').trim().slice(0, 500) || null;
  if (!isValidRepeatReason(reason)) return res.status(400).json({ error: 'Choose why the car came back' });
  if (reason === 'other' && !notes) return res.status(400).json({ error: 'Add a short note when the reason is Other' });
  db.prepare("UPDATE jobs SET repeat_reason = ?, repeat_reason_notes = ?, updated_at = datetime('now') WHERE id = ?").run(
    reason,
    notes,
    job.id,
  );
  res.json(fullJob(job.id));
});

/** Body: { admin_user_ids: [..] } — employees whose team stats take an equal share of this repeat job's cost. */
jobsRouter.put('/:id/repeat-responsibles', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const job = db.prepare('SELECT id, is_repeat_job FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (Number(job.is_repeat_job) !== 1) {
    return res.status(400).json({ error: 'Only repeat jobs have responsible employees' });
  }
  const saved = replaceRepeatJobResponsibles(job.id, req.body?.admin_user_ids, req.admin?.id);
  if (!saved.ok) return res.status(400).json({ error: saved.error });
  res.json(fullJob(job.id));
});

/** Is this mechanic assigned to the job by a supervisor? */
function mechanicAssignedToJob(jobId, adminUserId) {
  return !!db.prepare('SELECT 1 FROM job_mechanics WHERE job_id = ? AND admin_user_id = ?').get(jobId, adminUserId);
}

/**
 * Jobs offered in the Time logs job picker. Mechanics only see jobs a supervisor assigned them to that
 * are still In progress (released / completed jobs drop off). Other staff see all in-progress jobs.
 */
jobsRouter.get('/for-time-log', requireAdminAuth, (req, res) => {
  const isM = !!req.admin.is_mechanic;
  const q = String(req.query.q || '').trim();
  const like = `%${q}%`;
  const rows = db
    .prepare(
      `
      SELECT j.id, j.job_number, j.status, j.description, j.created_at, v.registration, v.make, v.model,
        c.name AS customer_name
      FROM jobs j
      JOIN vehicles v ON v.id = j.vehicle_id
      LEFT JOIN customers c ON c.id = j.customer_id
      WHERE j.status = 'in_progress'
        ${isM ? 'AND EXISTS (SELECT 1 FROM job_mechanics jm WHERE jm.job_id = j.id AND jm.admin_user_id = ?)' : ''}
        AND (? = '' OR j.job_number LIKE ? OR IFNULL(v.registration, '') LIKE ? OR IFNULL(v.make, '') LIKE ?
          OR IFNULL(v.model, '') LIKE ? OR IFNULL(c.name, '') LIKE ? OR IFNULL(j.description, '') LIKE ?)
      ORDER BY j.created_at DESC, j.id DESC
      LIMIT 200
    `,
    )
    .all(...(isM ? [req.admin.id] : []), q, like, like, like, like, like, like);
  res.json(isM ? rows.map(stripJobForMechanic) : rows);
});

/**
 * Confirm a customer's tip after checking the M-Pesa code on the statement. It's split equally between the
 * mechanics assigned to the job right now (any shillings left over go to the first). Body: { amount? }
 */
jobsRouter.post('/:id/tips/:tipId/confirm', requireAdminPermission('can_record_invoice_payments'), (req, res) => {
  if (!config.features.tips) return res.status(404).json({ error: 'Tips are switched off' });
  const tip = db.prepare('SELECT * FROM job_tips WHERE id = ? AND job_id = ?').get(req.params.tipId, req.params.id);
  if (!tip) return res.status(404).json({ error: 'Tip not found' });
  if (tip.status !== 'pending') return res.status(400).json({ error: `This tip was already ${tip.status}` });
  const mechanics = db
    .prepare(
      `SELECT au.id FROM job_mechanics jm JOIN admin_users au ON au.id = jm.admin_user_id
       WHERE jm.job_id = ? ORDER BY au.display_name, au.id`,
    )
    .all(tip.job_id);
  if (!mechanics.length) return res.status(400).json({ error: 'Assign the mechanics who worked on this job first, so the tip can go to them.' });
  const amount = Math.round(req.body?.amount != null && req.body.amount !== '' ? Number(req.body.amount) : Number(tip.amount));
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Enter the amount received' });
  const share = Math.floor(amount / mechanics.length);
  const leftover = amount - share * mechanics.length;
  const ins = db.prepare('INSERT INTO job_tip_allocations (tip_id, admin_user_id, amount) VALUES (?, ?, ?)');
  mechanics.forEach((m, i) => ins.run(tip.id, m.id, share + (i === 0 ? leftover : 0)));
  db.prepare(
    "UPDATE job_tips SET status = 'confirmed', amount = ?, reviewed_by_admin_user_id = ?, reviewed_at = datetime('now') WHERE id = ?",
  ).run(amount, req.admin?.id ?? null, tip.id);
  res.json(fullJob(tip.job_id));
});

jobsRouter.post('/:id/tips/:tipId/reject', requireAdminPermission('can_record_invoice_payments'), (req, res) => {
  if (!config.features.tips) return res.status(404).json({ error: 'Tips are switched off' });
  const tip = db.prepare('SELECT * FROM job_tips WHERE id = ? AND job_id = ?').get(req.params.tipId, req.params.id);
  if (!tip) return res.status(404).json({ error: 'Tip not found' });
  if (tip.status !== 'pending') return res.status(400).json({ error: `This tip was already ${tip.status}` });
  const reason = String(req.body?.reason || '').trim().slice(0, 300) || 'We could not find this payment on our M-Pesa statement.';
  db.prepare(
    "UPDATE job_tips SET status = 'rejected', reject_reason = ?, reviewed_by_admin_user_id = ?, reviewed_at = datetime('now') WHERE id = ?",
  ).run(reason, req.admin?.id ?? null, tip.id);
  res.json(fullJob(tip.job_id));
});

/** Add an external (outside) mechanic by name. Body: { name } */
jobsRouter.post('/:id/external-mechanics', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const job = db.prepare('SELECT id, status FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (['completed', 'cancelled'].includes(String(job.status))) {
    return res.status(400).json({ error: 'This job is closed, so mechanics can no longer be changed' });
  }
  const name = String(req.body?.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: "Enter the external mechanic's name" });
  const dup = db
    .prepare('SELECT 1 FROM job_external_mechanics WHERE job_id = ? AND LOWER(name) = LOWER(?)')
    .get(job.id, name);
  if (dup) return res.status(400).json({ error: `${name} is already on this job` });
  db.prepare('INSERT INTO job_external_mechanics (job_id, name, added_by_admin_user_id) VALUES (?, ?, ?)').run(
    job.id,
    name,
    req.admin.id,
  );
  res.status(201).json(fullJob(job.id));
});

jobsRouter.delete('/:id/external-mechanics/:extId', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const job = db.prepare('SELECT id, status FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (['completed', 'cancelled'].includes(String(job.status))) {
    return res.status(400).json({ error: 'This job is closed, so mechanics can no longer be changed' });
  }
  const r = db.prepare('DELETE FROM job_external_mechanics WHERE id = ? AND job_id = ?').run(req.params.extId, job.id);
  if (!r.changes) return res.status(404).json({ error: 'Not found' });
  res.json(fullJob(job.id));
});

/** Supervisors set which mechanics are assigned to a job. Body: { admin_user_ids: [..] } */
jobsRouter.put('/:id/mechanics', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const job = db.prepare('SELECT id, status FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const ids = [...new Set((Array.isArray(req.body?.admin_user_ids) ? req.body.admin_user_ids : []).map(Number))].filter(
    (n) => Number.isInteger(n) && n > 0,
  );
  for (const id of ids) {
    const u = db.prepare('SELECT id, is_mechanic, active FROM admin_users WHERE id = ?').get(id);
    if (!u || !u.active || !u.is_mechanic) return res.status(400).json({ error: 'Only active mechanics can be assigned' });
  }
  const current = db.prepare('SELECT admin_user_id FROM job_mechanics WHERE job_id = ?').all(job.id).map((r) => r.admin_user_id);
  for (const id of current) {
    if (!ids.includes(id)) db.prepare('DELETE FROM job_mechanics WHERE job_id = ? AND admin_user_id = ?').run(job.id, id);
  }
  for (const id of ids) {
    if (!current.includes(id)) {
      db.prepare('INSERT INTO job_mechanics (job_id, admin_user_id, assigned_by_admin_user_id) VALUES (?, ?, ?)').run(
        job.id,
        id,
        req.admin.id,
      );
    }
  }
  const full = fullJob(job.id);
  res.json(full);
});

jobsRouter.get('/time-logs/mine', requireAdminAuth, (req, res) => {
  const date = String(req.query.date || '').trim();
  const hasDate = /^\d{4}-\d{2}-\d{2}$/.test(date);
  const sql = hasDate
    ? `
      SELECT * FROM (
        SELECT
          tl.id,
          tl.job_id,
          tl.admin_user_id,
          tl.hours,
          tl.notes,
          tl.worked_at,
          tl.created_at,
          j.job_number,
          v.registration,
          v.make,
          v.model,
          'job' AS entry_type,
          NULL AS idle_reason
        FROM job_time_logs tl
        JOIN jobs j ON j.id = tl.job_id
        JOIN vehicles v ON v.id = j.vehicle_id
        WHERE tl.admin_user_id = ?
          AND date(tl.worked_at) = ?
        UNION ALL
        SELECT
          il.id,
          NULL AS job_id,
          il.admin_user_id,
          il.hours,
          il.notes,
          il.worked_at,
          il.created_at,
          NULL AS job_number,
          NULL AS registration,
          NULL AS make,
          NULL AS model,
          'idle' AS entry_type,
          il.reason AS idle_reason
        FROM mechanic_idle_time_logs il
        WHERE il.admin_user_id = ?
          AND date(il.worked_at) = ?
      )
      ORDER BY worked_at DESC, id DESC
    `
    : `
      SELECT * FROM (
        SELECT
          tl.id,
          tl.job_id,
          tl.admin_user_id,
          tl.hours,
          tl.notes,
          tl.worked_at,
          tl.created_at,
          j.job_number,
          v.registration,
          v.make,
          v.model,
          'job' AS entry_type,
          NULL AS idle_reason
        FROM job_time_logs tl
        JOIN jobs j ON j.id = tl.job_id
        JOIN vehicles v ON v.id = j.vehicle_id
        WHERE tl.admin_user_id = ?
        UNION ALL
        SELECT
          il.id,
          NULL AS job_id,
          il.admin_user_id,
          il.hours,
          il.notes,
          il.worked_at,
          il.created_at,
          NULL AS job_number,
          NULL AS registration,
          NULL AS make,
          NULL AS model,
          'idle' AS entry_type,
          il.reason AS idle_reason
        FROM mechanic_idle_time_logs il
        WHERE il.admin_user_id = ?
      )
      ORDER BY worked_at DESC, id DESC
    `;
  const rows = hasDate
    ? db.prepare(sql).all(req.admin.id, date, req.admin.id, date)
    : db.prepare(sql).all(req.admin.id, req.admin.id);
  res.json(rows);
});

jobsRouter.post('/time-logs/idle', requireAdminAuth, (req, res) => {
  const reason = String(req.body?.reason || '').trim();
  if (!['waiting_spares', 'no_work', 'annual_leave', 'sick_leave', 'compassionate_leave'].includes(reason)) {
    return res.status(400).json({ error: 'reason must be waiting_spares, no_work, annual_leave, sick_leave, or compassionate_leave' });
  }
  const hours = Number(req.body?.hours);
  if (!Number.isFinite(hours) || hours <= 0) return res.status(400).json({ error: 'hours must be a positive number' });
  const workedAtRaw = req.body?.worked_at != null ? String(req.body.worked_at).trim() : '';
  const workedAt = workedAtRaw || null;
  const notes = req.body?.notes ? String(req.body.notes).trim() : null;
  const result = db.prepare(
    `INSERT INTO mechanic_idle_time_logs (admin_user_id, reason, hours, notes, worked_at)
     VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))`,
  ).run(req.admin.id, reason, hours, notes, workedAt);
  const row = db.prepare('SELECT * FROM mechanic_idle_time_logs WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json({ ...row, entry_type: 'idle', idle_reason: row.reason });
});

jobsRouter.delete('/time-logs/idle/:logId', requireAdminAuth, (req, res) => {
  const id = Number(req.params.logId);
  if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: 'Invalid idle log id' });
  const row = db.prepare('SELECT * FROM mechanic_idle_time_logs WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Idle time log not found' });
  const isOwner = Number(row.admin_user_id) === Number(req.admin.id);
  if (!isOwner && !req.admin.permissions?.can_manage_team_members) {
    return res.status(403).json({ error: 'You can only remove your own idle time logs' });
  }
  db.prepare('DELETE FROM mechanic_idle_time_logs WHERE id = ?').run(id);
  res.status(204).send();
});

/** Create a workshop job from a standalone quote (no job yet) and link the quote to it. */
jobsRouter.post('/from-quote', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const quoteId = Number(req.body?.quote_id);
  if (!Number.isFinite(quoteId)) return res.status(400).json({ error: 'quote_id is required' });
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(quoteId);
  if (!inv) return res.status(404).json({ error: 'Quote not found' });
  if (inv.type !== 'quote') return res.status(400).json({ error: 'Only a quote can start a job this way' });
  if (inv.job_id) return res.status(400).json({ error: 'This quote is already linked to a job' });

  let vehicleId = inv.vehicle_id != null ? Number(inv.vehicle_id) : null;
  if (req.body?.vehicle_id != null && String(req.body.vehicle_id).trim() !== '') {
    vehicleId = Number(req.body.vehicle_id);
  }
  if (!vehicleId || !Number.isFinite(vehicleId)) {
    return res.status(400).json({ error: 'A vehicle is required (link one on the quote or choose when starting the job)' });
  }
  const veh = db.prepare('SELECT id, customer_id FROM vehicles WHERE id = ?').get(vehicleId);
  if (!veh) return res.status(404).json({ error: 'Vehicle not found' });
  if (Number(veh.customer_id) !== Number(inv.customer_id)) {
    return res.status(400).json({ error: 'Vehicle must belong to the quote customer' });
  }

  const extraNotes = req.body?.notes != null ? String(req.body.notes).trim() : '';
  const quoteNote = inv.invoice_number ? `Opened from quote ${inv.invoice_number}.` : '';
  const notes = [quoteNote, extraNotes].filter(Boolean).join('\n\n') || null;

  const odometer_in = req.body?.odometer_in != null && req.body.odometer_in !== '' ? Number(req.body.odometer_in) : null;
  const odometer_out = req.body?.odometer_out != null && req.body.odometer_out !== '' ? Number(req.body.odometer_out) : null;
  const fuel_in = req.body?.fuel_in ? String(req.body.fuel_in).trim() : null;
  const fuel_out = req.body?.fuel_out ? String(req.body.fuel_out).trim() : null;
  const valuables_in_vehicle = req.body?.valuables_in_vehicle ? String(req.body.valuables_in_vehicle).trim() : null;
  const due_date = req.body?.due_date ? String(req.body.due_date).trim() : null;
  const order_number = req.body?.order_number != null ? String(req.body.order_number).trim() : '';

  const job_number = nextJobNumber();
  const result = db.prepare(`
    INSERT INTO jobs (job_number, vehicle_id, customer_id, notes, odometer_in, odometer_out, fuel_in, fuel_out, valuables_in_vehicle, due_date, order_number, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress')
  `).run(
    job_number,
    vehicleId,
    inv.customer_id,
    notes,
    Number.isFinite(odometer_in) ? odometer_in : null,
    Number.isFinite(odometer_out) ? odometer_out : null,
    fuel_in || null,
    fuel_out || null,
    valuables_in_vehicle || null,
    due_date || null,
    order_number || null,
  );
  const jobId = result.lastInsertRowid;
  db.prepare('UPDATE invoices SET job_id = ?, vehicle_id = ?, updated_at = datetime("now") WHERE id = ?').run(jobId, vehicleId, inv.id);
  syncLabourLinesForJob(jobId);

  const job = fullJob(jobId);
  const invoiceRow = db
    .prepare(`
    SELECT i.*, c.name as customer_name, v.registration, v.make, v.model
    FROM invoices i JOIN customers c ON i.customer_id = c.id LEFT JOIN vehicles v ON i.vehicle_id = v.id
    WHERE i.id = ?
  `)
    .get(inv.id);
  const invItems = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id').all(inv.id);
  res.status(201).json({ job, invoice: { ...invoiceRow, items: invItems } });
});

/** First time staff sends quote to customer (portal message): record quote_prepared_at for job reports (time to quote). */
jobsRouter.post('/:id/quote-prepared', requireAdminAuth, (req, res) => {
  const jobId = Number(req.params.id);
  if (!Number.isFinite(jobId) || jobId <= 0) return res.status(400).json({ error: 'Invalid job id' });
  const row = db.prepare('SELECT id, quote_prepared_at FROM jobs WHERE id = ?').get(jobId);
  if (!row) return res.status(404).json({ error: 'Job not found' });
  const hadTimestamp = Boolean(row.quote_prepared_at);
  db.prepare(
    `UPDATE jobs SET quote_prepared_at = COALESCE(quote_prepared_at, datetime('now')), updated_at = datetime('now') WHERE id = ?`,
  ).run(jobId);
  const out = db.prepare('SELECT quote_prepared_at, created_at FROM jobs WHERE id = ?').get(jobId);
  res.json({
    quote_prepared_at: out.quote_prepared_at,
    first_recorded: !hadTimestamp,
  });
});

jobsRouter.get('/:id/tasks-pdf', requireAdminAuth, (req, res) => {
  try {
    const jobId = Number(req.params.id);
    if (!Number.isFinite(jobId) || jobId <= 0) return res.status(400).json({ error: 'Invalid job id' });

    const job = fullJob(jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    const extra = db
      .prepare(
        `
      SELECT c.address AS customer_address, c.company_name AS customer_company_name,
        c.registration_number AS customer_registration_number,
        v.year, v.odometer
      FROM jobs j
      LEFT JOIN customers c ON c.id = j.customer_id
      JOIN vehicles v ON v.id = j.vehicle_id
      WHERE j.id = ?
    `,
      )
      .get(jobId);

    const tasks = db
      .prepare('SELECT id, description, sort_order, completed FROM job_tasks WHERE job_id = ? ORDER BY sort_order, id')
      .all(jobId);

    streamJobTasksPdf(res, {
      job: {
        ...job,
        customer_address: extra?.customer_address || '',
        customer_company_name: extra?.customer_company_name || '',
        customer_registration_number: extra?.customer_registration_number || '',
        year: extra?.year ?? job.year,
        odometer: extra?.odometer ?? job.odometer,
      },
      tasks,
    });
  } catch (err) {
    console.error('tasks-pdf:', err);
    if (!res.headersSent) res.status(500).json({ error: err.message || 'Failed to generate tasks PDF' });
  }
});

jobsRouter.get('/:id/summary-pdf', requireAdminAuth, (req, res) => {
  try {
    const jobId = Number(req.params.id);
    if (!Number.isFinite(jobId) || jobId <= 0) return res.status(400).json({ error: 'Invalid job id' });

    const job = fullJob(jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status !== 'completed') {
      return res.status(400).json({ error: 'Job summary PDF is only available when the job is complete' });
    }

    const addrRow = db
      .prepare(`SELECT c.address AS customer_address FROM jobs j LEFT JOIN customers c ON c.id = j.customer_id WHERE j.id = ?`)
      .get(jobId);
    const vehRow = db.prepare(`SELECT v.year, v.odometer FROM jobs j JOIN vehicles v ON v.id = j.vehicle_id WHERE j.id = ?`).get(jobId);
    const jobForPdf = {
      ...job,
      customer_address: addrRow?.customer_address || '',
      year: vehRow?.year ?? job.year,
      odometer: vehRow?.odometer ?? job.odometer,
    };

    const quote = db.prepare(`SELECT * FROM invoices WHERE job_id = ? AND type = 'quote' ORDER BY id DESC LIMIT 1`).get(jobId);
    const invoice = db.prepare(`SELECT * FROM invoices WHERE job_id = ? AND type = 'invoice' ORDER BY id DESC LIMIT 1`).get(jobId);

    const quoteItems = quote ? db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id').all(quote.id) : [];

    const invoiceItems = invoice
      ? db
          .prepare(
            `
        SELECT ii.*,
          (SELECT COALESCE(SUM(ll.quantity * ll.unit_cost), 0) FROM lpo_lines ll WHERE ll.invoice_item_id = ii.id) AS lpo_allocated_cost,
          (SELECT COALESCE(SUM(il.quantity * il.unit_cost), 0) FROM ipr_lines il WHERE il.invoice_item_id = ii.id) AS ipr_allocated_cost
        FROM invoice_items ii
        WHERE ii.invoice_id = ?
        ORDER BY ii.id
      `,
          )
          .all(invoice.id)
      : [];

    const payments = invoice
      ? db.prepare('SELECT * FROM invoice_payments WHERE invoice_id = ? ORDER BY paid_at ASC, id ASC').all(invoice.id)
      : [];

    const lpoHeaders = invoice
      ? db
          .prepare(
            `
        SELECT l.id, l.ref, l.finalized, l.approved, s.name AS supplier_name
        FROM lpos l
        JOIN suppliers s ON s.id = l.supplier_id
        WHERE l.invoice_id = ?
        ORDER BY l.id
      `,
          )
          .all(invoice.id)
      : [];

    const lpoLineStmt = db.prepare(
      `
      SELECT ll.description, ll.quantity, ll.unit_cost,
        (COALESCE(ll.quantity, 0) * COALESCE(ll.unit_cost, 0)) AS line_net,
        ll.received_confirmed, ll.received_confirmed_at,
        rbu.display_name AS received_by_display_name,
        abu.display_name AS assigned_display_name
      FROM lpo_lines ll
      LEFT JOIN admin_users rbu ON rbu.id = ll.received_confirmed_by_admin_user_id
      LEFT JOIN admin_users abu ON abu.id = ll.assigned_admin_user_id
      WHERE ll.lpo_id = ?
      ORDER BY ll.id
    `,
    );
    const lpoDetails = lpoHeaders.map((l) => {
      const lines = lpoLineStmt.all(l.id);
      const total_ex_vat = Math.round(lines.reduce((s, x) => s + (Number(x.line_net) || 0), 0) * 100) / 100;
      return { ...l, lines, total_ex_vat };
    });

    const iprHeaders = invoice
      ? db.prepare(`SELECT id, ref, finalized, approved FROM iprs WHERE invoice_id = ? ORDER BY id`).all(invoice.id)
      : [];

    const iprLineStmt = db.prepare(
      `
      SELECT il.description, il.quantity, il.unit_cost,
        (COALESCE(il.quantity, 0) * COALESCE(il.unit_cost, 0)) AS line_net,
        il.received_confirmed, il.received_confirmed_at,
        rbu.display_name AS received_by_display_name,
        abu.display_name AS assigned_display_name
      FROM ipr_lines il
      LEFT JOIN admin_users rbu ON rbu.id = il.received_confirmed_by_admin_user_id
      LEFT JOIN admin_users abu ON abu.id = il.assigned_admin_user_id
      WHERE il.ipr_id = ?
      ORDER BY il.id
    `,
    );
    const iprDetails = iprHeaders.map((ip) => {
      const lines = iprLineStmt.all(ip.id);
      const total_ex_vat = Math.round(lines.reduce((s, x) => s + (Number(x.line_net) || 0), 0) * 100) / 100;
      return { ...ip, lines, total_ex_vat };
    });

    streamJobSummaryPdf(res, {
      job: jobForPdf,
      tasks: job.tasks,
      test_drives: job.test_drives,
      time_logs: job.time_logs,
      quote,
      quoteItems,
      invoice,
      invoiceItems,
      payments,
      lpoDetails,
      iprDetails,
    });
  } catch (e) {
    console.error('[job summary pdf]', e);
    if (!res.headersSent) res.status(500).json({ error: e.message || 'PDF failed' });
  }
});

/**
 * Gate log (Homer, 21 Dec 2026): the cars in progress in the workshop, for the askari (or anyone who logs test
 * drives) to write down the mileage and fuel when a car comes back from a test drive. Same record as "Add test
 * drive" on the job page. A repeat visit tied to an open job is left out: its readings go on that open job.
 * No prices, phone numbers or job details beyond what is needed to find the car.
 */
jobsRouter.get('/gate', requireAdminAuth, (req, res) => {
  if (!req.admin.permissions?.can_log_test_drives) {
    return res.status(403).json({ error: 'You do not have permission to log test drives' });
  }
  const rows = db
    .prepare(
      `
      SELECT j.id, j.job_number, j.created_at, j.odometer_in, j.fuel_in,
        v.registration, v.make, v.model, c.name AS customer_name, c.company_name,
        (SELECT COUNT(*) FROM job_test_drives td WHERE td.job_id = j.id) AS test_drive_count,
        (SELECT td.odometer FROM job_test_drives td WHERE td.job_id = j.id ORDER BY td.id DESC LIMIT 1) AS last_odometer,
        (SELECT td.fuel FROM job_test_drives td WHERE td.job_id = j.id ORDER BY td.id DESC LIMIT 1) AS last_fuel,
        (SELECT td.created_at FROM job_test_drives td WHERE td.job_id = j.id ORDER BY td.id DESC LIMIT 1) AS last_logged_at
      FROM jobs j
      JOIN vehicles v ON v.id = j.vehicle_id
      LEFT JOIN customers c ON c.id = j.customer_id
      LEFT JOIN jobs rj ON rj.id = j.related_job_id
      WHERE j.status = 'in_progress'
        AND NOT (IFNULL(j.is_repeat_job, 0) = 1 AND j.related_job_id IS NOT NULL AND IFNULL(rj.status, 'completed') != 'completed')
      ORDER BY v.registration COLLATE NOCASE, j.id
    `,
    )
    .all();
  res.json(
    rows.map((r) => ({
      id: r.id,
      job_number: r.job_number,
      registration: r.registration,
      vehicle: [r.make, r.model].filter(Boolean).join(' '),
      customer: r.company_name || r.customer_name || '',
      mileage_in: r.odometer_in == null ? null : Number(r.odometer_in),
      last_odometer: r.last_odometer != null ? Number(r.last_odometer) : r.odometer_in == null ? null : Number(r.odometer_in),
      last_fuel: r.last_fuel || r.fuel_in || null,
      test_drive_count: Number(r.test_drive_count) || 0,
      last_logged_at: r.last_logged_at || null,
    })),
  );
});

/** Save a test drive from the Gate log. Body: { odometer, fuel, notes? } */
jobsRouter.post('/gate/:id/test-drive', requireAdminAuth, (req, res) => {
  const jobId = Number(req.params.id);
  const result = addTestDrive(jobId, req.admin, req.body);
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.status(201).json({ ok: true });
});

jobsRouter.get('/:id', requireAdminAuth, (req, res) => {
  const jobId = Number(req.params.id);
  if (!Number.isFinite(jobId) || jobId <= 0) return res.status(400).json({ error: 'Invalid job id' });
  const job = fullJob(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (req.admin.is_mechanic && !MECHANIC_ALLOWED_JOB_STATUSES.includes(job.status)) {
    return res.status(403).json({ error: 'This job is not available for workshop staff' });
  }
  res.json(req.admin.is_mechanic ? stripJobForMechanic(job) : job);
});

/**
 * Log a test drive (the mileage and fuel when the car is back at the workshop). Shared by the job page and the
 * Gate log. Returns { error, status } when it can't be saved, or {} when it was saved.
 */
function addTestDrive(jobId, admin, body) {
  if (!admin.permissions?.can_log_test_drives) {
    return { status: 403, error: 'You do not have permission to log test drives' };
  }
  if (!Number.isFinite(jobId) || jobId <= 0) return { status: 400, error: 'Invalid job id' };
  const row = db.prepare('SELECT id, odometer_in, status, is_repeat_job, related_job_id FROM jobs WHERE id = ?').get(jobId);
  if (!row) return { status: 404, error: 'Job not found' };
  if (Number(row.is_repeat_job) === 1 && row.related_job_id) {
    const rel = db.prepare('SELECT status FROM jobs WHERE id = ?').get(row.related_job_id);
    if (rel && String(rel.status) !== 'completed') {
      return {
        status: 400,
        error:
          'This repeat visit shares vehicle handover with the original job. Log test drives on the linked in-progress job instead.',
      };
    }
  }
  if (row.status === 'completed') {
    return { status: 400, error: 'Cannot add test drives to a completed job' };
  }
  if (admin.is_mechanic && !MECHANIC_ALLOWED_JOB_STATUSES.includes(row.status)) {
    return { status: 403, error: 'This job is not available for workshop staff' };
  }
  if (admin.is_askari && row.status !== 'in_progress') {
    return { status: 403, error: 'This car is no longer in progress in the workshop' };
  }
  const { odometer, fuel } = body || {};
  const notes = normalizeTestDriveNotes(body?.notes);
  const odo = Number(String(odometer ?? '').replace(/[,\s]/g, ''));
  if (String(odometer ?? '').trim() === '' || !Number.isFinite(odo) || odo < 0) {
    return { status: 400, error: 'Valid odometer (km) on return to workshop is required' };
  }
  if (!fuel || !TEST_DRIVE_FUEL_LEVELS.includes(fuel)) {
    return { status: 400, error: 'Fuel level is required (Empty, 1/8, 1/4, 3/8, 1/2, 5/8, 3/4, 7/8, or Full)' };
  }
  const lastTd = db
    .prepare('SELECT odometer FROM job_test_drives WHERE job_id = ? ORDER BY id DESC LIMIT 1')
    .get(jobId);
  const baseline = lastTd ? Number(lastTd.odometer) : row.odometer_in == null ? NaN : Number(row.odometer_in);
  if (!Number.isFinite(baseline)) {
    return { status: 400, error: 'Set mileage in (km) before adding a test drive' };
  }
  if (odo < baseline) {
    return {
      status: 400,
      error: 'Odometer must be at or above the previous reading (mileage in or last test drive return)',
    };
  }
  db.prepare('INSERT INTO job_test_drives (job_id, admin_user_id, odometer, fuel, notes) VALUES (?, ?, ?, ?, ?)').run(
    jobId,
    admin.id,
    Math.round(odo),
    fuel,
    notes,
  );
  return {};
}

jobsRouter.post('/:id/test-drives', requireAdminAuth, (req, res) => {
  const jobId = Number(req.params.id);
  const result = addTestDrive(jobId, req.admin, req.body);
  if (result.error) return res.status(result.status).json({ error: result.error });
  const job = fullJob(jobId);
  res.status(201).json(req.admin.is_mechanic ? stripJobForMechanic(job) : job);
});

/** Test drive notes: trimmed, empty → null, capped so a paste can't bloat the job. */
function normalizeTestDriveNotes(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s ? s.slice(0, 1000) : null;
}

/** Add or change the notes on a logged test drive (what the driver noticed). */
jobsRouter.patch('/:id/test-drives/:tdId', requireAdminAuth, (req, res) => {
  if (!req.admin.permissions?.can_log_test_drives) {
    return res.status(403).json({ error: 'You do not have permission to log test drives' });
  }
  const jobId = Number(req.params.id);
  const tdId = Number(req.params.tdId);
  const td = db.prepare('SELECT * FROM job_test_drives WHERE id = ? AND job_id = ?').get(tdId, jobId);
  if (!td) return res.status(404).json({ error: 'Test drive not found' });
  const job = db.prepare('SELECT status FROM jobs WHERE id = ?').get(jobId);
  if (req.admin.is_mechanic && !MECHANIC_ALLOWED_JOB_STATUSES.includes(job?.status)) {
    return res.status(403).json({ error: 'This job is not available for workshop staff' });
  }
  db.prepare('UPDATE job_test_drives SET notes = ? WHERE id = ?').run(normalizeTestDriveNotes(req.body?.notes), tdId);
  const full = fullJob(jobId);
  res.json(req.admin.is_mechanic ? stripJobForMechanic(full) : full);
});

jobsRouter.delete('/:id/test-drives/:tdId', requireAdminAuth, (req, res) => {
  const jobId = Number(req.params.id);
  const tdId = Number(req.params.tdId);
  if (!Number.isFinite(jobId) || jobId <= 0 || !Number.isFinite(tdId) || tdId <= 0) {
    return res.status(400).json({ error: 'Invalid id' });
  }
  const jobRow = db.prepare('SELECT id, status, is_repeat_job, related_job_id FROM jobs WHERE id = ?').get(jobId);
  if (!jobRow) return res.status(404).json({ error: 'Job not found' });
  if (Number(jobRow.is_repeat_job) === 1 && jobRow.related_job_id) {
    const rel = db.prepare('SELECT status FROM jobs WHERE id = ?').get(jobRow.related_job_id);
    if (rel && String(rel.status) !== 'completed') {
      return res.status(400).json({
        error:
          'This repeat visit shares vehicle handover with the original job. Change test drives on the linked in-progress job instead.',
      });
    }
  }
  if (jobRow.status === 'completed') {
    return res.status(400).json({ error: 'Cannot change test drives on a completed job' });
  }
  const td = db.prepare('SELECT * FROM job_test_drives WHERE id = ? AND job_id = ?').get(tdId, jobId);
  if (!td) return res.status(404).json({ error: 'Test drive not found' });
  const canTd = req.admin.permissions?.can_log_test_drives;
  const isMgr = req.admin.permissions?.can_manage_team_members;
  if (!canTd && !isMgr) {
    return res.status(403).json({ error: 'You do not have permission to remove test drives' });
  }
  const isOwner = Number(td.admin_user_id) === Number(req.admin.id);
  if (!isMgr && !(canTd && isOwner)) {
    return res.status(403).json({ error: 'You can only remove test drives you logged' });
  }
  db.prepare('DELETE FROM job_test_drives WHERE id = ?').run(tdId);
  const job = fullJob(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(req.admin.is_mechanic ? stripJobForMechanic(job) : job);
});

jobsRouter.post('/:id/time-logs', requireAdminAuth, (req, res) => {
  const row = db.prepare('SELECT id, status FROM jobs WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Job not found' });
  if (row.status === 'completed') {
    return res.status(400).json({ error: 'Cannot add time logs to a completed job' });
  }
  if (req.admin.is_mechanic) {
    if (row.status !== 'in_progress') {
      return res.status(400).json({ error: 'Hours can only be logged while the job is In progress' });
    }
    if (!mechanicAssignedToJob(row.id, req.admin.id)) {
      return res.status(403).json({ error: 'You are not assigned to this job. Ask your supervisor to assign you.' });
    }
  }
  const hours = Number(req.body?.hours);
  if (!Number.isFinite(hours) || hours <= 0) return res.status(400).json({ error: 'hours must be a positive number' });
  const workedAtRaw = req.body?.worked_at != null ? String(req.body.worked_at).trim() : '';
  const workedAt = workedAtRaw || null;
  db.prepare(
    `INSERT INTO job_time_logs (job_id, admin_user_id, hours, notes, worked_at)
     VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))`,
  ).run(req.params.id, req.admin.id, hours, req.body?.notes ? String(req.body.notes).trim() : null, workedAt);
  syncLabourLinesForJob(req.params.id);
  res.status(201).json(fullJob(req.params.id));
});

jobsRouter.delete('/:id/time-logs/:logId', requireAdminAuth, (req, res) => {
  const jobRow = db.prepare('SELECT status FROM jobs WHERE id = ?').get(req.params.id);
  if (!jobRow) return res.status(404).json({ error: 'Job not found' });
  if (jobRow.status === 'completed') {
    return res.status(400).json({ error: 'Cannot change time logs on a completed job' });
  }
  const log = db.prepare('SELECT * FROM job_time_logs WHERE id = ? AND job_id = ?').get(req.params.logId, req.params.id);
  if (!log) return res.status(404).json({ error: 'Time log not found' });
  const isOwner = Number(log.admin_user_id) === Number(req.admin.id);
  if (!isOwner && !req.admin.permissions?.can_manage_team_members) {
    return res.status(403).json({ error: 'You can only remove your own time logs' });
  }
  db.prepare('DELETE FROM job_time_logs WHERE id = ?').run(req.params.logId);
  syncLabourLinesForJob(req.params.id);
  res.json(fullJob(req.params.id));
});

jobsRouter.post('/', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const { vehicle_id, customer_id, description, notes, order_number, odometer_in, odometer_out, fuel_in, fuel_out, valuables_in_vehicle, due_date, tasks } = req.body;
  const normalizedDescription = description != null ? String(description).trim() : '';
  if (normalizedDescription.length > JOB_DESCRIPTION_MAX_LEN) {
    return res.status(400).json({ error: `Job description must be ${JOB_DESCRIPTION_MAX_LEN} characters or fewer` });
  }
  if (!vehicle_id) return res.status(400).json({ error: 'vehicle_id is required' });
  if (!customer_id) return res.status(400).json({ error: 'customer_id is required (bill-to for this job)' });
  const is_repeat_job = req.body?.is_repeat_job === true || Number(req.body?.is_repeat_job) === 1;
  const standaloneRepeat =
    is_repeat_job && (req.body?.standalone_repeat === true || Number(req.body?.standalone_repeat) === 1);
  let related_job_id = null;
  if (is_repeat_job) {
    if (!isValidRepeatReason(String(req.body?.repeat_reason || ''))) {
      return res.status(400).json({ error: 'Choose why the car came back (repeat reason)' });
    }
    if (req.body.repeat_reason === 'other' && !String(req.body?.repeat_reason_notes || '').trim()) {
      return res.status(400).json({ error: 'Add a short note when the repeat reason is Other' });
    }
    const responsibleIds = parseResponsibleAdminUserIds(req.body?.responsible_admin_user_ids);
    if (!responsibleIds.length) {
      return res.status(400).json({ error: 'Choose at least one employee responsible for this repeat job' });
    }
    const peopleCheck = assertActiveAdminUsers(responsibleIds);
    if (!peopleCheck.ok) return res.status(400).json({ error: peopleCheck.error });
    if (!standaloneRepeat) {
      related_job_id = Number(req.body?.related_job_id);
      if (!Number.isFinite(related_job_id) || related_job_id <= 0) {
        return res.status(400).json({ error: 'related_job_id is required when creating a linked repeat job' });
      }
      const rel = db.prepare('SELECT id, status, is_repeat_job FROM jobs WHERE id = ?').get(related_job_id);
      if (!rel) return res.status(400).json({ error: 'Related job not found' });
      if (Number(rel.is_repeat_job) === 1) {
        return res.status(400).json({
          error: 'Link the repeat to the original workshop job, not to another repeat visit.',
        });
      }
      if (String(rel.status) === 'vehicle_released') {
        return res.status(400).json({
          error:
            'Cannot link a repeat job to a job with status Vehicle released. Set that job to In progress while the vehicle is in the workshop.',
        });
      }
      if (String(rel.status) === 'completed') {
        const oi = odometer_in != null && odometer_in !== '' ? Number(odometer_in) : NaN;
        if (!Number.isFinite(oi) || oi < 0) {
          return res.status(400).json({ error: 'Mileage in (km) is required when the related job is completed.' });
        }
        if (!fuel_in || !String(fuel_in).trim()) {
          return res.status(400).json({ error: 'Fuel in is required when the related job is completed.' });
        }
        const valStr = valuables_in_vehicle != null ? String(valuables_in_vehicle).trim() : '';
        if (!valStr) {
          return res.status(400).json({
            error: 'Valuables (checklist and/or notes) are required when the related job is completed.',
          });
        }
      }
    }
  }
  let job_number = is_repeat_job && related_job_id ? allocateRepeatJobNumber(related_job_id) : nextJobNumber();
  const insertJob = db.prepare(`
    INSERT INTO jobs (job_number, vehicle_id, customer_id, description, notes, order_number, odometer_in, odometer_out, fuel_in, fuel_out, valuables_in_vehicle, due_date, status, is_repeat_job, related_job_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?)
  `);
  let result;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      result = insertJob.run(
        job_number,
        vehicle_id,
        customer_id || null,
        normalizedDescription || null,
        notes || null,
        order_number != null && String(order_number).trim() !== '' ? String(order_number).trim() : null,
        odometer_in || null,
        odometer_out || null,
        fuel_in || null,
        fuel_out || null,
        valuables_in_vehicle || null,
        due_date || null,
        is_repeat_job ? 1 : 0,
        is_repeat_job && related_job_id ? related_job_id : null,
      );
      break;
    } catch (e) {
      const unique =
        is_repeat_job &&
        related_job_id &&
        e &&
        (e.code === 'SQLITE_CONSTRAINT_UNIQUE' || String(e?.message || '').toLowerCase().includes('unique'));
      if (unique && attempt < 7) {
        job_number = allocateRepeatJobNumber(related_job_id);
        continue;
      }
      throw e;
    }
  }
  const jobId = result.lastInsertRowid;
  if (is_repeat_job) {
    db.prepare('UPDATE jobs SET repeat_reason = ?, repeat_reason_notes = ? WHERE id = ?').run(
      String(req.body.repeat_reason),
      String(req.body?.repeat_reason_notes || '').trim().slice(0, 500) || null,
      jobId,
    );
    const savedPeople = replaceRepeatJobResponsibles(
      jobId,
      req.body?.responsible_admin_user_ids,
      req.admin?.id,
    );
    if (!savedPeople.ok) return res.status(400).json({ error: savedPeople.error });
    ensureRepeatJobCostInvoice(jobId, customer_id, vehicle_id);
    if (related_job_id) {
      const motherFull = db.prepare('SELECT * FROM jobs WHERE id = ?').get(related_job_id);
      if (motherFull) {
        syncMirroredRepeatJobsToMother(related_job_id, motherFull.status, motherFull);
      }
    }
  }
  if (Array.isArray(tasks) && tasks.length) {
    const ins = db.prepare('INSERT INTO job_tasks (job_id, description, sort_order, completed) VALUES (?, ?, ?, ?)');
    tasks.forEach((t, i) => {
      const desc = typeof t === 'string' ? t : (t.description || '');
      const completed = typeof t === 'object' && t !== null ? (t.completed ? 1 : 0) : 0;
      if (desc.trim()) ins.run(jobId, desc.trim(), i, completed);
    });
  }
  const out = fullJob(jobId);
  res.status(201).json(out);
});

jobsRouter.patch('/:id', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Job not found' });
  let relatedJobStatus = null;
  if (Number(row.is_repeat_job) === 1 && row.related_job_id) {
    const rel = db.prepare('SELECT status FROM jobs WHERE id = ?').get(row.related_job_id);
    relatedJobStatus = rel?.status != null ? String(rel.status) : null;
  }
  const suppressRepeatVisitHandover =
    Number(row.is_repeat_job) === 1 && relatedJobStatus != null && relatedJobStatus !== 'completed';

  let { status, customer_id, vehicle_id, description, notes, order_number, job_number, odometer_in, odometer_out, fuel_in, fuel_out, valuables_in_vehicle, due_date, completed_at, tasks } = req.body;
  if (job_number !== undefined) {
    const normalizedJobNumber = normalizeDocumentNumber(job_number);
    if (!normalizedJobNumber) {
      return res.status(400).json({ error: 'Job number is required' });
    }
    if (normalizedJobNumber !== row.job_number && isJobNumberTaken(normalizedJobNumber, req.params.id)) {
      return res.status(409).json({ error: `Job number "${normalizedJobNumber}" is already in use` });
    }
    if (normalizedJobNumber !== row.job_number) {
      bumpSequenceFromJobNumber(normalizedJobNumber);
    }
    job_number = normalizedJobNumber;
  }
  if (description !== undefined) {
    const normalizedDescription = description != null ? String(description).trim() : '';
    if (normalizedDescription.length > JOB_DESCRIPTION_MAX_LEN) {
      return res.status(400).json({ error: `Job description must be ${JOB_DESCRIPTION_MAX_LEN} characters or fewer` });
    }
    description = normalizedDescription;
  }
  if (
    String(row.status) === 'completed' &&
    (customer_id !== undefined || vehicle_id !== undefined)
  ) {
    return res.status(400).json({ error: 'Customer and vehicle cannot be changed once the job is completed' });
  }
  if (customer_id !== undefined) {
    const cid = Number(customer_id);
    if (!Number.isFinite(cid) || cid <= 0) return res.status(400).json({ error: 'Invalid customer_id' });
    const c = db.prepare('SELECT id FROM customers WHERE id = ?').get(cid);
    if (!c) return res.status(400).json({ error: 'Customer not found' });
    customer_id = cid;
  }
  if (vehicle_id !== undefined) {
    const vid = Number(vehicle_id);
    if (!Number.isFinite(vid) || vid <= 0) return res.status(400).json({ error: 'Invalid vehicle_id' });
    const v = db.prepare('SELECT id FROM vehicles WHERE id = ?').get(vid);
    if (!v) return res.status(400).json({ error: 'Vehicle not found' });
    vehicle_id = vid;
  }
  if (
    status !== undefined &&
    Number(row.is_repeat_job) === 1 &&
    row.related_job_id &&
    repeatStatusMirrorsMother(relatedJobStatus) &&
    String(status) !== String(row.status)
  ) {
    return res.status(400).json({
      error:
        'This repeat visit\'s status follows the linked job until that job is completed. Change status on the original job instead.',
    });
  }
  if (suppressRepeatVisitHandover) {
    odometer_in = undefined;
    odometer_out = undefined;
    fuel_in = undefined;
    fuel_out = undefined;
    valuables_in_vehicle = undefined;
  }
  const nextStatus = status ?? row.status;
  if (odometer_in !== undefined) {
    const prevOi = row.odometer_in;
    const oiChanged =
      (odometer_in == null && prevOi != null) ||
      (odometer_in != null && prevOi == null) ||
      (odometer_in != null && prevOi != null && Number(odometer_in) !== Number(prevOi));
    if (
      oiChanged &&
      (String(row.status) === 'vehicle_released' ||
        String(row.status) === 'completed' ||
        String(nextStatus) === 'vehicle_released' ||
        String(nextStatus) === 'completed')
    ) {
      return res.status(400).json({
        error: 'Mileage in cannot be changed after the vehicle is released or the job card is closed',
      });
    }
  }
  if (
    String(row.status) === 'completed' &&
    status !== undefined &&
    String(nextStatus) !== 'completed' &&
    !req.admin?.permissions?.can_reopen_completed_jobs
  ) {
    return res.status(403).json({ error: 'You do not have permission to reopen a completed job' });
  }
  if (
    status !== undefined &&
    Number(row.is_repeat_job) !== 1 &&
    (String(nextStatus) === 'vehicle_released' || String(nextStatus) === 'completed') &&
    String(row.status) !== String(nextStatus)
  ) {
    const repeatCheck = checkRepeatVisitsFinishedForMother(req.params.id, nextStatus);
    if (!repeatCheck.ok) return res.status(400).json({ error: repeatCheck.error });
  }
  if (
    status !== undefined &&
    String(nextStatus) === 'vehicle_released' &&
    String(row.status) !== 'vehicle_released'
  ) {
    const releaseCheck = checkVehicleReleasedAllowed(req.params.id, {
      odometer_out: odometer_out !== undefined ? odometer_out : undefined,
      fuel_out: fuel_out !== undefined ? fuel_out : undefined,
      tasks: Array.isArray(tasks) ? tasks : undefined,
    });
    if (!releaseCheck.ok) return res.status(400).json({ error: releaseCheck.error });
  }
  if (nextStatus === 'completed' && String(row.status) !== 'completed') {
    const payCheck = checkJobInvoiceFullyPaid(req.params.id, Number(row.is_repeat_job) === 1);
    if (!payCheck.ok) return res.status(400).json({ error: payCheck.error });
    const jobIdsToClose = [Number(req.params.id)];
    if (Number(row.is_repeat_job) !== 1) {
      const children = db
        .prepare(`SELECT id FROM jobs WHERE related_job_id = ? AND is_repeat_job = 1`)
        .all(req.params.id);
      jobIdsToClose.push(...children.map((c) => Number(c.id)));
    }
    try {
      for (const jid of jobIdsToClose) {
        if (Number.isFinite(jid) && jid > 0) deductOutstandingStockForJob(jid);
      }
    } catch (e) {
      return res.status(400).json({ error: e.message || 'Insufficient stock to complete this job' });
    }
  }
  try {
    db.prepare(`
    UPDATE jobs SET status = ?, customer_id = ?, vehicle_id = ?, job_number = ?, description = ?, notes = ?, order_number = ?, odometer_in = ?, odometer_out = ?, fuel_in = ?, fuel_out = ?, valuables_in_vehicle = ?, due_date = ?, completed_at = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(
    nextStatus,
    customer_id !== undefined ? customer_id : row.customer_id,
    vehicle_id !== undefined ? vehicle_id : row.vehicle_id,
    job_number !== undefined ? job_number : row.job_number,
    description !== undefined ? (description || null) : row.description,
    notes ?? row.notes,
    order_number !== undefined ? (order_number != null && String(order_number).trim() !== '' ? String(order_number).trim() : null) : row.order_number,
    odometer_in !== undefined ? odometer_in : row.odometer_in,
    odometer_out !== undefined ? odometer_out : row.odometer_out,
    fuel_in !== undefined ? fuel_in : row.fuel_in,
    fuel_out !== undefined ? fuel_out : row.fuel_out,
    valuables_in_vehicle !== undefined ? valuables_in_vehicle : row.valuables_in_vehicle,
    due_date ?? row.due_date,
    completed_at ?? row.completed_at,
    req.params.id
  );
  } catch (e) {
    if (e?.code === 'SQLITE_CONSTRAINT_UNIQUE' || String(e?.message || '').toLowerCase().includes('unique')) {
      return res.status(409).json({ error: 'That job number is already in use' });
    }
    throw e;
  }
  if (customer_id !== undefined || vehicle_id !== undefined) {
    const latest = db.prepare('SELECT customer_id, vehicle_id FROM jobs WHERE id = ?').get(req.params.id);
    db.prepare(
      `UPDATE invoices
       SET customer_id = ?, vehicle_id = ?, updated_at = datetime('now')
       WHERE job_id = ?`,
    ).run(latest.customer_id, latest.vehicle_id, req.params.id);
  }
  if (nextStatus === 'vehicle_released' && row.status !== 'vehicle_released') {
    db.prepare(
      `UPDATE jobs SET vehicle_released_at = COALESCE(vehicle_released_at, datetime('now')), updated_at = datetime('now') WHERE id = ?`,
    ).run(req.params.id);
  }
  applyLabourCostFreezeSideEffects(req.params.id);
  if (Array.isArray(tasks)) {
    db.prepare('DELETE FROM job_tasks WHERE job_id = ?').run(req.params.id);
    if (tasks.length) {
      const ins = db.prepare('INSERT INTO job_tasks (job_id, description, sort_order, completed) VALUES (?, ?, ?, ?)');
      tasks.forEach((t, i) => {
        const desc = typeof t === 'string' ? t : (t.description || '');
        const completed = typeof t === 'object' && t !== null ? (t.completed ? 1 : 0) : 0;
        if (desc.trim()) ins.run(req.params.id, desc.trim(), i, completed);
      });
    }
  }
  syncLabourLinesForJob(req.params.id);
  const motherFresh = db.prepare('SELECT * FROM jobs WHERE id = ?').get(req.params.id);
  syncMirroredRepeatJobsToMother(req.params.id, row.status, motherFresh);
  const updated = fullJob(req.params.id);
  res.json(updated);
});

function nextQuoteNumber() {
  const row = db.prepare('SELECT value FROM sequences WHERE name = ?').get('quote_number');
  const next = (row?.value ?? QUOTE_SEQUENCE_BASELINE) + 1;
  db.prepare('UPDATE sequences SET value = ? WHERE name = ?').run(next, 'quote_number');
  return `QUO-${next}`;
}

/** Internal zero-revenue invoice so LPO/IPR and labour cost sync can attach to repeat jobs. */
function ensureRepeatJobCostInvoice(jobId, customerId, vehicleId) {
  const jid = Number(jobId);
  if (!Number.isFinite(jid) || jid <= 0) return;
  const existing = db.prepare(`SELECT id FROM invoices WHERE job_id = ? AND type = 'invoice'`).get(jid);
  if (existing) return;
  const invoice_number = invoiceNumberForJobOrNext(jid);
  const taxRate = 0.16;
  const result = db
    .prepare(
      `
    INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, tax_rate, status)
    VALUES (?, ?, ?, ?, 'invoice', ?, 'draft')
  `,
    )
    .run(invoice_number, jid, customerId, vehicleId, taxRate);
  const invId = result.lastInsertRowid;
  db.prepare(`UPDATE invoices SET subtotal = 0, tax_amount = 0, total = 0 WHERE id = ?`).run(invId);
  syncLabourLinesForJob(jid);
}

jobsRouter.post('/:id/quote', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const job = loadJobForCardRules(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const intakeCheck = checkJobIntakeHandover(job);
  if (!intakeCheck.ok) return res.status(400).json({ error: intakeCheck.error });
  if (Number(job.is_repeat_job) === 1) {
    return res.status(400).json({ error: 'Repeat jobs do not use customer quotes' });
  }
  const existing = db.prepare('SELECT id FROM invoices WHERE job_id = ? AND type = ?').get(req.params.id, 'quote');
  if (existing) return res.status(400).json({ error: 'This job already has a quote' });
  const quote_number = nextQuoteNumber();
  const taxRate = 0.16;
  const result = db.prepare(`
    INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, tax_rate)
    VALUES (?, ?, ?, ?, 'quote', ?)
  `).run(quote_number, req.params.id, job.customer_id, job.vehicle_id, taxRate);
  const invId = result.lastInsertRowid;
  db.prepare('UPDATE invoices SET subtotal = 0, tax_amount = 0, total = 0 WHERE id = ?').run(invId);
  syncLabourLinesForJob(req.params.id);
  const row = db.prepare(`
    SELECT i.*, c.name as customer_name, v.registration
    FROM invoices i JOIN customers c ON i.customer_id = c.id LEFT JOIN vehicles v ON i.vehicle_id = v.id
    WHERE i.id = ?
  `).get(invId);
  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id').all(invId);
  res.status(201).json({ ...row, items });
});

/** Tick / untick "Vehicle tested" for the whole job (shown next to the quote total). */
jobsRouter.patch('/:id/vehicle-tested', requireAdminAuth, (req, res) => {
  const job = db.prepare('SELECT id FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (req.body?.done) {
    const by = req.admin?.display_name || req.admin?.username || null;
    db.prepare(
      "UPDATE jobs SET vehicle_tested_at = COALESCE(vehicle_tested_at, datetime('now')), vehicle_tested_by = COALESCE(vehicle_tested_by, ?) WHERE id = ?",
    ).run(by, job.id);
  } else {
    db.prepare('UPDATE jobs SET vehicle_tested_at = NULL, vehicle_tested_by = NULL WHERE id = ?').run(job.id);
  }
  const row = db.prepare('SELECT vehicle_tested_at, vehicle_tested_by FROM jobs WHERE id = ?').get(job.id);
  res.json(row);
});

/** Move customer-approved quote lines onto the job invoice (catches up items approved before the invoice existed). */
jobsRouter.post('/:id/invoice/move-approved-quote-lines', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const job = loadJobForCardRules(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const intakeCheck = checkJobIntakeHandover(job);
  if (!intakeCheck.ok) return res.status(400).json({ error: intakeCheck.error });
  const invoice = db.prepare("SELECT id FROM invoices WHERE job_id = ? AND type = 'invoice'").get(req.params.id);
  if (!invoice) return res.status(400).json({ error: 'Create an invoice for this job first' });
  const moved = moveApprovedQuoteLinesToInvoice(req.params.id);
  res.json({ moved });
});

jobsRouter.post('/:id/invoice', requireAdminAuth, (req, res) => {
  if (!assertNotMechanic(req, res)) return;
  const job = loadJobForCardRules(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const intakeCheck = checkJobIntakeHandover(job);
  if (!intakeCheck.ok) return res.status(400).json({ error: intakeCheck.error });
  if (Number(job.is_repeat_job) === 1) {
    return res.status(400).json({ error: 'Repeat jobs use the internal cost document created with the job' });
  }
  const existing = db.prepare('SELECT id FROM invoices WHERE job_id = ? AND type = ?').get(req.params.id, 'invoice');
  if (existing) return res.status(400).json({ error: 'This job already has an invoice' });
  const invoice_number = invoiceNumberForJobOrNext(req.params.id);
  const taxRate = 0.16;
  const result = db.prepare(`
    INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, tax_rate)
    VALUES (?, ?, ?, ?, 'invoice', ?)
  `).run(invoice_number, req.params.id, job.customer_id, job.vehicle_id, taxRate);
  const invId = result.lastInsertRowid;
  db.prepare('UPDATE invoices SET subtotal = 0, tax_amount = 0, total = 0 WHERE id = ?').run(invId);
  syncLabourLinesForJob(req.params.id);
  // Items the customer already approved on the quote come straight across.
  moveApprovedQuoteLinesToInvoice(req.params.id);
  const row = db.prepare(`
    SELECT i.*, c.name as customer_name, v.registration
    FROM invoices i JOIN customers c ON i.customer_id = c.id LEFT JOIN vehicles v ON i.vehicle_id = v.id
    WHERE i.id = ?
  `).get(invId);
  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id').all(invId);
  res.status(201).json({ ...row, items });
});
