import QRCode from 'qrcode';
import { kshFormat, letterheadLogoDataUri } from './workshopPdf.js';
import { resolveLpoVerifyUrl } from './lpoVerifyPdf.js';
import { lpoLineGross, lpoLineNet, lpoLineVat } from './lpoLineTotals.js';
import { THERMAL_WIDTH_MM, THERMAL_MARGIN_MM } from './thermalPage.js';

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatGbDate(value) {
  return new Date(value || Date.now()).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function vatLabel(ln) {
  if (Number(ln.vat_exempt) === 1) return 'Exempt';
  const r = Number(ln.vat_rate) || 0;
  return r > 0 ? `${r}%` : '—';
}

function qtyLabel(ln) {
  const q = Number(ln.quantity) || 0;
  return q.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 3 });
}

function lineItemHtml(ln, { secondColHeader, showReceivedBy }) {
  const net = lpoLineNet(ln);
  const vatAmt = lpoLineVat(ln);
  const gross = lpoLineGross(ln);
  const recvBy =
    showReceivedBy && Number(ln.received_confirmed) === 1 && ln.received_by_display_name
      ? String(ln.received_by_display_name).trim()
      : '';
  return `
    <article class="item">
      <div class="desc">${escapeHtml(ln.description || '—')}</div>
      <div class="sub">${escapeHtml(secondColHeader)}: ${escapeHtml(ln.invoice_line_description || '—')}</div>
      <div class="kv"><span>Qty ${escapeHtml(qtyLabel(ln))}</span><span class="amt">${escapeHtml(kshFormat(Number(ln.unit_cost) || 0))} ex VAT</span></div>
      <div class="kv"><span>VAT ${escapeHtml(vatLabel(ln))}</span><span class="amt">${vatAmt > 0 ? escapeHtml(kshFormat(vatAmt)) : '—'}</span></div>
      <div class="kv"><span>Line total</span><span class="amt">${escapeHtml(kshFormat(gross))}</span></div>
      ${recvBy ? `<div class="sub">Received by: ${escapeHtml(recvBy)}</div>` : ''}
    </article>`;
}

function totalsHtml(lines) {
  let sumNet = 0;
  let sumVat = 0;
  for (const ln of lines) {
    sumNet += lpoLineNet(ln);
    sumVat += lpoLineVat(ln);
  }
  const totGross = Math.round((sumNet + sumVat) * 100) / 100;
  return { sumNet, sumVat, totGross };
}

function approvalHtml(row, lines, receivedNameField) {
  const apprName = row.approved_by_display_name || '—';
  const apprAt = row.approved_at
    ? new Date(row.approved_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })
    : '—';
  let extra = '';
  if (Number(row.finalized) === 1) {
    const recvNames = [
      ...new Set(
        (lines || [])
          .filter((ln) => Number(ln.received_confirmed) === 1 && ln[receivedNameField])
          .map((ln) => String(ln[receivedNameField]).trim()),
      ),
    ].filter(Boolean);
    extra = `<p class="fine">Goods received by: ${escapeHtml(recvNames.length ? recvNames.join(' · ') : '—')}</p>`;
  }
  return `<p class="fine">Approved by: ${escapeHtml(apprName)} · ${escapeHtml(apprAt)}</p>${extra}`;
}

