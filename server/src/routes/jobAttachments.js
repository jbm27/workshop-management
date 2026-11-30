import { Router } from 'express';
import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { db, dbPath } from '../db.js';
import { requireAdminAuth } from '../auth.js';

/**
 * Photos and documents attached to a job (e.g. damage photos, supplier quotes, PDFs).
 * Files are saved on disk next to the database (so they live on the same volume on Railway);
 * set UPLOADS_DIR to put them somewhere else. The table only stores the details.
 */
export const jobAttachmentsRouter = Router();

const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(path.dirname(dbPath), 'uploads');
const MAX_BYTES = 15 * 1024 * 1024;

const ALLOWED = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
};

function jobDir(jobId) {
  return path.join(UPLOADS_DIR, 'jobs', String(Number(jobId)));
}

function cleanName(name) {
  const base = path.basename(String(name || 'file')).replace(/[\u0000-\u001f"\\/<>:|?*]+/g, '_').trim();
  return (base || 'file').slice(0, 150);
}

function listFor(jobId) {
  return db
    .prepare(
      `SELECT a.id, a.job_id, a.original_name, a.mime_type, a.size_bytes, a.note, a.created_at,
         a.uploaded_by_admin_user_id, COALESCE(au.display_name, au.username) AS uploaded_by
       FROM job_attachments a LEFT JOIN admin_users au ON au.id = a.uploaded_by_admin_user_id
       WHERE a.job_id = ? ORDER BY a.created_at DESC, a.id DESC`,
    )
    .all(jobId);
}

function loadJob(req, res) {
  const job = db.prepare('SELECT id, status FROM jobs WHERE id = ?').get(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Job not found' });
    return null;
  }
  return job;
}

jobAttachmentsRouter.get('/:jobId/attachments', requireAdminAuth, (req, res) => {
  if (!loadJob(req, res)) return;
  res.json(listFor(req.params.jobId));
});

/**
 * Upload one file. The request body is the file itself; the name comes in ?filename= and an
 * optional caption in ?note=. Max 15 MB. Photos, PDFs, Word/Excel, CSV and text only.
 */
jobAttachmentsRouter.post(
  '/:jobId/attachments',
  requireAdminAuth,
  express.raw({ type: () => true, limit: MAX_BYTES }),
  (req, res) => {
    const job = loadJob(req, res);
    if (!job) return;
    const original = cleanName(req.query.filename);
    const ext = path.extname(original).toLowerCase();
    const mime = ALLOWED[ext];
    if (!mime) {
      return res.status(400).json({ error: 'Only photos (JPG, PNG, WEBP, HEIC), PDF, Word, Excel, CSV or text files can be added.' });
    }
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) return res.status(400).json({ error: 'The file is empty' });
    const stored = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`;
    const dir = jobDir(job.id);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, stored), body);
    } catch (e) {
      console.error('[attachments] save failed:', e?.message || e);
      return res.status(500).json({ error: 'Could not save the file' });
    }
    const note = String(req.query.note || '').trim().slice(0, 200) || null;
    db.prepare(
      `INSERT INTO job_attachments (job_id, original_name, stored_name, mime_type, size_bytes, note, uploaded_by_admin_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(job.id, original, stored, mime, body.length, note, req.admin?.id ?? null);
    res.status(201).json(listFor(job.id));
  },
);

/** Open / download a file. ?download=1 forces a download instead of showing it in the browser. */
jobAttachmentsRouter.get('/:jobId/attachments/:attId/file', requireAdminAuth, (req, res) => {
  const a = db
    .prepare('SELECT * FROM job_attachments WHERE id = ? AND job_id = ?')
    .get(req.params.attId, req.params.jobId);
  if (!a) return res.status(404).json({ error: 'File not found' });
  const file = path.join(jobDir(a.job_id), a.stored_name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'The file is missing from storage' });
  const disposition = req.query.download ? 'attachment' : 'inline';
  res.setHeader('Content-Type', a.mime_type || 'application/octet-stream');
  res.setHeader(
    'Content-Disposition',
    `${disposition}; filename="${a.original_name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(a.original_name)}`,
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.createReadStream(file).pipe(res);
});

/** Remove a file: whoever uploaded it, or a manager (can manage team members). */
jobAttachmentsRouter.delete('/:jobId/attachments/:attId', requireAdminAuth, (req, res) => {
  const a = db
    .prepare('SELECT * FROM job_attachments WHERE id = ? AND job_id = ?')
    .get(req.params.attId, req.params.jobId);
  if (!a) return res.status(404).json({ error: 'File not found' });
  const isOwner = Number(a.uploaded_by_admin_user_id) === Number(req.admin?.id);
  if (!isOwner && !req.admin?.permissions?.can_manage_team_members) {
    return res.status(403).json({ error: 'You can only remove files you added' });
  }
  db.prepare('DELETE FROM job_attachments WHERE id = ?').run(a.id);
  try {
    fs.unlinkSync(path.join(jobDir(a.job_id), a.stored_name));
  } catch {
    /* already gone */
  }
  res.json(listFor(a.job_id));
});

// Friendly message when a file is over the size limit (instead of Express's HTML error page).
// eslint-disable-next-line no-unused-vars
jobAttachmentsRouter.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'That file is too big (15 MB max).' });
  return res.status(400).json({ error: err?.message || 'Upload failed' });
});
