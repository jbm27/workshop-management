import { Router } from 'express';
import { setUsedOption, markUsedUnavailable, syncNewPriceAfterEdit } from '../quoteLineCondition.js';
import { db, transactionSync } from '../db.js';
import { config } from '../config.js';
import {
  nextSequenceRef,
  JOB_INVOICE_SEQUENCE_BASELINE,
  QUOTE_SEQUENCE_BASELINE,
  normalizeDocumentNumber,
  isInvoiceNumberTaken,
  bumpSequenceFromInvoiceNumber,
  invoiceNumberForJobOrNext,
} from '../sequences.js';
import {
  drawWorkshopDocumentHeader,
  drawLetterheadLogo,
  drawCompanyContactBlock,
  letterheadDetailsTop,
  LETTERHEAD_LOGO_FIT,
  LETTERHEAD_LINE_GAP,
  kshFormat,
  drawInvoiceCustomerNotesBlock,
} from '../workshopPdf.js';
import { lpoLineNet, lpoLineVat, lpoLineGross, normalizeLpoLineVat } from '../lpoLineTotals.js';
import PDFDocument from 'pdfkit';
import { requireAdminAuth, requireAdminPermission } from '../auth.js';
import { attachInvoiceLineProgress, MANUAL_STAGES } from '../invoiceLineProgress.js';
import { newLpoPublicVerifyToken } from '../lpoPublicToken.js';
import { embedLpoVerifyQr } from '../lpoVerifyPdf.js';
import {
  applyLabourPurchaseCostToInvoiceItem,
  computeJobLabourTotalUnitCost,
  ensureStandaloneLabourLineIfMissing,
  refreshInvoiceTotalsFromLineItems,
  syncLabourLinesForJob,
} from '../jobInvoiceLabour.js';
import { normalizeInvoiceLineVat, normalizeDiscountPercent, invoiceLineNet, computeInvoiceTotalsFromLines } from '../invoiceLineTotals.js';
import { isHeaderLine, enrichItemsWithSectionTotals, nextInvoiceItemSortOrder } from '../invoiceLineSections.js';
import {
  deductOutstandingStockForInvoice,
  restoreStockDeductionForInvoiceItem,
} from '../invoiceStockDeduction.js';
import { assertJobIntakeHandoverForInvoiceId, checkInvoicePdfAllowedForJobStatus } from '../jobCardRules.js';
import { appendLimitOffset, parseLimitOffset } from '../listQuery.js';

export const invoicesRouter = Router();

function requireJobIntakeHandover(req, res) {
  return assertJobIntakeHandoverForInvoiceId(req.params.id, res);
}

function normalizeLineSubtext(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s || null;
}

/** Internal cost invoice on a repeat job — LPO lines may omit invoice_item_id (no customer sale lines). */
function invoiceBelongsToRepeatJob(invoiceId) {
  const invId = parseInt(invoiceId, 10);
  if (!Number.isFinite(invId)) return false;
  const row = db
    .prepare(
      `
    SELECT COALESCE(j.is_repeat_job, 0) AS is_repeat_job
    FROM invoices i
    JOIN jobs j ON j.id = i.job_id
    WHERE i.id = ?
  `,
    )
    .get(invId);
  return row && Number(row.is_repeat_job) === 1;
}

function fullInvoicePayload(invoiceId) {
  refreshInvoiceTotalsFromLineItems(invoiceId);
  const inv = db.prepare(`
    SELECT i.*, c.name as customer_name, c.company_name as customer_company_name, c.registration_number as customer_registration_number,
      c.email as customer_email, c.phone as customer_phone, c.address as customer_address,
      v.registration, v.make, v.model, v.vin, j.order_number as job_order_number, j.status as job_status,
      j.job_number, j.description as job_description
    FROM invoices i
    LEFT JOIN customers c ON i.customer_id = c.id
    LEFT JOIN vehicles v ON i.vehicle_id = v.id
    LEFT JOIN jobs j ON j.id = i.job_id
    WHERE i.id = ?
  `).get(invoiceId);
  if (!inv) return null;
  const items = db
    .prepare(
      `
    SELECT ii.*, s.name AS supplier_name,
      st.code AS stock_code, st.name AS stock_name,
      (SELECT COALESCE(SUM(ll.quantity * ll.unit_cost), 0) FROM lpo_lines ll WHERE ll.invoice_item_id = ii.id) AS lpo_allocated_cost,
      (SELECT COUNT(*) FROM lpo_lines ll WHERE ll.invoice_item_id = ii.id) AS lpo_line_count,
      (SELECT COALESCE(SUM(il.quantity * il.unit_cost), 0) FROM ipr_lines il WHERE il.invoice_item_id = ii.id) AS ipr_allocated_cost,
      (SELECT COUNT(*) FROM ipr_lines il WHERE il.invoice_item_id = ii.id) AS ipr_line_count,
      (SELECT GROUP_CONCAT(DISTINCT ip.ref)
       FROM ipr_lines il
       JOIN iprs ip ON ip.id = il.ipr_id AND COALESCE(ip.finalized, 0) = 1
       WHERE il.invoice_item_id = ii.id) AS ipr_refs
    FROM invoice_items ii
    LEFT JOIN suppliers s ON s.id = ii.supplier_id
    LEFT JOIN stock_items st ON st.id = ii.stock_item_id
    WHERE ii.invoice_id = ?
    ORDER BY ii.sort_order, ii.id
  `,
    )
    .all(invoiceId);
  const quoteItems =
    inv.type === 'quote'
      ? items.map(({ purchase_price, ...rest }) => rest)
      : attachInvoiceLineProgress(invoiceId, items, { includeWho: true });
  const payments = db.prepare('SELECT * FROM invoice_payments WHERE invoice_id = ? ORDER BY paid_at ASC, id ASC').all(invoiceId);
  const amount_paid = payments.reduce((s, p) => s + Number(p.amount || 0), 0);
  const total = Number(inv.total) || 0;
  const balance = inv.type === 'invoice' ? Math.round((total - amount_paid) * 100) / 100 : null;
  const payment_claims =
    inv.type === 'invoice'
      ? db
          .prepare(`
            SELECT pc.id, pc.amount, pc.mpesa_code, pc.payer_phone, pc.status, pc.reject_reason, pc.created_at, pc.reviewed_at,
              COALESCE(au.display_name, au.username) AS reviewed_by
            FROM portal_payment_claims pc LEFT JOIN admin_users au ON au.id = pc.reviewed_by_admin_user_id
            WHERE pc.invoice_id = ? ORDER BY pc.created_at DESC, pc.id DESC
          `)
          .all(invoiceId)
      : [];
  return { ...inv, items: quoteItems, payments, amount_paid, balance, payment_claims };
}

function syncInvoicePaymentStatus(invoiceId) {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  if (!inv || inv.type !== 'invoice' || inv.status === 'cancelled') return;

  const paid =
    Number(db.prepare('SELECT COALESCE(SUM(amount), 0) as s FROM invoice_payments WHERE invoice_id = ?').get(invoiceId).s) || 0;
  const total = Number(inv.total) || 0;

  let status;
  let paid_at = null;
  if (paid <= 0) {
    status = 'draft';
  } else   if (total > 0 && paid >= total) {
    status = 'paid';
    paid_at =
      db.prepare('SELECT paid_at FROM invoice_payments WHERE invoice_id = ? ORDER BY paid_at DESC, id DESC LIMIT 1').get(invoiceId)
        ?.paid_at ?? null;
  } else {
    status = 'sent';
  }

  if (status === 'paid' && inv.status !== 'paid') {
    deductOutstandingStockForInvoice(invoiceId);
  }

  db.prepare('UPDATE invoices SET status = ?, paid_at = ?, updated_at = datetime(\'now\') WHERE id = ?').run(status, paid_at, invoiceId);
}

/**
 * After an invoice's lines change (add / edit / remove), keep its paid status and stock in step:
 * a paid invoice whose total went up becomes part-paid again (balance due); one whose total came
 * down to what's been paid becomes paid. While paid, stock for its part lines matches the new
 * quantities. Returns a warning string if stock couldn't be deducted.
 */
function afterInvoiceLinesChanged(invoiceId) {
  const inv = db.prepare('SELECT id, type, status FROM invoices WHERE id = ?').get(invoiceId);
  if (!inv || inv.type !== 'invoice') return null;
  try {
    syncInvoicePaymentStatus(invoiceId);
    const now = db.prepare('SELECT status FROM invoices WHERE id = ?').get(invoiceId);
    if (now?.status === 'paid') deductOutstandingStockForInvoice(invoiceId);
  } catch (e) {
    return e?.message || 'Stock could not be updated for this change';
  }
  return null;
}

function resolveStockForInvoiceLine({ stock_item_id, description, unit_price, purchase_price, type, inv }) {
  let resolvedStockId =
    stock_item_id != null && String(stock_item_id).trim() !== '' ? Number(stock_item_id) : null;
  if (resolvedStockId != null && (!Number.isFinite(resolvedStockId) || resolvedStockId <= 0)) {
    return { error: 'Invalid stock_item_id' };
  }

  let lineType = String(type || 'other');
  let unitPrice = unit_price;
  let purchasePrice = purchase_price;

  if (resolvedStockId) {
    const stock = db
      .prepare('SELECT id, code, name, cost_price, sell_price FROM stock_items WHERE id = ?')
      .get(resolvedStockId);
    if (!stock) return { error: 'Stock item not found' };
    lineType = lineType === 'labour' ? 'labour' : 'part';
    if (unitPrice == null || unitPrice === '' || Number(unitPrice) === 0) {
      unitPrice = Number(stock.sell_price) || 0;
    }
    if (inv.type === 'invoice' && (purchasePrice == null || purchasePrice === '')) {
      purchasePrice = Number(stock.cost_price) || 0;
    }
    const label = [stock.code, stock.name].filter(Boolean).join(' - ');
    const desc = description != null ? String(description).trim() : '';
    if (!desc && label) {
      description = label;
    }
  } else if (lineType === 'part' && type !== 'labour') {
    lineType = 'other';
  }

  return {
    stock_item_id: resolvedStockId,
    description,
    unit_price: unitPrice,
    purchase_price: purchasePrice,
    type: lineType,
  };
}


/** Same sequence and format as job-attached quotes (`jobs` route). */
function nextQuoteNumber() {
  const row = db.prepare('SELECT value FROM sequences WHERE name = ?').get('quote_number');
  const next = (row?.value ?? QUOTE_SEQUENCE_BASELINE) + 1;
  db.prepare('UPDATE sequences SET value = ? WHERE name = ?').run(next, 'quote_number');
  return `QUO-${next}`;
}

function recalcPurchaseForInvoiceItem(invoiceItemId, options = {}) {
  const { clearIfNoAlloc = false } = options;
  const id = parseInt(invoiceItemId, 10);
  if (!Number.isFinite(id) || id <= 0) return;

  if (applyLabourPurchaseCostToInvoiceItem(id)) return;

  const lpoRow = db
    .prepare(`SELECT COALESCE(SUM(quantity * unit_cost), 0) AS alloc_net FROM lpo_lines WHERE invoice_item_id = ?`)
    .get(id);
  const lpoAlloc = Number(lpoRow?.alloc_net) || 0;

  const iprRow = db
    .prepare(`SELECT COALESCE(SUM(quantity * unit_cost), 0) AS alloc_net FROM ipr_lines WHERE invoice_item_id = ?`)
    .get(id);
  const iprAlloc = Number(iprRow?.alloc_net) || 0;

  const totalAlloc = lpoAlloc + iprAlloc;
  const hasLpo = db.prepare('SELECT 1 FROM lpo_lines WHERE invoice_item_id = ? LIMIT 1').get(id);
  const hasIpr = db.prepare('SELECT 1 FROM ipr_lines WHERE invoice_item_id = ? LIMIT 1').get(id);

  if (!hasLpo && !hasIpr) {
    if (clearIfNoAlloc) {
      db.prepare('UPDATE invoice_items SET purchase_price = 0 WHERE id = ?').run(id);
    }
    return;
  }

  const item = db.prepare('SELECT quantity FROM invoice_items WHERE id = ?').get(id);
  if (!item) return;
  const qty = Number(item.quantity) || 1;
  const unit = qty > 0 ? totalAlloc / qty : totalAlloc;
  db.prepare('UPDATE invoice_items SET purchase_price = ? WHERE id = ?').run(unit, id);
}