function printCss() {
  return `
    @page { size: ${THERMAL_WIDTH_MM}mm auto; margin: 0; }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: #e8e8e8; color: #111; }
    body { font-family: Helvetica, Arial, sans-serif; }
    .toolbar {
      max-width: ${THERMAL_WIDTH_MM}mm; margin: 0.75rem auto; padding: 0.7rem 0.85rem;
      background: #111; color: #fff; font-size: 0.82rem; line-height: 1.4;
    }
    .toolbar p { margin: 0 0 0.55rem; }
    .toolbar .actions { display: flex; flex-wrap: wrap; gap: 0.4rem; }
    .toolbar button, .toolbar a {
      appearance: none; border: 0; background: #fff; color: #111; font-weight: 700;
      padding: 0.35rem 0.7rem; cursor: pointer; text-decoration: none; font-size: 0.85rem;
    }
    .slip {
      width: ${THERMAL_WIDTH_MM}mm;
      max-width: ${THERMAL_WIDTH_MM}mm;
      margin: 0 auto 2rem;
      background: #fff;
      padding: ${THERMAL_MARGIN_MM}mm;
      color: #000;
      font-size: 11px;
      line-height: 1.35;
      box-shadow: 0 1px 8px rgba(0,0,0,0.18);
    }
    .logo { max-width: 82%; max-height: 18mm; height: auto; display: block; margin: 0 0 3mm; }
    h1 { font-size: 14px; margin: 0 0 1mm; line-height: 1.2; overflow-wrap: anywhere; }
    .ref { font-size: 13px; font-weight: 700; margin: 0 0 1mm; overflow-wrap: anywhere; }
    .co { font-size: 12px; font-weight: 700; margin: 0 0 1mm; overflow-wrap: anywhere; }
    .muted { color: #222; font-size: 10px; margin: 0 0 1mm; overflow-wrap: anywhere; }
    hr { border: 0; border-top: 1px solid #000; margin: 3mm 0; }
    .item { border-bottom: 1px dashed #000; padding: 2.5mm 0; break-inside: avoid; }
    .desc { font-weight: 700; overflow-wrap: anywhere; word-break: break-word; }
    .sub { color: #333; font-size: 10px; overflow-wrap: anywhere; word-break: break-word; margin: 0.4mm 0; }
    .kv { display: flex; justify-content: space-between; gap: 4mm; align-items: baseline; flex-wrap: wrap; }
    .kv span { overflow-wrap: anywhere; }
    .kv .amt { margin-left: auto; text-align: right; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
    .totals .kv { font-size: 11px; }
    .totals .kv.grand { font-size: 12px; font-weight: 700; }
    .fine { font-size: 10px; color: #333; overflow-wrap: anywhere; }
    .disclaimer { font-size: 9px; color: #555; overflow-wrap: anywhere; }
    .draft { color: #8b4513; font-weight: 700; }
    .qr-wrap { text-align: center; margin: 3mm 0; }
    .qr-wrap img { width: 20mm; height: 20mm; }
    .qr-cap { font-size: 9px; color: #333; text-align: left; overflow-wrap: anywhere; margin-bottom: 2mm; }
    @media print {
      html, body { width: ${THERMAL_WIDTH_MM}mm; background: #fff; }
      .no-print { display: none !important; }
      .slip {
        width: ${THERMAL_WIDTH_MM}mm; max-width: ${THERMAL_WIDTH_MM}mm;
        margin: 0; padding: ${THERMAL_MARGIN_MM}mm; box-shadow: none;
      }
    }
  `;
}

