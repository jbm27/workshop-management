import assert from 'node:assert/strict';
import { PassThrough } from 'stream';
import test from 'node:test';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const dir = mkdtempSync(path.join(tmpdir(), 'thermal-print-'));
process.env.DB_PATH = path.join(dir, 'workshop.db');
process.env.ADMIN_BOOTSTRAP_PASSWORD = 'unused-bootstrap-password';

const { config } = await import('./config.js');
const {
  MM_TO_PT,
  THERMAL_CONTENT_WIDTH_PT,
  THERMAL_MARGIN_PT,
  THERMAL_WIDTH_MM,
  THERMAL_WIDTH_PT,
} = await import('./thermalPage.js');
const { createThermalPdfDocument, drawThermalIpr, drawThermalLpo } = await import('./lpoIprThermalPdf.js');
const { renderThermalIprHtml, renderThermalLpoHtml } = await import('./lpoIprThermalHtml.js');

const LONG_PART =
  'High-pressure fuel pump assembly with extra-long supplier catalogue code HPFP-BMW-N57-0123456789-VERYLONGSKU';

const historicJob = 'J47092';
const historicInv = 'INV-47092';
const historicLpo = 'LPO-2024-00418';
const historicIpr = 'IPR-2024-00107';

const company = config.company;

const sampleLines = [
  {
    description: LONG_PART,
    invoice_line_description: 'Replace high-pressure fuel pump — labour and parts as quoted',
    quantity: 1,
    unit_cost: 84500,
    vat_rate: 16,
    vat_exempt: 0,
    received_confirmed: 1,
    received_by_display_name: 'Homer',
    received_by_admin_name: 'Homer',
  },
  {
    description: 'Oil filter',
    invoice_line_description: 'Service pack',
    quantity: 2,
    unit_cost: 1250.5,
    vat_rate: 16,
    vat_exempt: 0,
    received_confirmed: 0,
  },
  {
    description: 'Workshop rag (VAT exempt)',
    invoice_line_description: 'Consumables',
    quantity: 10,
    unit_cost: 50,
    vat_rate: 0,
    vat_exempt: 1,
    received_confirmed: 1,
    received_by_display_name: 'James',
    received_by_admin_name: 'James',
  },
];

const sampleInv = {
  job_number: historicJob,
  invoice_number: historicInv,
  customer_name: 'Graham Shaw',
  registration: 'KAA 123A',
  make: 'Toyota',
  model: 'Land Cruiser',
};

const sampleLpo = {
  id: null,
  ref: historicLpo,
  created_at: '2024-06-15T08:00:00.000Z',
  supplier_name: 'Autoparts Kenya Ltd',
  supplier_address: 'Enterprise Road, Industrial Area, Nairobi',
  supplier_phone: '+254700000000',
  supplier_email: 'orders@example.test',
  supplier_pin: 'P000000000X',
  notes: 'Please supply genuine parts. Leave at reception if workshop is closed.',
  approved: 1,
  approved_by_display_name: 'James Boyd-Moss',
  approved_at: '2024-06-15T09:00:00.000Z',
  finalized: 1,
  public_verify_token: 'test-token-not-a-secret',
};

const sampleIpr = {
  ref: historicIpr,
  created_at: '2024-06-16T08:00:00.000Z',
  notes: 'Issue from stores for job in bay 2.',
  approved: 1,
  approved_by_display_name: 'James Boyd-Moss',
  approved_at: '2024-06-16T09:00:00.000Z',
  finalized: 1,
};

function collectPdf(doc) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const sink = new PassThrough();
    sink.on('data', (c) => chunks.push(c));
    sink.on('end', () => resolve(Buffer.concat(chunks)));
    sink.on('error', reject);
    doc.pipe(sink);
  });
}

function mediaBox(pdfBuf) {
  const s = pdfBuf.toString('latin1');
  const m = s.match(/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/);
  assert.ok(m, 'PDF should include a MediaBox');
  return { x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) };
}

