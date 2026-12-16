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
        // The car left the workshop when it was released; "completed" can be days later (invoice paid).
        date_out: job.vehicle_released_at || job.completed_at || null,
        odometer_in: job.odometer_in != null ? Number(job.odometer_in) : null,
        odometer_out: job.odometer_out != null ? Number(job.odometer_out) : null,
        work: workDescriptions(job.id),
        invoice_number: invoice?.invoice_number ?? null,
        invoice_total: invoice ? round2(invoice.total) : null,
      };
    }),
  });
});

/** Job statuses that free a hire car again (Homer, 14 Dec 2026: free once the vehicle is released, paid or not). */
const FREE_STATUSES = ['vehicle_released', 'completed', 'cancelled'];
const MAX_PLATES = 200;
/** Readings above this are typos, not odometers. */
const MAX_KM = 2000000;

/** Every odometer reading the workshop has for these vehicles: check-in, check-out and test drives. */
function odometerReadings(vehicleIds) {
  if (!vehicleIds.length) return [];
  const ph = vehicleIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT j.vehicle_id, j.job_number, j.odometer_in AS km, j.created_at AS at, 'check-in' AS source
         FROM jobs j WHERE j.vehicle_id IN (${ph}) AND j.odometer_in IS NOT NULL
       UNION ALL
       SELECT j.vehicle_id, j.job_number, j.odometer_out, COALESCE(j.vehicle_released_at, j.completed_at, j.updated_at), 'check-out'
         FROM jobs j WHERE j.vehicle_id IN (${ph}) AND j.odometer_out IS NOT NULL
       UNION ALL
       SELECT j.vehicle_id, j.job_number, t.odometer, t.created_at, 'test drive'
         FROM job_test_drives t JOIN jobs j ON j.id = t.job_id WHERE j.vehicle_id IN (${ph})`,
    )
    .all(...vehicleIds, ...vehicleIds, ...vehicleIds);
  return rows.filter((r) => Number(r.km) > 0 && Number(r.km) < MAX_KM);
}

/**
 * Status of hire cars for the hire site (read-only, hire-desk key):
 *  - in_workshop: the car has a job card that is still open (not released, completed or cancelled), so it must
 *    not be hired;
 *  - odometer: the highest reading the workshop has (test drives, check-in, check-out), with when and where from.
 * ?plates=KCH310S,KCE254P (the hire site's own list, which is the master list): those plates, whoever the workshop
 * has them under. Without plates: every car of the fleet customers (HIRE_FLEET_CUSTOMER_IDS).
 * One entry per number plate.
 */
fleetRouter.get('/status', requireFleetAccess, (req, res) => {
  const rawPlates = Array.isArray(req.query.plates) ? req.query.plates.join(',') : String(req.query.plates || '');
  const wanted = new Set(rawPlates.split(',').map(normaliseRegistration).filter(Boolean));
  if (wanted.size > MAX_PLATES) return res.status(400).json({ error: `At most ${MAX_PLATES} plates` });
  const { customerIds } = fleetConfig();
  const candidates = wanted.size
    ? db
        .prepare('SELECT id, registration FROM vehicles WHERE registration IS NOT NULL')
        .all()
        .filter((v) => wanted.has(normaliseRegistration(v.registration)))
    : fleetVehicles(customerIds);
  const byPlate = new Map();
  for (const v of candidates) {
    const plate = normaliseRegistration(v.registration);
    if (!plate) continue;
    const entry = byPlate.get(plate) || { registration: v.registration, ids: [] };
    entry.ids.push(v.id);
    byPlate.set(plate, entry);
  }
  const allIds = [...byPlate.values()].flatMap((e) => e.ids);
  const ph = allIds.map(() => '?').join(',');
  const openJobs = allIds.length
    ? db
        .prepare(
          `SELECT vehicle_id, job_number, COALESCE(status, 'in_progress') AS status, created_at, due_date
           FROM jobs WHERE vehicle_id IN (${ph}) AND COALESCE(status, 'in_progress') NOT IN (${FREE_STATUSES.map(() => '?').join(',')})
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...allIds, ...FREE_STATUSES)
    : [];
  const readings = odometerReadings(allIds);

  const vehicles = [...byPlate.entries()].map(([plate, e]) => {
    const ids = new Set(e.ids);
    const jobs = openJobs.filter((j) => ids.has(j.vehicle_id));
    const best = readings
      .filter((r) => ids.has(r.vehicle_id))
      .sort((a, b) => Number(b.km) - Number(a.km) || String(b.at).localeCompare(String(a.at)))[0];
    return {
      registration: e.registration,
      plate,
      in_workshop: jobs.length > 0,
      jobs: jobs.map((j) => ({ job_number: j.job_number, status: j.status, since: j.created_at, due_date: j.due_date || null })),
      odometer: best ? { km: Number(best.km), at: best.at || null, source: best.source, job_number: best.job_number } : null,
    };
  });
  res.json({ generated_at: new Date().toISOString(), vehicles });
});
