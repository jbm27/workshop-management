import { Router } from 'express';
import { db } from '../db.js';
import { denyMechanics, hashPassword, newSessionToken, requireAdminAuth, requireAdminPermission, verifyPassword } from '../auth.js';
import { getAverageLabourCostPerHour, setAverageLabourCostPerHour } from '../workshopSettings.js';
import { syncLabourLinesForJob } from '../jobInvoiceLabour.js';
import { hoursWorkedByAdminInRange } from '../services/attendanceService.js';
import { streamWeeklyReportPdf } from '../teamWeeklyReport.js';

export const adminRouter = Router();

function normalizeBiometricPin(raw) {
  if (raw === undefined) return undefined;
  const s = String(raw).trim();
  return s === '' ? null : s;
}

function assertBiometricPinAvailable(pin, exceptUserId) {
  if (!pin) return null;
  if (!/^\d+$/.test(pin)) {
    return 'Biometric PIN must be a numeric User ID (e.g. 1001)';
  }
  const row = db
    .prepare('SELECT id, display_name FROM admin_users WHERE biometric_pin = ? AND id != ? LIMIT 1')
    .get(pin, exceptUserId ?? -1);
  if (row) {
    return `Biometric PIN ${pin} is already assigned to ${row.display_name}`;
  }
  return null;
}

function adminUserRowToPayload(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    display_name: row.display_name,
    biometric_pin: row.biometric_pin || null,
    active: Number(row.active) === 1,
    is_mechanic: Number(row.is_mechanic) === 1,
    permissions: {
      can_create_lpos: Number(row.can_create_lpos) === 1,
      can_create_iprs: Number(row.can_create_iprs) === 1,
      can_finalize_lpos: Number(row.can_finalize_lpos) === 1,
      can_finalize_iprs: Number(row.can_finalize_iprs) === 1,
      can_approve_lpo_ipr: Number(row.can_approve_lpo_ipr) === 1,
      can_assign_lpo_ipr_receivers: Number(row.can_assign_lpo_ipr_receivers) === 1,
      can_record_invoice_payments: Number(row.can_record_invoice_payments) === 1,
      can_record_supplier_payments: Number(row.can_record_supplier_payments) === 1,
      can_manage_team_members: Number(row.can_manage_team_members) === 1,
      can_view_statistics_reports: Number(row.can_view_statistics_reports) === 1,
      can_view_lpo_ipr: Number(row.can_view_lpo_ipr) === 1,
      can_view_stores: Number(row.can_view_stores) === 1,
      can_log_test_drives: Number(row.can_log_test_drives) === 1,
      can_reopen_completed_jobs: Number(row.can_reopen_completed_jobs) === 1,
    },
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function getAllAdminUsers() {
  return db
    .prepare(
      `
      SELECT *
      FROM admin_users
      ORDER BY active DESC, id ASC
    `,
    )
    .all();
}

adminRouter.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'username and password are required' });

  const admin = db.prepare('SELECT * FROM admin_users WHERE username = ? AND active = 1').get(String(username).trim());
  if (!admin) return res.status(401).json({ error: 'Invalid username or password' });

  const ok = verifyPassword(String(password), admin.password_salt, admin.password_hash);
  if (!ok) return res.status(401).json({ error: 'Invalid username or password' });

  const token = newSessionToken();
  db.prepare(
    'INSERT INTO admin_sessions (admin_user_id, token, expires_at) VALUES (?, ?, datetime(\'now\', \'+30 days\'))',
  ).run(admin.id, token);

  res.json({
    token,
    admin: adminUserRowToPayload(admin),
  });
});

adminRouter.post('/logout', requireAdminAuth, (req, res) => {
  const token = req.headers?.authorization?.replace(/^Bearer\s+/i, '');
  if (token) {
    db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(token);
  }
  res.status(204).send();
});

adminRouter.get('/me', requireAdminAuth, (req, res) => {
  res.json(req.admin);
});

adminRouter.post('/change-password', requireAdminAuth, (req, res) => {
  const currentPassword = String(req.body?.current_password || '');
  const newPassword = String(req.body?.new_password || '');
  if (!currentPassword.trim()) {
    return res.status(400).json({ error: 'current_password is required' });
  }
  if (!newPassword.trim()) {
    return res.status(400).json({ error: 'new_password is required' });
  }
  if (newPassword.trim().length < 3) {
    return res.status(400).json({ error: 'New password must be at least 3 characters' });
  }

  const row = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(req.admin.id);
  if (!row || Number(row.active) !== 1) {
    return res.status(404).json({ error: 'User not found' });
  }
  const ok = verifyPassword(currentPassword, row.password_salt, row.password_hash);
  if (!ok) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }

  const { salt, hash } = hashPassword(newPassword.trim());
  db.prepare(
    `
      UPDATE admin_users
      SET password_salt = ?, password_hash = ?, updated_at = datetime('now')
      WHERE id = ?
    `,
  ).run(salt, hash, req.admin.id);

  res.status(204).send();
});

adminRouter.get('/users/assignable', requireAdminAuth, denyMechanics, (req, res) => {
  const rows = db
    .prepare('SELECT id, username, display_name, is_mechanic FROM admin_users WHERE active = 1 ORDER BY display_name, username')
    .all();
  res.json(rows);
});

adminRouter.get('/users', requireAdminPermission('can_manage_team_members'), (req, res) => {
  const rows = getAllAdminUsers();
  res.json(rows.map(adminUserRowToPayload));
});

adminRouter.get('/workshop-settings', requireAdminPermission('can_manage_team_members'), (req, res) => {
  res.json({
    average_labour_cost_per_hour: getAverageLabourCostPerHour(),
  });
});

adminRouter.patch('/workshop-settings', requireAdminPermission('can_manage_team_members'), (req, res) => {
  if (req.body?.average_labour_cost_per_hour === undefined) {
    return res.status(400).json({ error: 'average_labour_cost_per_hour is required' });
  }
  try {
    const v = setAverageLabourCostPerHour(req.body.average_labour_cost_per_hour);
    const jobRows = db.prepare(`SELECT DISTINCT job_id AS jid FROM invoices WHERE job_id IS NOT NULL`).all();
    for (const row of jobRows) {
      if (row?.jid) syncLabourLinesForJob(row.jid);
    }
    res.json({ average_labour_cost_per_hour: v });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Invalid value' });
  }
});