function recalcPurchaseForItemIds(itemIds, options = {}) {
  const ids = [
    ...new Set(
      itemIds
        .map((x) => parseInt(x, 10))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  ];
  ids.forEach((iid) => recalcPurchaseForInvoiceItem(iid, options));
}

/** Recalc purchase_price for every invoice line on this invoice that has any LPO or IPR allocation. */
function recalcPurchaseForAllAllocatedLinesOnInvoice(invoiceId) {
  const invId = parseInt(invoiceId, 10);
  if (!Number.isFinite(invId)) return;
  const rows = db
    .prepare(
      `
    SELECT DISTINCT iid FROM (
      SELECT ll.invoice_item_id AS iid FROM lpo_lines ll
      INNER JOIN lpos l ON l.id = ll.lpo_id AND l.invoice_id = ?
      WHERE ll.invoice_item_id IS NOT NULL
      UNION
      SELECT il.invoice_item_id AS iid FROM ipr_lines il
      INNER JOIN iprs ip ON ip.id = il.ipr_id AND ip.invoice_id = ?
      WHERE il.invoice_item_id IS NOT NULL
    )
  `,
    )
    .all(invId, invId);
  recalcPurchaseForItemIds(rows.map((r) => r.iid));
}

function getLposForInvoice(invoiceId) {
  const lpos = db
    .prepare(
      `
    SELECT l.*, s.name AS supplier_name, appr.display_name AS approved_by_display_name
    FROM lpos l
    LEFT JOIN suppliers s ON s.id = l.supplier_id
    LEFT JOIN admin_users appr ON appr.id = l.approved_by_admin_user_id
    WHERE l.invoice_id = ?
    ORDER BY l.id DESC
  `,
    )
    .all(invoiceId);
  return lpos.map((l) => {
    const lines = db
      .prepare(
        `
      SELECT ll.*, ii.description AS ii_desc, si.code AS stock_code, si.name AS stock_name,
        au.display_name AS assigned_admin_name,
        ru.display_name AS received_by_admin_name,
        fu.display_name AS fitted_by_admin_name,
        CASE
          WHEN ii.id IS NOT NULL THEN ii.description
          WHEN IFNULL(si.code, '') != '' THEN TRIM(si.code || ' — ' || COALESCE(si.name, ''))
          ELSE COALESCE(si.name, ll.description)
        END AS invoice_line_description
      FROM lpo_lines ll
      LEFT JOIN invoice_items ii ON ii.id = ll.invoice_item_id
      LEFT JOIN stock_items si ON si.id = ll.stock_item_id
      LEFT JOIN admin_users au ON au.id = ll.assigned_admin_user_id
      LEFT JOIN admin_users ru ON ru.id = ll.received_confirmed_by_admin_user_id
      LEFT JOIN admin_users fu ON fu.id = ll.fitted_confirmed_by_admin_user_id
      WHERE ll.lpo_id = ?
      ORDER BY ll.id
    `,
      )
      .all(l.id);
    const linesAug = lines.map((x) => ({
      ...x,
      line_net: lpoLineNet(x),
      line_vat: lpoLineVat(x),
      line_gross: lpoLineGross(x),
    }));
    const document_subtotal = linesAug.reduce((s, x) => s + x.line_net, 0);
    const document_vat = linesAug.reduce((s, x) => s + x.line_vat, 0);
    const document_total = linesAug.reduce((s, x) => s + x.line_gross, 0);
    return { ...l, lines: linesAug, document_subtotal, document_vat, document_total };
  });
}

function getIprsForInvoice(invoiceId) {
  const iprs = db
    .prepare(
      `
    SELECT * FROM iprs WHERE invoice_id = ? ORDER BY id DESC
  `,
    )
    .all(invoiceId);
  return iprs.map((ipr) => {
    const lines = db
      .prepare(
        `
      SELECT il.*, ii.description AS ii_desc, si.code AS stock_code, si.name AS stock_name,
        au.display_name AS assigned_admin_name,
        ru.display_name AS received_by_admin_name,
        CASE
          WHEN ii.id IS NOT NULL THEN ii.description
          WHEN IFNULL(si.code, '') != '' THEN TRIM(si.code || ' — ' || COALESCE(si.name, ''))
          ELSE COALESCE(si.name, il.description)
        END AS invoice_line_description
      FROM ipr_lines il
      LEFT JOIN invoice_items ii ON ii.id = il.invoice_item_id
      LEFT JOIN stock_items si ON si.id = il.stock_item_id
      LEFT JOIN admin_users au ON au.id = il.assigned_admin_user_id
      LEFT JOIN admin_users ru ON ru.id = il.received_confirmed_by_admin_user_id
      WHERE il.ipr_id = ?
      ORDER BY il.id
    `,
      )
      .all(ipr.id);
    const linesAug = lines.map((x) => ({
      ...x,
      line_net: lpoLineNet(x),
      line_vat: lpoLineVat(x),
      line_gross: lpoLineGross(x),
    }));
    const document_subtotal = linesAug.reduce((s, x) => s + x.line_net, 0);
    const document_vat = linesAug.reduce((s, x) => s + x.line_vat, 0);
    const document_total = linesAug.reduce((s, x) => s + x.line_gross, 0);
    return { ...ipr, lines: linesAug, document_subtotal, document_vat, document_total };
  });
}

function getIprDocument(invoiceId, iprId) {
  const ipr = db
    .prepare(
      `
    SELECT ip.*, appr.display_name AS approved_by_display_name
    FROM iprs ip
    LEFT JOIN admin_users appr ON appr.id = ip.approved_by_admin_user_id
    WHERE ip.id = ? AND ip.invoice_id = ?
  `,
    )
    .get(iprId, invoiceId);
  if (!ipr) return null;
  const lines = db
    .prepare(
      `
    SELECT il.*, ii.description AS ii_desc, si.code AS stock_code, si.name AS stock_name,
      au.display_name AS assigned_admin_name,
      ru.display_name AS received_by_admin_name,
      CASE
        WHEN ii.id IS NOT NULL THEN ii.description
        WHEN IFNULL(si.code, '') != '' THEN TRIM(si.code || ' — ' || COALESCE(si.name, ''))
        ELSE COALESCE(si.name, il.description)
      END AS invoice_line_description
    FROM ipr_lines il
    LEFT JOIN invoice_items ii ON ii.id = il.invoice_item_id
    LEFT JOIN stock_items si ON si.id = il.stock_item_id
    LEFT JOIN admin_users au ON au.id = il.assigned_admin_user_id
    LEFT JOIN admin_users ru ON ru.id = il.received_confirmed_by_admin_user_id
    WHERE il.ipr_id = ?
    ORDER BY il.id
  `,
    )
    .all(ipr.id);
  const linesAug = lines.map((x) => ({
    ...x,
    line_net: lpoLineNet(x),
    line_vat: lpoLineVat(x),
    line_gross: lpoLineGross(x),
  }));
  const document_subtotal = linesAug.reduce((s, x) => s + x.line_net, 0);
  const document_vat = linesAug.reduce((s, x) => s + x.line_vat, 0);
  const document_total = linesAug.reduce((s, x) => s + x.line_gross, 0);
  return { ...ipr, lines: linesAug, document_subtotal, document_vat, document_total };
}

function receiptProgress(lineTable, docKey, docId) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN COALESCE(received_confirmed,0)=1 THEN 1 ELSE 0 END), 0) AS done
       FROM ${lineTable}
       WHERE ${docKey} = ?`,
    )
    .get(docId);
  const total = Number(row?.total || 0);
  const done = Number(row?.done || 0);
  return { total, done, allReceived: total > 0 && done >= total };
}

invoicesRouter.get('/', (req, res) => {
  const type = req.query.type;
  const status = req.query.status;
  const job_id = req.query.job_id;
  const q = (req.query.q || '').trim();
  // Per-job lookups (Job detail) stay uncapped; the global list defaults to a page size.
  const paging = job_id
    ? parseLimitOffset(req.query, { defaultLimit: 50, maxLimit: 500 })
    : parseLimitOffset(req.query, { defaultLimit: 200, maxLimit: 2000 });
  let stmt = `
    SELECT i.*, c.name as customer_name, v.registration, v.make AS vehicle_make, v.model AS vehicle_model,
      j.job_number, j.description AS job_description,
      COALESCE(pay.amount_paid, 0) AS amount_paid,
      CASE WHEN i.type = 'invoice' THEN (i.total - COALESCE(pay.amount_paid, 0)) ELSE NULL END AS balance
    FROM invoices i
    LEFT JOIN customers c ON i.customer_id = c.id
    LEFT JOIN vehicles v ON i.vehicle_id = v.id
    LEFT JOIN jobs j ON j.id = i.job_id
    LEFT JOIN (
      SELECT invoice_id, SUM(amount) AS amount_paid
      FROM invoice_payments
      GROUP BY invoice_id
    ) pay ON pay.invoice_id = i.id
    WHERE 1=1
  `;
  const params = [];
  if (type) { stmt += ' AND i.type = ?'; params.push(type); }
  if (status) { stmt += ' AND i.status = ?'; params.push(status); }
  if (job_id) { stmt += ' AND i.job_id = ?'; params.push(job_id); }
  if (q) {
    const safe = q.replace(/[%_\\]/g, '').trim();
    if (safe) {
      const like = `%${safe}%`;
      stmt += ` AND (
        i.invoice_number LIKE ? OR IFNULL(i.notes, '') LIKE ?
        OR IFNULL(c.name, '') LIKE ? OR IFNULL(v.registration, '') LIKE ?
        OR IFNULL(v.make, '') LIKE ? OR IFNULL(v.model, '') LIKE ?
        OR IFNULL(j.description, '') LIKE ? OR IFNULL(j.job_number, '') LIKE ?
      )`;
      params.push(like, like, like, like, like, like, like, like);
    }
  }
  stmt += ' ORDER BY i.created_at DESC';
  // Trust stored invoice totals on list — refreshInvoiceTotalsFromLineItems is O(items) per row
  // and was the main post-import hang (~10k invoices × line scans + optional full DB export).
  const paged = appendLimitOffset(stmt, params, paging);
  const rows = db.prepare(paged.sql).all(...paged.params);
  res.json(rows);
});

// Lines (LPO/IPR) assigned to current team member for receiving.
invoicesRouter.get('/assigned-receipts/mine', requireAdminAuth, (req, res) => {
  const rows = db
    .prepare(
      `
      SELECT
        'lpo' AS doc_type,
        l.id AS doc_id,
        l.ref AS doc_ref,
        l.invoice_id,
        l.finalized AS doc_finalized,
        i.job_id,
        j.job_number,
        v.registration AS vehicle_registration,
        TRIM(COALESCE(v.make, '') || CASE WHEN IFNULL(v.model, '') != '' THEN ' ' || v.model ELSE '' END) AS vehicle_type,
        ll.id AS line_id,
        ll.description AS line_description,
        ll.quantity,
        ll.unit_cost,
        ll.received_confirmed,
        ll.received_confirmed_at,
        ll.fitted_confirmed,
        ll.created_at AS assigned_at,
        ii.description AS invoice_line_description
      FROM lpo_lines ll
      JOIN lpos l ON l.id = ll.lpo_id
      JOIN invoices i ON i.id = l.invoice_id
      LEFT JOIN jobs j ON j.id = i.job_id
      LEFT JOIN vehicles v ON v.id = i.vehicle_id
      LEFT JOIN invoice_items ii ON ii.id = ll.invoice_item_id
      WHERE ll.assigned_admin_user_id = ?
        AND COALESCE(l.approved, 0) = 1

      UNION ALL

      SELECT
        'ipr' AS doc_type,
        ip.id AS doc_id,
        ip.ref AS doc_ref,
        ip.invoice_id,
        ip.finalized AS doc_finalized,
        i.job_id,
        j.job_number,
        v.registration AS vehicle_registration,
        TRIM(COALESCE(v.make, '') || CASE WHEN IFNULL(v.model, '') != '' THEN ' ' || v.model ELSE '' END) AS vehicle_type,
        il.id AS line_id,
        il.description AS line_description,
        il.quantity,
        il.unit_cost,
        il.received_confirmed,
        il.received_confirmed_at,
        0 AS fitted_confirmed,
        il.created_at AS assigned_at,
        ii.description AS invoice_line_description
      FROM ipr_lines il
      JOIN iprs ip ON ip.id = il.ipr_id
      JOIN invoices i ON i.id = ip.invoice_id
      LEFT JOIN jobs j ON j.id = i.job_id
      LEFT JOIN vehicles v ON v.id = i.vehicle_id
      LEFT JOIN invoice_items ii ON ii.id = il.invoice_item_id
      WHERE il.assigned_admin_user_id = ?
        AND COALESCE(ip.approved, 0) = 1

      ORDER BY received_confirmed ASC, assigned_at DESC, doc_ref DESC, line_id DESC
    `,
    )
    .all(req.admin.id, req.admin.id);
  res.json(rows);
});

invoicesRouter.get('/:id', (req, res) => {
  const payload = fullInvoicePayload(req.params.id);
  if (!payload) return res.status(404).json({ error: 'Invoice not found' });
  res.json(payload);
});

/** Duplicate line items into a new standalone quote (optionally for another customer/vehicle). */
invoicesRouter.post('/:id/copy-to-quote', requireAdminAuth, (req, res) => {
  const src = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!src) return res.status(404).json({ error: 'Document not found' });
  if (src.type !== 'quote' && src.type !== 'invoice') {
    return res.status(400).json({ error: 'Only quotes and invoices can be copied to a new quote' });
  }

  let customer_id =
    req.body?.customer_id != null && String(req.body.customer_id).trim() !== ''
      ? Number(req.body.customer_id)
      : src.customer_id;
  if (!Number.isFinite(customer_id) || customer_id <= 0) {
    return res.status(400).json({ error: 'customer_id is required' });
  }
  const cust = db.prepare('SELECT id FROM customers WHERE id = ?').get(customer_id);
  if (!cust) return res.status(404).json({ error: 'Customer not found' });

  let vehicle_id = src.vehicle_id;
  if (req.body?.vehicle_id !== undefined) {
    if (req.body.vehicle_id == null || String(req.body.vehicle_id).trim() === '') {
      vehicle_id = null;
    } else {
      vehicle_id = Number(req.body.vehicle_id);
      if (!Number.isFinite(vehicle_id) || vehicle_id <= 0) {
        return res.status(400).json({ error: 'Invalid vehicle_id' });
      }
      const veh = db.prepare('SELECT id, customer_id FROM vehicles WHERE id = ?').get(vehicle_id);
      if (!veh) return res.status(404).json({ error: 'Vehicle not found' });
      if (Number(veh.customer_id) !== Number(customer_id)) {
        return res.status(400).json({ error: 'Vehicle must belong to the selected customer' });
      }
    }
  }

  const taxRate = 0.16;
  const invoice_number = nextQuoteNumber();
  const copyNotes = req.body?.notes !== undefined ? (req.body.notes?.trim() || null) : src.notes || null;

  const result = db.prepare(`
    INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, due_date, notes, tax_rate, discount_percent, discount_amount)
    VALUES (?, NULL, ?, ?, 'quote', ?, ?, ?, ?, ?)
  `).run(invoice_number, customer_id, vehicle_id, src.due_date || null, copyNotes, taxRate, src.discount_percent ?? 0, 0);
  const newId = result.lastInsertRowid;

  const srcItems = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id').all(src.id);
  const ins = db.prepare(
    `INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, purchase_price, type, stock_item_id, vat_rate, vat_exempt, approved, sort_order, subtext, discount_percent)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 0, ?, ?, ?)`,
  );
  for (const it of srcItems) {
    const lineType = String(it.type || 'other');
    ins.run(
      newId,
      it.description,
      it.quantity ?? 1,
      it.unit_price ?? 0,
      lineType,
      it.stock_item_id ?? null,
      it.vat_rate ?? 16,
      it.vat_exempt ?? 0,
      it.sort_order ?? 0,
      lineType === 'header' ? null : it.subtext ?? null,
      lineType === 'header' ? 0 : normalizeDiscountPercent(it.discount_percent),
    );
  }
  ensureStandaloneLabourLineIfMissing(newId);
  refreshInvoiceTotalsFromLineItems(newId);

  const payload = fullInvoicePayload(newId);
  res.status(201).json(payload);
});

invoicesRouter.post('/', (req, res) => {
  const { job_id, customer_id, vehicle_id, type, due_date, notes, items, discount_percent } = req.body;
  if (!customer_id) return res.status(400).json({ error: 'customer_id is required' });
  const resolvedType = type || 'invoice';
  // A job's invoice gets the job card number (J47480 → INV-47480).
  const invoice_number = resolvedType === 'quote' ? nextQuoteNumber() : invoiceNumberForJobOrNext(job_id || null);
  const taxRate = 0.16; // 16% VAT Kenya – make configurable
  const docDiscountPercent = normalizeDiscountPercent(discount_percent);
  const result = db.prepare(`
    INSERT INTO invoices (invoice_number, job_id, customer_id, vehicle_id, type, due_date, notes, tax_rate, discount_percent, discount_amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `).run(
    invoice_number,
    job_id || null,
    customer_id,
    vehicle_id || null,
    resolvedType,
    due_date || null,
    notes || null,
    taxRate,
    docDiscountPercent,
  );
  const invId = result.lastInsertRowid;
  if (Array.isArray(items) && items.length) {
    const ins = db.prepare(
      'INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, purchase_price, type, stock_item_id, vat_rate, vat_exempt, sort_order, subtext, discount_percent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    let sortOrder = 0;
    for (const it of items) {
      const pp = resolvedType === 'quote' ? 0 : it.purchase_price ?? 0;
      const { vat_rate, vat_exempt } = normalizeInvoiceLineVat(it);
      const lineType = String(it.type || 'other');
      if (lineType === 'header') {
        ins.run(
          invId,
          String(it.description || '').trim() || 'Section',
          0,
          0,
          0,
          'header',
          null,
          0,
          1,
          sortOrder++,
          null,
          0,
        );
        continue;
      }
      ins.run(
        invId,
        it.description,
        it.quantity ?? 1,
        it.unit_price ?? 0,
        pp,
        lineType,
        it.stock_item_id || null,
        vat_rate,
        vat_exempt,
        sortOrder++,
        normalizeLineSubtext(it.subtext),
        normalizeDiscountPercent(it.discount_percent),
      );
      // Quote lines from the "Past prices" finder: (est.) flag and an optional second-hand option.
      if (resolvedType === 'quote' && (it.price_estimated || Number(it.used_price) > 0)) {
        const newId = db.prepare('SELECT id FROM invoice_items WHERE invoice_id = ? ORDER BY id DESC LIMIT 1').get(invId)?.id;
        if (newId && it.price_estimated) {
          const note = String(it.price_estimate_note || '').trim().slice(0, 200) || null;
          db.prepare('UPDATE invoice_items SET price_estimated = 1, price_estimate_note = ? WHERE id = ?').run(note, newId);
        }
        if (newId && Number(it.used_price) > 0) setUsedOption(newId, it.used_price);
      }
    }
  }
  const jid = job_id != null && String(job_id).trim() !== '' ? parseInt(job_id, 10) : null;
  if (jid && Number.isFinite(jid) && jid > 0) {
    syncLabourLinesForJob(jid);
  } else {
    ensureStandaloneLabourLineIfMissing(invId);
  }
  refreshInvoiceTotalsFromLineItems(invId);
  const row = db.prepare(`
    SELECT i.*, c.name as customer_name, v.registration
    FROM invoices i JOIN customers c ON i.customer_id = c.id LEFT JOIN vehicles v ON i.vehicle_id = v.id
    WHERE i.id = ?
  `).get(invId);
  let invItems = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invId);
  if (resolvedType === 'quote') {
    invItems = invItems.map(({ purchase_price, ...rest }) => rest);
  }
  const totals = db.prepare('SELECT subtotal, tax_amount, total FROM invoices WHERE id = ?').get(invId);
  res.status(201).json({
    ...row,
    items: invItems,
    subtotal: totals?.subtotal ?? 0,
    tax_amount: totals?.tax_amount ?? 0,
    total: totals?.total ?? 0,
  });
});

invoicesRouter.patch('/:id', (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  let { status, paid_at, due_date, notes, discount_percent, invoice_number } = req.body;
  if (invoice_number !== undefined) {
    const normalizedInvoiceNumber = normalizeDocumentNumber(invoice_number);
    if (!normalizedInvoiceNumber) {
      return res.status(400).json({ error: 'Invoice/quote number is required' });
    }
    if (normalizedInvoiceNumber !== inv.invoice_number && isInvoiceNumberTaken(normalizedInvoiceNumber, req.params.id)) {
      return res.status(409).json({ error: `Number "${normalizedInvoiceNumber}" is already in use` });
    }
    if (normalizedInvoiceNumber !== inv.invoice_number) {
      bumpSequenceFromInvoiceNumber(normalizedInvoiceNumber);
    }
    invoice_number = normalizedInvoiceNumber;
  }
  const nextStatus = status ?? inv.status;
  if (nextStatus === 'paid' && inv.status !== 'paid' && inv.type === 'invoice') {
    try {
      deductOutstandingStockForInvoice(req.params.id);
    } catch (e) {
      return res.status(400).json({ error: e.message || 'Insufficient stock to mark invoice paid' });
    }
  }
  const nextDiscountPercent =
    discount_percent !== undefined ? normalizeDiscountPercent(discount_percent) : Number(inv.discount_percent) || 0;
  try {
    db.prepare(`
    UPDATE invoices SET status = ?, paid_at = ?, due_date = ?, notes = ?, discount_percent = ?, discount_amount = 0, invoice_number = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(
    nextStatus,
    paid_at ?? inv.paid_at,
    due_date ?? inv.due_date,
    notes ?? inv.notes,
    nextDiscountPercent,
    invoice_number !== undefined ? invoice_number : inv.invoice_number,
    req.params.id,
  );
  } catch (e) {
    if (e?.code === 'SQLITE_CONSTRAINT_UNIQUE' || String(e?.message || '').toLowerCase().includes('unique')) {
      return res.status(409).json({ error: 'That invoice/quote number is already in use' });
    }
    throw e;
  }
  refreshInvoiceTotalsFromLineItems(req.params.id);
  const payload = fullInvoicePayload(req.params.id);
  res.json(payload);
});

