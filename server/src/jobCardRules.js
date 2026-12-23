import { db } from './db.js';

const INTAKE_HANDOVER_MESSAGE =
  'Record mileage in, fuel in, and valuables in the Mileage & fuel section before using quotes, invoices, or LPOs/IPRs.';

/**
 * Historic / imported jobs (e.g. MechanicDesk) often lack mileage-in / fuel-in / valuables,
 * but already have quotes or invoices. Allow billing docs for those without inventing intake data.
 * New open workshop jobs still need intake before the first quote/invoice.
 */
export function isHistoricBillingExempt(jobRow) {
  if (!jobRow) return false;
  const status = String(jobRow.status || '');
  if (status === 'completed' || status === 'cancelled') return true;
  const jobId = jobRow.id != null ? Number(jobRow.id) : NaN;
  if (!Number.isFinite(jobId)) return false;
  const hasBillingDoc = db
    .prepare(`SELECT 1 AS ok FROM invoices WHERE job_id = ? LIMIT 1`)
    .get(jobId);
  return Boolean(hasBillingDoc);
}

function repeatVisitHandoverSuppressed(jobRow) {
  if (Number(jobRow?.is_repeat_job) !== 1) return false;
  const relId = jobRow.related_job_id != null ? Number(jobRow.related_job_id) : 0;
  if (!Number.isFinite(relId) || relId <= 0) return false;
  return String(jobRow?.related_job_status) !== 'completed';
}

function intakeHandoverRow(jobRow) {
  if (!jobRow) return null;
  if (repeatVisitHandoverSuppressed(jobRow) && jobRow.related_job_id) {
    return db
      .prepare('SELECT odometer_in, fuel_in, valuables_in_vehicle FROM jobs WHERE id = ?')
      .get(jobRow.related_job_id);
  }
  return jobRow;
}

export function checkJobIntakeHandover(jobRow) {
  if (isHistoricBillingExempt(jobRow)) {
    return { ok: true };
  }
  const row = intakeHandoverRow(jobRow);
  if (!row) {
    return { ok: false, error: INTAKE_HANDOVER_MESSAGE };
  }
  const oi = row.odometer_in != null && row.odometer_in !== '' ? Number(row.odometer_in) : NaN;
  if (!Number.isFinite(oi) || oi < 0) {
    return { ok: false, error: INTAKE_HANDOVER_MESSAGE };
  }
  if (!row.fuel_in || !String(row.fuel_in).trim()) {
    return { ok: false, error: INTAKE_HANDOVER_MESSAGE };
  }
  const valStr = row.valuables_in_vehicle != null ? String(row.valuables_in_vehicle).trim() : '';
  if (!valStr) {
    return { ok: false, error: INTAKE_HANDOVER_MESSAGE };
  }
  return { ok: true };
}

export function loadJobForCardRules(jobId) {
  return db
    .prepare(
      `
    SELECT j.*, r.status AS related_job_status
    FROM jobs j
    LEFT JOIN jobs r ON r.id = j.related_job_id
    WHERE j.id = ?
  `,
    )
    .get(jobId);
}

export function countUnfinalizedLpoIprForJob(jobId) {
  const invoices = db.prepare(`SELECT id FROM invoices WHERE job_id = ? AND type = 'invoice'`).all(jobId);
  let count = 0;
  for (const inv of invoices) {
    count += Number(
      db.prepare(`SELECT COUNT(*) AS c FROM lpos WHERE invoice_id = ? AND COALESCE(finalized, 0) = 0`).get(inv.id)?.c,
    ) || 0;
    count += Number(
      db.prepare(`SELECT COUNT(*) AS c FROM iprs WHERE invoice_id = ? AND COALESCE(finalized, 0) = 0`).get(inv.id)?.c,
    ) || 0;
  }
  return count;
}

export function checkAllLpoIprFinalizedForJob(jobId) {
  const count = countUnfinalizedLpoIprForJob(jobId);
  if (count > 0) {
    return {
      ok: false,
      error:
        'All LPOs and IPRs must be finalised (with every part marked received) before the vehicle can be released.',
    };
  }
  return { ok: true };
}

const EXIT_READINGS_MESSAGE =
  'Record mileage out and fuel out in the Mileage & fuel section before the vehicle can be released.';
const TASKS_COMPLETE_MESSAGE = 'Mark all job tasks as complete before the vehicle can be released.';

export function checkJobExitReadingsForRelease(jobRow, overrides = {}) {
  const odometer_out =
    overrides.odometer_out !== undefined ? overrides.odometer_out : jobRow?.odometer_out;
  const fuel_out = overrides.fuel_out !== undefined ? overrides.fuel_out : jobRow?.fuel_out;
  const oo = odometer_out != null && odometer_out !== '' ? Number(odometer_out) : NaN;
  if (!Number.isFinite(oo) || oo < 0) {
    return { ok: false, error: EXIT_READINGS_MESSAGE };
  }
  if (!fuel_out || !String(fuel_out).trim()) {
    return { ok: false, error: EXIT_READINGS_MESSAGE };
  }
  return { ok: true };
}

function taskMarkedComplete(t) {
  if (typeof t === 'object' && t !== null) {
    return Number(t.completed) === 1 || t.completed === true;
  }
  return false;
}