function pageShell({ title, pdfHref, inner }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>${printCss()}</style>
</head>
<body>
  <div class="toolbar no-print">
    <p>108 mm thermal slip (Xprinter XP-470B, 203 DPI). In the print dialog choose <strong>108 mm / 4-inch</strong> paper, scale <strong>100%</strong>, no headers or footers.</p>
    <div class="actions">
      <button type="button" onclick="window.print()">Print</button>
      ${pdfHref ? `<a href="${escapeHtml(pdfHref)}">Download PDF</a>` : ''}
    </div>
  </div>
  <main class="slip">${inner}</main>
</body>
</html>`;
}

function companyHeaderHtml(company, { title, ref, dateLabel, dateValue }) {
  const logo = letterheadLogoDataUri();
  const phoneFormatted = String(company.phone || '').replace(/(\+254)(\d{3})(\d{6})/, '$1$2 $3');
  const contactBits = [
    company.vatRegistration ? `VAT ${company.vatRegistration}` : null,
    company.pin ? `PIN ${company.pin}` : null,
  ].filter(Boolean);
  const telEmail = [phoneFormatted ? `Tel ${phoneFormatted}` : null, company.email || null].filter(Boolean).join(' · ');
  return `
    ${logo ? `<img class="logo" alt="" src="${logo}" />` : ''}
    <div class="co">${escapeHtml(company.name || 'The Chequered Flag')}</div>
    ${company.address ? `<p class="muted">${escapeHtml(company.address)}</p>` : ''}
    ${contactBits.length ? `<p class="muted">${escapeHtml(contactBits.join(' · '))}</p>` : ''}
    ${telEmail ? `<p class="muted">${escapeHtml(telEmail)}</p>` : ''}
    <hr />
    <h1>${escapeHtml(title)}</h1>
    <div class="ref">${escapeHtml(ref ?? '—')}</div>
    <p class="muted">${escapeHtml(dateLabel)}: ${escapeHtml(dateValue)}</p>
  `;
}

/**
 * @param {{ lpo: object, lines: object[], inv?: object|null, company: object, kind: 'invoice'|'stock', pdfHref?: string }} payload
 * @param {import('express').Request} req
 */
export async function renderThermalLpoHtml(payload, req) {
  const { lpo, lines = [], inv, company, kind, pdfHref } = payload;
  const dateStr = formatGbDate(lpo.created_at);
  const hasStockOnlyLines =
    kind === 'stock' ||
    (lines.length > 0 &&
      lines.every((ln) => (ln.invoice_item_id == null || ln.invoice_item_id === '') && ln.stock_item_id != null));
  const secondColHeader = hasStockOnlyLines ? 'Stock item' : 'Invoice line';
  const { sumNet, sumVat, totGross } = totalsHtml(lines);

  let qrBlock = '';
  try {
    const verifyUrl = resolveLpoVerifyUrl(lpo, req);
    const dataUrl = await QRCode.toDataURL(verifyUrl, { width: 160, margin: 1 });
    qrBlock = `
      <p class="qr-cap">Supplier: scan this QR code to confirm this order on our system before releasing parts.</p>
      <div class="qr-wrap"><img alt="LPO verify QR" src="${dataUrl}" /></div>
    `;
  } catch (e) {
    console.error('[LPO print] QR encode failed', e);
  }

  const scope =
    kind === 'stock'
      ? `<p><strong>Purpose: Receive stock into stores</strong></p>
         <p class="fine">This purchase order records supplier stock received into inventory. The stock code identifies the store item.</p>`
      : `<p><strong>Job no.: ${escapeHtml(inv?.job_number || '—')}</strong></p>
         ${inv?.invoice_number ? `<p>Invoice: ${escapeHtml(inv.invoice_number)}</p>` : ''}`;

  const disclaimer =
    kind === 'stock'
      ? Number(lpo.finalized) === 1
        ? 'Unit costs and subtotal exclude VAT. Finalised: store quantities were increased when each line was marked received.'
        : 'Unit costs and subtotal exclude VAT. Draft: quantities increase when each line is marked received after approval.'
      : 'Unit costs and subtotal exclude VAT. VAT is shown per line where applicable; exempt lines carry no VAT. Line total includes VAT when charged.';

  const items = lines.length
    ? lines.map((ln) => lineItemHtml(ln, { secondColHeader, showReceivedBy: true })).join('')
    : '<p class="fine">No lines on this LPO.</p>';

  const inner = `
    ${companyHeaderHtml(company, {
      title: 'LOCAL PURCHASE ORDER',
      ref: lpo.ref,
      dateLabel: 'LPO date',
      dateValue: dateStr,
    })}
    <hr />
    ${scope}
    <p class="muted" style="margin-top:3mm">SUPPLIER (order placed with):</p>
    <p class="co">${escapeHtml(lpo.supplier_name || '—')}</p>
    ${lpo.supplier_address ? `<p>${escapeHtml(lpo.supplier_address)}</p>` : ''}
    ${lpo.supplier_phone ? `<p>Tel: ${escapeHtml(lpo.supplier_phone)}</p>` : ''}
    ${lpo.supplier_email ? `<p>Email: ${escapeHtml(lpo.supplier_email)}</p>` : ''}
    <p>PIN: ${escapeHtml(lpo.supplier_pin || '—')}</p>
    ${lpo.notes ? `<p><em>Notes: ${escapeHtml(lpo.notes)}</em></p>` : ''}
    <hr />
    <p><strong>Line items</strong></p>
    ${items}
    <div class="totals">
      <div class="kv"><span>Subtotal (ex VAT)</span><span class="amt">${escapeHtml(kshFormat(sumNet))}</span></div>
      <div class="kv"><span>VAT</span><span class="amt">${escapeHtml(kshFormat(sumVat))}</span></div>
      <div class="kv grand"><span>Total (inc VAT)</span><span class="amt">${escapeHtml(kshFormat(totGross))}</span></div>
    </div>
    ${approvalHtml(lpo, lines, 'received_by_display_name')}
    ${qrBlock}
    <p class="disclaimer">${escapeHtml(disclaimer)}</p>
  `;

  return pageShell({ title: `LPO ${lpo.ref || ''}`.trim(), pdfHref, inner });
}

/**
 * @param {{ ipr: object, lines: object[], inv: object, company: object, pdfHref?: string }} payload
 */
export function renderThermalIprHtml(payload) {
  const { ipr, lines = [], inv, company, pdfHref } = payload;
  const dateStr = formatGbDate(ipr.created_at);
  const dateLabel = Number(ipr.finalized) === 1 ? 'Issue date' : 'Draft date';
  const { sumNet, sumVat, totGross } = totalsHtml(lines);
  const items = lines.length
    ? lines.map((ln) => lineItemHtml(ln, { secondColHeader: 'Invoice line', showReceivedBy: false })).join('')
    : '<p class="fine">No lines on this IPR.</p>';
  const disclaimer =
    Number(ipr.finalized) === 1
      ? 'This document records internal issue of store stock. Quantities were deducted from inventory when the IPR was finalised.'
      : 'Draft IPR: edit or finalise from the job / invoice screen. Stock is not adjusted until finalisation.';
  const vehBits = [inv?.registration, [inv?.make, inv?.model].filter(Boolean).join(' ')].filter(Boolean);

  const inner = `
    ${companyHeaderHtml(company, {
      title: 'INTERNAL REQUISITION',
      ref: ipr.ref,
      dateLabel,
      dateValue: dateStr,
    })}
    <hr />
    <p><strong>Stock issue (from store)</strong></p>
    <p>Related invoice: ${escapeHtml(inv?.invoice_number || '—')}${
      inv?.job_number ? ` · Job ${escapeHtml(inv.job_number)}` : ''
    }</p>
    ${inv?.customer_name ? `<p>Customer: ${escapeHtml(inv.customer_name)}</p>` : ''}
    ${vehBits.length ? `<p>Vehicle: ${escapeHtml(vehBits.join(' · '))}</p>` : ''}
    ${Number(ipr.finalized) !== 1 ? '<p class="draft">DRAFT — quantities are not deducted until finalised.</p>' : ''}
    ${ipr.notes ? `<p><em>Notes: ${escapeHtml(ipr.notes)}</em></p>` : ''}
    <hr />
    <p><strong>Line items</strong></p>
    ${items}
    <div class="totals">
      <div class="kv"><span>Subtotal (ex VAT)</span><span class="amt">${escapeHtml(kshFormat(sumNet))}</span></div>
      <div class="kv"><span>VAT</span><span class="amt">${escapeHtml(kshFormat(sumVat))}</span></div>
      <div class="kv grand"><span>Total (inc VAT)</span><span class="amt">${escapeHtml(kshFormat(totGross))}</span></div>
    </div>
    ${approvalHtml(ipr, lines, 'received_by_admin_name')}
    <p class="disclaimer">${escapeHtml(disclaimer)}</p>
  `;

  return pageShell({ title: `IPR ${ipr.ref || ''}`.trim(), pdfHref, inner });
}