invoicesRouter.post('/:id/payments', requireAdminPermission('can_record_invoice_payments'), (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'Payments apply to invoices only, not quotes' });
  const { amount, paid_at, notes } = req.body;
  const numAmount = Number(amount);
  if (!numAmount || numAmount <= 0) return res.status(400).json({ error: 'amount must be a positive number' });
  const when = paid_at && String(paid_at).trim() ? String(paid_at).trim() : null;
  const payResult = db.prepare(`
    INSERT INTO invoice_payments (invoice_id, amount, paid_at, notes)
    VALUES (?, ?, COALESCE(?, datetime('now')), ?)
  `).run(req.params.id, numAmount, when, notes || null);
  try {
    syncInvoicePaymentStatus(req.params.id);
  } catch (e) {
    db.prepare('DELETE FROM invoice_payments WHERE id = ?').run(payResult.lastInsertRowid);
    return res.status(400).json({ error: e.message || 'Payment could not be applied: insufficient stock' });
  }
  res.status(201).json(fullInvoicePayload(req.params.id));
});

/**
 * Confirm an M-Pesa code the customer submitted in the portal: records it as a real payment (same as
 * "Record payment") once staff have checked it on the M-Pesa statement. Amount can be corrected.
 */
invoicesRouter.post('/:id/payment-claims/:claimId/confirm', requireAdminPermission('can_record_invoice_payments'), (req, res) => {
  const claim = db
    .prepare('SELECT * FROM portal_payment_claims WHERE id = ? AND invoice_id = ?')
    .get(req.params.claimId, req.params.id);
  if (!claim) return res.status(404).json({ error: 'Payment code not found' });
  if (claim.status !== 'pending') return res.status(400).json({ error: `This code was already ${claim.status}` });
  const amount = req.body?.amount != null && req.body.amount !== '' ? Number(req.body.amount) : Number(claim.amount);
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'amount must be a positive number' });
  const pay = db
    .prepare(`INSERT INTO invoice_payments (invoice_id, amount, paid_at, notes) VALUES (?, ?, datetime('now'), ?)`)
    .run(req.params.id, amount, `M-Pesa ${claim.mpesa_code} (customer portal)`);
  try {
    syncInvoicePaymentStatus(req.params.id);
  } catch (e) {
    db.prepare('DELETE FROM invoice_payments WHERE id = ?').run(pay.lastInsertRowid);
    return res.status(400).json({ error: e.message || 'Payment could not be applied' });
  }
  db.prepare(
    "UPDATE portal_payment_claims SET status = 'confirmed', amount = ?, payment_id = ?, reviewed_by_admin_user_id = ?, reviewed_at = datetime('now') WHERE id = ?",
  ).run(amount, pay.lastInsertRowid, req.admin?.id ?? null, claim.id);
  res.json(fullInvoicePayload(req.params.id));
});

/** Reject a submitted code that doesn't match the M-Pesa statement (the customer sees the reason). */
invoicesRouter.post('/:id/payment-claims/:claimId/reject', requireAdminPermission('can_record_invoice_payments'), (req, res) => {
  const claim = db
    .prepare('SELECT * FROM portal_payment_claims WHERE id = ? AND invoice_id = ?')
    .get(req.params.claimId, req.params.id);
  if (!claim) return res.status(404).json({ error: 'Payment code not found' });
  if (claim.status !== 'pending') return res.status(400).json({ error: `This code was already ${claim.status}` });
  const reason = String(req.body?.reason || '').trim().slice(0, 300) || 'We could not find this payment on our M-Pesa statement.';
  db.prepare(
    "UPDATE portal_payment_claims SET status = 'rejected', reject_reason = ?, reviewed_by_admin_user_id = ?, reviewed_at = datetime('now') WHERE id = ?",
  ).run(reason, req.admin?.id ?? null, claim.id);
  res.json(fullInvoicePayload(req.params.id));
});

