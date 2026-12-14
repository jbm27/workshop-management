import { db } from './db.js';
import {
  SEQUENCE_OUTLIER_GAP,
  extractDocumentNumeric,
  syncDocumentSequences,
} from './sequenceNumbers.js';

export { SEQUENCE_OUTLIER_GAP, extractDocumentNumeric } from './sequenceNumbers.js';

/** Numeric part for the next J / INV / QUO document (stored sequence is one less). */
export const NEXT_JOB_INVOICE_NUMBER = 47093;
export const JOB_INVOICE_SEQUENCE_BASELINE = NEXT_JOB_INVOICE_NUMBER - 1;
/** Next standalone/job quote number is QUO-{QUOTE_SEQUENCE_BASELINE + 1} (default 2438). */
export const QUOTE_SEQUENCE_BASELINE = 2437;

function wrapperAll(sql, params = []) {
  return db.prepare(sql).all(...params);
}
function wrapperGet(sql, params = []) {
  return db.prepare(sql).get(...params);
}
function wrapperRun(sql, params = []) {
  return db.prepare(sql).run(...params);
}

/** Raise lagging J/INV/QUO sequences to MAX dense extracted number; clamp KRA-sized outliers. */
export function syncDocumentSequencesFromExisting() {
  return syncDocumentSequences({
    all: wrapperAll,
    get: wrapperGet,
    run: wrapperRun,
    jobInvoiceBaseline: JOB_INVOICE_SEQUENCE_BASELINE,
    quoteBaseline: QUOTE_SEQUENCE_BASELINE,
  });
}

export function nextSequenceRef(seqName, prefix) {
  db.prepare('INSERT OR IGNORE INTO sequences (name, value) VALUES (?, ?)').run(seqName, JOB_INVOICE_SEQUENCE_BASELINE);
  const row = db.prepare('SELECT value FROM sequences WHERE name = ?').get(seqName);
  const next = (row?.value ?? JOB_INVOICE_SEQUENCE_BASELINE) + 1;
  db.prepare('UPDATE sequences SET value = ? WHERE name = ?').run(next, seqName);
  return `${prefix}-${next}`;
}

export function normalizeDocumentNumber(value) {
  const s = value != null ? String(value).trim() : '';
  return s || null;
}

export function isJobNumberTaken(jobNumber, excludeId = null) {
  const row =
    excludeId != null
      ? db.prepare('SELECT 1 AS taken FROM jobs WHERE job_number = ? AND id != ?').get(jobNumber, excludeId)
      : db.prepare('SELECT 1 AS taken FROM jobs WHERE job_number = ?').get(jobNumber);
  return Boolean(row);
}

export function isInvoiceNumberTaken(invoiceNumber, excludeId = null) {
  const row =
    excludeId != null
      ? db.prepare('SELECT 1 AS taken FROM invoices WHERE invoice_number = ? AND id != ?').get(invoiceNumber, excludeId)
      : db.prepare('SELECT 1 AS taken FROM invoices WHERE invoice_number = ?').get(invoiceNumber);
  return Boolean(row);
}

export function nextJobNumber() {
  db.prepare('INSERT OR IGNORE INTO sequences (name, value) VALUES (?, ?)').run(
    'job_number',
    JOB_INVOICE_SEQUENCE_BASELINE,
  );
  const row = db.prepare('SELECT value FROM sequences WHERE name = ?').get('job_number');
  let next = (row?.value ?? JOB_INVOICE_SEQUENCE_BASELINE) + 1;
  // Skip numbers already used by a job or by an invoice, so the job's invoice can be INV-{same number}.
  while (isJobNumberTaken(`J${next}`) || isInvoiceNumberTaken(`INV-${next}`)) next += 1;
  db.prepare('UPDATE sequences SET value = ? WHERE name = ?').run(next, 'job_number');
  return `J${next}`;
}