export function checkAllJobTasksCompleteForJob(jobId, pendingTasks) {
  if (Array.isArray(pendingTasks)) {
    const incomplete = pendingTasks.some((t) => {
      if (typeof t === 'string') return true;
      const desc = t?.description != null ? String(t.description).trim() : '';
      if (!desc) return false;
      return !taskMarkedComplete(t);
    });
    if (incomplete) return { ok: false, error: TASKS_COMPLETE_MESSAGE };
    return { ok: true };
  }
  const incomplete =
    Number(
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM job_tasks WHERE job_id = ? AND COALESCE(completed, 0) = 0`,
        )
        .get(jobId)?.c,
    ) || 0;
  if (incomplete > 0) {
    return { ok: false, error: TASKS_COMPLETE_MESSAGE };
  }
  return { ok: true };
}

/**
 * A mother job's repeat visits follow its status, so releasing or completing the mother would also
 * release / complete unfinished rework. Block that until every open repeat visit is finished:
 * all tasks ticked and all LPOs / IPRs finalised.
 */
export function checkRepeatVisitsFinishedForMother(motherId, nextStatus) {
  const children = db
    .prepare(
      `SELECT id, job_number, status FROM jobs
       WHERE related_job_id = ? AND is_repeat_job = 1 AND status NOT IN ('completed', 'cancelled')
       ORDER BY id`,
    )
    .all(motherId);
  const problems = [];
  for (const c of children) {
    const openTasks =
      Number(
        db.prepare('SELECT COUNT(*) AS c FROM job_tasks WHERE job_id = ? AND COALESCE(completed, 0) = 0').get(c.id)?.c,
      ) || 0;
    const openDocs = countUnfinalizedLpoIprForJob(c.id);
    const bits = [];
    if (openTasks) bits.push(`${openTasks} task${openTasks === 1 ? '' : 's'} not done`);
    if (openDocs) bits.push(`${openDocs} LPO/IPR not finalised`);
    if (bits.length) problems.push({ id: c.id, job_number: c.job_number, open_tasks: openTasks, open_lpo_ipr: openDocs, text: `${c.job_number}: ${bits.join(', ')}` });
  }
  if (!problems.length) return { ok: true, problems };
  const verb = String(nextStatus) === 'completed' ? 'completing' : 'releasing';
  return {
    ok: false,
    problems,
    error: `Finish the repeat visit${problems.length === 1 ? '' : 's'} linked to this job before ${verb} it (${problems
      .map((p) => p.text)
      .join('; ')}). Repeat visits follow this job's status, so they would be closed too.`,
  };
}

/** Combined gates for transitioning a job to vehicle_released. */
export function checkVehicleReleasedAllowed(jobId, overrides = {}) {
  const reasons = [];
  const lpoCheck = checkAllLpoIprFinalizedForJob(jobId);
  if (!lpoCheck.ok) reasons.push(lpoCheck.error);
  const job = loadJobForCardRules(jobId);
  const exitCheck = checkJobExitReadingsForRelease(job, overrides);
  if (!exitCheck.ok) reasons.push(exitCheck.error);
  const tasksCheck = checkAllJobTasksCompleteForJob(jobId, overrides.tasks);
  if (!tasksCheck.ok) reasons.push(tasksCheck.error);
  if (reasons.length) return { ok: false, error: reasons.join(' ') };
  return { ok: true };
}

export function checkJobInvoiceFullyPaid(jobId, isRepeatJob = false) {
  if (Number(isRepeatJob) === 1) return { ok: true };
  const inv = db.prepare(`SELECT id, total, type FROM invoices WHERE job_id = ? AND type = 'invoice'`).get(jobId);
  if (!inv) {
    return { ok: false, error: 'Create and fully pay the job invoice before marking the job complete.' };
  }
  const total = Number(inv.total) || 0;
  if (total <= 0) return { ok: true };
  const paid =
    Number(db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM invoice_payments WHERE invoice_id = ?').get(inv.id)?.s) ||
    0;
  if (paid + 0.009 < total) {
    const balance = Math.round((total - paid) * 100) / 100;
    return {
      ok: false,
      error: `The invoice must be fully paid before completing the job (outstanding balance: KES ${balance.toLocaleString()}).`,
    };
  }
  return { ok: true };
}

export function checkInvoicePdfAllowedForJobStatus(status) {
  const s = String(status || '');
  if (s === 'vehicle_released' || s === 'completed') return { ok: true };
  return {
    ok: false,
    error: 'Change the job status to Vehicle released before you can download the invoice PDF.',
  };
}

export function assertJobIntakeHandoverForJobId(jobId, res) {
  const job = loadJobForCardRules(jobId);
  if (!job) {
    res.status(404).json({ error: 'Job not found' });
    return false;
  }
  const check = checkJobIntakeHandover(job);
  if (!check.ok) {
    res.status(400).json({ error: check.error });
    return false;
  }
  return true;
}

export function assertJobIntakeHandoverForInvoiceId(invoiceId, res) {
  const inv = db.prepare('SELECT job_id FROM invoices WHERE id = ?').get(invoiceId);
  if (!inv?.job_id) return true;
  return assertJobIntakeHandoverForJobId(inv.job_id, res);
}