invoicesRouter.delete('/:id/payments/:paymentId', requireAdminPermission('can_record_invoice_payments'), (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  const result = db.prepare('DELETE FROM invoice_payments WHERE id = ? AND invoice_id = ?').run(req.params.paymentId, req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Payment not found' });
  if (inv.type === 'invoice') syncInvoicePaymentStatus(req.params.id);
  res.status(204).send();
});

invoicesRouter.post('/:id/items', (req, res) => {
  const { description, quantity, unit_price, purchase_price, type, stock_item_id, vat_rate, vat_exempt, subtext, discount_percent } = req.body;
  // Price picked from past prices (estimate): stored so the quote shows it as "(est.)" with "prices may vary".
  const priceEstimated = req.body.price_estimated ? 1 : 0;
  const priceEstimateNote = priceEstimated ? String(req.body.price_estimate_note || '').slice(0, 200) || null : null;
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (!requireJobIntakeHandover(req, res)) return;

  if (String(type || '').toLowerCase() === 'header') {
    const title = String(description || '').trim();
    if (!title) return res.status(400).json({ error: 'Header title is required' });
    const sortOrder = nextInvoiceItemSortOrder(db, req.params.id);
    db.prepare(`
      INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, purchase_price, type, stock_item_id, vat_rate, vat_exempt, sort_order)
      VALUES (?, ?, 0, 0, 0, 'header', NULL, 0, 1, ?)
    `).run(req.params.id, title, sortOrder);
    const inserted = db
      .prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order DESC, id DESC LIMIT 1')
      .get(req.params.id);
    if (inv.type === 'quote') {
      const { purchase_price, ...rest } = inserted;
      return res.json(rest);
    }
    return res.json(inserted);
  }

  const resolved = resolveStockForInvoiceLine({
    stock_item_id,
    description,
    unit_price,
    purchase_price,
    type,
    inv,
  });
  if (resolved.error) return res.status(400).json({ error: resolved.error });
  if (!resolved.description || String(resolved.description).trim() === '') {
    return res.status(400).json({ error: 'description is required' });
  }
  if (resolved.unit_price == null || resolved.unit_price === '') {
    return res.status(400).json({ error: 'unit_price is required' });
  }
  const lineType = resolved.type;
  if (inv.job_id && lineType === 'labour') {
    const existingLabour = db
      .prepare(`SELECT id FROM invoice_items WHERE invoice_id = ? AND type = 'labour' LIMIT 1`)
      .get(req.params.id);
    if (existingLabour) {
      return res.status(400).json({ error: 'This document already has a labour line; it is updated automatically from the job.' });
    }
  }
  let pp = inv.type === 'quote' ? 0 : resolved.purchase_price ?? 0;
  if (inv.type === 'invoice' && inv.job_id && lineType === 'labour') {
    pp = computeJobLabourTotalUnitCost(inv.job_id);
  }
  const vat = normalizeInvoiceLineVat({ vat_rate, vat_exempt });
  const lineSubtext = normalizeLineSubtext(subtext);
  const lineDiscount = normalizeDiscountPercent(discount_percent);
  const sortOrder = nextInvoiceItemSortOrder(db, req.params.id);
  db.prepare(`
    INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, purchase_price, type, stock_item_id, vat_rate, vat_exempt, sort_order, subtext, discount_percent, price_estimated, price_estimate_note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    req.params.id,
    resolved.description,
    quantity ?? 1,
    resolved.unit_price,
    pp,
    lineType,
    resolved.stock_item_id,
    vat.vat_rate,
    vat.vat_exempt,
    sortOrder,
    lineSubtext,
    lineDiscount,
    priceEstimated,
    priceEstimateNote,
  );
  if (inv.type === 'quote' && Number(req.body.used_price) > 0) {
    const newId = db.prepare('SELECT id FROM invoice_items WHERE invoice_id = ? ORDER BY id DESC LIMIT 1').get(req.params.id)?.id;
    if (newId) setUsedOption(newId, req.body.used_price);
  }
  if (inv.job_id) syncLabourLinesForJob(inv.job_id);
  else refreshInvoiceTotalsFromLineItems(req.params.id);
  const stockWarning = afterInvoiceLinesChanged(req.params.id);
  const inserted = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY id DESC LIMIT 1').get(req.params.id);
  if (inv.type === 'quote') {
    const { purchase_price, ...rest } = inserted;
    return res.json(rest);
  }
  res.json(stockWarning ? { ...inserted, stock_warning: stockWarning } : inserted);
});

invoicesRouter.put('/:id/items/reorder', (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (!requireJobIntakeHandover(req, res)) return;
  const { item_ids } = req.body || {};
  if (!Array.isArray(item_ids) || item_ids.length === 0) {
    return res.status(400).json({ error: 'item_ids array is required' });
  }
  const existing = db
    .prepare('SELECT id FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id')
    .all(req.params.id)
    .map((r) => Number(r.id));
  if (item_ids.length !== existing.length) {
    return res.status(400).json({ error: 'item_ids must include every line on the document' });
  }
  const seen = new Set();
  for (const raw of item_ids) {
    const id = Number(raw);
    if (!Number.isFinite(id) || !existing.includes(id)) {
      return res.status(400).json({ error: 'Invalid item id in item_ids' });
    }
    if (seen.has(id)) return res.status(400).json({ error: 'Duplicate item id in item_ids' });
    seen.add(id);
  }
  const upd = db.prepare('UPDATE invoice_items SET sort_order = ? WHERE id = ? AND invoice_id = ?');
  item_ids.forEach((rawId, idx) => upd.run(idx, Number(rawId), req.params.id));
  res.json(fullInvoicePayload(req.params.id));
});

invoicesRouter.patch('/:id/items/:itemId', (req, res) => {
  const { description, quantity, unit_price, purchase_price: bodyPurchase, vat_rate, vat_exempt, stock_item_id, subtext, discount_percent } = req.body;
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (!requireJobIntakeHandover(req, res)) return;
  const item = db.prepare('SELECT * FROM invoice_items WHERE id = ? AND invoice_id = ?').get(req.params.itemId, req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  if (isHeaderLine(item)) {
    const title = description !== undefined ? String(description).trim() : String(item.description || '').trim();
    if (!title) return res.status(400).json({ error: 'Header title is required' });
    db.prepare(`UPDATE invoice_items SET description = ?, created_at = created_at WHERE id = ? AND invoice_id = ?`).run(
      title,
      req.params.itemId,
      req.params.id,
    );
    const updated = db.prepare('SELECT * FROM invoice_items WHERE id = ?').get(req.params.itemId);
    if (inv.type === 'quote') {
      const { purchase_price, ...rest } = updated;
      return res.json(rest);
    }
    return res.json(updated);
  }
  const lineType = String(item.type || 'other');
  const isCanonLabour = lineType === 'labour';
  const isJobLabourInvoice = inv.type === 'invoice' && isCanonLabour && inv.job_id != null;
  let nextDesc = description !== undefined ? description : item.description;
  let nextQty = quantity !== undefined ? quantity : item.quantity;
  let nextStockId =
    stock_item_id !== undefined
      ? stock_item_id == null || String(stock_item_id).trim() === ''
        ? null
        : Number(stock_item_id)
      : item.stock_item_id;
  if (nextStockId != null && (!Number.isFinite(nextStockId) || nextStockId <= 0)) {
    return res.status(400).json({ error: 'Invalid stock_item_id' });
  }
  if (isCanonLabour) {
    nextDesc = 'Labour';
    nextQty = 1;
    nextStockId = null;
  } else if (nextStockId) {
    const stock = db.prepare('SELECT id, code, name FROM stock_items WHERE id = ?').get(nextStockId);
    if (!stock) return res.status(404).json({ error: 'Stock item not found' });
  }
  let nextType = isCanonLabour ? 'labour' : nextStockId ? 'part' : lineType === 'part' ? 'other' : lineType;
  let nextPurchase =
    inv.type === 'quote' ? 0 : bodyPurchase !== undefined ? Number(bodyPurchase) : item.purchase_price ?? 0;
  if (isJobLabourInvoice) {
    nextPurchase = computeJobLabourTotalUnitCost(inv.job_id);
  }
  const vatInput =
    vat_rate !== undefined || vat_exempt !== undefined
      ? { vat_rate: vat_rate ?? item.vat_rate, vat_exempt: vat_exempt ?? item.vat_exempt }
      : { vat_rate: item.vat_rate, vat_exempt: item.vat_exempt };
  const vat = normalizeInvoiceLineVat(vatInput);
  const nextSubtext = subtext !== undefined ? normalizeLineSubtext(subtext) : item.subtext ?? null;
  const nextDiscount =
    discount_percent !== undefined ? normalizeDiscountPercent(discount_percent) : normalizeDiscountPercent(item.discount_percent);
  // Put back any stock already taken for this line; it's taken again below at the new quantity if the invoice is paid.
  if (Number(item.stock_deducted_qty) > 0) restoreStockDeductionForInvoiceItem(item.id);
  db.prepare(`
    UPDATE invoice_items SET description = ?, quantity = ?, unit_price = ?, purchase_price = ?, type = ?, stock_item_id = ?, vat_rate = ?, vat_exempt = ?, subtext = ?, discount_percent = ?, created_at = created_at
    WHERE id = ? AND invoice_id = ?
  `).run(
    nextDesc,
    nextQty,
    unit_price !== undefined ? unit_price : item.unit_price,
    nextPurchase,
    nextType,
    nextStockId,
    vat.vat_rate,
    vat.vat_exempt,
    nextSubtext,
    nextDiscount,
    req.params.itemId,
    req.params.id
  );
  // Second-hand option: { used_price: 12000 } adds / changes it, { used_price: null } removes it.
  syncNewPriceAfterEdit(req.params.itemId);
  if (req.body.used_price !== undefined && inv.type === 'quote') setUsedOption(req.params.itemId, req.body.used_price);
  // { used_unavailable: true }: we looked, no second-hand part is available (the customer sees this in the portal).
  if (req.body.used_unavailable !== undefined && inv.type === 'quote') markUsedUnavailable(req.params.itemId, !!req.body.used_unavailable);
  // Staff can tick / untick "estimated price" (e.g. once the supplier confirms the real price).
  if (req.body.price_estimated !== undefined) {
    const est = req.body.price_estimated ? 1 : 0;
    db.prepare('UPDATE invoice_items SET price_estimated = ?, price_estimate_note = CASE WHEN ? = 1 THEN COALESCE(?, price_estimate_note) ELSE NULL END WHERE id = ?').run(
      est,
      est,
      req.body.price_estimate_note != null ? String(req.body.price_estimate_note).slice(0, 200) : null,
      req.params.itemId,
    );
  }
  // { confirmed_price: 21500 }: the real price once the part is located. It replaces the estimated (new-part)
  // price and the line is no longer marked (est.). If the customer chose second-hand, the new-part price is
  // stored for the choice and the line keeps the second-hand price.
  if (req.body.confirmed_price !== undefined && inv.type === 'quote') {
    const confirmed = Number(String(req.body.confirmed_price).replace(/[, ]/g, ''));
    if (!(confirmed > 0)) return res.status(400).json({ error: 'Enter the confirmed price' });
    const cur = db.prepare('SELECT part_condition, used_price FROM invoice_items WHERE id = ?').get(req.params.itemId);
    if (cur.part_condition === 'used') {
      db.prepare('UPDATE invoice_items SET new_price = ?, price_estimated = 0, price_estimate_note = NULL WHERE id = ?').run(confirmed, req.params.itemId);
    } else {
      db.prepare('UPDATE invoice_items SET unit_price = ?, price_estimated = 0, price_estimate_note = NULL WHERE id = ?').run(confirmed, req.params.itemId);
      syncNewPriceAfterEdit(req.params.itemId);
    }
  }
  if (inv.job_id) syncLabourLinesForJob(inv.job_id);
  else refreshInvoiceTotalsFromLineItems(req.params.id);
  const hasLpo = db.prepare('SELECT 1 FROM lpo_lines WHERE invoice_item_id = ? LIMIT 1').get(req.params.itemId);
  const hasIpr = db.prepare('SELECT 1 FROM ipr_lines WHERE invoice_item_id = ? LIMIT 1').get(req.params.itemId);
  if (inv.type !== 'quote' && (hasLpo || hasIpr)) recalcPurchaseForInvoiceItem(req.params.itemId);
  const stockWarning = afterInvoiceLinesChanged(req.params.id);
  const updated = db.prepare('SELECT * FROM invoice_items WHERE id = ?').get(req.params.itemId);
  if (inv.type === 'quote') {
    const { purchase_price, ...rest } = updated;
    return res.json(rest);
  }
  res.json(stockWarning ? { ...updated, stock_warning: stockWarning } : updated);
});

/** Staff tick / untick a progress stage on an invoice line (LPO issued, Received, Fitted). */
invoicesRouter.patch('/:id/items/:itemId/progress', requireAdminAuth, (req, res) => {
  const stage = String(req.body?.stage || '');
  if (!MANUAL_STAGES.includes(stage)) {
    return res.status(400).json({ error: `stage must be one of: ${MANUAL_STAGES.join(', ')}` });
  }
  const done = !!req.body?.done;
  const inv = db.prepare('SELECT id, type FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'Progress is tracked on invoice lines' });
  const item = db
    .prepare('SELECT * FROM invoice_items WHERE id = ? AND invoice_id = ?')
    .get(req.params.itemId, req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  if (isHeaderLine(item) || String(item.type || '') === 'labour') {
    return res.status(400).json({ error: 'This line has no progress tracker' });
  }

  const by = req.admin?.display_name || req.admin?.username || null;
  if (done) {
    db.prepare(
      `UPDATE invoice_items SET ${stage}_at = COALESCE(${stage}_at, datetime('now')), ${stage}_by = COALESCE(${stage}_by, ?) WHERE id = ?`,
    ).run(by, item.id);
  } else {
    db.prepare(`UPDATE invoice_items SET ${stage}_at = NULL, ${stage}_by = NULL WHERE id = ?`).run(item.id);
  }
  const updated = db.prepare('SELECT * FROM invoice_items WHERE id = ?').get(item.id);
  attachInvoiceLineProgress(inv.id, [updated], { includeWho: true });
  res.json(updated);
});

invoicesRouter.delete('/:id/items/:itemId', (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (!requireJobIntakeHandover(req, res)) return;
  const existing = db.prepare('SELECT id FROM invoice_items WHERE id = ? AND invoice_id = ?').get(req.params.itemId, req.params.id);
  if (!existing) return res.status(404).json({ error: 'Item not found' });
  // Deleting the line would also delete the LPO / IPR lines ordered against it (cascade), so refuse.
  const linkedDocs = db
    .prepare(
      `SELECT l.ref FROM lpo_lines ll JOIN lpos l ON l.id = ll.lpo_id WHERE ll.invoice_item_id = ?
       UNION SELECT ip.ref FROM ipr_lines il JOIN iprs ip ON ip.id = il.ipr_id WHERE il.invoice_item_id = ?`,
    )
    .all(req.params.itemId, req.params.itemId)
    .map((r) => r.ref);
  if (linkedDocs.length) {
    return res.status(400).json({
      error: `This line has parts on ${linkedDocs.join(', ')}. Remove them from the LPO/IPR on the job page first, or edit the line instead.`,
    });
  }
  restoreStockDeductionForInvoiceItem(req.params.itemId);
  const result = db.prepare('DELETE FROM invoice_items WHERE id = ? AND invoice_id = ?').run(req.params.itemId, req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Item not found' });
  if (inv.job_id) syncLabourLinesForJob(inv.job_id);
  else refreshInvoiceTotalsFromLineItems(req.params.id);
  afterInvoiceLinesChanged(req.params.id);
  res.status(204).send();
});

invoicesRouter.get('/:id/lpos', (req, res) => {
  const inv = db.prepare('SELECT id, type FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'LPOs apply to invoices only' });
  res.json(getLposForInvoice(req.params.id));
});

invoicesRouter.post('/:id/lpos', requireAdminPermission('can_create_lpos'), (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (!requireJobIntakeHandover(req, res)) return;
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'LPOs apply to invoices only' });
  const repeatCostDoc = invoiceBelongsToRepeatJob(req.params.id);
  const { supplier_id, notes, lines } = req.body;
  if (supplier_id == null || supplier_id === '') return res.status(400).json({ error: 'supplier_id is required' });
  const sup = db.prepare('SELECT id FROM suppliers WHERE id = ?').get(supplier_id);
  if (!sup) return res.status(404).json({ error: 'Supplier not found' });
  if (!Array.isArray(lines) || lines.length === 0) return res.status(400).json({ error: 'At least one LPO line is required' });
  const ref = nextSequenceRef('lpo', 'LPO');
  const insLpo = db.prepare(
    `INSERT INTO lpos (invoice_id, supplier_id, ref, notes, public_verify_token) VALUES (?, ?, ?, ?, ?)`,
  );
  const r = insLpo.run(req.params.id, supplier_id, ref, notes || null, newLpoPublicVerifyToken());
  const lpoId = r.lastInsertRowid;
  const insLine = db.prepare(
    `INSERT INTO lpo_lines (lpo_id, invoice_item_id, stock_item_id, description, quantity, unit_cost, vat_rate, vat_exempt) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
  );
  const itemIds = [];
  for (const ln of lines) {
    const rawIid = ln.invoice_item_id;
    const desc = (ln.description || '').trim();
    const qty = Number(ln.quantity);
    const uc = Number(ln.unit_cost);
    let iid = null;
    if (rawIid != null && rawIid !== '') {
      const n = Number(rawIid);
      if (!Number.isFinite(n) || n <= 0) {
        return res.status(400).json({ error: 'Each line needs a valid invoice_item_id when set' });
      }
      const item = db.prepare('SELECT id, type FROM invoice_items WHERE id = ? AND invoice_id = ?').get(n, req.params.id);
      if (!item) return res.status(400).json({ error: 'Invalid invoice_item_id for this invoice' });
      if (isHeaderLine(item)) return res.status(400).json({ error: 'Section headers cannot be linked to LPO lines' });
      iid = n;
    } else if (!repeatCostDoc) {
      return res.status(400).json({ error: 'Each line needs invoice_item_id' });
    }
    if (!desc) return res.status(400).json({ error: 'Each line needs a description' });
    if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'Each line needs a positive quantity' });
    if (!Number.isFinite(uc) || uc < 0) return res.status(400).json({ error: 'Each line needs a valid unit_cost' });
    const { vat_rate, vat_exempt } = normalizeLpoLineVat(ln);
    if (vat_exempt !== 1 && vat_rate > 100) return res.status(400).json({ error: 'vat_rate cannot exceed 100' });
    insLine.run(lpoId, iid, desc, qty, uc, vat_rate, vat_exempt);
    if (iid != null) itemIds.push(iid);
  }
  recalcPurchaseForItemIds(itemIds);
  res.status(201).json(fullInvoicePayload(req.params.id));
});

invoicesRouter.patch('/:id/lpos/:lpoId', requireAdminPermission('can_create_lpos'), (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (!requireJobIntakeHandover(req, res)) return;
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'LPOs apply to invoices only' });
  const lpo = db.prepare('SELECT * FROM lpos WHERE id = ? AND invoice_id = ?').get(req.params.lpoId, req.params.id);
  if (!lpo) return res.status(404).json({ error: 'LPO not found' });
  if (Number(lpo.finalized) === 1) return res.status(400).json({ error: 'Cannot edit a finalised LPO' });
  const { supplier_id, notes, lines } = req.body;
  const oldItemIds = db
    .prepare('SELECT DISTINCT invoice_item_id FROM lpo_lines WHERE lpo_id = ?')
    .all(req.params.lpoId)
    .map((row) => row.invoice_item_id)
    .filter(Boolean);
  if (supplier_id !== undefined) {
    if (supplier_id === null || supplier_id === '') return res.status(400).json({ error: 'supplier_id is required when updating supplier' });
    const sup = db.prepare('SELECT id FROM suppliers WHERE id = ?').get(supplier_id);
    if (!sup) return res.status(404).json({ error: 'Supplier not found' });
    db.prepare(`UPDATE lpos SET supplier_id = ?, updated_at = datetime('now') WHERE id = ?`).run(supplier_id, req.params.lpoId);
  }
  if (notes !== undefined) {
    db.prepare(`UPDATE lpos SET notes = ?, updated_at = datetime('now') WHERE id = ?`).run(notes, req.params.lpoId);
  }
  if (Array.isArray(lines)) {
    if (lines.length === 0) return res.status(400).json({ error: 'At least one LPO line is required' });
    const repeatCostDoc = invoiceBelongsToRepeatJob(req.params.id);
    db.prepare('DELETE FROM lpo_lines WHERE lpo_id = ?').run(req.params.lpoId);
    const insLine = db.prepare(
      `INSERT INTO lpo_lines (lpo_id, invoice_item_id, stock_item_id, description, quantity, unit_cost, vat_rate, vat_exempt) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
    );
    const newItemIds = [];
    for (const ln of lines) {
      const rawIid = ln.invoice_item_id;
      const desc = (ln.description || '').trim();
      const qty = Number(ln.quantity);
      const uc = Number(ln.unit_cost);
      let iid = null;
      if (rawIid != null && rawIid !== '') {
        const n = Number(rawIid);
        if (!Number.isFinite(n) || n <= 0) {
          return res.status(400).json({ error: 'Each line needs a valid invoice_item_id when set' });
        }
        const item = db.prepare('SELECT id, type FROM invoice_items WHERE id = ? AND invoice_id = ?').get(n, req.params.id);
        if (!item) return res.status(400).json({ error: 'Invalid invoice_item_id for this invoice' });
        if (isHeaderLine(item)) return res.status(400).json({ error: 'Section headers cannot be linked to LPO lines' });
        iid = n;
      } else if (!repeatCostDoc) {
        return res.status(400).json({ error: 'Each line needs invoice_item_id' });
      }
      if (!desc) return res.status(400).json({ error: 'Each line needs a description' });
      if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'Each line needs a positive quantity' });
      if (!Number.isFinite(uc) || uc < 0) return res.status(400).json({ error: 'Each line needs a valid unit_cost' });
      const { vat_rate, vat_exempt } = normalizeLpoLineVat(ln);
      if (vat_exempt !== 1 && vat_rate > 100) return res.status(400).json({ error: 'vat_rate cannot exceed 100' });
      insLine.run(req.params.lpoId, iid, desc, qty, uc, vat_rate, vat_exempt);
      if (iid != null) newItemIds.push(iid);
    }
    recalcPurchaseForItemIds([...oldItemIds, ...newItemIds]);
    db.prepare(`UPDATE lpos SET approved = 0, approved_at = NULL, approved_by_admin_user_id = NULL, updated_at = datetime('now') WHERE id = ?`)
      .run(req.params.lpoId);
  }
  res.json(fullInvoicePayload(req.params.id));
});

invoicesRouter.delete('/:id/lpos/:lpoId', requireAdminPermission('can_create_lpos'), (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (!requireJobIntakeHandover(req, res)) return;
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'LPOs apply to invoices only' });
  const lpo = db.prepare('SELECT id FROM lpos WHERE id = ? AND invoice_id = ?').get(req.params.lpoId, req.params.id);
  if (!lpo) return res.status(404).json({ error: 'LPO not found' });
  if (Number(lpo.finalized) === 1) return res.status(400).json({ error: 'Cannot delete a finalised LPO' });
  const itemIds = db
    .prepare('SELECT DISTINCT invoice_item_id FROM lpo_lines WHERE lpo_id = ?')
    .all(req.params.lpoId)
    .map((row) => row.invoice_item_id)
    .filter(Boolean);
  db.prepare('DELETE FROM lpos WHERE id = ?').run(req.params.lpoId);
  recalcPurchaseForItemIds(itemIds, { clearIfNoAlloc: true });
  res.json(fullInvoicePayload(req.params.id));
});

invoicesRouter.post('/:id/lpos/:lpoId/approve', requireAdminPermission('can_approve_lpo_ipr'), (req, res) => {
  if (!requireJobIntakeHandover(req, res)) return;
  const lpo = db.prepare('SELECT * FROM lpos WHERE id = ? AND invoice_id = ?').get(req.params.lpoId, req.params.id);
  if (!lpo) return res.status(404).json({ error: 'LPO not found' });
  if (Number(lpo.finalized) === 1) return res.status(400).json({ error: 'Already finalised' });
  db.prepare(
    `UPDATE lpos SET approved = 1, approved_at = datetime('now'), approved_by_admin_user_id = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(req.admin.id, lpo.id);
  res.json(fullInvoicePayload(req.params.id));
});

