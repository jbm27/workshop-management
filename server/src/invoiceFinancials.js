/** Shared invoice P&L (ex-VAT revenue vs internal costs) for job reports and repeat-job costing. */

import { db } from './db.js';

export function pct(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return (numerator / denominator) * 100;
}

function emptyFinancials() {
  return {
    revenue: 0,
    total_cost: 0,
    profit: 0,
    profit_margin_pct: null,
    labour_cost: 0,
    labour_revenue: 0,
    labour_margin_pct: null,
    spares_cost: 0,
    spares_revenue: 0,
    spares_margin_pct: null,
    stores_cost: 0,
    stores_revenue: 0,
    stores_margin_pct: null,
  };
}

/**
 * Line P&L: labour from labour-typed lines; spares margin from LPO allocations;
 * stores margin from IPR allocations. Lines with neither LPO nor IPR still contribute
 * purchase-price cost to profit, but not to those two margins.
 */
export function computeInvoiceFinancials(inv, items, extras = {}) {
  if (!inv) return emptyFinancials();
  const list = items || [];
  let labourRevenue = 0;
  let labourCost = 0;
  let sparesRevenue = 0;
  let sparesCost = 0;
  let storesRevenue = 0;
  let storesCost = 0;
  let otherCost = 0;
  for (const it of list) {
    const rev = (Number(it.quantity) || 0) * (Number(it.unit_price) || 0);
    const lpo = Number(it.lpo_allocated_cost) || 0;
    const ipr = Number(it.ipr_allocated_cost) || 0;
    const purchase = (Number(it.quantity) || 0) * (Number(it.purchase_price) || 0);
    const lab = String(it.type || '').toLowerCase() === 'labour';
    if (lab) {
      labourRevenue += rev;
      labourCost += lpo > 0 || ipr > 0 ? lpo + ipr : purchase;
      continue;
    }
    if (lpo > 0 || ipr > 0) {
      const alloc = lpo + ipr;
      if (lpo > 0) {
        sparesCost += lpo;
        sparesRevenue += alloc > 0 ? rev * (lpo / alloc) : 0;
      }
      if (ipr > 0) {
        storesCost += ipr;
        storesRevenue += alloc > 0 ? rev * (ipr / alloc) : 0;
      }
    } else {
      otherCost += purchase;
    }
  }
  const unlinkedLpo = Number(extras.unlinked_lpo_cost) || 0;
  const unlinkedIpr = Number(extras.unlinked_ipr_cost) || 0;
  sparesCost += unlinkedLpo;
  storesCost += unlinkedIpr;
  const sumLineRevenue = list.reduce((s, it) => s + (Number(it.quantity) || 0) * (Number(it.unit_price) || 0), 0);
  const revenue = Number.isFinite(Number(inv.subtotal)) ? Number(inv.subtotal) : sumLineRevenue;
  const totalCost = labourCost + sparesCost + storesCost + otherCost;
  const profit = revenue - totalCost;
  return {
    revenue,
    total_cost: totalCost,
    profit,
    profit_margin_pct: pct(profit, revenue),
    labour_cost: labourCost,
    labour_revenue: labourRevenue,
    labour_margin_pct: pct(labourRevenue - labourCost, labourRevenue),
    spares_cost: sparesCost,
    spares_revenue: sparesRevenue,
    spares_margin_pct: pct(sparesRevenue - sparesCost, sparesRevenue),
    stores_cost: storesCost,
    stores_revenue: storesRevenue,
    stores_margin_pct: pct(storesRevenue - storesCost, storesRevenue),
  };
}

export function loadInvoiceItemsByInvoiceIds(invIds) {
  const itemsByInvoice = new Map();
  if (!invIds.length) return itemsByInvoice;
  const iph = invIds.map(() => '?').join(',');
  const itemRows = db
    .prepare(
      `
    SELECT
      ii.id,
      ii.invoice_id,
      ii.description,
      ii.quantity,
      ii.unit_price,
      ii.purchase_price,
      ii.type,
      (SELECT COALESCE(SUM(ll.quantity * ll.unit_cost), 0) FROM lpo_lines ll WHERE ll.invoice_item_id = ii.id) AS lpo_allocated_cost,
      (SELECT COALESCE(SUM(il.quantity * il.unit_cost), 0) FROM ipr_lines il WHERE il.invoice_item_id = ii.id) AS ipr_allocated_cost
    FROM invoice_items ii
    WHERE ii.invoice_id IN (${iph})
  `,
    )
    .all(...invIds);
  for (const row of itemRows) {
    const id = row.invoice_id;
    if (!itemsByInvoice.has(id)) itemsByInvoice.set(id, []);
    itemsByInvoice.get(id).push(row);
  }
  return itemsByInvoice;
}

/** LPO/IPR lines on an invoice that are not tied to an invoice item (typical on repeat visits). */
export function loadUnlinkedLpoIprCostByInvoiceIds(invIds) {
  const out = new Map();
  if (!invIds.length) return out;
  for (const id of invIds) out.set(Number(id), { unlinked_lpo_cost: 0, unlinked_ipr_cost: 0 });
  const iph = invIds.map(() => '?').join(',');
  const lpoRows = db
    .prepare(
      `
    SELECT l.invoice_id AS invoice_id, COALESCE(SUM(ll.quantity * ll.unit_cost), 0) AS c
    FROM lpo_lines ll
    JOIN lpos l ON l.id = ll.lpo_id
    WHERE l.invoice_id IN (${iph}) AND ll.invoice_item_id IS NULL
    GROUP BY l.invoice_id
  `,
    )
    .all(...invIds);
  for (const r of lpoRows) {
    const id = Number(r.invoice_id);
    const cur = out.get(id) || { unlinked_lpo_cost: 0, unlinked_ipr_cost: 0 };
    cur.unlinked_lpo_cost = Number(r.c) || 0;
    out.set(id, cur);
  }
  const iprRows = db
    .prepare(
      `
    SELECT ip.invoice_id AS invoice_id, COALESCE(SUM(il.quantity * il.unit_cost), 0) AS c
    FROM ipr_lines il
    JOIN iprs ip ON ip.id = il.ipr_id
    WHERE ip.invoice_id IN (${iph}) AND il.invoice_item_id IS NULL
    GROUP BY ip.invoice_id
  `,
    )
    .all(...invIds);
  for (const r of iprRows) {
    const id = Number(r.invoice_id);
    const cur = out.get(id) || { unlinked_lpo_cost: 0, unlinked_ipr_cost: 0 };
    cur.unlinked_ipr_cost = Number(r.c) || 0;
    out.set(id, cur);
  }
  return out;
}

export function financialsForInvoice(inv, itemsByInvoice, unlinkedByInvoice) {
  if (!inv) return computeInvoiceFinancials(null, []);
  const extras = unlinkedByInvoice?.get(Number(inv.id)) || {};
  return computeInvoiceFinancials(inv, itemsByInvoice.get(inv.id) || [], extras);
}
