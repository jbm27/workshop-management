import { Router } from 'express';
import { db } from '../db.js';
import { isHeaderLine } from '../invoiceLineSections.js';
import { refreshInvoiceTotalsFromLineItems } from '../jobInvoiceLabour.js';
import { attachInvoiceLineProgress } from '../invoiceLineProgress.js';
import { moveApprovedQuoteLinesToInvoice } from '../quoteToInvoice.js';
import { config } from '../config.js';
import { sendInvoicePdf } from './invoices.js';
import crypto from 'crypto';
import { hashPassword, verifyPassword } from '../auth.js';

/** How customers can pay (shown in the portal next to an invoice balance). */
function paymentDetails() {
  const c = config.company;
  return {
    mpesa_till: c.mpesa?.tillNumber || null,
    bank: c.bank ? { name: c.bank.name, branch: c.bank.branch, account_name: c.legalName, account_number: c.bank.accountNumber, swift_code: c.bank.swiftCode } : null,
    terms: c.paymentTerms || null,
  };
}

/** Can the customer download this quote / invoice as a PDF yet? (Job invoices follow the same rule as staff.) */
/**
 * Customers may only download a job's invoice once staff have set the job to Completed, so they never
 * get a half-finished invoice. Quotes, and invoices not tied to a job, can always be downloaded.
 */
function pdfAvailable(inv) {
  if (!inv) return false;
  if (inv.type !== 'invoice' || !inv.job_id) return true;
  const job = db.prepare('SELECT status FROM jobs WHERE id = ?').get(inv.job_id);
  return job?.status === 'completed';
}
const INVOICE_NOT_READY = 'Your invoice can be downloaded once the job has been completed.';

/** Default service interval used for an estimate when staff have not set the next service themselves. */
const SERVICE_INTERVAL_KM = 10000;
const SERVICE_INTERVAL_MONTHS = 6;

/**
 * Next service due for a vehicle: what staff set on the vehicle, otherwise an estimate from the
 * last finished job (odometer + 10,000 km / date + 6 months). Null when there is nothing to go on.
 */
function nextServiceFor(vehicle, jobs) {
  if (vehicle.next_service_km != null || vehicle.next_service_date) {
    return { km: vehicle.next_service_km ?? null, date: vehicle.next_service_date || null, estimated: false };
  }
  const finished = jobs
    .filter((j) => j.status === 'completed' || j.status === 'vehicle_released')
    .sort((a, b) => String(b.completed_at || b.created_at).localeCompare(String(a.completed_at || a.created_at)));
  const last = finished[0];
  if (!last) return null;
  const odo = Number(last.odometer_out ?? last.odometer_in);
  const base = new Date(`${String(last.completed_at || last.created_at).replace(' ', 'T')}Z`);
  let date = null;
  if (!Number.isNaN(base.getTime())) {
    base.setUTCMonth(base.getUTCMonth() + SERVICE_INTERVAL_MONTHS);
    date = base.toISOString().slice(0, 10);
  }
  return { km: Number.isFinite(odo) && odo > 0 ? odo + SERVICE_INTERVAL_KM : null, date, estimated: true };
}

/** Vehicles the customer owns or has had work done on. */
function customerVehicles(customerId) {
  return db
    .prepare(`
      SELECT v.id, v.registration, v.make, v.model, v.year, v.next_service_km, v.next_service_date
      FROM vehicles v
      WHERE v.customer_id = ? OR v.id IN (SELECT vehicle_id FROM jobs WHERE customer_id = ?)
      ORDER BY v.registration
    `)
    .all(customerId, customerId);
}

function vehicleJobsForCustomer(vehicleId, customerId) {
  return db
    .prepare(`
      SELECT id, job_number, status, description, created_at, completed_at, odometer_in, odometer_out, is_repeat_job
      FROM jobs WHERE vehicle_id = ? AND customer_id = ?
      ORDER BY created_at DESC
    `)
    .all(vehicleId, customerId);
}