invoicesRouter.patch('/:id/lpos/:lpoId/lines/:lineId/receipt', requireAdminAuth, (req, res) => {
  if (!requireJobIntakeHandover(req, res)) return;
  const lpo = db.prepare('SELECT * FROM lpos WHERE id = ? AND invoice_id = ?').get(req.params.lpoId, req.params.id);
  if (!lpo) return res.status(404).json({ error: 'LPO not found' });
  const line = db.prepare('SELECT * FROM lpo_lines WHERE id = ? AND lpo_id = ?').get(req.params.lineId, req.params.lpoId);
  if (!line) return res.status(404).json({ error: 'Line not found' });
  const assigned = req.body?.assigned_admin_user_id != null ? Number(req.body.assigned_admin_user_id) : null;
  const received = req.body?.received_confirmed !== undefined ? (req.body.received_confirmed ? 1 : 0) : null;
  const fitted = req.body?.fitted_confirmed !== undefined ? (req.body.fitted_confirmed ? 1 : 0) : null;
  const fittingOnly = fitted !== null && received === null && assigned === null;
  if (Number(lpo.finalized) === 1 && !fittingOnly) return res.status(400).json({ error: 'Already finalised' });
  if (Number(lpo.approved) !== 1) {
    return res.status(400).json({ error: 'LPO must be approved before marking parts received' });
  }
  if (assigned !== null && (!Number.isFinite(assigned) || assigned <= 0)) return res.status(400).json({ error: 'Invalid assigned_admin_user_id' });
  const canAssign = Boolean(req.admin.permissions?.can_assign_lpo_ipr_receivers);
  if (assigned !== null && !canAssign) return res.status(403).json({ error: 'You do not have permission to assign line receivers' });
  if (assigned !== null) {
    const au = db.prepare('SELECT id FROM admin_users WHERE id = ? AND active = 1').get(assigned);
    if (!au) return res.status(400).json({ error: 'Assigned team member not found' });
  }
  const nextAssigned = assigned ?? (line.assigned_admin_user_id || null);
  if (received === 1 && !nextAssigned) return res.status(400).json({ error: 'Assign a team member before marking received' });
  if (received !== null && req.admin.id !== Number(nextAssigned || 0)) {
    return res.status(403).json({ error: 'Only assigned team member can confirm receipt' });
  }
  const nextReceived = received === null ? Number(line.received_confirmed) === 1 : received === 1;
  if (fitted === 1 && !nextReceived) {
    return res.status(400).json({ error: 'Mark the part received before marking it fitted' });
  }
  const canManageFit = Boolean(
    req.admin.permissions?.can_finalize_lpos || req.admin.permissions?.can_assign_lpo_ipr_receivers,
  );
  if (fitted !== null && req.admin.id !== Number(nextAssigned || 0) && !canManageFit) {
    return res.status(403).json({ error: 'Only the assigned team member can mark this part fitted' });
  }
  const fittedToStore = received === 0 ? 0 : fitted;
  db.prepare(
    `UPDATE lpo_lines
     SET assigned_admin_user_id = COALESCE(?, assigned_admin_user_id),
         received_confirmed = COALESCE(?, received_confirmed),
         received_confirmed_at = CASE WHEN ? = 1 THEN datetime('now') WHEN ? = 0 THEN NULL ELSE received_confirmed_at END,
         received_confirmed_by_admin_user_id = CASE WHEN ? = 1 THEN ? WHEN ? = 0 THEN NULL ELSE received_confirmed_by_admin_user_id END,
         fitted_confirmed = COALESCE(?, fitted_confirmed),
         fitted_confirmed_at = CASE WHEN ? = 1 THEN datetime('now') WHEN ? = 0 THEN NULL ELSE fitted_confirmed_at END,
         fitted_confirmed_by_admin_user_id = CASE WHEN ? = 1 THEN ? WHEN ? = 0 THEN NULL ELSE fitted_confirmed_by_admin_user_id END
     WHERE id = ? AND lpo_id = ?`,
  ).run(
    assigned,
    received,
    received,
    received,
    received,
    req.admin.id,
    received,
    fittedToStore,
    fittedToStore,
    fittedToStore,
    fittedToStore,
    req.admin.id,
    fittedToStore,
    req.params.lineId,
    req.params.lpoId,
  );
  res.json(fullInvoicePayload(req.params.id));
});

invoicesRouter.post('/:id/lpos/:lpoId/finalize', requireAdminPermission('can_finalize_lpos'), (req, res) => {
  if (!requireJobIntakeHandover(req, res)) return;
  const lpo = db.prepare('SELECT * FROM lpos WHERE id = ? AND invoice_id = ?').get(req.params.lpoId, req.params.id);
  if (!lpo) return res.status(404).json({ error: 'LPO not found' });
  if (Number(lpo.finalized) === 1) return res.status(400).json({ error: 'Already finalised' });
  if (Number(lpo.approved) !== 1) return res.status(400).json({ error: 'LPO must be approved before finalisation' });
  const progress = receiptProgress('lpo_lines', 'lpo_id', lpo.id);
  if (!progress.allReceived) return res.status(400).json({ error: 'All LPO lines must be marked received before finalisation' });
  db.prepare(`UPDATE lpos SET finalized = 1, updated_at = datetime('now') WHERE id = ?`).run(lpo.id);
  res.json(fullInvoicePayload(req.params.id));
});

function insertIprLinesFromBody(invoiceId, iprId, lines) {
  const insLine = db.prepare(
    `INSERT INTO ipr_lines (ipr_id, invoice_item_id, stock_item_id, description, quantity, unit_cost, vat_rate, vat_exempt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const itemIds = [];
  for (const ln of lines) {
    const iid = ln.invoice_item_id;
    const sid = ln.stock_item_id;
    const qty = Number(ln.quantity);
    const uc = Number(ln.unit_cost);
    if (iid == null || iid === '') throw new Error('Each line needs invoice_item_id');
    if (sid == null || sid === '') throw new Error('Each line needs stock_item_id');
    const stock = db.prepare('SELECT * FROM stock_items WHERE id = ?').get(sid);
    if (!stock) throw new Error('Stock item not found');
    const c = String(stock.code || '').trim();
    const n = String(stock.name || '').trim();
    const autoDesc = c ? `${c} — ${n || 'Stock'}` : n || 'Stock';
    const desc = (ln.description || '').trim() || autoDesc;
    if (!desc) throw new Error('Each line needs a description');
    if (!Number.isFinite(qty) || qty <= 0) throw new Error('Each line needs a positive quantity');
    if (!Number.isFinite(uc) || uc < 0) throw new Error('Each line needs a valid unit_cost');
    const item = db.prepare('SELECT id, type FROM invoice_items WHERE id = ? AND invoice_id = ?').get(iid, invoiceId);
    if (!item) throw new Error('Invalid invoice_item_id for this invoice');
    if (isHeaderLine(item)) throw new Error('Section headers cannot be linked to IPR lines');
    const { vat_rate, vat_exempt } = normalizeLpoLineVat(ln);
    if (vat_exempt !== 1 && vat_rate > 100) throw new Error('vat_rate cannot exceed 100');
    insLine.run(iprId, iid, sid, desc, qty, uc, vat_rate, vat_exempt);
    itemIds.push(iid);
  }
  return itemIds;
}

invoicesRouter.get('/:id/iprs', (req, res) => {
  const inv = db.prepare('SELECT id, type FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'IPRs apply to invoices only' });
  res.json(getIprsForInvoice(req.params.id));
});

invoicesRouter.post('/:id/iprs', requireAdminPermission('can_create_iprs'), (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (!requireJobIntakeHandover(req, res)) return;
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'IPRs apply to invoices only' });
  const { notes, lines } = req.body;
  if (!Array.isArray(lines) || lines.length === 0) return res.status(400).json({ error: 'At least one IPR line is required' });
  const ref = nextSequenceRef('ipr', 'IPR');
  let iprId;
  try {
    const r = db
      .prepare(`INSERT INTO iprs (invoice_id, ref, notes, finalized) VALUES (?, ?, ?, 0)`)
      .run(req.params.id, ref, notes || null);
    iprId = r.lastInsertRowid;
    insertIprLinesFromBody(req.params.id, iprId, lines);
    recalcPurchaseForAllAllocatedLinesOnInvoice(req.params.id);
  } catch (e) {
    if (iprId) db.prepare('DELETE FROM iprs WHERE id = ?').run(iprId);
    return res.status(400).json({ error: e.message || 'Invalid IPR data' });
  }
  res.status(201).json({ invoice: fullInvoicePayload(req.params.id), ipr: getIprDocument(req.params.id, iprId) });
});

invoicesRouter.patch('/:id/iprs/:iprId', requireAdminPermission('can_create_iprs'), (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (!requireJobIntakeHandover(req, res)) return;
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'IPRs apply to invoices only' });
  const ipr = db.prepare('SELECT * FROM iprs WHERE id = ? AND invoice_id = ?').get(req.params.iprId, req.params.id);
  if (!ipr) return res.status(404).json({ error: 'IPR not found' });
  if (Number(ipr.finalized) === 1) return res.status(400).json({ error: 'Cannot edit a finalised IPR' });
  const { notes, lines } = req.body;
  if (notes !== undefined) {
    db.prepare(`UPDATE iprs SET notes = ?, updated_at = datetime('now') WHERE id = ?`).run(notes ?? null, req.params.iprId);
  }
  if (Array.isArray(lines)) {
    if (lines.length === 0) return res.status(400).json({ error: 'At least one IPR line is required' });
    try {
      db.prepare('DELETE FROM ipr_lines WHERE ipr_id = ?').run(req.params.iprId);
      insertIprLinesFromBody(req.params.id, req.params.iprId, lines);
      db.prepare(`UPDATE iprs SET approved = 0, approved_at = NULL, approved_by_admin_user_id = NULL, updated_at = datetime('now') WHERE id = ?`)
        .run(req.params.iprId);
      recalcPurchaseForAllAllocatedLinesOnInvoice(req.params.id);
    } catch (e) {
      return res.status(400).json({ error: e.message || 'Invalid IPR data' });
    }
  }
  res.json({ invoice: fullInvoicePayload(req.params.id), ipr: getIprDocument(req.params.id, req.params.iprId) });
});

invoicesRouter.delete('/:id/iprs/:iprId', requireAdminPermission('can_create_iprs'), (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (!requireJobIntakeHandover(req, res)) return;
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'IPRs apply to invoices only' });
  const ipr = db.prepare('SELECT * FROM iprs WHERE id = ? AND invoice_id = ?').get(req.params.iprId, req.params.id);
  if (!ipr) return res.status(404).json({ error: 'IPR not found' });
  if (Number(ipr.finalized) === 1) return res.status(400).json({ error: 'Cannot delete a finalised IPR' });
  const itemIds = db
    .prepare('SELECT DISTINCT invoice_item_id FROM ipr_lines WHERE ipr_id = ?')
    .all(req.params.iprId)
    .map((row) => row.invoice_item_id)
    .filter(Boolean);
  db.prepare('DELETE FROM iprs WHERE id = ?').run(req.params.iprId);
  recalcPurchaseForItemIds(itemIds, { clearIfNoAlloc: true });
  res.json(fullInvoicePayload(req.params.id));
});

invoicesRouter.post('/:id/iprs/:iprId/approve', requireAdminPermission('can_approve_lpo_ipr'), (req, res) => {
  if (!requireJobIntakeHandover(req, res)) return;
  const ipr = db.prepare('SELECT * FROM iprs WHERE id = ? AND invoice_id = ?').get(req.params.iprId, req.params.id);
  if (!ipr) return res.status(404).json({ error: 'IPR not found' });
  if (Number(ipr.finalized) === 1) return res.status(400).json({ error: 'Already finalised' });
  db.prepare(
    `UPDATE iprs SET approved = 1, approved_at = datetime('now'), approved_by_admin_user_id = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(req.admin.id, ipr.id);
  res.json({ invoice: fullInvoicePayload(req.params.id), ipr: getIprDocument(req.params.id, ipr.id) });
});

invoicesRouter.patch('/:id/iprs/:iprId/lines/:lineId/receipt', requireAdminAuth, (req, res) => {
  if (!requireJobIntakeHandover(req, res)) return;
  const ipr = db.prepare('SELECT * FROM iprs WHERE id = ? AND invoice_id = ?').get(req.params.iprId, req.params.id);
  if (!ipr) return res.status(404).json({ error: 'IPR not found' });
  if (Number(ipr.finalized) === 1) return res.status(400).json({ error: 'Already finalised' });
  if (Number(ipr.approved) !== 1) {
    return res.status(400).json({ error: 'IPR must be approved before marking parts received' });
  }
  const line = db.prepare('SELECT * FROM ipr_lines WHERE id = ? AND ipr_id = ?').get(req.params.lineId, req.params.iprId);
  if (!line) return res.status(404).json({ error: 'Line not found' });
  const assigned = req.body?.assigned_admin_user_id != null ? Number(req.body.assigned_admin_user_id) : null;
  const received = req.body?.received_confirmed !== undefined ? (req.body.received_confirmed ? 1 : 0) : null;
  if (assigned !== null && (!Number.isFinite(assigned) || assigned <= 0)) return res.status(400).json({ error: 'Invalid assigned_admin_user_id' });
  const canAssign = Boolean(req.admin.permissions?.can_assign_lpo_ipr_receivers);
  if (assigned !== null && !canAssign) return res.status(403).json({ error: 'You do not have permission to assign line receivers' });
  if (assigned !== null) {
    const au = db.prepare('SELECT id FROM admin_users WHERE id = ? AND active = 1').get(assigned);
    if (!au) return res.status(400).json({ error: 'Assigned team member not found' });
  }
  const nextAssigned = assigned ?? (line.assigned_admin_user_id || null);
  if (received === 1 && !nextAssigned) return res.status(400).json({ error: 'Assign a team member before marking received' });
  if (received !== null && req.admin.id !== Number(nextAssigned || 0)) {
    return res.status(403).json({ error: 'Only assigned team member can confirm receipt' });
  }
  db.prepare(
    `UPDATE ipr_lines
     SET assigned_admin_user_id = COALESCE(?, assigned_admin_user_id),
         received_confirmed = COALESCE(?, received_confirmed),
         received_confirmed_at = CASE WHEN ? = 1 THEN datetime('now') WHEN ? = 0 THEN NULL ELSE received_confirmed_at END,
         received_confirmed_by_admin_user_id = CASE WHEN ? = 1 THEN ? WHEN ? = 0 THEN NULL ELSE received_confirmed_by_admin_user_id END
     WHERE id = ? AND ipr_id = ?`,
  ).run(
    assigned,
    received,
    received,
    received,
    received,
    req.admin.id,
    received,
    req.params.lineId,
    req.params.iprId,
  );
  res.json({ invoice: fullInvoicePayload(req.params.id), ipr: getIprDocument(req.params.id, req.params.iprId) });
});