adminRouter.post('/users', requireAdminPermission('can_manage_team_members'), (req, res) => {
  const { username, display_name, password, permissions, is_mechanic, biometric_pin } = req.body || {};
  if (!username || !String(username).trim()) return res.status(400).json({ error: 'username is required' });
  if (!display_name || !String(display_name).trim()) return res.status(400).json({ error: 'display_name is required' });
  if (!password || !String(password).trim()) return res.status(400).json({ error: 'password is required' });

  const pin = normalizeBiometricPin(biometric_pin);
  const pinError = assertBiometricPinAvailable(pin);
  if (pinError) return res.status(400).json({ error: pinError });

  const usernameClean = String(username).trim();
  const existing = db.prepare('SELECT id FROM admin_users WHERE username = ?').get(usernameClean);
  if (existing) return res.status(400).json({ error: 'username already exists' });

  const { salt, hash } = hashPassword(String(password));

  const p = permissions || {};
  const mechanic = Boolean(is_mechanic);
  const z = mechanic ? 0 : Number(p.can_create_lpos) === 1 ? 1 : Number(p.can_create_lpos) ? 1 : 0;
  const z2 = mechanic ? 0 : Number(p.can_create_iprs) === 1 ? 1 : Number(p.can_create_iprs) ? 1 : 0;
  const z3 = mechanic ? 0 : Number(p.can_finalize_lpos) === 1 ? 1 : Number(p.can_finalize_lpos) ? 1 : 0;
  const z4 = mechanic ? 0 : Number(p.can_finalize_iprs) === 1 ? 1 : Number(p.can_finalize_iprs) ? 1 : 0;
  const z5 = mechanic ? 0 : Number(p.can_approve_lpo_ipr) === 1 ? 1 : Number(p.can_approve_lpo_ipr) ? 1 : 0;
  const z6 = mechanic
    ? 0
    : Number(p.can_assign_lpo_ipr_receivers) === 1
      ? 1
      : Number(p.can_assign_lpo_ipr_receivers)
        ? 1
        : 0;
  const z7 = mechanic ? 0 : Number(p.can_record_invoice_payments) === 1 ? 1 : Number(p.can_record_invoice_payments) ? 1 : 0;
  const z8 = mechanic ? 0 : Number(p.can_record_supplier_payments) === 1 ? 1 : Number(p.can_record_supplier_payments) ? 1 : 0;
  const z9 = mechanic ? 0 : Number(p.can_manage_team_members) === 1 ? 1 : Number(p.can_manage_team_members) ? 1 : 0;
  const z10 = mechanic ? 0 : Number(p.can_view_statistics_reports) === 1 ? 1 : Number(p.can_view_statistics_reports) ? 1 : 0;
  const z11 = mechanic ? 0 : Number(p.can_view_lpo_ipr) === 1 ? 1 : Number(p.can_view_lpo_ipr) ? 1 : 0;
  const z12 = mechanic ? 0 : Number(p.can_view_stores) === 1 ? 1 : Number(p.can_view_stores) ? 1 : 0;
  const canLogTd = mechanic
    ? Number(p.can_log_test_drives) === 1
      ? 1
      : 0
    : p.can_log_test_drives === false || Number(p.can_log_test_drives) === 0
      ? 0
      : 1;
  const canReopen = mechanic
    ? 0
    : Number(p.can_reopen_completed_jobs) === 1
      ? 1
      : Number(p.can_reopen_completed_jobs)
        ? 1
        : 0;

  const row = db.prepare(
    `
      INSERT INTO admin_users
        (username, display_name, password_salt, password_hash, active, is_mechanic, biometric_pin,
         can_create_lpos, can_create_iprs, can_finalize_lpos, can_finalize_iprs,
         can_approve_lpo_ipr, can_assign_lpo_ipr_receivers,
         can_record_invoice_payments, can_record_supplier_payments,
         can_manage_team_members, can_view_statistics_reports, can_view_lpo_ipr, can_view_stores,
         can_log_test_drives, can_reopen_completed_jobs)
      VALUES (?, ?, ?, ?, 1, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?)
    `,
  ).run(
    usernameClean,
    String(display_name).trim(),
    salt,
    hash,
    mechanic ? 1 : 0,
    pin,
    z,
    z2,
    z3,
    z4,
    z5,
    z6,
    z7,
    z8,
    z9,
    z10,
    z11,
    z12,
    canLogTd,
    canReopen,
  );
  const id = row.lastInsertRowid;
  const inserted = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(id);
  res.status(201).json(adminUserRowToPayload(inserted));
});