/** Short summary of what was done on a job: the invoice's item lines, or the approved quote lines. */
function jobWorkSummary(jobId) {
  const pick = (type, onlyApproved) =>
    db
      .prepare(`
        SELECT ii.description FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id
        WHERE i.job_id = ? AND i.type = ? AND COALESCE(ii.type, '') NOT IN ('header', 'labour')
          ${onlyApproved ? 'AND COALESCE(ii.approved, 0) = 1' : ''}
        ORDER BY ii.sort_order, ii.id
      `)
      .all(jobId, type)
      .map((r) => r.description)
      .filter(Boolean);
  const fromInvoice = pick('invoice', false);
  return fromInvoice.length ? fromInvoice : pick('quote', true);
}

export const customerPortalRouter = Router();

/* ---------- Portal PIN ----------
 * The first time a customer opens their link they choose a PIN (4 digits, or 6 if they prefer).
 * After that the link only works with the PIN. A correct PIN gives a session (12 hours, or 90 days
 * with "keep me logged in"), sent back in the X-Portal-Session header (or ?s= on PDF links).
 * There's no limit on tries; each wrong PIN just waits a moment before answering.
 */
const SESSION_SHORT_H = 12;
const SESSION_LONG_DAYS = 90;

function pinOk(pin) {
  return /^(\d{4}|\d{6})$/.test(String(pin || ''));
}

function newPortalSession(customerId, remember) {
  const token = crypto.randomBytes(32).toString('hex');
  const ms = remember ? SESSION_LONG_DAYS * 86400000 : SESSION_SHORT_H * 3600000;
  const expires = new Date(Date.now() + ms).toISOString().replace('T', ' ').slice(0, 19);
  db.prepare('INSERT INTO portal_sessions (token, customer_id, expires_at) VALUES (?, ?, ?)').run(token, customerId, expires);
  db.prepare("UPDATE customers SET portal_last_login_at = datetime('now') WHERE id = ?").run(customerId);
  db.prepare("DELETE FROM portal_sessions WHERE expires_at < datetime('now')").run();
  return { session: token, expires_at: expires };
}

function sessionValidFor(customer, sessionToken) {
  if (!sessionToken) return false;
  const row = db
    .prepare("SELECT 1 FROM portal_sessions WHERE token = ? AND customer_id = ? AND expires_at > datetime('now')")
    .get(String(sessionToken), customer.id);
  return !!row;
}

/** Who this link is for and whether a PIN has been set (no private details). */
customerPortalRouter.get('/:token/auth-status', (req, res) => {
  const c = findCustomerByToken(req.params.token);
  if (!c) return res.status(404).json({ error: 'Customer not found' });
  res.json({
    name: c.company_name || c.name,
    pin_set: !!c.portal_pin_hash,
    pin_length: c.portal_pin_length || 4,
    logged_in: sessionValidFor(c, req.get('X-Portal-Session')),
  });
});

/**
 * First visit: the customer signs up with their name (phone / email optional) and chooses their PIN.
 * Body: { name, phone?, email?, pin, remember }. Phone / email fill in the customer record only where
 * it's blank (never overwrite what the office entered).
 */
customerPortalRouter.post('/:token/pin', (req, res) => {
  const c = findCustomerByToken(req.params.token);
  if (!c) return res.status(404).json({ error: 'Customer not found' });
  if (c.portal_pin_hash) return res.status(409).json({ error: 'A PIN has already been set for this link. Log in with it instead.' });
  const name = String(req.body?.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (name.length < 2) return res.status(400).json({ error: 'Please enter your name.' });
  const phone = String(req.body?.phone || '').replace(/[^\d+ ]/g, '').trim().slice(0, 20) || null;
  if (phone && phone.replace(/\D/g, '').length < 9) return res.status(400).json({ error: 'That phone number looks too short.' });
  const email = String(req.body?.email || '').trim().slice(0, 120) || null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "That email address doesn't look right." });
  const pin = String(req.body?.pin || '');
  if (!pinOk(pin)) return res.status(400).json({ error: 'Your PIN must be 4 or 6 numbers.' });
  const { salt, hash } = hashPassword(pin);
  db.prepare(
    `UPDATE customers SET portal_pin_hash = ?, portal_pin_salt = ?, portal_pin_length = ?, portal_pin_set_at = datetime('now'),
       portal_signup_name = ?, portal_signup_phone = ?, portal_signup_email = ?,
       phone = CASE WHEN IFNULL(TRIM(phone), '') = '' THEN ? ELSE phone END,
       email = CASE WHEN IFNULL(TRIM(email), '') = '' THEN ? ELSE email END
     WHERE id = ?`,
  ).run(hash, salt, pin.length, name, phone, email, phone, email, c.id);
  res.json(newPortalSession(c.id, !!req.body?.remember));
});

