import PDFDocument from 'pdfkit';
import {
  THERMAL_CONTENT_WIDTH_PT,
  THERMAL_MARGIN_PT,
  THERMAL_QR_SIZE_PT,
  thermalPageSize,
} from './thermalPage.js';
import { drawLetterheadLogo, kshFormat } from './workshopPdf.js';
import { embedLpoVerifyQr } from './lpoVerifyPdf.js';
import { lpoLineGross, lpoLineNet, lpoLineVat } from './lpoLineTotals.js';

export function createThermalPdfDocument({ compress = true } = {}) {
  return new PDFDocument({
    size: thermalPageSize(),
    margin: THERMAL_MARGIN_PT,
    compress,
  });
}

function contentWidth() {
  return THERMAL_CONTENT_WIDTH_PT;
}

function pageBottom(doc) {
  return doc.page.height - THERMAL_MARGIN_PT;
}

function ensureSpace(doc, y, needed, continuedLabel) {
  const room = pageBottom(doc) - y;
  if (needed <= room) return y;
  doc.addPage({ size: thermalPageSize(), margin: THERMAL_MARGIN_PT });
  let ny = THERMAL_MARGIN_PT;
  if (continuedLabel) {
    doc.fontSize(7).font('Helvetica-Oblique').fillColor('#444444');
    doc.text(`${continuedLabel} (continued)`, THERMAL_MARGIN_PT, ny, { width: contentWidth() });
    ny = doc.y + 6;
    doc.fillColor('#000000');
  }
  return ny;
}

function rule(doc, y) {
  const m = THERMAL_MARGIN_PT;
  doc.moveTo(m, y).lineTo(m + contentWidth(), y).stroke();
  return y + 6;
}

function wrapped(doc, text, y, { size = 8, font = 'Helvetica', color = '#000000', align = 'left' } = {}) {
  const w = contentWidth();
  doc.fontSize(size).font(font).fillColor(color);
  const h = doc.heightOfString(String(text ?? ''), { width: w, align });
  const y0 = ensureSpace(doc, y, h + 2);
  doc.text(String(text ?? ''), THERMAL_MARGIN_PT, y0, { width: w, align });
  return doc.y + 2;
}