invoicesRouter.post('/:id/iprs/:iprId/finalize', requireAdminPermission('can_finalize_iprs'), (req, res) => {
  if (!requireJobIntakeHandover(req, res)) return;
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'IPRs apply to invoices only' });
  const ipr = db.prepare('SELECT * FROM iprs WHERE id = ? AND invoice_id = ?').get(req.params.iprId, req.params.id);
  if (!ipr) return res.status(404).json({ error: 'IPR not found' });
  if (Number(ipr.finalized) === 1) return res.status(400).json({ error: 'Already finalised' });
  if (Number(ipr.approved) !== 1) return res.status(400).json({ error: 'IPR must be approved before finalisation' });
  const progress = receiptProgress('ipr_lines', 'ipr_id', ipr.id);
  if (!progress.allReceived) return res.status(400).json({ error: 'All IPR lines must be marked received before finalisation' });
  const lines = db.prepare('SELECT * FROM ipr_lines WHERE ipr_id = ? ORDER BY id').all(ipr.id);
  if (lines.length === 0) return res.status(400).json({ error: 'No lines to finalise' });
  try {
    transactionSync((tx) => {
      for (const ln of lines) {
        const qty = Number(ln.quantity);
        const out = tx.run(
          `UPDATE stock_items SET quantity = quantity - ?, updated_at = datetime('now') WHERE id = ? AND quantity >= ?`,
          [qty, ln.stock_item_id, qty],
        );
        if (!out.changes) throw new Error(`Insufficient stock for one or more lines`);
      }
      tx.run(`UPDATE iprs SET finalized = 1, updated_at = datetime('now') WHERE id = ?`, [ipr.id]);
    });
  } catch (e) {
    return res.status(400).json({ error: e.message || 'Finalise failed' });
  }
  recalcPurchaseForAllAllocatedLinesOnInvoice(req.params.id);
  res.json({ invoice: fullInvoicePayload(req.params.id), ipr: getIprDocument(req.params.id, ipr.id) });
});

const invoicePdfRowSql = `
  SELECT i.*, c.name as customer_name, c.email as customer_email, c.phone as customer_phone, c.address as customer_address,
    v.registration, v.make, v.model, v.vin, v.year, v.odometer,
    j.job_number, j.notes as job_notes, j.odometer_in, j.odometer_out
  FROM invoices i
  JOIN customers c ON i.customer_id = c.id
  LEFT JOIN vehicles v ON i.vehicle_id = v.id
  LEFT JOIN jobs j ON i.job_id = j.id
  WHERE i.id = ?
`;

invoicesRouter.get('/:id/lpos/:lpoId/pdf', async (req, res) => {
  try {
  const inv = db.prepare(invoicePdfRowSql).get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'LPO PDF applies to invoices only' });
  const lpo = db
    .prepare(
      `
    SELECT l.*, s.name AS supplier_name, s.address AS supplier_address, s.phone AS supplier_phone, s.email AS supplier_email, s.pin AS supplier_pin,
      appr.display_name AS approved_by_display_name
    FROM lpos l
    JOIN suppliers s ON s.id = l.supplier_id
    LEFT JOIN admin_users appr ON appr.id = l.approved_by_admin_user_id
    WHERE l.id = ? AND l.invoice_id = ?
  `,
    )
    .get(req.params.lpoId, req.params.id);
  if (!lpo) return res.status(404).json({ error: 'LPO not found' });
  if (Number(lpo.approved) !== 1) return res.status(400).json({ error: 'LPO must be approved before printing' });
  const lines = db
    .prepare(
      `
    SELECT ll.*, ii.description AS ii_desc, si.code AS stock_code, si.name AS stock_name,
      rbu.display_name AS received_by_display_name,
      CASE
        WHEN ii.id IS NOT NULL THEN ii.description
        WHEN IFNULL(si.code, '') != '' THEN TRIM(si.code || ' — ' || COALESCE(si.name, ''))
        ELSE COALESCE(si.name, ll.description)
      END AS invoice_line_description
    FROM lpo_lines ll
    LEFT JOIN invoice_items ii ON ii.id = ll.invoice_item_id
    LEFT JOIN stock_items si ON si.id = ll.stock_item_id
    LEFT JOIN admin_users rbu ON rbu.id = ll.received_confirmed_by_admin_user_id
    WHERE ll.lpo_id = ?
    ORDER BY ll.id
  `,
    )
    .all(lpo.id);

  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  const safeName = String(lpo.ref || 'LPO').replace(/[^a-zA-Z0-9-_]/g, '_');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}.pdf"`);
  doc.pipe(res);

  const { company } = config;
  const dateStr = new Date(lpo.created_at || Date.now()).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const hasStockOnlyLines =
    lines.length > 0 && lines.every((ln) => (ln.invoice_item_id == null || ln.invoice_item_id === '') && ln.stock_item_id != null);
  const secondColHeader = hasStockOnlyLines ? 'Stock item' : 'Invoice line';
  const { margin, contentWidth, yContent } = drawWorkshopDocumentHeader(doc, inv, company, {
    docBoxTitle: 'LOCAL PURCHASE ORDER',
    docBoxNumber: lpo.ref,
    dateLabel: 'LPO date',
    dateValue: dateStr,
    showCustomerAndVehicle: false,
  });

  let y = yContent;
  doc.fontSize(10).font('Helvetica-Bold').text('SUPPLIER (order placed with):', margin, y);
  y = doc.y + 4;
  doc.fontSize(11).font('Helvetica-Bold').text(lpo.supplier_name || '—', margin, y);
  y = doc.y + 6;
  doc.fontSize(9).font('Helvetica');
  if (lpo.supplier_address) {
    doc.text(lpo.supplier_address, margin, y, { width: contentWidth });
    y = doc.y + 4;
  }
  if (lpo.supplier_phone) {
    doc.text(`Tel: ${lpo.supplier_phone}`, margin, y);
    y = doc.y + 4;
  }
  if (lpo.supplier_email) {
    doc.text(`Email: ${lpo.supplier_email}`, margin, y);
    y = doc.y + 4;
  }
  doc.text(`PIN: ${lpo.supplier_pin || '—'}`, margin, y);
  y = doc.y + 4;
  y += 8;
  doc.fillColor('#000000');
  if (lpo.notes) {
    doc.font('Helvetica-Oblique').text(`Notes: ${lpo.notes}`, margin, y, { width: contentWidth });
    y = doc.y + 10;
    doc.font('Helvetica');
  }

  /** Extra space between right-aligned VAT amt and Received by (pt); avoids glyph overflow touching the next column. */
  const gutterVatRecv = 10;
  const colDesc = contentWidth * 0.15;
  const colInvLine = contentWidth * 0.17;
  const colQty = contentWidth * 0.055;
  const colUnit = contentWidth * 0.12;
  const colVatP = contentWidth * 0.06;
  const colVatAmt = contentWidth * 0.16;
  const colRecv = contentWidth * 0.145 - gutterVatRecv;
  const colGross = contentWidth * 0.14;
  const xInv = margin + colDesc;
  const xQty = xInv + colInvLine;
  const xUnit = xQty + colQty;
  const xVatP = xUnit + colUnit;
  const xVatAmt = xVatP + colVatP;
  const xRecv = xVatAmt + colVatAmt + gutterVatRecv;
  const xGross = xRecv + colRecv;
  const tableTop = y;
  doc.fontSize(8).font('Helvetica-Bold');
  const hdrH = Math.max(
    doc.heightOfString('Purchase item', { width: colDesc }),
    doc.heightOfString(secondColHeader, { width: colInvLine }),
    doc.heightOfString('Qty', { width: colQty, align: 'right' }),
    doc.heightOfString('Unit ex VAT', { width: colUnit, align: 'right' }),
    doc.heightOfString('VAT', { width: colVatP, align: 'right' }),
    doc.heightOfString('VAT amt', { width: colVatAmt, align: 'right' }),
    doc.heightOfString('Received by', { width: colRecv }),
    doc.heightOfString('Line total', { width: colGross, align: 'right' }),
    10,
  );
  doc.text('Purchase item', margin, tableTop, { width: colDesc });
  doc.text(secondColHeader, xInv, tableTop, { width: colInvLine });
  doc.text('Qty', xQty, tableTop, { width: colQty, align: 'right' });
  doc.text('Unit ex VAT', xUnit, tableTop, { width: colUnit, align: 'right' });
  doc.text('VAT', xVatP, tableTop, { width: colVatP, align: 'right' });
  doc.text('VAT amt', xVatAmt, tableTop, { width: colVatAmt, align: 'right' });
  doc.text('Received by', xRecv, tableTop, { width: colRecv });
  doc.text('Line total', xGross, tableTop, { width: colGross, align: 'right' });
  const ruleY = tableTop + hdrH + 4;
  doc.moveTo(margin, ruleY).lineTo(margin + contentWidth, ruleY).stroke();

  y = ruleY + 8;
  doc.font('Helvetica');
  let sumNet = 0;
  let sumVat = 0;
  for (const ln of lines) {
    const desc = ln.description || '';
    const invLine = ln.invoice_line_description || '';
    const qty = Number(ln.quantity) || 0;
    const uc = Number(ln.unit_cost) || 0;
    const net = lpoLineNet(ln);
    const vatAmt = lpoLineVat(ln);
    const gross = lpoLineGross(ln);
    sumNet += net;
    sumVat += vatAmt;
    const vatLabel =
      Number(ln.vat_exempt) === 1 ? 'Exempt' : Number(ln.vat_rate) > 0 ? `${Number(ln.vat_rate)}%` : '—';
    const recvBy =
      Number(ln.received_confirmed) === 1 && ln.received_by_display_name
        ? String(ln.received_by_display_name).trim()
        : '—';
    const ucStr = kshFormat(uc);
    const vatStr = vatAmt > 0 ? kshFormat(vatAmt) : '—';
    const grossStr = kshFormat(gross);
    const rowH = Math.max(
      20,
      doc.heightOfString(desc, { width: colDesc }),
      doc.heightOfString(invLine, { width: colInvLine }),
      doc.heightOfString(ucStr, { width: colUnit, align: 'right' }),
      doc.heightOfString(vatStr, { width: colVatAmt, align: 'right' }),
      doc.heightOfString(recvBy, { width: colRecv }),
      doc.heightOfString(grossStr, { width: colGross, align: 'right' }),
    ) + 4;
    doc.text(desc, margin, y, { width: colDesc });
    doc.text(invLine, xInv, y, { width: colInvLine });
    doc.text(qty.toFixed(2), xQty, y, { width: colQty, align: 'right' });
    doc.text(ucStr, xUnit, y, { width: colUnit, align: 'right' });
    doc.text(vatLabel, xVatP, y, { width: colVatP, align: 'right' });
    doc.text(vatStr, xVatAmt, y, { width: colVatAmt, align: 'right' });
    doc.text(recvBy, xRecv, y, { width: colRecv });
    doc.text(grossStr, xGross, y, { width: colGross, align: 'right' });
    y += rowH;
  }

  const totGross = Math.round((sumNet + sumVat) * 100) / 100;
  y += 10;
  const sumX = xUnit;
  const sumW = colUnit + colVatP + colVatAmt + gutterVatRecv + colRecv + colGross;
  doc.fontSize(9).font('Helvetica');
  doc.text(`Subtotal (ex VAT)  ${kshFormat(sumNet)}`, sumX, y, { width: sumW, align: 'right' });
  y = doc.y + 4;
  doc.text(`VAT  ${kshFormat(sumVat)}`, sumX, y, { width: sumW, align: 'right' });
  y = doc.y + 6;
  doc.fontSize(10).font('Helvetica-Bold').text(`Total (inc VAT)  ${kshFormat(totGross)}`, sumX, y, { width: sumW, align: 'right' });
  y = doc.y + 16;
  doc.fontSize(8).font('Helvetica').fillColor('#333333');
  const apprName = lpo.approved_by_display_name || '—';
  const apprAt = lpo.approved_at
    ? new Date(lpo.approved_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })
    : '—';
  doc.text(`Approved by: ${apprName} · ${apprAt}`, margin, y, { width: contentWidth });
  y = doc.y + 6;
  if (Number(lpo.finalized) === 1) {
    const recvNames = [
      ...new Set(
        lines
          .filter((ln) => Number(ln.received_confirmed) === 1 && ln.received_by_display_name)
          .map((ln) => String(ln.received_by_display_name).trim()),
      ),
    ].filter(Boolean);
    doc.text(
      `Goods received by: ${recvNames.length ? recvNames.join(' · ') : '—'}`,
      margin,
      y,
      { width: contentWidth },
    );
    y = doc.y + 6;
  }
  y = await embedLpoVerifyQr(doc, lpo, { margin, contentWidth, y: y + 4 }, req);
  doc.fillColor('#555555');
  doc.text(
    'Unit costs and subtotal exclude VAT. VAT is shown per line where applicable; exempt lines carry no VAT. Line total includes VAT when charged.',
    margin,
    y,
    { width: contentWidth },
  );
  doc.end();
  } catch (e) {
    console.error('[LPO PDF]', e);
    if (!res.headersSent) res.status(500).json({ error: e.message || 'PDF failed' });
  }
});