/** Return visit: check the PIN. Body: { pin, remember } */
customerPortalRouter.post('/:token/login', (req, res) => {
  const c = findCustomerByToken(req.params.token);
  if (!c) return res.status(404).json({ error: 'Customer not found' });
  if (!c.portal_pin_hash) return res.status(409).json({ error: 'No PIN set yet', code: 'pin_not_set' });
  const pin = String(req.body?.pin || '');
  if (pinOk(pin) && verifyPassword(pin, c.portal_pin_salt, c.portal_pin_hash)) {
    return res.json(newPortalSession(c.id, !!req.body?.remember));
  }
  // Unlimited tries, but each wrong one waits a moment (slows automated guessing).
  setTimeout(() => res.status(401).json({ error: "That PIN isn't right. Please try again." }), 800);
});

customerPortalRouter.post('/:token/logout', (req, res) => {
  const s = req.get('X-Portal-Session');
  if (s) db.prepare('DELETE FROM portal_sessions WHERE token = ?').run(String(s));
  res.json({ ok: true });
});

/** Everything else in the portal needs a valid session for this link's customer. */
customerPortalRouter.use('/:token', (req, res, next) => {
  const c = findCustomerByToken(req.params.token);
  if (!c) return res.status(404).json({ error: 'Customer not found' });
  const s = req.get('X-Portal-Session') || req.query.s;
  if (!sessionValidFor(c, s)) {
    return res.status(401).json({ error: 'Please enter your PIN', code: c.portal_pin_hash ? 'portal_login_required' : 'pin_not_set' });
  }
  next();
});

function findCustomerByToken(token) {
  if (!token) return null;
  return db.prepare('SELECT * FROM customers WHERE portal_token = ?').get(token);
}

/** Jobs where the customer may still approve quote lines in the portal. */
function jobAllowsQuoteApproval(status) {
  return status === 'pending' || status === 'in_progress' || status === 'vehicle_released';
}

function assertQuoteApprovalAllowed(quote) {
  if (!quote?.job_id) return;
  const job = db.prepare('SELECT status FROM jobs WHERE id = ?').get(quote.job_id);
  if (!job) return;
  if (!jobAllowsQuoteApproval(job.status)) {
    const err = new Error('Quote approval is only available while the job is open.');
    err.statusCode = 400;
    throw err;
  }
}

function portalPartsForInvoice(invoiceId) {
  const lpoRows = db
    .prepare(
      `SELECT ll.id, ll.invoice_item_id, ll.description,
              COALESCE(ll.received_confirmed, 0) AS received_confirmed,
              COALESCE(ll.fitted_confirmed, 0) AS fitted_confirmed
       FROM lpo_lines ll
       INNER JOIN lpos l ON l.id = ll.lpo_id
       WHERE l.invoice_id = ? AND ll.invoice_item_id IS NOT NULL
       ORDER BY ll.id`,
    )
    .all(invoiceId);
  const iprRows = db
    .prepare(
      `SELECT il.id, il.invoice_item_id, il.description,
              COALESCE(il.received_confirmed, 0) AS received_confirmed
       FROM ipr_lines il
       INNER JOIN iprs ip ON ip.id = il.ipr_id
       WHERE ip.invoice_id = ?
       ORDER BY il.id`,
    )
    .all(invoiceId);
  const partsByItem = new Map();
  const add = (itemId, part) => {
    const list = partsByItem.get(itemId) || [];
    list.push(part);
    partsByItem.set(itemId, list);
  };
  for (const row of lpoRows) {
    add(row.invoice_item_id, {
      id: `lpo-${row.id}`,
      description: row.description,
      source: 'lpo',
      received_confirmed: Number(row.received_confirmed) === 1 ? 1 : 0,
      fitted_confirmed: Number(row.fitted_confirmed) === 1 ? 1 : 0,
    });
  }
  for (const row of iprRows) {
    add(row.invoice_item_id, {
      id: `ipr-${row.id}`,
      description: row.description,
      source: 'ipr',
      received_confirmed: Number(row.received_confirmed) === 1 ? 1 : 0,
    });
  }
  return partsByItem;
}