adminRouter.patch('/users/:id', requireAdminPermission('can_manage_team_members'), (req, res) => {
  const { username, permissions, display_name, password, active, is_mechanic, biometric_pin } = req.body || {};
  const adminId = Number(req.params.id);
  if (!Number.isFinite(adminId) || adminId <= 0) return res.status(400).json({ error: 'Invalid user id' });

  const current = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(adminId);
  if (!current) return res.status(404).json({ error: 'User not found' });

  const nextPin = biometric_pin !== undefined ? normalizeBiometricPin(biometric_pin) : current.biometric_pin || null;
  if (biometric_pin !== undefined) {
    const pinError = assertBiometricPinAvailable(nextPin, adminId);
    if (pinError) return res.status(400).json({ error: pinError });
  }

  // Compute updated fields; do not spread `current` after these or it will overwrite changes.
  const updates = {
    display_name: display_name !== undefined ? String(display_name).trim() : current.display_name,
    username: username !== undefined ? String(username).trim() : current.username,
    active: active !== undefined ? (active ? 1 : 0) : current.active,
  };

  if (!updates.username) return res.status(400).json({ error: 'username cannot be empty' });
  if (updates.username !== current.username) {
    const existing = db.prepare('SELECT id FROM admin_users WHERE username = ?').get(updates.username);
    if (existing && Number(existing.id) !== adminId) return res.status(400).json({ error: 'username already exists' });
  }

  const p = permissions || {};
  const nextIsMech =
    is_mechanic !== undefined ? (is_mechanic ? 1 : 0) : Number(current.is_mechanic) === 1 ? 1 : 0;

  const next =
    nextIsMech === 1
      ? {
          can_create_lpos: 0,
          can_create_iprs: 0,
          can_finalize_lpos: 0,
          can_finalize_iprs: 0,
          can_approve_lpo_ipr: 0,
          can_assign_lpo_ipr_receivers: 0,
          can_record_invoice_payments: 0,
          can_record_supplier_payments: 0,
          can_manage_team_members: 0,
          can_view_statistics_reports: 0,
          can_view_lpo_ipr: 0,
          can_view_stores: 0,
          can_log_test_drives:
            p.can_log_test_drives !== undefined ? (p.can_log_test_drives ? 1 : 0) : Number(current.can_log_test_drives) === 1
              ? 1
              : 0,
          can_reopen_completed_jobs: 0,
        }
      : {
          can_create_lpos: p.can_create_lpos !== undefined ? (p.can_create_lpos ? 1 : 0) : current.can_create_lpos,
          can_create_iprs: p.can_create_iprs !== undefined ? (p.can_create_iprs ? 1 : 0) : current.can_create_iprs,
          can_finalize_lpos: p.can_finalize_lpos !== undefined ? (p.can_finalize_lpos ? 1 : 0) : current.can_finalize_lpos,
          can_finalize_iprs: p.can_finalize_iprs !== undefined ? (p.can_finalize_iprs ? 1 : 0) : current.can_finalize_iprs,
          can_approve_lpo_ipr:
            p.can_approve_lpo_ipr !== undefined ? (p.can_approve_lpo_ipr ? 1 : 0) : current.can_approve_lpo_ipr,
          can_assign_lpo_ipr_receivers:
            p.can_assign_lpo_ipr_receivers !== undefined
              ? (p.can_assign_lpo_ipr_receivers ? 1 : 0)
              : current.can_assign_lpo_ipr_receivers,
          can_record_invoice_payments:
            p.can_record_invoice_payments !== undefined ? (p.can_record_invoice_payments ? 1 : 0) : current.can_record_invoice_payments,
          can_record_supplier_payments:
            p.can_record_supplier_payments !== undefined ? (p.can_record_supplier_payments ? 1 : 0) : current.can_record_supplier_payments,
          can_manage_team_members:
            p.can_manage_team_members !== undefined ? (p.can_manage_team_members ? 1 : 0) : current.can_manage_team_members,
          can_view_statistics_reports:
            p.can_view_statistics_reports !== undefined ? (p.can_view_statistics_reports ? 1 : 0) : current.can_view_statistics_reports,
          can_view_lpo_ipr: p.can_view_lpo_ipr !== undefined ? (p.can_view_lpo_ipr ? 1 : 0) : current.can_view_lpo_ipr,
          can_view_stores: p.can_view_stores !== undefined ? (p.can_view_stores ? 1 : 0) : current.can_view_stores,
          can_log_test_drives:
            p.can_log_test_drives !== undefined ? (p.can_log_test_drives ? 1 : 0) : Number(current.can_log_test_drives) === 1
              ? 1
              : 0,
          can_reopen_completed_jobs:
            p.can_reopen_completed_jobs !== undefined
              ? (p.can_reopen_completed_jobs ? 1 : 0)
              : current.can_reopen_completed_jobs,
        };

  let newSalt = null;
  let newHash = null;
  if (password !== undefined) {
    if (!String(password).trim()) return res.status(400).json({ error: 'password cannot be empty' });
    const hashed = hashPassword(String(password));
    newSalt = hashed.salt;
    newHash = hashed.hash;
  }

  const sql = `
    UPDATE admin_users
    SET
      username = ?,
      display_name = ?,
      active = ?,
      is_mechanic = ?,
      biometric_pin = ?,
      password_salt = COALESCE(?, password_salt),
      password_hash = COALESCE(?, password_hash),
      can_create_lpos = ?,
      can_create_iprs = ?,
      can_finalize_lpos = ?,
      can_finalize_iprs = ?,
      can_approve_lpo_ipr = ?,
      can_assign_lpo_ipr_receivers = ?,
      can_record_invoice_payments = ?,
      can_record_supplier_payments = ?,
      can_manage_team_members = ?,
      can_view_statistics_reports = ?,
      can_view_lpo_ipr = ?,
      can_view_stores = ?,
      can_log_test_drives = ?,
      can_reopen_completed_jobs = ?,
      updated_at = datetime('now')
    WHERE id = ?
  `;

  db.prepare(sql).run(
    updates.username,
    updates.display_name,
    updates.active,
    nextIsMech,
    nextPin,
    newSalt,
    newHash,
    next.can_create_lpos,
    next.can_create_iprs,
    next.can_finalize_lpos,
    next.can_finalize_iprs,
    next.can_approve_lpo_ipr,
    next.can_assign_lpo_ipr_receivers,
    next.can_record_invoice_payments,
    next.can_record_supplier_payments,
    next.can_manage_team_members,
    next.can_view_statistics_reports,
    next.can_view_lpo_ipr,
    next.can_view_stores,
    next.can_log_test_drives,
    next.can_reopen_completed_jobs,
    adminId,
  );

  const updated = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(adminId);
  res.json(adminUserRowToPayload(updated));
});

/**
 * Manager-only: per–team member activity in a date range.
 * Parts = sum of quantities on received LPO/IPR lines attributed to the assigned team member.
 * Value = sum of (line quantity × invoice item unit_price) = sale value to customer for those quantities.
 * Attribution prefers assigned_admin_user_id, with fallback to received_confirmed_by_admin_user_id for legacy rows.
 */