invoicesRouter.get('/:id/iprs/:iprId/pdf', (req, res) => {
  const inv = db.prepare(invoicePdfRowSql).get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (inv.type !== 'invoice') return res.status(400).json({ error: 'IPR PDF applies to invoices only' });
  const docRow = getIprDocument(req.params.id, req.params.iprId);
  if (!docRow) return res.status(404).json({ error: 'IPR not found' });
  if (Number(docRow.approved) !== 1) return res.status(400).json({ error: 'IPR must be approved before printing' });
  const lines = docRow.lines || [];

  const pdfDoc = new PDFDocument({ size: 'A4', margin: 50 });
  const safeName = String(docRow.ref || 'IPR').replace(/[^a-zA-Z0-9-_]/g, '_');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}.pdf"`);
  pdfDoc.pipe(res);

  const { company } = config;
  const dateStr = new Date(docRow.created_at || Date.now()).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const { margin, contentWidth, yContent } = drawWorkshopDocumentHeader(pdfDoc, inv, company, {
    docBoxTitle: 'INTERNAL REQUISITION',
    docBoxNumber: docRow.ref,
    dateLabel: Number(docRow.finalized) === 1 ? 'Issue date' : 'Draft date',
    dateValue: dateStr,
  });

  let y = yContent;
  pdfDoc.fontSize(10).font('Helvetica-Bold').text('Stock issue (from store)', margin, y);
  y = pdfDoc.y + 6;
  pdfDoc.fontSize(9).font('Helvetica');
  pdfDoc.text(`Related invoice: ${inv.invoice_number}${inv.job_number ? ` · Job ${inv.job_number}` : ''}`, margin, y, { width: contentWidth });
  y = pdfDoc.y + 10;
  if (Number(docRow.finalized) !== 1) {
    pdfDoc.fillColor('#8b4513').font('Helvetica-Bold').text('DRAFT — quantities are not deducted until finalised.', margin, y, { width: contentWidth });
    pdfDoc.fillColor('#000000');
    y = pdfDoc.y + 10;
  }
  if (docRow.notes) {
    pdfDoc.font('Helvetica-Oblique').text(`Notes: ${docRow.notes}`, margin, y, { width: contentWidth });
    y = pdfDoc.y + 10;
    pdfDoc.font('Helvetica');
  }

  const colDesc = contentWidth * 0.21;
  const colInvLine = contentWidth * 0.23;
  const colQty = contentWidth * 0.07;
  const colUnit = contentWidth * 0.11;
  const colVatP = contentWidth * 0.09;
  const colVatAmt = contentWidth * 0.11;
  const colGross = contentWidth * 0.18;
  const xInv = margin + colDesc;
  const xQty = xInv + colInvLine;
  const xUnit = xQty + colQty;
  const xVatP = xUnit + colUnit;
  const xVatAmt = xVatP + colVatP;
  const xGross = xVatAmt + colVatAmt;
  const tableTop = y;
  pdfDoc.fontSize(8).font('Helvetica-Bold');
  const iprHdrH = Math.max(
    pdfDoc.heightOfString('Stock item', { width: colDesc }),
    pdfDoc.heightOfString('Invoice line', { width: colInvLine }),
    pdfDoc.heightOfString('Qty', { width: colQty, align: 'right' }),
    pdfDoc.heightOfString('Unit ex VAT', { width: colUnit, align: 'right' }),
    pdfDoc.heightOfString('VAT', { width: colVatP, align: 'right' }),
    pdfDoc.heightOfString('VAT amt', { width: colVatAmt, align: 'right' }),
    pdfDoc.heightOfString('Line total', { width: colGross, align: 'right' }),
    10,
  );
  pdfDoc.text('Stock item', margin, tableTop, { width: colDesc });
  pdfDoc.text('Invoice line', xInv, tableTop, { width: colInvLine });
  pdfDoc.text('Qty', xQty, tableTop, { width: colQty, align: 'right' });
  pdfDoc.text('Unit ex VAT', xUnit, tableTop, { width: colUnit, align: 'right' });
  pdfDoc.text('VAT', xVatP, tableTop, { width: colVatP, align: 'right' });
  pdfDoc.text('VAT amt', xVatAmt, tableTop, { width: colVatAmt, align: 'right' });
  pdfDoc.text('Line total', xGross, tableTop, { width: colGross, align: 'right' });
  const iprRuleY = tableTop + iprHdrH + 4;
  pdfDoc.moveTo(margin, iprRuleY).lineTo(margin + contentWidth, iprRuleY).stroke();

  y = iprRuleY + 8;
  pdfDoc.font('Helvetica');
  let sumNet = 0;
  let sumVat = 0;
  for (const ln of lines) {
    const desc = ln.description || '';
    const invLine = ln.invoice_line_description || '';
    const qty = Number(ln.quantity) || 0;
    const uc = Number(ln.unit_cost) || 0;
    const net = lpoLineNet(ln);
    const vatAmt = lpoLineVat(ln);
    const gross = lpoLineGross(ln);
    sumNet += net;
    sumVat += vatAmt;
    const vatLabel =
      Number(ln.vat_exempt) === 1 ? 'Exempt' : Number(ln.vat_rate) > 0 ? `${Number(ln.vat_rate)}%` : '—';
    const ucStr = kshFormat(uc);
    const vatStr = vatAmt > 0 ? kshFormat(vatAmt) : '—';
    const grossStr = kshFormat(gross);
    const rowH = Math.max(
      20,
      pdfDoc.heightOfString(desc, { width: colDesc }),
      pdfDoc.heightOfString(invLine, { width: colInvLine }),
      pdfDoc.heightOfString(ucStr, { width: colUnit, align: 'right' }),
      pdfDoc.heightOfString(vatStr, { width: colVatAmt, align: 'right' }),
      pdfDoc.heightOfString(grossStr, { width: colGross, align: 'right' }),
    ) + 4;
    pdfDoc.text(desc, margin, y, { width: colDesc });
    pdfDoc.text(invLine, xInv, y, { width: colInvLine });
    pdfDoc.text(qty.toFixed(2), xQty, y, { width: colQty, align: 'right' });
    pdfDoc.text(ucStr, xUnit, y, { width: colUnit, align: 'right' });
    pdfDoc.text(vatLabel, xVatP, y, { width: colVatP, align: 'right' });
    pdfDoc.text(vatStr, xVatAmt, y, { width: colVatAmt, align: 'right' });
    pdfDoc.text(grossStr, xGross, y, { width: colGross, align: 'right' });
    y += rowH;
  }

  const totGross = Math.round((sumNet + sumVat) * 100) / 100;
  y += 10;
  const sumX = xUnit;
  const sumW = colUnit + colVatP + colVatAmt + colGross;
  pdfDoc.fontSize(9).font('Helvetica');
  pdfDoc.text(`Subtotal (ex VAT)  ${kshFormat(sumNet)}`, sumX, y, { width: sumW, align: 'right' });
  y = pdfDoc.y + 4;
  pdfDoc.text(`VAT  ${kshFormat(sumVat)}`, sumX, y, { width: sumW, align: 'right' });
  y = pdfDoc.y + 6;
  pdfDoc.fontSize(10).font('Helvetica-Bold').text(`Total (inc VAT)  ${kshFormat(totGross)}`, sumX, y, { width: sumW, align: 'right' });
  y = pdfDoc.y + 16;
  pdfDoc.fontSize(8).font('Helvetica').fillColor('#333333');
  const iprApprName = docRow.approved_by_display_name || '—';
  const iprApprAt = docRow.approved_at
    ? new Date(docRow.approved_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })
    : '—';
  pdfDoc.text(`Approved by: ${iprApprName} · ${iprApprAt}`, margin, y, { width: contentWidth });
  y = pdfDoc.y + 6;
  if (Number(docRow.finalized) === 1) {
    const recvNames = [
      ...new Set(
        lines
          .filter((ln) => Number(ln.received_confirmed) === 1 && ln.received_by_admin_name)
          .map((ln) => String(ln.received_by_admin_name).trim()),
      ),
    ].filter(Boolean);
    pdfDoc.text(
      `Goods received by: ${recvNames.length ? recvNames.join(' · ') : '—'}`,
      margin,
      y,
      { width: contentWidth },
    );
    y = pdfDoc.y + 6;
  }
  pdfDoc.fillColor('#555555');
  pdfDoc.text(
    Number(docRow.finalized) === 1
      ? 'This document records internal issue of store stock. Quantities were deducted from inventory when the IPR was finalised.'
      : 'Draft IPR: edit or finalise from the job / invoice screen. Stock is not adjusted until finalisation.',
    margin,
    y,
    { width: contentWidth },
  );
  pdfDoc.end();
});

/**
 * Streams the quote / invoice PDF. Shared by the staff route below and the customer portal.
 * Job invoices are only available once the job status allows it (checkInvoicePdfAllowedForJobStatus),
 * unless `allowProvisional` is set (customer portal): then a job invoice for an unreleased job is
 * still produced, clearly marked PROVISIONAL.
 */
