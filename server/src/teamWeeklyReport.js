import PDFDocument from 'pdfkit';
import { db } from './db.js';
import { drawLetterheadLogo } from './workshopPdf.js';
import { config } from './config.js';

/**
 * Weekly team report: for each team member, over a date range (normally Monday to Sunday):
 * hours, parts fitted, amount made, tips, errors, positives and the vehicles they worked on.
 *
 * "Amount made" = sale value (ex VAT) of the parts they fitted + their share of the labour charged on the
 * jobs they logged hours on (labour line ex VAT x their hours that week / all hours logged on that job).
 */

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ABSENT = ['annual_leave', 'sick_leave', 'compassionate_leave'];

function inRange(col) {
  return `date(${col}) >= date(?) AND date(${col}) <= date(?)`;
}

export function weeklyReportData(memberId, from, to) {
  const member = db
    .prepare('SELECT id, username, display_name, is_mechanic, active FROM admin_users WHERE id = ?')
    .get(memberId);
  if (!member) return null;

  // Hours
  const jobHours = db
    .prepare(`SELECT job_id, SUM(hours) AS hours FROM job_time_logs WHERE admin_user_id = ? AND ${inRange('worked_at')} GROUP BY job_id`)
    .all(memberId, from, to);
  const other = db
    .prepare(
      `SELECT reason, SUM(hours) AS hours FROM mechanic_idle_time_logs WHERE admin_user_id = ? AND ${inRange('worked_at')} GROUP BY reason`,
    )
    .all(memberId, from, to);
  const hours = {
    jobs: r2(jobHours.reduce((t, h) => t + (Number(h.hours) || 0), 0)),
    idle: r2(other.filter((h) => !ABSENT.includes(h.reason)).reduce((t, h) => t + (Number(h.hours) || 0), 0)),
    absent: r2(other.filter((h) => ABSENT.includes(h.reason)).reduce((t, h) => t + (Number(h.hours) || 0), 0)),
  };
  hours.total = r2(hours.jobs + hours.idle + hours.absent);

  // Parts fitted (LPO: ticked fitted; IPR from stores: collected) attributed to the person assigned the part
  const partsFitted = db
    .prepare(
      `
      SELECT * FROM (
        SELECT 'lpo' AS source, ll.description, ll.quantity, ll.fitted_confirmed_at AS at,
          COALESCE(ii.unit_price, 0) * COALESCE(ll.quantity, 0) AS value, i.job_id
        FROM lpo_lines ll JOIN lpos l ON l.id = ll.lpo_id JOIN invoices i ON i.id = l.invoice_id
        LEFT JOIN invoice_items ii ON ii.id = ll.invoice_item_id
        WHERE COALESCE(ll.fitted_confirmed, 0) = 1 AND COALESCE(ll.assigned_admin_user_id, ll.fitted_confirmed_by_admin_user_id) = ?
          AND ${inRange('ll.fitted_confirmed_at')}
        UNION ALL
        SELECT 'ipr', il.description, il.quantity, il.received_confirmed_at,
          COALESCE(ii.unit_price, 0) * COALESCE(il.quantity, 0), i.job_id
        FROM ipr_lines il JOIN iprs ip ON ip.id = il.ipr_id JOIN invoices i ON i.id = ip.invoice_id
        LEFT JOIN invoice_items ii ON ii.id = il.invoice_item_id
        WHERE COALESCE(il.received_confirmed, 0) = 1 AND COALESCE(il.assigned_admin_user_id, il.received_confirmed_by_admin_user_id) = ?
          AND ${inRange('il.received_confirmed_at')}
      ) ORDER BY at
    `,
    )
    .all(memberId, from, to, memberId, from, to);

  // Labour share on jobs they logged hours on this week
  let labourShare = 0;
  for (const h of jobHours) {
    const labour = db
      .prepare(
        `SELECT COALESCE(SUM(ii.unit_price * COALESCE(ii.quantity, 1)), 0) AS v FROM invoice_items ii
         JOIN invoices i ON i.id = ii.invoice_id WHERE i.job_id = ? AND i.type = 'invoice' AND ii.type = 'labour'`,
      )
      .get(h.job_id)?.v;
    const allHours = db.prepare('SELECT COALESCE(SUM(hours), 0) AS h FROM job_time_logs WHERE job_id = ?').get(h.job_id)?.h;
    if (Number(labour) > 0 && Number(allHours) > 0) labourShare += (Number(labour) * Number(h.hours)) / Number(allHours);
  }
  const partsValue = partsFitted.reduce((t, p) => t + (Number(p.value) || 0), 0);

  // Tips confirmed this week
  const tips = !config.features.tips ? [] : db
    .prepare(
      `SELECT a.amount, t.message, t.reviewed_at AS at, t.job_id FROM job_tip_allocations a JOIN job_tips t ON t.id = a.tip_id
       WHERE a.admin_user_id = ? AND t.status = 'confirmed' AND ${inRange('t.reviewed_at')} ORDER BY t.reviewed_at`,
    )
    .all(memberId, from, to);

  // Errors and positives
  const errors = db
    .prepare(
      `SELECT e.occurred_on, e.severity, e.description, j.job_number FROM team_member_errors e
       LEFT JOIN jobs j ON j.id = e.job_id WHERE e.admin_user_id = ? AND ${inRange('e.occurred_on')} ORDER BY e.occurred_on`,
    )
    .all(memberId, from, to);
  const positives = db
    .prepare(
      `SELECT p.occurred_on, p.description, j.job_number FROM team_member_positives p
       LEFT JOIN jobs j ON j.id = p.job_id WHERE p.admin_user_id = ? AND ${inRange('p.occurred_on')} ORDER BY p.occurred_on`,
    )
    .all(memberId, from, to);
  // Good customer ratings (4-5 stars) given this week on jobs they worked on
  const goodRatings = db
    .prepare(
      `SELECT j.job_number, j.customer_rating AS rating, j.customer_feedback AS feedback, j.customer_rated_at AS at
       FROM jobs j WHERE j.customer_rating >= 4 AND j.customer_rated_at IS NOT NULL AND ${inRange('j.customer_rated_at')}
         AND (EXISTS (SELECT 1 FROM job_mechanics jm WHERE jm.job_id = j.id AND jm.admin_user_id = ?)
           OR EXISTS (SELECT 1 FROM job_time_logs tl WHERE tl.job_id = j.id AND tl.admin_user_id = ?))
       ORDER BY j.customer_rated_at`,
    )
    .all(from, to, memberId, memberId);

  // Vehicles worked on: hours logged or parts fitted this week (no parts listed here)
  const hoursByJob = new Map(jobHours.map((h) => [h.job_id, r2(h.hours)]));
  const jobIds = [...new Set([...jobHours.map((h) => h.job_id), ...partsFitted.map((p) => p.job_id).filter(Boolean)])];
  const jobInfo = new Map();
  if (jobIds.length) {
    const ph = jobIds.map(() => '?').join(',');
    for (const j of db
      .prepare(
        `SELECT j.id, j.job_number, j.description, j.status, v.registration, v.make, v.model
         FROM jobs j JOIN vehicles v ON v.id = j.vehicle_id WHERE j.id IN (${ph}) ORDER BY j.id`,
      )
      .all(...jobIds)) {
      jobInfo.set(j.id, j);
    }
  }
  const vehicles = jobIds.map((id) => ({ ...jobInfo.get(id), hours: hoursByJob.get(id) || 0 })).filter((v) => v.id);
  const jobNo = (id) =>
    (id && (jobInfo.get(id)?.job_number || db.prepare('SELECT job_number FROM jobs WHERE id = ?').get(id)?.job_number)) || null;

  return {
    member: { id: member.id, name: member.display_name || member.username, is_mechanic: !!member.is_mechanic },
    from,
    to,
    hours,
    parts_fitted: partsFitted.map((p) => ({ ...p, value: r2(p.value), job_number: jobNo(p.job_id) })),
    parts_value: r2(partsValue),
    labour_share: r2(labourShare),
    amount_made: r2(partsValue + labourShare),
    tips: tips.map((t) => ({ ...t, amount: r2(t.amount), job_number: jobNo(t.job_id) || null })),
    tips_total: r2(tips.reduce((t, x) => t + (Number(x.amount) || 0), 0)),
    errors,
    positives,
    good_ratings: goodRatings,
    vehicles,
  };
}

