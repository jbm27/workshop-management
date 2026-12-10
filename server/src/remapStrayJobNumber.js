/**
 * One-shot remap of the 10 Dec 2026 stray job that was issued J2223271
 * (Alastair Fison, Hilux KBM 439E) back onto the workshop series as J47611.
 *
 * Does not touch MechanicDesk history (J18, J37902, …) or other INV-2223xxx
 * invoices on different jobs. Safe to run on every startup: no-op if the
 * source row is gone or J47611 is already taken.
 */

export const STRAY_JOB_FROM = 'J2223271';
export const STRAY_JOB_TO = 'J47611';
export const STRAY_INV_FROM = 'INV-2223271';
export const STRAY_INV_TO = 'INV-47611';

export function remapStrayJ2223271({ get, run }) {
  const source = get('SELECT id FROM jobs WHERE job_number = ?', [STRAY_JOB_FROM]);
  if (!source) return { action: 'absent' };

  const taken = get('SELECT id FROM jobs WHERE job_number = ?', [STRAY_JOB_TO]);
  if (taken) {
    return { action: 'blocked', reason: `${STRAY_JOB_TO} already exists`, targetJobId: taken.id };
  }

  run("UPDATE jobs SET job_number = ?, updated_at = datetime('now') WHERE id = ?", [STRAY_JOB_TO, source.id]);

  let invoice = 'none';
  const strayInv = get('SELECT id FROM invoices WHERE job_id = ? AND invoice_number = ?', [
    source.id,
    STRAY_INV_FROM,
  ]);
  if (strayInv) {
    const invTaken = get('SELECT id FROM invoices WHERE invoice_number = ?', [STRAY_INV_TO]);
    if (invTaken) {
      invoice = 'blocked';
    } else {
      run("UPDATE invoices SET invoice_number = ?, updated_at = datetime('now') WHERE id = ?", [
        STRAY_INV_TO,
        strayInv.id,
      ]);
      invoice = 'renamed';
    }
  }

  return { action: 'remapped', jobId: source.id, invoice };
}