function portalDocumentForCustomer(inv, items) {
  if (!inv) return null;
  const fresh = refreshInvoiceTotalsFromLineItems(inv.id);
  const payments = db
    .prepare('SELECT id, amount, paid_at, notes FROM invoice_payments WHERE invoice_id = ? ORDER BY paid_at ASC, id ASC')
    .all(inv.id);
  const amount_paid = payments.reduce((s, p) => s + Number(p.amount || 0), 0);
  const total = Number(fresh?.total ?? inv.total) || 0;
  const balance = inv.type === 'invoice' ? Math.round((total - amount_paid) * 100) / 100 : null;
  return {
    id: inv.id,
    invoice_number: inv.invoice_number,
    status: inv.status,
    tax_rate: inv.tax_rate,
    subtotal: fresh?.subtotal ?? inv.subtotal,
    tax_amount: fresh?.tax_amount ?? inv.tax_amount,
    total,
    discount_percent: inv.discount_percent,
    items,
    payments: inv.type === 'invoice' ? payments : [],
    amount_paid: inv.type === 'invoice' ? amount_paid : 0,
    balance,
    pdf_available: pdfAvailable(inv),
    payment_claims:
      inv.type === 'invoice'
        ? db
            .prepare(
              'SELECT id, amount, mpesa_code, status, reject_reason, created_at, reviewed_at FROM portal_payment_claims WHERE invoice_id = ? ORDER BY created_at DESC, id DESC',
            )
            .all(inv.id)
        : [],
  };
}

/**
 * Repeat jobs are goodwill rework: never billed. Customers see them as "Goodwill visit – no charge",
 * without the internal cost document, quote, payments or PDF.
 */
function isRepeatJob(job) {
  return Number(job?.is_repeat_job) === 1;
}
function invoiceIsOnRepeatJob(inv) {
  if (!inv?.job_id) return false;
  return isRepeatJob(db.prepare('SELECT is_repeat_job FROM jobs WHERE id = ?').get(inv.job_id));
}

function portalJobPayload(job, { withTasks = false, withMileage = false } = {}) {
  if (isRepeatJob(job)) return portalGoodwillJobPayload(job, { withTasks, withMileage });
  const quote = db.prepare(`
    SELECT * FROM invoices
    WHERE job_id = ? AND type = 'quote'
    ORDER BY created_at DESC LIMIT 1
  `).get(job.id);
  const invoice = db.prepare(`
    SELECT * FROM invoices
    WHERE job_id = ? AND type = 'invoice'
    ORDER BY created_at DESC LIMIT 1
  `).get(job.id);
  const quoteItems = quote
    ? db.prepare('SELECT id, description, quantity, unit_price, type, sort_order, subtext, approved, declined_at, vat_rate, vat_exempt, discount_percent, moved_to_invoice_at FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id').all(quote.id)
    : [];
  const invoiceItems = invoice
    ? db
        .prepare(
          `SELECT id, description, quantity, unit_price, purchase_price, type, sort_order, subtext, vat_rate, vat_exempt, discount_percent,
                  approved, approved_at, quote_item_id, lpo_issued_at, received_at, fitted_at
           FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id`,
        )
        .all(invoice.id)
    : [];
  if (withTasks && invoice) {
    const partsByItem = portalPartsForInvoice(invoice.id);
    for (const item of invoiceItems) {
      item.parts = partsByItem.get(item.id) || [];
    }
    // Line progress (dates only; staff names stay internal)
    attachInvoiceLineProgress(invoice.id, invoiceItems);
  }
  const out = {
    id: job.id,
    job_number: job.job_number,
    status: job.status,
    created_at: job.created_at,
    completed_at: job.completed_at,
    due_date: job.due_date || null,
    vehicle_released_at: job.vehicle_released_at || null,
    vehicle: {
      registration: job.registration,
      make: job.make,
      model: job.model,
    },
    quote: quote ? portalDocumentForCustomer(quote, quoteItems) : null,
    invoice: invoice ? portalDocumentForCustomer(invoice, invoiceItems) : null,
    vehicle_tested_at: job.vehicle_tested_at || null,
    rating: job.customer_rating,
    feedback: job.customer_feedback,
  };
  if (withTasks) {
    out.tasks = db
      .prepare('SELECT id, description, sort_order, completed FROM job_tasks WHERE job_id = ? ORDER BY sort_order, id')
      .all(job.id);
  }
  if (withMileage) {
    out.odometer_in = job.odometer_in;
    out.odometer_out = job.odometer_out;
    out.fuel_in = job.fuel_in;
    out.fuel_out = job.fuel_out;
    out.test_drives = db
      .prepare('SELECT id, odometer, fuel, notes, created_at FROM job_test_drives WHERE job_id = ? ORDER BY id ASC')
      .all(job.id);
  }
  return out;
}

