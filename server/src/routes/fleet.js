import { Router } from 'express';
import { db } from '../db.js';
import { fleetConfig, requireFleetAccess } from '../fleetAccess.js';
import { normaliseRegistration } from '../registrationPlate.js';

export const fleetRouter = Router();

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function uniqueWork(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const text = String(item || '').trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function workDescriptions(jobId) {
  const tasks = db
    .prepare('SELECT description FROM job_tasks WHERE job_id = ? ORDER BY sort_order, id')
    .all(jobId)
    .map((row) => row.description);

  const linesFor = (type, onlyApproved) =>
    db
      .prepare(
        `SELECT ii.description
         FROM invoice_items ii
         JOIN invoices i ON i.id = ii.invoice_id
         WHERE i.job_id = ? AND i.type = ?
           AND LOWER(COALESCE(ii.type, '')) NOT IN ('header', 'labour')
           ${onlyApproved ? 'AND COALESCE(ii.approved, 0) = 1' : ''}
         ORDER BY ii.sort_order, ii.id`,
      )
      .all(jobId, type)
      .map((row) => row.description);

  const fromInvoice = linesFor('invoice', false);
  const lines = fromInvoice.length ? fromInvoice : linesFor('quote', true);
  return uniqueWork([...tasks, ...lines]);
}

function latestInvoice(jobId) {
  return db
    .prepare(
      `SELECT invoice_number, total
       FROM invoices
       WHERE job_id = ? AND type = 'invoice'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
    )
    .get(jobId);
}

function fleetVehicles(customerIds) {
  const placeholders = customerIds.map(() => '?').join(',');
  return db
    .prepare(
      `SELECT v.id, v.registration, v.make, v.model, v.year,
              v.next_service_km, v.next_service_date, v.updated_at
       FROM vehicles v
       WHERE v.customer_id IN (${placeholders})
          OR v.id IN (SELECT j.vehicle_id FROM jobs j WHERE j.customer_id IN (${placeholders}))`,
    )
    .all(...customerIds, ...customerIds);
}

/**
 * Read-only maintenance history for the hire-car backend.
 * Looks up hire-fleet vehicles by number plate. Does not create or change anything.
 */
fleetRouter.get('/maintenance', requireFleetAccess, (req, res) => {
  const raw = Array.isArray(req.query.registration) ? req.query.registration[0] : req.query.registration;
  const plate = normaliseRegistration(raw);
  if (!plate || String(raw ?? '').trim().length > 40) {
    return res.status(400).json({ error: 'registration is required' });
  }

  const { customerIds } = fleetConfig();
  const matches = fleetVehicles(customerIds).filter((vehicle) => normaliseRegistration(vehicle.registration) === plate);
  if (!matches.length) return res.json({ found: false, jobs: [] });

  const byNewest = (a, b) => {
    const byDate = String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    if (byDate !== 0) return byDate;
    return Number(b.id) - Number(a.id);
  };
  const header = [...matches].sort(byNewest)[0];
  const serviceSource = [...matches]
    .filter((vehicle) => vehicle.next_service_km != null || vehicle.next_service_date)
    .sort(byNewest)[0];

  const vehicleIds = matches.map((vehicle) => vehicle.id);
  const jobPlaceholders = vehicleIds.map(() => '?').join(',');
  const jobs = db
    .prepare(
      `SELECT id, job_number, status, description, created_at, completed_at, vehicle_released_at,
              odometer_in, odometer_out
       FROM jobs
       WHERE vehicle_id IN (${jobPlaceholders})
       ORDER BY created_at DESC, id DESC`,
    )
    .all(...vehicleIds);

  res.json({
    found: true,
    registration: header.registration,
    make: header.make || null,
    model: header.model || null,
    year: header.year != null ? Number(header.year) : null,
    next_service: {
      km: serviceSource?.next_service_km != null ? Number(serviceSource.next_service_km) : null,
      date: serviceSource?.next_service_date || null,
    },
    jobs: jobs.map((job) => {
      const invoice = latestInvoice(job.id);
      return {
        job_number: job.job_number,
        status: job.status,
        description: job.description || null,
        date_in: job.created_at,
        date_out: job.completed_at || job.vehicle_released_at || null,
        odometer_in: job.odometer_in != null ? Number(job.odometer_in) : null,
        odometer_out: job.odometer_out != null ? Number(job.odometer_out) : null,
        work: workDescriptions(job.id),
        invoice_number: invoice?.invoice_number ?? null,
        invoice_total: invoice ? round2(invoice.total) : null,
      };
    }),
  });
});