/** PDFKit encodes Helvetica strings as hex TJ arrays; decode those for assertions. */
function pdfVisibleText(pdfBuf) {
  const s = pdfBuf.toString('latin1');
  const fromHex = [...s.matchAll(/<([0-9A-Fa-f]+)>/g)].map((m) => {
    try {
      return Buffer.from(m[1], 'hex').toString('latin1');
    } catch {
      return '';
    }
  });
  return fromHex.join('');
}

test('108 mm thermal page is narrower than A4 and leaves 4 mm margins', () => {
  const a4WidthPt = 595.28;
  assert.ok(THERMAL_WIDTH_PT < a4WidthPt);
  assert.equal(Math.round(THERMAL_WIDTH_MM), 108);
  assert.ok(THERMAL_MARGIN_PT * 2 + THERMAL_CONTENT_WIDTH_PT <= THERMAL_WIDTH_PT + 0.01);
  const contentMm = THERMAL_CONTENT_WIDTH_PT / MM_TO_PT;
  assert.ok(contentMm <= 100.1);
  assert.ok(contentMm >= 99);
});

test('LPO PDF uses 108 mm page width and keeps historic job / LPO numbers', async () => {
  const doc = createThermalPdfDocument({ compress: false });
  const done = collectPdf(doc);
  await drawThermalLpo(
    doc,
    { lpo: sampleLpo, lines: sampleLines, inv: sampleInv, company, kind: 'invoice' },
    { protocol: 'http', get: () => 'localhost:3001', headers: {} },
  );
  doc.end();
  const buf = await done;
  assert.match(buf.subarray(0, 5).toString(), /%PDF-/);
  const box = mediaBox(buf);
  assert.ok(Math.abs(box.w - THERMAL_WIDTH_PT) < 0.5, `MediaBox width ${box.w} should be 108 mm in pt`);
  assert.ok(box.w < 400, 'must not be A4 width');
  const visible = pdfVisibleText(buf);
  assert.ok(visible.includes(historicLpo), `missing LPO ref in PDF text: ${visible.slice(0, 200)}`);
  assert.ok(visible.includes(historicJob), 'missing historic job number');
  assert.ok(visible.includes(historicInv), 'missing historic invoice number');
});

test('IPR PDF uses 108 mm page width and keeps historic IPR / job numbers', async () => {
  const doc = createThermalPdfDocument({ compress: false });
  const done = collectPdf(doc);
  drawThermalIpr(doc, { ipr: sampleIpr, lines: sampleLines, inv: sampleInv, company });
  doc.end();
  const buf = await done;
  const box = mediaBox(buf);
  assert.ok(Math.abs(box.w - THERMAL_WIDTH_PT) < 0.5);
  const visible = pdfVisibleText(buf);
  assert.ok(visible.includes(historicIpr), 'missing historic IPR ref');
  assert.ok(visible.includes(historicJob), 'missing historic job number');
  assert.ok(visible.includes(historicInv), 'missing historic invoice number');
});

test('LPO HTML print uses 108 mm @page size and wraps long catalogue codes', async () => {
  const html = await renderThermalLpoHtml(
    {
      lpo: sampleLpo,
      lines: sampleLines,
      inv: sampleInv,
      company,
      kind: 'invoice',
      pdfHref: './pdf',
    },
    { protocol: 'http', get: () => 'localhost:3001', headers: {} },
  );
  assert.match(html, /@page \{\s*size: 108mm auto; margin: 0;/);
  assert.match(html, /padding: 4mm/);
  assert.match(html, /overflow-wrap: anywhere/);
  assert.match(html, new RegExp(historicLpo));
  assert.match(html, new RegExp(historicJob));
  assert.match(html, new RegExp(LONG_PART.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(html, /width: 108mm/);
  assert.match(html, /Download PDF/);
});

test('IPR HTML print uses 108 mm @page size and stacked line items', () => {
  const html = renderThermalIprHtml({
    ipr: sampleIpr,
    lines: sampleLines,
    inv: sampleInv,
    company,
    pdfHref: './pdf',
  });
  assert.match(html, /@page \{\s*size: 108mm auto; margin: 0;/);
  assert.match(html, /INTERNAL REQUISITION/);
  assert.match(html, new RegExp(historicIpr));
  assert.match(html, /class="item"/);
  assert.doesNotMatch(html, /<table/);
});