/** Goodwill (repeat) visit: progress, tasks and readings only; no money. */
function portalGoodwillJobPayload(job, { withTasks = false, withMileage = false } = {}) {
  const mother = job.related_job_id
    ? db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.related_job_id)
    : null;
  const out = {
    id: job.id,
    job_number: job.job_number,
    status: job.status,
    created_at: job.created_at,
    completed_at: job.completed_at,
    due_date: job.due_date || null,
    vehicle_released_at: job.vehicle_released_at || null,
    vehicle: { registration: job.registration, make: job.make, model: job.model },
    is_goodwill: true,
    related_job:
      mother && Number(mother.customer_id) === Number(job.customer_id)
        ? { id: mother.id, job_number: mother.job_number }
        : mother
          ? { id: null, job_number: mother.job_number }
          : null,
    quote: null,
    invoice: null,
    vehicle_tested_at: job.vehicle_tested_at || null,
    rating: job.customer_rating,
    feedback: job.customer_feedback,
  };
  if (withTasks) {
    out.tasks = db
      .prepare('SELECT id, description, sort_order, completed FROM job_tasks WHERE job_id = ? ORDER BY sort_order, id')
      .all(job.id);
  }
  if (withMileage) {
    // While the original job is still open, the car's readings and test drives live on that job.
    const src = mother && String(mother.status) !== 'completed' ? mother : job;
    out.odometer_in = src.odometer_in;
    out.odometer_out = src.odometer_out;
    out.fuel_in = src.fuel_in;
    out.fuel_out = src.fuel_out;
    out.test_drives = db
      .prepare('SELECT id, odometer, fuel, notes, created_at FROM job_test_drives WHERE job_id = ? ORDER BY id ASC')
      .all(src.id);
  }
  return out;
}

customerPortalRouter.get('/:token/documents/:invoiceId', (req, res) => {
  const customer = findCustomerByToken(req.params.token);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });
  const invId = Number(req.params.invoiceId);
  if (!Number.isFinite(invId)) return res.status(400).json({ error: 'Invalid document id' });

  const inv = db
    .prepare(`
    SELECT i.*, v.registration, v.make, v.model
    FROM invoices i
    LEFT JOIN vehicles v ON v.id = i.vehicle_id
    WHERE i.id = ? AND i.customer_id = ? AND i.job_id IS NULL
  `)
    .get(invId, customer.id);
  if (!inv) return res.status(404).json({ error: 'Document not found' });

  const docType = String(inv.type || '').toLowerCase();
  const isQuote = docType === 'quote';
  const items = isQuote
    ? db
        .prepare('SELECT id, description, quantity, unit_price, type, sort_order, subtext, approved, declined_at, vat_rate, vat_exempt, discount_percent FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id')
        .all(inv.id)
    : db
        .prepare(
          'SELECT id, description, quantity, unit_price, purchase_price, type, sort_order, subtext, approved, vat_rate, vat_exempt, discount_percent FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id',
        )
        .all(inv.id);
  const quote = isQuote ? portalDocumentForCustomer(inv, items) : null;
  const invoice = !isQuote ? portalDocumentForCustomer(inv, items) : null;

  res.json({
    customer: {
      id: customer.id,
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
    },
    standalone: true,
    document_type: docType,
    vehicle: {
      registration: inv.registration,
      make: inv.make,
      model: inv.model,
    },
    quote,
    invoice,
    quote_approval_allowed: isQuote,
    payment_details: paymentDetails(),
  });
});