function kvRow(doc, y, left, right, { bold = false } = {}) {
  const w = contentWidth();
  const m = THERMAL_MARGIN_PT;
  const rightW = Math.min(w * 0.48, 120);
  const leftW = w - rightW - 4;
  doc.fontSize(bold ? 9 : 8).font(bold ? 'Helvetica-Bold' : 'Helvetica').fillColor('#000000');
  const h = Math.max(
    doc.heightOfString(String(left ?? ''), { width: leftW }),
    doc.heightOfString(String(right ?? ''), { width: rightW, align: 'right' }),
  );
  const y0 = ensureSpace(doc, y, h + 2);
  doc.text(String(left ?? ''), m, y0, { width: leftW });
  doc.text(String(right ?? ''), m + leftW + 4, y0, { width: rightW, align: 'right' });
  return Math.max(y0 + h, doc.y) + 2;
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

/**
 * Compact stacked letterhead for 108 mm paper (logo + contact, then title box).
 * Historic document/job numbers are printed as stored — never rewritten.
 */
function drawThermalLetterhead(doc, company, { title, ref, dateLabel, dateValue }) {
  const m = THERMAL_MARGIN_PT;
  const w = contentWidth();
  let y = m;
  y = drawLetterheadLogo(doc, m, y, w * 0.82, 52);
  y += 4;
  y = wrapped(doc, company.name || 'The Chequered Flag', y, { size: 10, font: 'Helvetica-Bold' });
  if (company.address) y = wrapped(doc, company.address, y, { size: 7, color: '#222222' });
  const contactBits = [
    company.vatRegistration ? `VAT ${company.vatRegistration}` : null,
    company.pin ? `PIN ${company.pin}` : null,
  ].filter(Boolean);
  if (contactBits.length) y = wrapped(doc, contactBits.join(' · '), y, { size: 7, color: '#222222' });
  const phoneFormatted = String(company.phone || '').replace(/(\+254)(\d{3})(\d{6})/, '$1$2 $3');
  const telEmail = [phoneFormatted ? `Tel ${phoneFormatted}` : null, company.email ? company.email : null]
    .filter(Boolean)
    .join(' · ');
  if (telEmail) y = wrapped(doc, telEmail, y, { size: 7, color: '#222222' });
  y += 4;
  y = rule(doc, y);
  y = wrapped(doc, title, y, { size: 12, font: 'Helvetica-Bold' });
  y = wrapped(doc, String(ref ?? '—'), y, { size: 11, font: 'Helvetica-Bold' });
  y = wrapped(doc, `${dateLabel}: ${dateValue}`, y, { size: 8 });
  return y;
}

function drawLineItem(doc, y, ln, { secondColHeader, showReceivedBy, continuedLabel }) {
  const desc = String(ln.description || '—');
  const second = String(ln.invoice_line_description || '—');
  const net = lpoLineNet(ln);
  const vatAmt = lpoLineVat(ln);
  const gross = lpoLineGross(ln);
  const recvBy =
    showReceivedBy && Number(ln.received_confirmed) === 1 && ln.received_by_display_name
      ? String(ln.received_by_display_name).trim()
      : null;

  const w = contentWidth();
  doc.fontSize(8).font('Helvetica-Bold');
  const descH = doc.heightOfString(desc, { width: w });
  doc.fontSize(7).font('Helvetica');
  const secondH = doc.heightOfString(`${secondColHeader}: ${second}`, { width: w });
  const block = descH + secondH + 36 + (recvBy ? 10 : 0);
  let y0 = ensureSpace(doc, y, Math.min(block, 80), continuedLabel);

  y0 = wrapped(doc, desc, y0, { size: 8, font: 'Helvetica-Bold' });
  y0 = wrapped(doc, `${secondColHeader}: ${second}`, y0, { size: 7, color: '#333333' });
  y0 = kvRow(doc, y0, `Qty ${qtyLabel(ln)}`, `${kshFormat(Number(ln.unit_cost) || 0)} ex VAT`);
  y0 = kvRow(doc, y0, `VAT ${vatLabel(ln)}`, vatAmt > 0 ? kshFormat(vatAmt) : '—');
  y0 = kvRow(doc, y0, 'Line total', kshFormat(gross));
  if (recvBy) y0 = wrapped(doc, `Received by: ${recvBy}`, y0, { size: 7, color: '#333333' });
  y0 += 2;
  y0 = rule(doc, y0);
  return { y: y0, net, vatAmt, gross };
}

function drawTotals(doc, y, sumNet, sumVat) {
  const totGross = Math.round((sumNet + sumVat) * 100) / 100;
  y += 4;
  y = kvRow(doc, y, 'Subtotal (ex VAT)', kshFormat(sumNet));
  y = kvRow(doc, y, 'VAT', kshFormat(sumVat));
  y = kvRow(doc, y, 'Total (inc VAT)', kshFormat(totGross), { bold: true });
  return y + 6;
}

function drawApprovalFooter(doc, y, row, lines, receivedNameField) {
  const apprName = row.approved_by_display_name || '—';
  const apprAt = row.approved_at
    ? new Date(row.approved_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })
    : '—';
  y = wrapped(doc, `Approved by: ${apprName} · ${apprAt}`, y, { size: 7, color: '#333333' });
  if (Number(row.finalized) === 1) {
    const recvNames = [
      ...new Set(
        (lines || [])
          .filter((ln) => Number(ln.received_confirmed) === 1 && ln[receivedNameField])
          .map((ln) => String(ln[receivedNameField]).trim()),
      ),
    ].filter(Boolean);
    y = wrapped(doc, `Goods received by: ${recvNames.length ? recvNames.join(' · ') : '—'}`, y, {
      size: 7,
      color: '#333333',
    });
  }
  return y;
}

