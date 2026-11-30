import { db } from './db.js';

/** Numeric part for the next J / INV / QUO document (stored sequence is one less). */
export const NEXT_JOB_INVOICE_NUMBER = 47093;
export const JOB_INVOICE_SEQUENCE_BASELINE = NEXT_JOB_INVOICE_NUMBER - 1;
/** Next standalone/job quote number is QUO-{QUOTE_SEQUENCE_BASELINE + 1} (default 2438). */
export const QUOTE_SEQUENCE_BASELINE = 2437;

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

function bumpSequenceValue(seqName, num, baseline) {
  if (!Number.isFinite(num) || num <= 0) return;
  db.prepare('INSERT OR IGNORE INTO sequences (name, value) VALUES (?, ?)').run(seqName, baseline);
  const row = db.prepare('SELECT value FROM sequences WHERE name = ?').get(seqName);
  const current = row?.value ?? baseline;
  if (num > current) {
    db.prepare('UPDATE sequences SET value = ? WHERE name = ?').run(num, seqName);
  }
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
  const jobSeq = Number(db.prepare("SELECT value FROM sequences WHERE name = 'job_number'").get()?.value) || JOB_INVOICE_SEQUENCE_BASELINE;
  const invSeq = Number(db.prepare("SELECT value FROM sequences WHERE name = 'invoice_number'").get()?.value) || JOB_INVOICE_SEQUENCE_BASELINE;
  let n = Math.max(jobSeq, invSeq) + 1;
  while (isInvoiceNumberTaken(`INV-${n}`) || isJobNumberTaken(`J${n}`)) n += 1;
  db.prepare("UPDATE sequences SET value = ? WHERE name IN ('job_number', 'invoice_number')").run(n);
  return `INV-${n}`;
}

/** Job invoice number (matching the job card), or the next standalone number if that can't be used. */
export function invoiceNumberForJobOrNext(jobId) {
  return (jobId ? invoiceNumberForJob(jobId) : null) || nextStandaloneInvoiceNumber();
}