/**
 * Customer paid by M-Pesa and enters the confirmation code. It is NOT a payment yet: staff check it on
 * the M-Pesa statement and confirm it on the job page, which records the payment.
 */
customerPortalRouter.post('/:token/invoices/:invoiceId/payment-claims', (req, res) => {
  const customer = findCustomerByToken(req.params.token);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });
  const inv = db
    .prepare("SELECT * FROM invoices WHERE id = ? AND customer_id = ? AND type = 'invoice'")
    .get(Number(req.params.invoiceId), customer.id);
  if (!inv || invoiceIsOnRepeatJob(inv)) return res.status(404).json({ error: 'Invoice not found' });

  const code = String(req.body?.mpesa_code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z0-9]{10}$/.test(code)) {
    return res.status(400).json({ error: 'Enter the 10-character M-Pesa confirmation code from your SMS (e.g. SKL7ABC123).' });
  }
  const amount = Math.round(Number(req.body?.amount) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Enter the amount you paid.' });
  const totals = refreshInvoiceTotalsFromLineItems(inv.id);
  const paid = Number(db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM invoice_payments WHERE invoice_id = ?').get(inv.id)?.s) || 0;
  const pending = Number(
    db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM portal_payment_claims WHERE invoice_id = ? AND status = 'pending'").get(inv.id)?.s,
  ) || 0;
  const balance = Math.round(((Number(totals?.total ?? inv.total) || 0) - paid) * 100) / 100;
  if (balance <= 0) return res.status(400).json({ error: 'This invoice is already paid in full.' });
  if (amount > balance - pending + 1) {
    return res.status(400).json({ error: `That is more than the balance still to confirm (KES ${Math.max(0, balance - pending).toLocaleString()}).` });
  }
  const dup =
    db.prepare("SELECT 1 FROM portal_payment_claims WHERE mpesa_code = ? AND status != 'rejected' LIMIT 1").get(code) ||
    db.prepare('SELECT 1 FROM invoice_payments WHERE UPPER(COALESCE(notes, \'\')) LIKE ? LIMIT 1').get(`%${code}%`);
  if (dup) return res.status(400).json({ error: 'This confirmation code has already been submitted.' });
  const openClaims = Number(
    db.prepare("SELECT COUNT(*) AS n FROM portal_payment_claims WHERE invoice_id = ? AND status = 'pending'").get(inv.id)?.n,
  ) || 0;
  if (openClaims >= 5) return res.status(429).json({ error: 'Please wait for us to confirm the codes you already sent.' });
  const phone = String(req.body?.payer_phone || '').trim().slice(0, 20) || null;
  db.prepare(
    'INSERT INTO portal_payment_claims (invoice_id, customer_id, amount, mpesa_code, payer_phone) VALUES (?, ?, ?, ?, ?)',
  ).run(inv.id, customer.id, amount, code, phone);
  res.status(201).json({ ok: true });
});

/** Download a quote / invoice PDF (same document staff print). */
customerPortalRouter.get('/:token/documents/:invoiceId/pdf', (req, res) => {
  const customer = findCustomerByToken(req.params.token);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });
  const inv = db
    .prepare("SELECT id, type, job_id FROM invoices WHERE id = ? AND customer_id = ? AND type IN ('quote', 'invoice')")
    .get(Number(req.params.invoiceId), customer.id);
  if (!inv || invoiceIsOnRepeatJob(inv)) return res.status(404).json({ error: 'Document not found' });
  if (!pdfAvailable(inv)) return res.status(403).json({ error: INVOICE_NOT_READY });
  return sendInvoicePdf(inv.id, res);
});

