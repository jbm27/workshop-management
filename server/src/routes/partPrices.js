import { Router } from 'express';
import { db } from '../db.js';
import { requireAdminAuth } from '../auth.js';
import { searchPartPrices } from '../partPrices.js';

export const partPricesRouter = Router();

/**
 * GET /api/part-prices?q=front brake pads&invoice_id=12  (or vehicle_id / job_id, or make & model)
 * Estimated prices from what we charged last time, grouped by supplier.
 */
partPricesRouter.get('/', requireAdminAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ query: q, options: [] });
  let make = String(req.query.make || '');
  let model = String(req.query.model || '');
  let vehicleId = parseInt(req.query.vehicle_id, 10) || null;
  if (!vehicleId && req.query.invoice_id) {
    const inv = db.prepare('SELECT i.vehicle_id, j.vehicle_id AS job_vehicle FROM invoices i LEFT JOIN jobs j ON j.id = i.job_id WHERE i.id = ?').get(req.query.invoice_id);
    vehicleId = inv?.job_vehicle || inv?.vehicle_id || null;
  }
  if (!vehicleId && req.query.job_id) vehicleId = db.prepare('SELECT vehicle_id FROM jobs WHERE id = ?').get(req.query.job_id)?.vehicle_id || null;
  if (vehicleId && !make) {
    const v = db.prepare('SELECT make, model FROM vehicles WHERE id = ?').get(vehicleId);
    make = v?.make || '';
    model = v?.model || '';
  }
  const out = searchPartPrices({
    q,
    make,
    model,
    includeOther: req.query.include_other === '1',
    includeOtherModels: req.query.include_other_models === '1',
  });
  res.json({ ...out, vehicle: [make, model].filter(Boolean).join(' ') });
});