/**
 * Invoice or stock-intake LPO on 108 mm thermal paper.
 * @param {import('pdfkit')} doc
 * @param {{ lpo: object, lines: object[], inv?: object|null, company: object, kind: 'invoice'|'stock' }} payload
 * @param {import('express').Request} req
 */
export async function drawThermalLpo(doc, payload, req) {
  const { lpo, lines = [], inv, company, kind } = payload;
  const dateStr = formatGbDate(lpo.created_at);
  const hasStockOnlyLines =
    kind === 'stock' ||
    (lines.length > 0 &&
      lines.every((ln) => (ln.invoice_item_id == null || ln.invoice_item_id === '') && ln.stock_item_id != null));
  const secondColHeader = hasStockOnlyLines ? 'Stock item' : 'Invoice line';
  const continued = String(lpo.ref || 'LPO');

  let y = drawThermalLetterhead(doc, company, {
    title: 'LOCAL PURCHASE ORDER',
    ref: lpo.ref,
    dateLabel: 'LPO date',
    dateValue: dateStr,
  });
  y = rule(doc, y);

  if (kind === 'stock') {
    y = wrapped(doc, 'Purpose: Receive stock into stores', y, { size: 8, font: 'Helvetica-Bold' });
    y = wrapped(
      doc,
      'This purchase order records supplier stock received into inventory. The stock code identifies the store item.',
      y,
      { size: 7, color: '#333333' },
    );
  } else {
    y = wrapped(doc, `Job no.: ${inv?.job_number || '—'}`, y, { size: 9, font: 'Helvetica-Bold' });
    if (inv?.invoice_number) {
      y = wrapped(doc, `Invoice: ${inv.invoice_number}`, y, { size: 8 });
    }
  }

  y += 4;
  y = wrapped(doc, 'SUPPLIER (order placed with):', y, { size: 8, font: 'Helvetica-Bold' });
  y = wrapped(doc, lpo.supplier_name || '—', y, { size: 10, font: 'Helvetica-Bold' });
  if (lpo.supplier_address) y = wrapped(doc, lpo.supplier_address, y, { size: 8 });
  if (lpo.supplier_phone) y = wrapped(doc, `Tel: ${lpo.supplier_phone}`, y, { size: 8 });
  if (lpo.supplier_email) y = wrapped(doc, `Email: ${lpo.supplier_email}`, y, { size: 8 });
  y = wrapped(doc, `PIN: ${lpo.supplier_pin || '—'}`, y, { size: 8 });

  if (lpo.notes) {
    y += 4;
    y = wrapped(doc, `Notes: ${lpo.notes}`, y, { size: 8, font: 'Helvetica-Oblique' });
  }

  y += 4;
  y = rule(doc, y);
  y = wrapped(doc, 'Line items', y, { size: 8, font: 'Helvetica-Bold' });

  let sumNet = 0;
  let sumVat = 0;
  if (!lines.length) {
    y = wrapped(doc, 'No lines on this LPO.', y, { size: 8, color: '#333333' });
  }
  for (const ln of lines) {
    const out = drawLineItem(doc, y, ln, { secondColHeader, showReceivedBy: true, continuedLabel: continued });
    y = out.y;
    sumNet += out.net;
    sumVat += out.vatAmt;
  }

  y = drawTotals(doc, y, sumNet, sumVat);
  y = drawApprovalFooter(doc, y, lpo, lines, 'received_by_display_name');
  y += 4;
  y = await embedLpoVerifyQr(
    doc,
    lpo,
    { margin: THERMAL_MARGIN_PT, contentWidth: contentWidth(), y },
    req,
    { qrSize: THERMAL_QR_SIZE_PT },
  );
  const disclaimer =
    kind === 'stock'
      ? Number(lpo.finalized) === 1
        ? 'Unit costs and subtotal exclude VAT. Finalised: store quantities were increased when each line was marked received.'
        : 'Unit costs and subtotal exclude VAT. Draft: quantities increase when each line is marked received after approval.'
      : 'Unit costs and subtotal exclude VAT. VAT is shown per line where applicable; exempt lines carry no VAT. Line total includes VAT when charged.';
  y = wrapped(doc, disclaimer, y, { size: 7, color: '#555555' });
  return y;
}