function bumpSequenceValue(seqName, num, baseline) {
  if (!Number.isFinite(num) || num <= 0) return;
  db.prepare('INSERT OR IGNORE INTO sequences (name, value) VALUES (?, ?)').run(seqName, baseline);
  const row = db.prepare('SELECT value FROM sequences WHERE name = ?').get(seqName);
  const current = Number(row?.value ?? baseline);
  if (!(num > current)) return;
  // A pasted KRA / CU number (e.g. INV-2223128) must not yank the workshop series forward.
  if (num - Math.max(current, baseline) > SEQUENCE_OUTLIER_GAP) return;
  db.prepare('UPDATE sequences SET value = ? WHERE name = ?').run(num, seqName);
}

/** Keep auto-numbering ahead when a manual number uses the standard J{n} pattern. */
export function bumpSequenceFromJobNumber(jobNumber) {
  const m = /^J(\d+)(?:-\d+)?$/i.exec(String(jobNumber || ''));
  if (!m) return;
  bumpSequenceValue('job_number', parseInt(m[1], 10), JOB_INVOICE_SEQUENCE_BASELINE);
}

/** Keep auto-numbering ahead when a manual number uses INV-{n} or QUO-{n}. */
export function bumpSequenceFromInvoiceNumber(invoiceNumber) {
  const s = String(invoiceNumber || '');
  const invM = /^INV-(\d+)$/i.exec(s);
  if (invM) {
    bumpSequenceValue('invoice_number', parseInt(invM[1], 10), JOB_INVOICE_SEQUENCE_BASELINE);
    return;
  }
  const quoM = /^QUO-(\d+)$/i.exec(s);
  if (quoM) {
    bumpSequenceValue('quote_number', parseInt(quoM[1], 10), QUOTE_SEQUENCE_BASELINE);
  }
}

/**
 * Invoice number for a job's invoice: the job card number with INV- instead of J
 * (J47480 → INV-47480, repeat visit J47480-1 → INV-47480-1). Returns null if the job has no
 * standard J number or that invoice number is already used (the caller then falls back).
 */
export function invoiceNumberForJob(jobId) {
  const job = db.prepare('SELECT job_number FROM jobs WHERE id = ?').get(jobId);
  const m = /^J(\d+(?:-\d+)?)$/i.exec(String(job?.job_number || '').trim());
  if (!m) return null;
  const num = `INV-${m[1]}`;
  if (isInvoiceNumberTaken(num)) return null;
  return num;
}

/**
 * Number for an invoice that isn't tied to a job (or whose job number can't be reused).
 * Draws from the same counter as job numbers and reserves that job number too, so a later job
 * never finds "its" invoice number already taken.
 */
export function nextStandaloneInvoiceNumber() {
  for (const seq of ['job_number', 'invoice_number']) {
    db.prepare('INSERT OR IGNORE INTO sequences (name, value) VALUES (?, ?)').run(seq, JOB_INVOICE_SEQUENCE_BASELINE);
  }
  let jobSeq =
    Number(db.prepare("SELECT value FROM sequences WHERE name = 'job_number'").get()?.value) ||
    JOB_INVOICE_SEQUENCE_BASELINE;
  let invSeq =
    Number(db.prepare("SELECT value FROM sequences WHERE name = 'invoice_number'").get()?.value) ||
    JOB_INVOICE_SEQUENCE_BASELINE;
  // Don't let a handful of INV-2223xxx rows pull the shared job/invoice counter to 2.2M.
  if (invSeq - jobSeq > SEQUENCE_OUTLIER_GAP) invSeq = jobSeq;
  if (jobSeq - invSeq > SEQUENCE_OUTLIER_GAP) jobSeq = invSeq;
  let n = Math.max(jobSeq, invSeq) + 1;
  while (isInvoiceNumberTaken(`INV-${n}`) || isJobNumberTaken(`J${n}`)) n += 1;
  db.prepare("UPDATE sequences SET value = ? WHERE name IN ('job_number', 'invoice_number')").run(n);
  return `INV-${n}`;
}

/** Job invoice number (matching the job card), or the next standalone number if that can't be used. */
export function invoiceNumberForJobOrNext(jobId) {
  return (jobId ? invoiceNumberForJob(jobId) : null) || nextStandaloneInvoiceNumber();
}