/** One vehicle's history with this customer, plus when the next service is due. */
customerPortalRouter.get('/:token/vehicles/:vehicleId', (req, res) => {
  const customer = findCustomerByToken(req.params.token);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });
  const vehicle = customerVehicles(customer.id).find((v) => v.id === Number(req.params.vehicleId));
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });
  const jobs = vehicleJobsForCustomer(vehicle.id, customer.id);
  const history = jobs.map((j) => {
    if (isRepeatJob(j)) {
      return {
        id: j.id,
        job_number: j.job_number,
        status: j.status,
        description: j.description,
        created_at: j.created_at,
        completed_at: j.completed_at,
        odometer_in: j.odometer_in,
        odometer_out: j.odometer_out,
        is_goodwill: true,
        work: db
          .prepare('SELECT description FROM job_tasks WHERE job_id = ? ORDER BY sort_order, id')
          .all(j.id)
          .map((t) => t.description)
          .filter(Boolean),
        invoice_id: null,
        invoice_total: null,
        invoice_pdf_available: false,
      };
    }
    const invoice = db
      .prepare("SELECT id, total FROM invoices WHERE job_id = ? AND type = 'invoice' ORDER BY created_at DESC LIMIT 1")
      .get(j.id);
    const totals = invoice ? refreshInvoiceTotalsFromLineItems(invoice.id) : null;
    return {
      id: j.id,
      job_number: j.job_number,
      status: j.status,
      description: j.description,
      created_at: j.created_at,
      completed_at: j.completed_at,
      odometer_in: j.odometer_in,
      odometer_out: j.odometer_out,
      work: jobWorkSummary(j.id),
      invoice_id: invoice ? invoice.id : null,
      invoice_total: invoice ? Number(totals?.total ?? invoice.total) || 0 : null,
      invoice_pdf_available: invoice ? pdfAvailable({ type: 'invoice', job_id: j.id }) : false,
    };
  });
  const lastOdo = jobs.map((j) => Number(j.odometer_out ?? j.odometer_in)).find((n) => Number.isFinite(n) && n > 0) ?? null;
  res.json({
    customer: { id: customer.id, name: customer.name },
    vehicle: { id: vehicle.id, registration: vehicle.registration, make: vehicle.make, model: vehicle.model, year: vehicle.year, last_odometer: lastOdo },
    next_service: nextServiceFor(vehicle, jobs),
    history,
  });
});

customerPortalRouter.get('/:token/jobs/:jobId', (req, res) => {
  const customer = findCustomerByToken(req.params.token);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });
  const jobId = Number(req.params.jobId);
  if (!Number.isFinite(jobId)) return res.status(400).json({ error: 'Invalid job id' });

  const job = db
    .prepare(`
    SELECT j.*, v.registration, v.make, v.model
    FROM jobs j
    JOIN vehicles v ON j.vehicle_id = v.id
    WHERE j.id = ? AND j.customer_id = ?
  `)
    .get(jobId, customer.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  res.json({
    customer: {
      id: customer.id,
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
    },
    job: portalJobPayload(job, { withTasks: true, withMileage: true }),
    quote_approval_allowed: jobAllowsQuoteApproval(job.status),
    payment_details: isRepeatJob(job) ? null : paymentDetails(),
  });
});

customerPortalRouter.get('/:token', (req, res) => {
  const customer = findCustomerByToken(req.params.token);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });

  const jobs = db.prepare(`
    SELECT j.*, v.registration, v.make, v.model
    FROM jobs j
    JOIN vehicles v ON j.vehicle_id = v.id
    WHERE j.customer_id = ?
    ORDER BY j.created_at DESC
  `).all(customer.id);

  const resultJobs = jobs.map((job) => portalJobPayload(job));

  const standaloneDocs = db
    .prepare(`
    SELECT i.id, i.invoice_number, i.type, i.status, i.created_at, i.total, i.subtotal, i.tax_amount,
      v.registration, v.make, v.model
    FROM invoices i
    LEFT JOIN vehicles v ON v.id = i.vehicle_id
    WHERE i.customer_id = ? AND i.job_id IS NULL
    ORDER BY i.created_at DESC
  `)
    .all(customer.id);
  for (const doc of standaloneDocs) {
    const totals = refreshInvoiceTotalsFromLineItems(doc.id);
    if (!totals) continue;
    doc.subtotal = totals.subtotal;
    doc.tax_amount = totals.tax_amount;
    doc.total = totals.total;
  }

  res.json({
    customer: {
      id: customer.id,
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
    },
    jobs: resultJobs,
    standalone_documents: standaloneDocs,
    vehicles: customerVehicles(customer.id).map((v) => {
      const vJobs = vehicleJobsForCustomer(v.id, customer.id);
      return {
        id: v.id,
        registration: v.registration,
        make: v.make,
        model: v.model,
        year: v.year,
        visits: vJobs.length,
        last_visit: vJobs[0]?.created_at || null,
        next_service: nextServiceFor(v, vJobs),
      };
    }),
  });
});