/**
 * Internal requisition on 108 mm thermal paper.
 * @param {import('pdfkit')} doc
 * @param {{ ipr: object, lines: object[], inv: object, company: object }} payload
 */
export function drawThermalIpr(doc, payload) {
  const { ipr, lines = [], inv, company } = payload;
  const dateStr = formatGbDate(ipr.created_at);
  const dateLabel = Number(ipr.finalized) === 1 ? 'Issue date' : 'Draft date';

  let y = drawThermalLetterhead(doc, company, {
    title: 'INTERNAL REQUISITION',
    ref: ipr.ref,
    dateLabel,
    dateValue: dateStr,
  });
  y = rule(doc, y);

  y = wrapped(doc, 'Stock issue (from store)', y, { size: 8, font: 'Helvetica-Bold' });
  y = wrapped(
    doc,
    `Related invoice: ${inv?.invoice_number || '—'}${inv?.job_number ? ` · Job ${inv.job_number}` : ''}`,
    y,
    { size: 8 },
  );

  if (inv?.customer_name) y = wrapped(doc, `Customer: ${inv.customer_name}`, y, { size: 8 });
  const vehBits = [inv?.registration, [inv?.make, inv?.model].filter(Boolean).join(' ')].filter(Boolean);
  if (vehBits.length) y = wrapped(doc, `Vehicle: ${vehBits.join(' · ')}`, y, { size: 8 });

  if (Number(ipr.finalized) !== 1) {
    y += 2;
    y = wrapped(doc, 'DRAFT — quantities are not deducted until finalised.', y, {
      size: 8,
      font: 'Helvetica-Bold',
      color: '#8b4513',
    });
  }
  if (ipr.notes) {
    y += 2;
    y = wrapped(doc, `Notes: ${ipr.notes}`, y, { size: 8, font: 'Helvetica-Oblique' });
  }

  y += 4;
  y = rule(doc, y);
  y = wrapped(doc, 'Line items', y, { size: 8, font: 'Helvetica-Bold' });

  let sumNet = 0;
  let sumVat = 0;
  if (!lines.length) {
    y = wrapped(doc, 'No lines on this IPR.', y, { size: 8, color: '#333333' });
  }
  for (const ln of lines) {
    const out = drawLineItem(doc, y, ln, {
      secondColHeader: 'Invoice line',
      showReceivedBy: false,
      continuedLabel: String(ipr.ref || 'IPR'),
    });
    y = out.y;
    sumNet += out.net;
    sumVat += out.vatAmt;
  }

  y = drawTotals(doc, y, sumNet, sumVat);
  y = drawApprovalFooter(doc, y, ipr, lines, 'received_by_admin_name');
  const disclaimer =
    Number(ipr.finalized) === 1
      ? 'This document records internal issue of store stock. Quantities were deducted from inventory when the IPR was finalised.'
      : 'Draft IPR: edit or finalise from the job / invoice screen. Stock is not adjusted until finalisation.';
  y = wrapped(doc, disclaimer, y, { size: 7, color: '#555555' });
  return y;
}

export async function streamThermalLpoPdf(res, payload, req) {
  const doc = createThermalPdfDocument();
  const safeName = String(payload.lpo?.ref || 'LPO').replace(/[^a-zA-Z0-9-_]/g, '_');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${safeName}.pdf"`);
  doc.pipe(res);
  await drawThermalLpo(doc, payload, req);
  doc.end();
}

export function streamThermalIprPdf(res, payload) {
  const doc = createThermalPdfDocument();
  const safeName = String(payload.ipr?.ref || 'IPR').replace(/[^a-zA-Z0-9-_]/g, '_');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${safeName}.pdf"`);
  doc.pipe(res);
  drawThermalIpr(doc, payload);
  doc.end();
}