export function sendInvoicePdf(invoiceId, res, { allowProvisional = false } = {}) {
  const inv = db.prepare(`
    SELECT i.*, c.name as customer_name, c.company_name as customer_company_name, c.registration_number as customer_registration_number,
      c.email as customer_email, c.phone as customer_phone, c.address as customer_address,
      v.registration, v.make, v.model, v.vin, v.year, v.odometer, v.notes as vehicle_notes,
      j.job_number, j.description as job_description, j.notes as job_notes, j.odometer_in, j.odometer_out, j.order_number as job_order_number, j.status as job_status,
      j.vehicle_released_at as job_released_at, j.completed_at as job_completed_at
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN vehicles v ON i.vehicle_id = v.id
    LEFT JOIN jobs j ON i.job_id = j.id
    WHERE i.id = ?
  `).get(invoiceId);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  let provisional = false;
  if (inv.type === 'invoice' && inv.job_id) {
    const pdfCheck = checkInvoicePdfAllowedForJobStatus(inv.job_status);
    if (!pdfCheck.ok) {
      if (!allowProvisional) return res.status(403).json({ error: pdfCheck.error });
      provisional = true;
    }
  }

  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id').all(invoiceId);
  const isInvoiceDoc = inv.type === 'invoice';
  let amountPaid = 0;
  let balanceDue = 0;
  if (isInvoiceDoc) {
    amountPaid =
      Number(
        db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM invoice_payments WHERE invoice_id = ?').get(invoiceId)?.s,
      ) || 0;
    balanceDue = Math.round(((Number(inv.total) || 0) - amountPaid) * 100) / 100;
  }
  const tasks = inv.job_id ? db.prepare('SELECT description FROM job_tasks WHERE job_id = ? ORDER BY sort_order, id').all(inv.job_id) : [];
  const workDescription = tasks.length > 0 ? tasks.map(t => t.description).join(', ') : (inv.job_notes || '');
  
  // Check for star markers in descriptions
  const hasSecondHand = items.some(it => it.description?.includes('*') && !it.description?.includes('**'));
  const hasNonGenuine = items.some(it => it.description?.includes('**'));
  
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${inv.invoice_number}${provisional ? '-provisional' : ''}.pdf"`);
  doc.pipe(res);
  
  const { company } = config;
  const pageWidth = doc.page.width;
  const margin = 50;
  const contentWidth = pageWidth - (margin * 2);
  
  // Header — logo, contact details, document box
  let headerY = margin;
  const leftBottom = drawLetterheadLogo(
    doc,
    margin,
    headerY,
    LETTERHEAD_LOGO_FIT.width,
    LETTERHEAD_LOGO_FIT.height,
  );

  const contactX = pageWidth - margin - 200;
  const contactEndY = drawCompanyContactBlock(doc, company, contactX, headerY);

  const docBoxWidth = 200;
  const docBoxX = contactX;
  const docBoxY = contactEndY + LETTERHEAD_LINE_GAP;
  const docBoxPad = 10;
  const docBoxInnerW = docBoxWidth - 2 * docBoxPad;
  const numberPart = inv.invoice_number.replace(/^QUO-/, '').replace(/^INV-/, '');
  const title = inv.type === 'invoice' ? 'INVOICE' : 'QUOTE';
  const dateLabel = inv.type === 'invoice' ? 'Invoice Date' : 'Issue Date';
  // A job's invoice is opened when the car comes in, so created_at is the check-in date. Show the date
  // it was issued instead: when the car was released (or the job completed), or today while the job is
  // still in progress. Quotes and invoices not tied to a job keep their own date.
  const issuedAt =
    inv.type === 'invoice' && inv.job_id ? inv.job_released_at || inv.job_completed_at || new Date().toISOString() : inv.created_at;
  const issueDate = new Date(issuedAt).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const titleLine = `${title} #${numberPart}`;
  const dateLine = provisional
    ? `${dateLabel}: ${issueDate}\nPROVISIONAL – work in progress`
    : `${dateLabel}: ${issueDate}`;

  doc.fontSize(16).font('Helvetica-Bold');
  const invTitleH = doc.heightOfString(titleLine, { width: docBoxInnerW });
  doc.fontSize(9).font('Helvetica');
  const invDateH = doc.heightOfString(dateLine, { width: docBoxInnerW });
  const invBoxGap = 4;
  const docBoxHeight = docBoxPad + invTitleH + invBoxGap + invDateH + docBoxPad;
  doc.rect(docBoxX, docBoxY, docBoxWidth, docBoxHeight).stroke();

  let invBoxY = docBoxY + docBoxPad;
  doc.fontSize(16).font('Helvetica-Bold').text(titleLine, docBoxX + docBoxPad, invBoxY, { width: docBoxInnerW, align: 'left' });
  invBoxY += invTitleH + invBoxGap;
  doc.fontSize(9).font('Helvetica').text(dateLine, docBoxX + docBoxPad, invBoxY, { width: docBoxInnerW, align: 'left' });

  const detailsTop = letterheadDetailsTop(leftBottom, docBoxY + docBoxHeight);
  const detailColGap = 12;
  const detailColWidth = (contentWidth - 2 * detailColGap) / 3;
  const customerColX = margin;
  const vehicleColX = margin + detailColWidth + detailColGap;
  const jobDescColX = margin + 2 * (detailColWidth + detailColGap);
  // Left column – "PREPARED FOR" (customer)
  let leftY = detailsTop;
  doc.fontSize(10).font('Helvetica-Bold').text('PREPARED FOR:', customerColX, leftY);
  leftY = doc.y + 4;
  const companyName = inv.customer_company_name ? String(inv.customer_company_name).trim() : '';
  const customerName = inv.customer_name ? String(inv.customer_name).trim() : '';
  if (companyName) {
    doc.fontSize(11).font('Helvetica-Bold').text(companyName, customerColX, leftY, { width: detailColWidth });
    leftY = doc.y + 4;
    if (inv.customer_registration_number) {
      doc.fontSize(9).font('Helvetica').text(`Reg No: ${inv.customer_registration_number}`, customerColX, leftY, { width: detailColWidth });
      leftY = doc.y + 4;
    }
    if (customerName && customerName.toLowerCase() !== companyName.toLowerCase()) {
      doc.fontSize(9).font('Helvetica').text(`Contact: ${customerName}`, customerColX, leftY, { width: detailColWidth });
      leftY = doc.y + 4;
    }
  } else {
    doc.fontSize(11).font('Helvetica-Bold').text(customerName || '—', customerColX, leftY, { width: detailColWidth });
    leftY = doc.y + 6;
  }

  doc.fontSize(9).font('Helvetica');
  if (inv.customer_address) {
    doc.text(inv.customer_address, customerColX, leftY, { width: detailColWidth });
    leftY = doc.y + 4;
  }
  if (inv.customer_phone) {
    doc.text(`Tel: ${inv.customer_phone}`, customerColX, leftY, { width: detailColWidth });
    leftY = doc.y + 4;
  }
  if (inv.customer_email) {
    doc.text(`Email: ${inv.customer_email}`, customerColX, leftY, { width: detailColWidth });
    leftY = doc.y + 4;
  }
  if (isInvoiceDoc && inv.job_order_number) {
    doc.font('Helvetica-Bold').text('Order No:', customerColX, leftY, { width: detailColWidth });
    leftY = doc.y + 2;
    doc.font('Helvetica').text(String(inv.job_order_number), customerColX, leftY, { width: detailColWidth });
    leftY = doc.y + 4;
  }

  // Middle column – VEHICLE section
  let rightY = detailsTop;
  doc.fontSize(10).font('Helvetica-Bold').text('VEHICLE:', vehicleColX, rightY);
  rightY = doc.y + 4;
  doc.fontSize(9).font('Helvetica');
  doc.text(`Vehicle Owner: ${inv.customer_name}`, vehicleColX, rightY, { width: detailColWidth });
  rightY = doc.y + 4;
  if (inv.registration) {
    doc.text(`Reg No: ${inv.registration}`, vehicleColX, rightY, { width: detailColWidth });
    rightY = doc.y + 4;
  }
  if (inv.vin) {
    doc.text(`VIN: ${inv.vin}`, vehicleColX, rightY, { width: detailColWidth });
    rightY = doc.y + 4;
  }
  if (inv.make || inv.model) {
    const modelText = [inv.make, inv.model].filter(Boolean).join(' ');
    doc.text(`Model: ${modelText}`, vehicleColX, rightY, { width: detailColWidth });
    rightY = doc.y + 4;
  }
  if (inv.year) {
    doc.text(`Year: ${inv.year}`, vehicleColX, rightY, { width: detailColWidth });
    rightY = doc.y + 4;
  }
  const odometer = inv.odometer_out || inv.odometer_in || inv.odometer;
  if (odometer) {
    doc.text(`Odometer: ${Number(odometer).toLocaleString()} Kms`, vehicleColX, rightY, { width: detailColWidth });
    rightY = doc.y + 4;
  }

  // Right column – job description (when linked to a job)
  let jobDescY = detailsTop;
  if (inv.job_description) {
    doc.fontSize(10).font('Helvetica-Bold').text('JOB DESCRIPTION:', jobDescColX, jobDescY);
    jobDescY = doc.y + 4;
    doc.fontSize(9).font('Helvetica').text(String(inv.job_description), jobDescColX, jobDescY, { width: detailColWidth });
    jobDescY = doc.y + 4;
  }

  // Continue below whichever column is tallest
  let yPos = Math.max(leftY, rightY, jobDescY) + 10;

  // Items table
  const tableTop = yPos;
  // Better column width distribution: Description gets more space, others are proportional
  const colWidths = { desc: contentWidth * 0.45, qty: contentWidth * 0.12, unit: contentWidth * 0.21, amount: contentWidth * 0.22 };
  const rowHeight = 20;
  const pageBottom = doc.page.height - margin;

  const drawItemsHeader = (headerTop) => {
    doc.fontSize(9).font('Helvetica-Bold');
    doc.text('Description', margin, headerTop, { width: colWidths.desc });
    doc.text('Qty.', margin + colWidths.desc, headerTop, { width: colWidths.qty, align: 'right' });
    doc.text('Unit Price', margin + colWidths.desc + colWidths.qty, headerTop, { width: colWidths.unit, align: 'right' });
    doc.text('Amount', margin + colWidths.desc + colWidths.qty + colWidths.unit, headerTop, { width: colWidths.amount, align: 'right' });
    doc.moveTo(margin, headerTop + 15).lineTo(margin + contentWidth, headerTop + 15).stroke();
  };
  
  // Table header
  drawItemsHeader(tableTop);
  
  // Table rows (headers group following lines and show section subtotals)
  yPos = tableTop + 20;
  doc.fontSize(9).font('Helvetica');
  const displayRows = enrichItemsWithSectionTotals(items);
  displayRows.forEach((row) => {
    if (row.kind === 'header') {
      const title = row.item.description || 'Section';
      const sectionTotal = Math.round(row.sectionNet || 0);
      const headerHeight = 22;
      if (yPos + headerHeight > pageBottom) {
        doc.addPage();
        yPos = margin + 20;
        drawItemsHeader(margin);
        doc.fontSize(9).font('Helvetica');
      }
      doc.rect(margin, yPos - 2, contentWidth, headerHeight).fillAndStroke('#f0f0f0', '#dddddd');
      doc.fillColor('#000000');
      doc.font('Helvetica-Bold').text(title, margin + 6, yPos + 4, { width: colWidths.desc + colWidths.qty + colWidths.unit - 12 });
      doc.text(
        `KSh ${sectionTotal.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`,
        margin + colWidths.desc + colWidths.qty + colWidths.unit,
        yPos + 4,
        { width: colWidths.amount, align: 'right' },
      );
      doc.font('Helvetica');
      yPos += headerHeight + 4;
      return;
    }

    const item = row.item;
    // Quote lines priced from past prices are marked (est.) (explained in the "prices may vary" box below).
    // Not *: on our quotes * already means non-genuine part.
    // ** = second-hand part (as in the footer: "**2nd hand parts come with limited warranty").
    const isUsed = item.part_condition === 'used';
    const desc = `${item.description || ''}${inv.type === 'quote' && Number(item.price_estimated) === 1 ? ' (est.)' : ''}${
      isUsed && !/second.?hand/i.test(item.description || '') ? ' (second-hand) **' : isUsed ? ' **' : ''
    }`;
    let optionNote = '';
    if (inv.type === 'quote' && Number(item.used_price) > 0) {
      const newP = Number(item.new_price ?? item.unit_price) || 0;
      const usedP = Number(item.used_price) || 0;
      optionNote = isUsed
        ? `Second-hand chosen. New part: ${kshFormat(newP)} each.`
        : `Second-hand option: ${kshFormat(usedP)} each (${kshFormat(Math.max(0, newP - usedP))} less). May not last as long as new.`;
    }
    const subtext = [String(item.subtext || '').trim(), optionNote].filter(Boolean).join('\n');
    const qty = item.quantity || 1;
    const unitPrice = item.unit_price || 0;
    const amount = invoiceLineNet(item);
    const lineDisc = normalizeDiscountPercent(item.discount_percent);

    const descHeight = doc.heightOfString(desc, { width: colWidths.desc });
    const subtextHeight = subtext
      ? doc.heightOfString(subtext, { width: colWidths.desc }) + 2
      : 0;
    const discountNoteHeight = lineDisc > 0 ? 10 : 0;
    const actualRowHeight = Math.max(rowHeight, descHeight + subtextHeight + discountNoteHeight + 4);

    if (yPos + actualRowHeight > pageBottom) {
      doc.addPage();
      yPos = margin + 20;
      drawItemsHeader(margin);
      doc.fontSize(9).font('Helvetica');
    }

    doc.text(desc, margin, yPos, { width: colWidths.desc });
    if (subtext) {
      doc.fontSize(8).fillColor('#555555');
      doc.text(subtext, margin, doc.y + 1, { width: colWidths.desc });
      doc.fontSize(9).fillColor('#000000');
    }
    if (lineDisc > 0) {
      doc.fontSize(7).fillColor('#555555');
      doc.text(`${lineDisc}% discount`, margin, doc.y + 1, { width: colWidths.desc });
      doc.fontSize(9).fillColor('#000000');
    }
    doc.text(qty.toFixed(1), margin + colWidths.desc, yPos, { width: colWidths.qty, align: 'right' });
    const unitPriceRounded = Math.round(unitPrice || 0);
    const amountRounded = Math.round(amount || 0);
    doc.text(`KSh ${unitPriceRounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`, margin + colWidths.desc + colWidths.qty, yPos, { width: colWidths.unit, align: 'right' });
    doc.text(`KSh ${amountRounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`, margin + colWidths.desc + colWidths.qty + colWidths.unit, yPos, { width: colWidths.amount, align: 'right' });
    
    yPos += actualRowHeight;
    doc.strokeColor('#cccccc').moveTo(margin, yPos).lineTo(margin + contentWidth, yPos).stroke();
    doc.strokeColor('#000000');
    yPos += 4;
  });

  const totalsBreakdown = computeInvoiceTotalsFromLines(items, {
    discount_percent: inv.discount_percent,
  });
  if (isInvoiceDoc) {
    balanceDue = Math.round((totalsBreakdown.total - amountPaid) * 100) / 100;
  }
  const documentDiscountRows = totalsBreakdown.document_discount_total > 0 ? 1 : 0;
  const savingNote =
    totalsBreakdown.total_saving > 0
      ? `Total saving as a result of the discount: ${kshFormat(Math.round(totalsBreakdown.total_saving))} (including VAT).`
      : '';

  // Summary row: payment details & terms (left) beside totals box (right).
  let summaryY = yPos + 10;
  const totalsBoxWidth = 180;
  const totalsBoxX = pageWidth - margin - totalsBoxWidth;
  const isQuoteDoc = inv.type === 'quote';
  const totalsBoxHeight = (isInvoiceDoc ? 96 : 60) + documentDiscountRows * 12;
  const paymentAreaGap = 12;
  const paymentAreaWidth = totalsBoxX - margin - paymentAreaGap;
  const paymentDetailsWidth = paymentAreaWidth * 0.52;
  const paymentTermsGap = 10;
  const paymentTermsX = margin + paymentDetailsWidth + paymentTermsGap;
  const paymentTermsWidth = paymentAreaWidth - paymentDetailsWidth - paymentTermsGap;
  const estimatedPaymentHeight = isQuoteDoc ? 118 : 102;
  const estimatedSavingHeight = savingNote ? 28 : 0;
  const summaryBlockHeight = Math.max(totalsBoxHeight, estimatedPaymentHeight) + estimatedSavingHeight;

  if (summaryY + summaryBlockHeight > pageBottom) {
    doc.addPage();
    summaryY = margin + 20;
  }

  if (isQuoteDoc && items.some((it) => Number(it.price_estimated) === 1)) {
    const boxPad = 8;
    const title = '(est.) Estimated part prices: prices may vary';
    const body =
      'Prices marked (est.) are estimates, based on what we recently charged for the same part on similar vehicles. ' +
      'This lets us send your quote quickly. The final price may be slightly higher or lower once our supplier confirms it.';
    doc.fontSize(9).font('Helvetica-Bold');
    const titleH = doc.heightOfString(title, { width: contentWidth - 2 * boxPad });
    doc.fontSize(8).font('Helvetica');
    const bodyH = doc.heightOfString(body, { width: contentWidth - 2 * boxPad });
    const boxH = boxPad + titleH + 3 + bodyH + boxPad;
    if (summaryY + boxH + summaryBlockHeight > pageBottom) {
      doc.addPage();
      summaryY = margin + 20;
    }
    doc.save().roundedRect(margin, summaryY, contentWidth, boxH, 4).fillAndStroke('#fff8e6', '#e0a526').restore();
    doc.fillColor('#7a4b00').fontSize(9).font('Helvetica-Bold').text(title, margin + boxPad, summaryY + boxPad, { width: contentWidth - 2 * boxPad });
    doc.fillColor('#333333').fontSize(8).font('Helvetica').text(body, margin + boxPad, summaryY + boxPad + titleH + 3, { width: contentWidth - 2 * boxPad });
    doc.fillColor('#000000');
    summaryY += boxH + 8;
  }

  if (isQuoteDoc) {
    doc.fontSize(8).font('Helvetica').text(
      'Please note that this is an estimate only and not a final bill. In case of any additional costs, you will be notified for approval.',
      margin,
      summaryY,
      { width: paymentAreaWidth },
    );
    summaryY = doc.y + 8;
    if (summaryY + summaryBlockHeight > pageBottom) {
      doc.addPage();
      summaryY = margin + 20;
    }
  }

  const paymentBlockY = summaryY;

  let paymentLeftY = paymentBlockY;
  doc.fontSize(8).font('Helvetica-Bold').text('Payment Details:', margin, paymentLeftY, { width: paymentDetailsWidth });
  paymentLeftY = doc.y + 6;
  doc.font('Helvetica').text(`Mpesa Till Number: ${company.mpesa.tillNumber}`, margin, paymentLeftY, { width: paymentDetailsWidth });
  paymentLeftY = doc.y + 8;
  doc.fontSize(9).font('Helvetica-Bold').text(company.bank.name, margin, paymentLeftY, { width: paymentDetailsWidth });
  paymentLeftY = doc.y + 6;
  doc.font('Helvetica').text(`Name: ${company.legalName}`, margin, paymentLeftY, { width: paymentDetailsWidth });
  paymentLeftY = doc.y + 4;
  doc.text(`Branch: ${company.bank.branch}`, margin, paymentLeftY, { width: paymentDetailsWidth });
  paymentLeftY = doc.y + 4;
  doc.text(`Acc. No: ${company.bank.accountNumber}`, margin, paymentLeftY, { width: paymentDetailsWidth });
  paymentLeftY = doc.y + 4;
  doc.text(`Swift Code: ${company.bank.swiftCode}`, margin, paymentLeftY, { width: paymentDetailsWidth });
  const paymentLeftEndY = doc.y;

  let paymentRightY = paymentBlockY;
  doc.fontSize(8).font('Helvetica-Bold').text('Payment Terms:', paymentTermsX, paymentRightY, { width: paymentTermsWidth });
  paymentRightY = doc.y + 6;
  doc.font('Helvetica').text(company.paymentTerms, paymentTermsX, paymentRightY, { width: paymentTermsWidth });
  paymentRightY = doc.y + 4;
  if (isQuoteDoc) {
    doc.text(`Validity ${company.validityDays} days`, paymentTermsX, paymentRightY, { width: paymentTermsWidth });
    paymentRightY = doc.y + 4;
  }
  doc.text('Cheque payment to go through before collection', paymentTermsX, paymentRightY, { width: paymentTermsWidth });
  const paymentRightEndY = doc.y;

  const totalsY = paymentBlockY;
  doc.rect(totalsBoxX, totalsY, totalsBoxWidth, totalsBoxHeight).stroke();
  let totalsYPos = totalsY + 10;

  doc.fontSize(9).font('Helvetica');
  const formatKsh = (n) => kshFormat(n);
  const subtotalRounded = Math.round(totalsBreakdown.subtotal || 0);
  const taxRounded = Math.round(totalsBreakdown.tax_amount || 0);
  const totalRounded = Math.round(totalsBreakdown.total || 0);
  const preDocSubtotal = Math.round(subtotalRounded + totalsBreakdown.document_discount_total);

  if (totalsBreakdown.document_discount_total > 0) {
    doc.text('Subtotal (ex VAT)', totalsBoxX + 10, totalsYPos);
    doc.text(formatKsh(preDocSubtotal), totalsBoxX + 10, totalsYPos, { width: totalsBoxWidth - 20, align: 'right' });
    totalsYPos += 12;
    const docDiscLabel = normalizeDiscountPercent(inv.discount_percent)
      ? `Discount (${normalizeDiscountPercent(inv.discount_percent)}%)`
      : 'Discount';
    doc.text(docDiscLabel, totalsBoxX + 10, totalsYPos);
    doc.text(`-${formatKsh(Math.round(totalsBreakdown.document_discount_total))}`, totalsBoxX + 10, totalsYPos, {
      width: totalsBoxWidth - 20,
      align: 'right',
    });
    totalsYPos += 12;
  } else {
    doc.text('Subtotal (ex VAT)', totalsBoxX + 10, totalsYPos);
    doc.text(formatKsh(subtotalRounded), totalsBoxX + 10, totalsYPos, { width: totalsBoxWidth - 20, align: 'right' });
    totalsYPos += 12;
  }

  doc.text('VAT', totalsBoxX + 10, totalsYPos);
  doc.text(formatKsh(taxRounded), totalsBoxX + 10, totalsYPos, { width: totalsBoxWidth - 20, align: 'right' });
  totalsYPos += 12;

  doc.fontSize(10).font('Helvetica-Bold');
  doc.text('Total Incl. VAT', totalsBoxX + 10, totalsYPos);
  doc.text(formatKsh(totalRounded), totalsBoxX + 10, totalsYPos, { width: totalsBoxWidth - 20, align: 'right' });

  if (isInvoiceDoc) {
    totalsYPos += 14;
    doc.fontSize(9).font('Helvetica');
    doc.text('Paid to date', totalsBoxX + 10, totalsYPos);
    doc.text(formatKsh(amountPaid), totalsBoxX + 10, totalsYPos, { width: totalsBoxWidth - 20, align: 'right' });
    totalsYPos += 12;
    doc.font('Helvetica-Bold');
    doc.text('Balance due', totalsBoxX + 10, totalsYPos);
    doc.text(formatKsh(balanceDue), totalsBoxX + 10, totalsYPos, { width: totalsBoxWidth - 20, align: 'right' });
  }

  const columnsBottom = Math.max(totalsY + totalsBoxHeight, paymentLeftEndY, paymentRightEndY);
  let summaryBottom = columnsBottom;
  if (savingNote) {
    doc.fontSize(9).font('Helvetica-Oblique').fillColor('#000000');
    doc.text(savingNote, margin, columnsBottom + 8, { width: contentWidth, align: 'right' });
    summaryBottom = doc.y;
  }
  if (provisional) {
    doc.fontSize(9).font('Helvetica-Oblique').fillColor('#9a6700');
    doc.text(
      'Provisional invoice: the work is still in progress, so items and amounts may change. A final invoice is issued at collection.',
      margin,
      summaryBottom + 8,
      { width: contentWidth, align: 'right' },
    );
    doc.fillColor('#000000');
    summaryBottom = doc.y;
  }
  // Once the workshop has ticked "Vehicle tested" on the job, say so under the totals.
  if (isInvoiceDoc && inv.job_id) {
    const tested = db.prepare('SELECT vehicle_tested_at FROM jobs WHERE id = ?').get(inv.job_id)?.vehicle_tested_at;
    if (tested) {
      const d = new Date(`${String(tested).replace(' ', 'T')}Z`);
      const when = Number.isNaN(d.getTime())
        ? String(tested)
        : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' });
      doc.fontSize(9).font('Helvetica-Bold').fillColor('#1a7f37');
      doc.text(`Vehicle tested: ${when}`, margin, summaryBottom + 8, { width: contentWidth, align: 'right' });
      doc.fillColor('#000000');
      summaryBottom = doc.y;
    }
  }

  const notesBlockY = drawInvoiceCustomerNotesBlock(doc, {
    margin,
    contentWidth,
    pageBottom,
    startY: summaryBottom + 14,
    text: inv.notes,
  });

  let footerYPos = inv.notes != null && String(inv.notes).trim() ? notesBlockY : summaryBottom + 14;
  if (footerYPos + 12 > pageBottom) {
    doc.addPage();
    footerYPos = margin + 20;
  }
  doc.fontSize(8).font('Helvetica').text(
    '*Non-genuine & **2nd hand parts come with limited warranty',
    margin,
    footerYPos,
    { width: contentWidth * 0.9 },
  );

  doc.end();
}

// Staff can download a job invoice at any time; before the vehicle is released it is marked PROVISIONAL.
invoicesRouter.get('/:id/pdf', (req, res) => sendInvoicePdf(req.params.id, res, { allowProvisional: true }));