customerPortalRouter.post('/:token/quotes/:quoteId/approve-all', (req, res) => {
  const customer = findCustomerByToken(req.params.token);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });
  const quote = db
    .prepare('SELECT * FROM invoices WHERE id = ? AND type = \'quote\' AND customer_id = ?')
    .get(req.params.quoteId, customer.id);
  if (!quote) return res.status(404).json({ error: 'Quote not found' });
  try {
    assertQuoteApprovalAllowed(quote);
  } catch (e) {
    return res.status(e.statusCode || 500).json({ error: e.message });
  }

  // "Approve all" approves everything still undecided; items the customer declined stay declined.
  db.prepare(
    "UPDATE invoice_items SET approved = 1, approved_at = COALESCE(approved_at, datetime('now')) WHERE invoice_id = ? AND COALESCE(type, '') != 'header' AND declined_at IS NULL",
  ).run(quote.id);
  // Approved items go straight onto the job invoice (if there is one yet)
  if (quote.job_id) moveApprovedQuoteLinesToInvoice(quote.job_id);
  res.status(204).send();
});

/**
 * Customer approves or declines one quote item. Approving is final (the item moves onto the job
 * invoice and can't be changed from the portal); a declined item can still be approved later.
 */
function decideQuoteItem(req, res, decision) {
  const customer = findCustomerByToken(req.params.token);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });
  const quote = db
    .prepare("SELECT * FROM invoices WHERE id = ? AND type = 'quote' AND customer_id = ?")
    .get(req.params.quoteId, customer.id);
  if (!quote) return res.status(404).json({ error: 'Quote not found' });
  try {
    assertQuoteApprovalAllowed(quote);
  } catch (e) {
    return res.status(e.statusCode || 500).json({ error: e.message });
  }
  const item = db.prepare('SELECT * FROM invoice_items WHERE id = ? AND invoice_id = ?').get(req.params.itemId, quote.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  if (isHeaderLine(item)) return res.status(400).json({ error: 'Section headers do not require approval' });
  if (String(item.type || '').toLowerCase() === 'labour') {
    return res.status(400).json({ error: 'The labour line is not approved item by item' });
  }

  if (decision === 'approve') {
    db.prepare("UPDATE invoice_items SET approved = 1, approved_at = COALESCE(approved_at, datetime('now')), declined_at = NULL WHERE id = ?").run(item.id);
    if (quote.job_id) moveApprovedQuoteLinesToInvoice(quote.job_id);
    return res.status(204).send();
  }
  // decline: only items not yet approved (approval is final)
  if (Number(item.approved) === 1) {
    return res.status(409).json({
      error: 'This item is already approved and can no longer be changed here. Please call or WhatsApp us if you need to discuss it.',
    });
  }
  db.prepare("UPDATE invoice_items SET declined_at = COALESCE(declined_at, datetime('now')) WHERE id = ?").run(item.id);
  return res.status(204).send();
}

customerPortalRouter.post('/:token/quotes/:quoteId/items/:itemId/decision', (req, res) => {
  const decision = String(req.body?.decision || '').toLowerCase();
  if (decision !== 'approve' && decision !== 'decline') return res.status(400).json({ error: 'decision must be approve or decline' });
  return decideQuoteItem(req, res, decision);
});

/** Older endpoint kept for compatibility: { approved: true } approves, { approved: false } declines. */
customerPortalRouter.post('/:token/quotes/:quoteId/items/:itemId/approve', (req, res) =>
  decideQuoteItem(req, res, req.body?.approved ? 'approve' : 'decline'),
);


customerPortalRouter.post('/:token/jobs/:jobId/rating', (req, res) => {
  const customer = findCustomerByToken(req.params.token);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });
  const { rating, feedback } = req.body;
  const job = db
    .prepare('SELECT * FROM jobs WHERE id = ? AND customer_id = ?')
    .get(req.params.jobId, customer.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  const r = Math.max(1, Math.min(5, Number(rating) || 0));
  db.prepare('UPDATE jobs SET customer_rating = ?, customer_feedback = ?, updated_at = datetime("now") WHERE id = ?')
    .run(r || null, feedback || null, job.id);
  res.status(204).send();
});