/** Errors logged against one team member in a date range (newest first). */
adminRouter.get('/team-stats/:id/errors', requireAdminPermission('can_view_statistics_reports'), (req, res) => {
  const uid = Number(req.params.id);
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();
  if (!Number.isFinite(uid) || uid <= 0) return res.status(400).json({ error: 'Invalid team member' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json({ error: 'from and to are required as YYYY-MM-DD' });
  }
  const rows = db
    .prepare(`
      SELECT e.id, e.severity, e.description, e.occurred_on, e.created_at, e.job_id,
        j.job_number, v.registration, v.make, v.model,
        COALESCE(lb.display_name, lb.username) AS logged_by
      FROM team_member_errors e
      LEFT JOIN jobs j ON j.id = e.job_id
      LEFT JOIN vehicles v ON v.id = j.vehicle_id
      LEFT JOIN admin_users lb ON lb.id = e.logged_by_admin_user_id
      WHERE e.admin_user_id = ? AND date(e.occurred_on) >= date(?) AND date(e.occurred_on) <= date(?)
      ORDER BY e.occurred_on DESC, e.id DESC
    `)
    .all(uid, from, to);
  // All-time totals too, so a repeat pattern shows even if it falls outside the chosen period
  const allTime = db
    .prepare(`
      SELECT SUM(CASE WHEN severity = 'minor' THEN 1 ELSE 0 END) AS minor,
             SUM(CASE WHEN severity = 'major' THEN 1 ELSE 0 END) AS major
      FROM team_member_errors WHERE admin_user_id = ?
    `)
    .get(uid);
  res.json({ rows, all_time: { minor: Number(allTime?.minor || 0), major: Number(allTime?.major || 0) } });
});

/** Log a minor / major error against a team member (managers only). */
adminRouter.post('/team-stats/errors', requireAdminPermission('can_manage_team_members'), (req, res) => {
  const uid = Number(req.body?.admin_user_id);
  const severity = String(req.body?.severity || '').toLowerCase();
  const description = String(req.body?.description || '').trim().slice(0, 1000);
  const occurredOn = String(req.body?.occurred_on || '').trim().slice(0, 10);
  const jobNumber = String(req.body?.job_number || '').trim();
  if (!Number.isFinite(uid) || !db.prepare('SELECT id FROM admin_users WHERE id = ?').get(uid)) {
    return res.status(400).json({ error: 'Choose the team member' });
  }
  if (severity !== 'minor' && severity !== 'major') return res.status(400).json({ error: 'Severity must be minor or major' });
  if (!description) return res.status(400).json({ error: 'Describe what went wrong' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn)) return res.status(400).json({ error: 'Date is required (YYYY-MM-DD)' });
  let jobId = null;
  if (jobNumber) {
    const job = db.prepare('SELECT id FROM jobs WHERE UPPER(job_number) = UPPER(?)').get(jobNumber);
    if (!job) return res.status(400).json({ error: `Job ${jobNumber} not found` });
    jobId = job.id;
  }
  const r = db
    .prepare(`
      INSERT INTO team_member_errors (admin_user_id, severity, description, job_id, occurred_on, logged_by_admin_user_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    .run(uid, severity, description, jobId, occurredOn, req.admin?.id ?? null);
  res.status(201).json({ id: r.lastInsertRowid });
});

/** Log a positive (good work / praise) for a team member. Body: { admin_user_id, description, occurred_on, job_number? } */
adminRouter.post('/team-stats/positives', requireAdminPermission('can_manage_team_members'), (req, res) => {
  const uid = Number(req.body?.admin_user_id);
  const description = String(req.body?.description || '').trim().slice(0, 1000);
  const occurredOn = String(req.body?.occurred_on || '').trim().slice(0, 10);
  const jobNumber = String(req.body?.job_number || '').trim();
  if (!Number.isFinite(uid) || !db.prepare('SELECT id FROM admin_users WHERE id = ?').get(uid)) {
    return res.status(400).json({ error: 'Choose the team member' });
  }
  if (!description) return res.status(400).json({ error: 'Describe what they did well' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn)) return res.status(400).json({ error: 'Date is required (YYYY-MM-DD)' });
  let jobId = null;
  if (jobNumber) {
    const job = db.prepare('SELECT id FROM jobs WHERE UPPER(job_number) = UPPER(?)').get(jobNumber);
    if (!job) return res.status(400).json({ error: `Job ${jobNumber} not found` });
    jobId = job.id;
  }
  const r = db
    .prepare(
      'INSERT INTO team_member_positives (admin_user_id, description, job_id, occurred_on, logged_by_admin_user_id) VALUES (?, ?, ?, ?, ?)',
    )
    .run(uid, description, jobId, occurredOn, req.admin?.id ?? null);
  res.status(201).json({ id: r.lastInsertRowid });
});

adminRouter.get('/team-stats/:id/positives', requireAdminPermission('can_view_statistics_reports'), (req, res) => {
  const uid = Number(req.params.id);
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
    // Everything positive in the period: logged positives, good customer ratings (4-5 stars) on their jobs, tips.
    const logged = db
      .prepare(
        `SELECT p.id, 'logged' AS kind, p.occurred_on AS at, p.description, p.job_id, j.job_number,
           v.registration, v.make, v.model, COALESCE(au.display_name, au.username) AS logged_by
         FROM team_member_positives p LEFT JOIN jobs j ON j.id = p.job_id LEFT JOIN vehicles v ON v.id = j.vehicle_id
         LEFT JOIN admin_users au ON au.id = p.logged_by_admin_user_id
         WHERE p.admin_user_id = ? AND date(p.occurred_on) >= date(?) AND date(p.occurred_on) <= date(?)`,
      )
      .all(uid, from, to);
    const ratings = db
      .prepare(
        `SELECT j.id AS job_id, 'rating' AS kind, j.customer_rated_at AS at, j.job_number, j.customer_rating AS rating,
           j.customer_feedback AS feedback, v.registration, v.make, v.model
         FROM jobs j JOIN vehicles v ON v.id = j.vehicle_id
         WHERE j.customer_rating >= 4 AND j.customer_rated_at IS NOT NULL
           AND date(j.customer_rated_at) >= date(?) AND date(j.customer_rated_at) <= date(?)
           AND (EXISTS (SELECT 1 FROM job_mechanics jm WHERE jm.job_id = j.id AND jm.admin_user_id = ?)
             OR EXISTS (SELECT 1 FROM job_time_logs tl WHERE tl.job_id = j.id AND tl.admin_user_id = ?))`,
      )
      .all(from, to, uid, uid);
    const tips = db
      .prepare(
        `SELECT t.job_id, 'tip' AS kind, t.reviewed_at AS at, a.amount, t.message, j.job_number, v.registration, v.make, v.model
         FROM job_tip_allocations a JOIN job_tips t ON t.id = a.tip_id JOIN jobs j ON j.id = t.job_id
         JOIN vehicles v ON v.id = j.vehicle_id
         WHERE a.admin_user_id = ? AND t.status = 'confirmed' AND date(t.reviewed_at) >= date(?) AND date(t.reviewed_at) <= date(?)`,
      )
      .all(uid, from, to);
    const rows = [...logged, ...ratings, ...tips].sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return res.json({ rows });
  }
  const rows = db
    .prepare(
      `SELECT p.id, p.description, p.occurred_on, j.job_number, COALESCE(au.display_name, au.username) AS logged_by
       FROM team_member_positives p LEFT JOIN jobs j ON j.id = p.job_id LEFT JOIN admin_users au ON au.id = p.logged_by_admin_user_id
       WHERE p.admin_user_id = ? ORDER BY p.occurred_on DESC, p.id DESC LIMIT 50`,
    )
    .all(Number(req.params.id));
  res.json(rows);
});

adminRouter.delete('/team-stats/positives/:positiveId', requireAdminPermission('can_manage_team_members'), (req, res) => {
  const r = db.prepare('DELETE FROM team_member_positives WHERE id = ?').run(Number(req.params.positiveId));
  if (!r.changes) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

/**
 * Weekly report PDF: one section per team member (all active mechanics, or ?admin_user_id=).
 * ?from=YYYY-MM-DD&to=YYYY-MM-DD (normally Monday to Sunday).
 */
adminRouter.get('/team-stats/weekly-report', requireAdminPermission('can_view_statistics_reports'), (req, res) => {
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
    return res.status(400).json({ error: 'from and to are required as YYYY-MM-DD' });
  }
  const one = Number(req.query.admin_user_id);
  const ids = Number.isFinite(one) && one > 0
    ? [one]
    : db.prepare('SELECT id FROM admin_users WHERE active = 1 AND is_mechanic = 1 ORDER BY display_name, username').all().map((u) => u.id);
  streamWeeklyReportPdf(res, ids, from, to);
});

/** Remove an error logged by mistake (managers only). */
adminRouter.delete('/team-stats/errors/:errorId', requireAdminPermission('can_manage_team_members'), (req, res) => {
  const r = db.prepare('DELETE FROM team_member_errors WHERE id = ?').run(Number(req.params.errorId));
  if (!r.changes) return res.status(404).json({ error: 'Error entry not found' });
  res.status(204).send();
});

/**
 * Morning parts board: for each mechanic, the In progress cars they're on and the parts
 * (LPO / IPR lines) assigned to them on those cars, with received / fitted state.
 * A car appears under a mechanic if they're assigned to the job or have a part on it.
 */
adminRouter.get('/team-stats/parts-board', requireAdminPermission('can_view_statistics_reports'), (req, res) => {
  // Hours logged on this day (the page sends the previous working day in local time).
  const hoursDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.hours_date || '')) ? String(req.query.hours_date) : null;
  const jobHours = hoursDate
    ? db
        .prepare(
          `SELECT admin_user_id AS member_id, job_id, SUM(hours) AS hours FROM job_time_logs
           WHERE date(worked_at) = ? GROUP BY admin_user_id, job_id`,
        )
        .all(hoursDate)
    : [];
  const otherHours = hoursDate
    ? db
        .prepare(
          `SELECT admin_user_id AS member_id, reason, SUM(hours) AS hours FROM mechanic_idle_time_logs
           WHERE date(worked_at) = ? GROUP BY admin_user_id, reason`,
        )
        .all(hoursDate)
    : [];
  const ABSENT = ['annual_leave', 'sick_leave', 'compassionate_leave'];
  const parts = db
    .prepare(
      `
      SELECT p.* FROM (
        SELECT 'lpo' AS doc_type, l.ref AS doc_ref, s.name AS supplier_name, ll.id AS line_id,
          ll.description, ll.quantity, ll.assigned_admin_user_id AS member_id,
          COALESCE(ll.received_confirmed, 0) AS received, ll.received_confirmed_at AS received_at,
          COALESCE(ll.fitted_confirmed, 0) AS fitted, ll.fitted_confirmed_at AS fitted_at,
          COALESCE(l.finalized, 0) AS doc_finalized, ll.created_at AS assigned_at, i.job_id
        FROM lpo_lines ll
        JOIN lpos l ON l.id = ll.lpo_id
        LEFT JOIN suppliers s ON s.id = l.supplier_id
        JOIN invoices i ON i.id = l.invoice_id
        WHERE ll.assigned_admin_user_id IS NOT NULL AND COALESCE(l.approved, 0) = 1
        UNION ALL
        SELECT 'ipr', ip.ref, 'Stores', il.id, il.description, il.quantity, il.assigned_admin_user_id,
          COALESCE(il.received_confirmed, 0), il.received_confirmed_at, NULL, NULL,
          COALESCE(ip.finalized, 0), il.created_at, i.job_id
        FROM ipr_lines il
        JOIN iprs ip ON ip.id = il.ipr_id
        JOIN invoices i ON i.id = ip.invoice_id
        WHERE il.assigned_admin_user_id IS NOT NULL AND COALESCE(ip.approved, 0) = 1
      ) p
      JOIN jobs j ON j.id = p.job_id AND j.status = 'in_progress'
      ORDER BY p.job_id, p.doc_ref, p.line_id
    `,
    )
    .all();
  const jobLinks = db
    .prepare(
      `SELECT jm.admin_user_id AS member_id, jm.job_id FROM job_mechanics jm
       JOIN jobs j ON j.id = jm.job_id AND j.status = 'in_progress'`,
    )
    .all();
  const jobIds = [...new Set([...parts.map((p) => p.job_id), ...jobLinks.map((l) => l.job_id)])];
  const jobsById = new Map();
  if (jobIds.length) {
    const ph = jobIds.map(() => '?').join(',');
    for (const j of db
      .prepare(
        `SELECT j.id, j.job_number, j.description, j.due_date, j.created_at, j.is_repeat_job,
           v.registration, v.make, v.model, COALESCE(c.company_name, c.name) AS customer_name
         FROM jobs j JOIN vehicles v ON v.id = j.vehicle_id LEFT JOIN customers c ON c.id = j.customer_id
         WHERE j.id IN (${ph})`,
      )
      .all(...jobIds)) {
      jobsById.set(j.id, j);
    }
  }
  const memberIds = [...new Set([...parts.map((p) => p.member_id), ...jobLinks.map((l) => l.member_id)])];
  const members = db
    .prepare(
      `SELECT id, username, display_name, is_mechanic, active FROM admin_users
       WHERE (active = 1 AND is_mechanic = 1)${memberIds.length ? ` OR id IN (${memberIds.map(() => '?').join(',')})` : ''}
       ORDER BY display_name, username`,
    )
    .all(...memberIds);
  const board = members.map((m) => {
    const cars = new Map();
    const carFor = (jobId) => {
      if (!cars.has(jobId)) cars.set(jobId, { ...jobsById.get(jobId), assigned_to_job: false, parts: [] });
      return cars.get(jobId);
    };
    for (const l of jobLinks) if (l.member_id === m.id) carFor(l.job_id).assigned_to_job = true;
    for (const p of parts) {
      if (p.member_id !== m.id) continue;
      const { member_id, job_id, ...rest } = p;
      carFor(job_id).parts.push(rest);
    }
    const list = [...cars.values()].sort((a, b) =>
      String(a.created_at || '').localeCompare(String(b.created_at || '')),
    );
    const allParts = list.flatMap((c) => c.parts);
    const r2 = (n) => Math.round(n * 100) / 100;
    const mine = jobHours.filter((h) => h.member_id === m.id);
    for (const c of list) {
      c.hours_on_date = r2(mine.filter((h) => h.job_id === c.id).reduce((t, h) => t + (Number(h.hours) || 0), 0));
    }
    const other = otherHours.filter((h) => h.member_id === m.id);
    const hours = hoursDate
      ? {
          date: hoursDate,
          jobs: r2(mine.reduce((t, h) => t + (Number(h.hours) || 0), 0)),
          idle: r2(other.filter((h) => !ABSENT.includes(h.reason)).reduce((t, h) => t + (Number(h.hours) || 0), 0)),
          absent: r2(other.filter((h) => ABSENT.includes(h.reason)).reduce((t, h) => t + (Number(h.hours) || 0), 0)),
          job_count: new Set(mine.map((h) => h.job_id)).size,
        }
      : null;
    if (hours) hours.total = r2(hours.jobs + hours.idle + hours.absent);
    return {
      hours,
      id: m.id,
      name: m.display_name || m.username,
      is_mechanic: !!m.is_mechanic,
      cars: list,
      counts: {
        cars: list.length,
        parts: allParts.length,
        waiting: allParts.filter((p) => !p.received).length,
        to_fit: allParts.filter((p) => p.received && p.doc_type === 'lpo' && !p.fitted).length,
      },
    };
  });
  res.json({ generated_at: new Date().toISOString(), hours_date: hoursDate, mechanics: board });
});

adminRouter.get('/team-stats', requireAdminPermission('can_view_statistics_reports'), (req, res) => {
  const fromRaw = String(req.query.from || '').trim();
  const toRaw = String(req.query.to || '').trim();
  const includeInactive = String(req.query.include_inactive || '') === '1';
  const filterId = req.query.admin_user_id != null && String(req.query.admin_user_id).trim() !== ''
    ? Number(req.query.admin_user_id)
    : null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromRaw) || !/^\d{4}-\d{2}-\d{2}$/.test(toRaw)) {
    return res.status(400).json({ error: 'from and to are required as YYYY-MM-DD' });
  }
  if (fromRaw > toRaw) return res.status(400).json({ error: 'from must be on or before to' });
  if (filterId != null && (!Number.isFinite(filterId) || filterId <= 0)) {
    return res.status(400).json({ error: 'Invalid admin_user_id' });
  }

  const usersStmt = includeInactive
    ? db.prepare(`SELECT id, username, display_name, active, is_mechanic FROM admin_users ORDER BY display_name, username`)
    : db.prepare(`SELECT id, username, display_name, active, is_mechanic FROM admin_users WHERE active = 1 ORDER BY display_name, username`);
  let users = usersStmt.all();
  if (filterId != null) users = users.filter((u) => Number(u.id) === filterId);

  const partsRows = db
    .prepare(
      `
      SELECT admin_user_id,
        COALESCE(SUM(quantity), 0) AS parts_quantity,
        COALESCE(SUM(quantity * COALESCE(unit_price, 0)), 0) AS parts_value
      FROM (
        SELECT COALESCE(ll.assigned_admin_user_id, ll.received_confirmed_by_admin_user_id) AS admin_user_id,
          ll.quantity,
          ii.unit_price
        FROM lpo_lines ll
        JOIN invoice_items ii ON ii.id = ll.invoice_item_id AND COALESCE(ii.type, 'part') != 'labour'
        WHERE ll.received_confirmed = 1
          AND COALESCE(ll.assigned_admin_user_id, ll.received_confirmed_by_admin_user_id) IS NOT NULL
          AND ll.received_confirmed_at IS NOT NULL
          AND date(ll.received_confirmed_at) >= date(?)
          AND date(ll.received_confirmed_at) <= date(?)
        UNION ALL
        SELECT COALESCE(il.assigned_admin_user_id, il.received_confirmed_by_admin_user_id),
          il.quantity,
          ii.unit_price
        FROM ipr_lines il
        JOIN invoice_items ii ON ii.id = il.invoice_item_id AND COALESCE(ii.type, 'part') != 'labour'
        WHERE il.received_confirmed = 1
          AND COALESCE(il.assigned_admin_user_id, il.received_confirmed_by_admin_user_id) IS NOT NULL
          AND il.received_confirmed_at IS NOT NULL
          AND date(il.received_confirmed_at) >= date(?)
          AND date(il.received_confirmed_at) <= date(?)
      )
      GROUP BY admin_user_id
    `,
    )
    .all(fromRaw, toRaw, fromRaw, toRaw);

  const hoursRows = db
    .prepare(
      `
      SELECT admin_user_id, COALESCE(SUM(hours), 0) AS hours_logged
      FROM job_time_logs
      WHERE date(worked_at) >= date(?)
        AND date(worked_at) <= date(?)
      GROUP BY admin_user_id
    `,
    )
    .all(fromRaw, toRaw);
  const idleByUserReason = db
    .prepare(
      `
      SELECT admin_user_id, reason, COALESCE(SUM(hours), 0) AS h
      FROM mechanic_idle_time_logs
      WHERE reason IN ('waiting_spares', 'no_work', 'annual_leave', 'sick_leave', 'compassionate_leave')
        AND date(worked_at) >= date(?)
        AND date(worked_at) <= date(?)
      GROUP BY admin_user_id, reason
    `,
    )
    .all(fromRaw, toRaw);

  const idleMap = new Map();
  for (const row of idleByUserReason) {
    const uid = Number(row.admin_user_id);
    if (!idleMap.has(uid)) idleMap.set(uid, {
      waiting_spares: 0,
      no_work: 0,
      annual_leave: 0,
      sick_leave: 0,
      compassionate_leave: 0,
    });
    const bucket = idleMap.get(uid);
    const hrs = Number(row.h) || 0;
    if (row.reason === 'waiting_spares') bucket.waiting_spares = hrs;
    if (row.reason === 'no_work') bucket.no_work = hrs;
    if (row.reason === 'annual_leave') bucket.annual_leave = hrs;
    if (row.reason === 'sick_leave') bucket.sick_leave = hrs;
    if (row.reason === 'compassionate_leave') bucket.compassionate_leave = hrs;
  }

  const partsMap = new Map(partsRows.map((r) => [Number(r.admin_user_id), r]));
  const hoursMap = new Map(hoursRows.map((r) => [Number(r.admin_user_id), r]));
  const hoursWorkedMap = hoursWorkedByAdminInRange(fromRaw, toRaw);
  const errorRows = db
    .prepare(`
      SELECT admin_user_id,
        SUM(CASE WHEN severity = 'minor' THEN 1 ELSE 0 END) AS minor,
        SUM(CASE WHEN severity = 'major' THEN 1 ELSE 0 END) AS major
      FROM team_member_errors
      WHERE date(occurred_on) >= date(?) AND date(occurred_on) <= date(?)
      GROUP BY admin_user_id
    `)
    .all(fromRaw, toRaw);
  const errorsMap = new Map(errorRows.map((r) => [Number(r.admin_user_id), r]));
  const positivesCount = (uid) =>
    (Number(
      db
        .prepare(
          'SELECT COUNT(*) AS n FROM team_member_positives WHERE admin_user_id = ? AND date(occurred_on) >= date(?) AND date(occurred_on) <= date(?)',
        )
        .get(uid, fromRaw, toRaw)?.n,
    ) || 0) +
    (Number(
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM jobs j WHERE j.customer_rating >= 4 AND j.customer_rated_at IS NOT NULL
             AND date(j.customer_rated_at) >= date(?) AND date(j.customer_rated_at) <= date(?)
             AND (EXISTS (SELECT 1 FROM job_mechanics jm WHERE jm.job_id = j.id AND jm.admin_user_id = ?)
               OR EXISTS (SELECT 1 FROM job_time_logs tl WHERE tl.job_id = j.id AND tl.admin_user_id = ?))`,
        )
        .get(fromRaw, toRaw, uid, uid)?.n,
    ) || 0) +
    (Number(
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM job_tip_allocations a JOIN job_tips t ON t.id = a.tip_id
           WHERE a.admin_user_id = ? AND t.status = 'confirmed' AND date(t.reviewed_at) >= date(?) AND date(t.reviewed_at) <= date(?)`,
        )
        .get(uid, fromRaw, toRaw)?.n,
    ) || 0);
  const tipsMap = new Map(
    db
      .prepare(
        `SELECT a.admin_user_id, SUM(a.amount) AS total FROM job_tip_allocations a JOIN job_tips t ON t.id = a.tip_id
         WHERE t.status = 'confirmed' AND date(t.reviewed_at) >= date(?) AND date(t.reviewed_at) <= date(?)
         GROUP BY a.admin_user_id`,
      )
      .all(fromRaw, toRaw)
      .map((r) => [Number(r.admin_user_id), Number(r.total) || 0]),
  );

  const members = users.map((u) => {
    const id = Number(u.id);
    const p = partsMap.get(id);
    const h = hoursMap.get(id);
    const idle = idleMap.get(id) || {
      waiting_spares: 0,
      no_work: 0,
      annual_leave: 0,
      sick_leave: 0,
      compassionate_leave: 0,
    };
    const wWait = Number(idle.waiting_spares) || 0;
    const wNo = Number(idle.no_work) || 0;
    const lAnnual = Number(idle.annual_leave) || 0;
    const lSick = Number(idle.sick_leave) || 0;
    const lCompassionate = Number(idle.compassionate_leave) || 0;
    const qty = Number(p?.parts_quantity || 0);
    const val = Number(p?.parts_value || 0);
    return {
      id,
      username: u.username,
      display_name: u.display_name,
      active: Number(u.active) === 1,
      is_mechanic: Number(u.is_mechanic) === 1,
      parts_quantity_total: Math.round((qty + Number.EPSILON) * 1000) / 1000,
      parts_value_total: Math.round(val + Number.EPSILON),
      hours_worked: Number(hoursWorkedMap.get(id) || 0),
      hours_logged: Math.round((Number(h?.hours_logged || 0) + Number.EPSILON) * 100) / 100,
      wasted_hours_waiting_spares: Math.round((wWait + Number.EPSILON) * 100) / 100,
      wasted_hours_no_work: Math.round((wNo + Number.EPSILON) * 100) / 100,
      wasted_hours_total: Math.round((wWait + wNo + Number.EPSILON) * 100) / 100,
      absent_hours_annual_leave: Math.round((lAnnual + Number.EPSILON) * 100) / 100,
      absent_hours_sick_leave: Math.round((lSick + Number.EPSILON) * 100) / 100,
      absent_hours_compassionate_leave: Math.round((lCompassionate + Number.EPSILON) * 100) / 100,
      absent_hours_total: Math.round((lAnnual + lSick + lCompassionate + Number.EPSILON) * 100) / 100,
      errors_minor: Number(errorsMap.get(id)?.minor || 0),
      errors_major: Number(errorsMap.get(id)?.major || 0),
      tips_total: Math.round(tipsMap.get(id) || 0),
      positives_count: positivesCount(id),
    };
  });

  members.sort((a, b) => b.parts_quantity_total - a.parts_quantity_total || a.display_name.localeCompare(b.display_name));

  res.json({
    from: fromRaw,
    to: toRaw,
    include_inactive: includeInactive,
    members,
  });
});

adminRouter.get('/team-stats/:adminUserId/parts', requireAdminPermission('can_view_statistics_reports'), (req, res) => {
  const adminUserId = Number(req.params.adminUserId);
  const fromRaw = String(req.query.from || '').trim();
  const toRaw = String(req.query.to || '').trim();
  if (!Number.isFinite(adminUserId) || adminUserId <= 0) return res.status(400).json({ error: 'Invalid admin user id' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromRaw) || !/^\d{4}-\d{2}-\d{2}$/.test(toRaw)) {
    return res.status(400).json({ error: 'from and to are required as YYYY-MM-DD' });
  }
  if (fromRaw > toRaw) return res.status(400).json({ error: 'from must be on or before to' });

  const member = db
    .prepare('SELECT id, username, display_name, active, is_mechanic FROM admin_users WHERE id = ?')
    .get(adminUserId);
  if (!member) return res.status(404).json({ error: 'Team member not found' });

  const rows = db
    .prepare(
      `
      SELECT *
      FROM (
        SELECT
          'lpo' AS doc_type,
          l.ref AS doc_ref,
          i.id AS invoice_id,
          i.invoice_number,
          j.id AS job_id,
          j.job_number,
          v.registration AS vehicle_registration,
          ll.id AS line_id,
          ll.description AS line_description,
          ll.quantity,
          ii.unit_price AS sale_unit_price,
          ll.received_confirmed_at,
          COALESCE(ll.assigned_admin_user_id, ll.received_confirmed_by_admin_user_id) AS attributed_admin_user_id
        FROM lpo_lines ll
        JOIN lpos l ON l.id = ll.lpo_id
        JOIN invoices i ON i.id = l.invoice_id
        LEFT JOIN jobs j ON j.id = i.job_id
        LEFT JOIN vehicles v ON v.id = i.vehicle_id
        JOIN invoice_items ii ON ii.id = ll.invoice_item_id AND COALESCE(ii.type, 'part') != 'labour'
        WHERE ll.received_confirmed = 1
          AND COALESCE(ll.assigned_admin_user_id, ll.received_confirmed_by_admin_user_id) = ?
          AND ll.received_confirmed_at IS NOT NULL
          AND date(ll.received_confirmed_at) >= date(?)
          AND date(ll.received_confirmed_at) <= date(?)

        UNION ALL

        SELECT
          'ipr' AS doc_type,
          ip.ref AS doc_ref,
          i.id AS invoice_id,
          i.invoice_number,
          j.id AS job_id,
          j.job_number,
          v.registration AS vehicle_registration,
          il.id AS line_id,
          il.description AS line_description,
          il.quantity,
          ii.unit_price AS sale_unit_price,
          il.received_confirmed_at,
          COALESCE(il.assigned_admin_user_id, il.received_confirmed_by_admin_user_id) AS attributed_admin_user_id
        FROM ipr_lines il
        JOIN iprs ip ON ip.id = il.ipr_id
        JOIN invoices i ON i.id = ip.invoice_id
        LEFT JOIN jobs j ON j.id = i.job_id
        LEFT JOIN vehicles v ON v.id = i.vehicle_id
        JOIN invoice_items ii ON ii.id = il.invoice_item_id AND COALESCE(ii.type, 'part') != 'labour'
        WHERE il.received_confirmed = 1
          AND COALESCE(il.assigned_admin_user_id, il.received_confirmed_by_admin_user_id) = ?
          AND il.received_confirmed_at IS NOT NULL
          AND date(il.received_confirmed_at) >= date(?)
          AND date(il.received_confirmed_at) <= date(?)
      )
      ORDER BY received_confirmed_at DESC, doc_ref DESC, line_id DESC
    `,
    )
    .all(adminUserId, fromRaw, toRaw, adminUserId, fromRaw, toRaw)
    .map((r) => ({
      ...r,
      sale_line_value: Math.round((Number(r.quantity || 0) * Number(r.sale_unit_price || 0)) + Number.EPSILON),
    }));

  res.json({ from: fromRaw, to: toRaw, member, rows });
});

adminRouter.get('/team-stats/:adminUserId/hours', requireAdminPermission('can_view_statistics_reports'), (req, res) => {
  const adminUserId = Number(req.params.adminUserId);
  const fromRaw = String(req.query.from || '').trim();
  const toRaw = String(req.query.to || '').trim();
  if (!Number.isFinite(adminUserId) || adminUserId <= 0) return res.status(400).json({ error: 'Invalid admin user id' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromRaw) || !/^\d{4}-\d{2}-\d{2}$/.test(toRaw)) {
    return res.status(400).json({ error: 'from and to are required as YYYY-MM-DD' });
  }
  if (fromRaw > toRaw) return res.status(400).json({ error: 'from must be on or before to' });

  const member = db
    .prepare('SELECT id, username, display_name, active, is_mechanic FROM admin_users WHERE id = ?')
    .get(adminUserId);
  if (!member) return res.status(404).json({ error: 'Team member not found' });

  const jobRows = db
    .prepare(
      `
      SELECT
        tl.id,
        'job' AS entry_type,
        NULL AS idle_reason,
        tl.job_id,
        j.job_number,
        v.registration AS vehicle_registration,
        v.make AS vehicle_make,
        v.model AS vehicle_model,
        tl.hours,
        tl.notes,
        tl.worked_at
      FROM job_time_logs tl
      LEFT JOIN jobs j ON j.id = tl.job_id
      LEFT JOIN vehicles v ON v.id = j.vehicle_id
      WHERE tl.admin_user_id = ?
        AND date(tl.worked_at) >= date(?)
        AND date(tl.worked_at) <= date(?)
      ORDER BY tl.worked_at DESC, tl.id DESC
    `,
    )
    .all(adminUserId, fromRaw, toRaw);
  const idleRows = db
    .prepare(
      `
      SELECT
        il.id,
        'idle' AS entry_type,
        il.reason AS idle_reason,
        NULL AS job_id,
        NULL AS job_number,
        NULL AS vehicle_registration,
        NULL AS vehicle_make,
        NULL AS vehicle_model,
        il.hours,
        il.notes,
        il.worked_at
      FROM mechanic_idle_time_logs il
      WHERE il.admin_user_id = ?
        AND date(il.worked_at) >= date(?)
        AND date(il.worked_at) <= date(?)
      ORDER BY il.worked_at DESC, il.id DESC
    `,
    )
    .all(adminUserId, fromRaw, toRaw);
  const rows = [...jobRows, ...idleRows].sort((a, b) => {
    const aw = String(a.worked_at || '');
    const bw = String(b.worked_at || '');
    if (bw !== aw) return bw.localeCompare(aw);
    return Number(b.id || 0) - Number(a.id || 0);
  });

  res.json({ from: fromRaw, to: toRaw, member, rows });
});

