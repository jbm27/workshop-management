/**
 * New / second-hand option on a quote line.
 *
 * Staff give a line a second-hand price (used_price). The line keeps its new price in new_price, and the
 * customer picks "new" or "used" in the portal before approving; unit_price follows the choice.
 */
import { db } from './db.js';
import { refreshInvoiceTotalsFromLineItems } from './jobInvoiceLabour.js';
import { secondHandEligible } from './partPriceText.js';

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

/** Set (price > 0) or remove (null / 0) the second-hand option on a line. */
export function setUsedOption(itemId, usedPrice) {
  const item = db.prepare('SELECT * FROM invoice_items WHERE id = ?').get(itemId);
  if (!item) return null;
  const used = Number(usedPrice);
  if (Number.isFinite(used) && used > 0) {
    const newPrice = item.part_condition === 'used' ? Number(item.new_price) || Number(item.unit_price) : Number(item.unit_price);
    db.prepare('UPDATE invoice_items SET used_price = ?, new_price = ?, unit_price = ? WHERE id = ?').run(
      round2(used),
      round2(newPrice),
      item.part_condition === 'used' ? round2(used) : item.unit_price,
      itemId,
    );
  } else {
    // Removing the option: back to the new part at its new price.
    const unit = item.part_condition === 'used' && item.new_price != null ? item.new_price : item.unit_price;
    db.prepare("UPDATE invoice_items SET used_price = NULL, new_price = NULL, part_condition = 'new', unit_price = ? WHERE id = ?").run(unit, itemId);
  }
  refreshInvoiceTotalsFromLineItems(item.invoice_id);
  return db.prepare('SELECT * FROM invoice_items WHERE id = ?').get(itemId);
}

/** Customer (or staff) chooses new or second-hand; the line's price follows. */
export function chooseCondition(itemId, condition) {
  const item = db.prepare('SELECT * FROM invoice_items WHERE id = ?').get(itemId);
  if (!item) return { error: 'Item not found', status: 404 };
  if (!(Number(item.used_price) > 0)) return { error: 'This item has no second-hand option', status: 400 };
  const cond = condition === 'used' ? 'used' : 'new';
  const unit = cond === 'used' ? item.used_price : item.new_price ?? item.unit_price;
  db.prepare('UPDATE invoice_items SET part_condition = ?, unit_price = ? WHERE id = ?').run(cond, unit, itemId);
  refreshInvoiceTotalsFromLineItems(item.invoice_id);
  return { item: db.prepare('SELECT * FROM invoice_items WHERE id = ?').get(itemId) };
}

/** After staff edit a line's price: keep new_price in step while the new part is chosen. */
export function syncNewPriceAfterEdit(itemId) {
  const item = db.prepare('SELECT id, used_price, part_condition, unit_price FROM invoice_items WHERE id = ?').get(itemId);
  if (item && Number(item.used_price) > 0 && item.part_condition !== 'used') {
    db.prepare('UPDATE invoice_items SET new_price = unit_price WHERE id = ?').run(itemId);
  }
}

/** Customer asks for (or cancels asking for) a second-hand part on a quote line. */
export function requestUsedPart(itemId, requested) {
  const item = db.prepare('SELECT * FROM invoice_items WHERE id = ?').get(itemId);
  if (!item) return { error: 'Item not found', status: 404 };
  if (Number(item.used_price) > 0) return { error: 'This item already has a second-hand option', status: 400 };
  if (item.moved_to_invoice_at) return { error: 'This item is already on your invoice. Please call or WhatsApp us to change it.', status: 409 };
  if (requested && !secondHandEligible(item)) return { error: 'A second-hand part is not available for this item', status: 400 };
  if (requested && item.used_unavailable_at) return { error: 'We have already checked: no second-hand part is available for this item', status: 409 };
  db.prepare("UPDATE invoice_items SET used_requested_at = CASE WHEN ? THEN COALESCE(used_requested_at, datetime('now')) ELSE NULL END WHERE id = ?").run(
    requested ? 1 : 0,
    itemId,
  );
  return { ok: true };
}

/** Staff: no second-hand part could be found for this line (or undo that). */
export function markUsedUnavailable(itemId, unavailable) {
  db.prepare("UPDATE invoice_items SET used_unavailable_at = CASE WHEN ? THEN datetime('now') ELSE NULL END WHERE id = ?").run(unavailable ? 1 : 0, itemId);
}