/* ---------- PDF ---------- */

const kes = (n) => `KES ${Math.round(Number(n) || 0).toLocaleString('en-KE')}`;
const hrs = (n) => `${(Number(n) || 0).toLocaleString('en-KE', { maximumFractionDigits: 2 })} h`;
const fmtDay = (s) => {
  if (!s) return '';
  const d = new Date(String(s).length <= 10 ? `${s}T00:00:00` : String(s).replace(' ', 'T') + (String(s).includes('Z') ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? String(s) : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
};
const fmtRange = (from, to) => {
  const f = new Date(`${from}T00:00:00`);
  const t = new Date(`${to}T00:00:00`);
  const o = { day: 'numeric', month: 'short' };
  return `${f.toLocaleDateString('en-GB', o)} – ${t.toLocaleDateString('en-GB', { ...o, year: 'numeric' })}`;
};

function drawMemberPage(doc, d) {
  const M = 50;
  const W = doc.page.width - M * 2;
  const bottom = doc.page.height - M;
  let y = M;

  const ensure = (h) => {
    if (y + h > bottom) {
      doc.addPage();
      y = M;
      doc.fontSize(9).fillColor('#737373').font('Helvetica').text(`${d.member.name} · ${fmtRange(d.from, d.to)} (continued)`, M, y);
      y += 18;
    }
  };
  const heading = (t) => {
    ensure(40);
    y += 8;
    doc.fontSize(11).fillColor('#111').font('Helvetica-Bold').text(t.toUpperCase(), M, y, { characterSpacing: 0.5 });
    y += 16;
    doc.moveTo(M, y).lineTo(M + W, y).lineWidth(0.6).strokeColor('#d4d4d4').stroke();
    y += 6;
  };
  const row = (cols, opts = {}) => {
    doc.fontSize(9).font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fillColor(opts.color || '#222');
    const hts = cols.map((c) => doc.heightOfString(String(c.t ?? ''), { width: c.w }));
    const h = Math.max(12, ...hts) + 4;
    ensure(h);
    let x = M;
    for (const c of cols) {
      doc.text(String(c.t ?? ''), x, y, { width: c.w, align: c.align || 'left' });
      x += c.w + 8;
    }
    y += h;
  };
  const none = (t) => {
    ensure(16);
    doc.fontSize(9).font('Helvetica-Oblique').fillColor('#737373').text(t, M, y);
    y += 16;
  };

  // Header
  const logoBottom = drawLetterheadLogo(doc, M, y, 120, 46);
  doc.fontSize(9).font('Helvetica').fillColor('#737373').text('Weekly team report', M + W - 200, y, { width: 200, align: 'right' });
  doc.fontSize(9).text(fmtRange(d.from, d.to), M + W - 200, y + 12, { width: 200, align: 'right' });
  y = Math.max(logoBottom, y + 30) + 12;
  doc.fontSize(20).font('Helvetica-Bold').fillColor('#111').text(d.member.name, M, y);
  y += 28;

  // Summary boxes
  const boxes = [
    ['Hours logged', hrs(d.hours.total), `${hrs(d.hours.jobs)} jobs · ${hrs(d.hours.idle)} idle${d.hours.absent ? ` · ${hrs(d.hours.absent)} absent` : ''}`],
    ['Parts fitted', String(d.parts_fitted.length), kes(d.parts_value)],
    ['Amount made', kes(d.amount_made), `parts ${kes(d.parts_value)} + labour ${kes(d.labour_share)}`],
    ...(config.features.tips ? [['Tips', kes(d.tips_total), `${d.tips.length} tip${d.tips.length === 1 ? '' : 's'}`]] : []),
    [
      'Errors',
      String(d.errors.length),
      `${d.errors.filter((e) => e.severity === 'minor').length} minor · ${d.errors.filter((e) => e.severity === 'major').length} major`,
    ],
  ];
  const gap = 8;
  const bw = (W - gap * (boxes.length - 1)) / boxes.length;
  boxes.forEach(([label, big, small], i) => {
    const x = M + i * (bw + gap);
    doc.roundedRect(x, y, bw, 58, 5).lineWidth(0.6).strokeColor('#d4d4d4').stroke();
    doc.fontSize(7.5).font('Helvetica-Bold').fillColor('#737373').text(label.toUpperCase(), x + 7, y + 7, { width: bw - 14 });
    const bigColor = label === 'Errors' && d.errors.length ? '#b91c1c' : '#111';
    doc.fontSize(13).font('Helvetica-Bold').fillColor(bigColor).text(big, x + 7, y + 19, { width: bw - 14 });
    doc.fontSize(7).font('Helvetica').fillColor('#737373').text(small, x + 7, y + 38, { width: bw - 14 });
  });
  y += 70;

  // Errors
  heading('Errors');
  if (!d.errors.length) none('No errors logged this week.');
  for (const e of d.errors) {
    row(
      [
        { t: fmtDay(e.occurred_on), w: 70 },
        { t: e.severity === 'major' ? 'MAJOR' : 'Minor', w: 45 },
        { t: e.description, w: W - 70 - 45 - 70 - 24 },
        { t: e.job_number || '', w: 70 },
      ],
      { color: e.severity === 'major' ? '#b91c1c' : '#222' },
    );
  }

  // Positives
  heading('Positives');
  const pos = [
    ...d.positives.map((p) => ({ at: p.occurred_on, what: p.description, job: p.job_number || '' })),
    ...d.good_ratings.map((r) => ({
      at: r.at,
      what: `Customer rated the job ${r.rating} out of 5${r.feedback ? `: "${String(r.feedback).trim()}"` : ''}`,
      job: r.job_number || '',
    })),
    ...d.tips.map((t) => ({ at: t.at, what: `Tip from a customer: ${kes(t.amount)}${t.message ? ` – "${t.message}"` : ''}`, job: t.job_number || '' })),
  ].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  if (!pos.length) none('Nothing recorded this week.');
  for (const p of pos) {
    row([
      { t: fmtDay(p.at), w: 70 },
      { t: p.what, w: W - 70 - 70 - 16 },
      { t: p.job, w: 70 },
    ]);
  }

  // Parts fitted
  heading(`Parts fitted (${d.parts_fitted.length})`);
  if (!d.parts_fitted.length) none('No parts fitted this week.');
  else {
    row(
      [
        { t: 'Date', w: 70 },
        { t: 'Part', w: W - 70 - 30 - 70 - 80 - 32 },
        { t: 'Qty', w: 30, align: 'right' },
        { t: 'Job', w: 70 },
        { t: 'Value', w: 80, align: 'right' },
      ],
      { bold: true, color: '#525252' },
    );
    for (const p of d.parts_fitted) {
      row([
        { t: fmtDay(p.at), w: 70 },
        { t: p.source === 'ipr' ? `${p.description} (from stores)` : p.description, w: W - 70 - 30 - 70 - 80 - 32 },
        { t: Number(p.quantity), w: 30, align: 'right' },
        { t: p.job_number || '', w: 70 },
        { t: kes(p.value), w: 80, align: 'right' },
      ]);
    }
  }

  // Vehicles
  heading(`Vehicles worked on (${d.vehicles.length})`);
  if (!d.vehicles.length) none('No vehicles this week.');
  else {
    row(
      [
        { t: 'Vehicle', w: 150 },
        { t: 'Job', w: 60 },
        { t: 'Work', w: W - 150 - 60 - 80 - 50 - 32 },
        { t: 'Status', w: 80 },
        { t: 'Hours', w: 50, align: 'right' },
      ],
      { bold: true, color: '#525252' },
    );
    const statusLabel = { in_progress: 'In progress', vehicle_released: 'Released', completed: 'Completed', cancelled: 'Cancelled' };
    for (const v of d.vehicles) {
      row([
        { t: `${v.registration || '—'} ${[v.make, v.model].filter(Boolean).join(' ')}`, w: 150 },
        { t: v.job_number, w: 60 },
        { t: v.description || '', w: W - 150 - 60 - 80 - 50 - 32 },
        { t: statusLabel[v.status] || v.status || '', w: 80 },
        { t: v.hours ? hrs(v.hours) : '—', w: 50, align: 'right' },
      ]);
    }
  }

  ensure(30);
  y += 14;
  doc
    .fontSize(7.5)
    .font('Helvetica')
    .fillColor('#9a9a9a')
    .text(
      'Amount made = sale value (ex VAT) of parts fitted + share of the labour charged on jobs they logged hours on (by hours). ' +
        'Parts fitted = LPO parts ticked Fitted, and store (IPR) parts collected, assigned to this person.',
      M,
      y,
      { width: W },
    );
}

export function streamWeeklyReportPdf(res, memberIds, from, to) {
  const reports = memberIds.map((id) => weeklyReportData(id, from, to)).filter(Boolean);
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  const name = reports.length === 1 ? reports[0].member.name.replace(/[^A-Za-z0-9]+/g, '-') : 'Team';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="Weekly-report-${name}-${from}.pdf"`);
  doc.pipe(res);
  if (!reports.length) {
    doc.fontSize(14).text('No team members to report on.', 50, 50);
  }
  reports.forEach((r, i) => {
    if (i > 0) doc.addPage();
    drawMemberPage(doc, r);
  });
  doc.end();
}
