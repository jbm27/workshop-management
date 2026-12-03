import { Router } from 'express';
import { db } from '../db.js';

export const customersRouter = Router();

/** Never send the portal PIN hash to the browser; send whether one is set instead. */
function hidePortalPin(row) {
  if (!row || typeof row !== 'object') return row;
  if (Array.isArray(row)) return row.map(hidePortalPin);
  if (!('portal_pin_hash' in row)) return row;
  const { portal_pin_hash, portal_pin_salt, ...rest } = row;
  return { ...rest, portal_pin_set: !!portal_pin_hash };
}
customersRouter.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => json(hidePortalPin(body));
  next();
});

customersRouter.get('/', (req, res) => {
  const q = (req.query.q || '').trim();
  let stmt;
  if (q) {
    stmt = db.prepare(`
      SELECT * FROM customers
      WHERE name LIKE ? OR email LIKE ? OR phone LIKE ? OR IFNULL(company_name, '') LIKE ? OR IFNULL(registration_number, '') LIKE ?
      ORDER BY name
    `);
    const like = `%${q}%`;
    res.json(stmt.all(like, like, like, like, like));
  } else {
    stmt = db.prepare('SELECT * FROM customers ORDER BY name');
    res.json(stmt.all());
  }
});

customersRouter.get('/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Customer not found' });
  res.json(row);
});

customersRouter.get('/:id/vehicles', (req, res) => {
  res.json(db.prepare('SELECT * FROM vehicles WHERE customer_id = ? ORDER BY created_at DESC').all(req.params.id));
});

customersRouter.post('/', (req, res) => {
  const { name, company_name, registration_number, email, phone, address, notes } = req.body;
  if (!name) return res.status(400).json({ error: 'Name is required' });
  const result = db.prepare(`
    INSERT INTO customers (name, company_name, registration_number, email, phone, address, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    name,
    company_name?.trim() || null,
    registration_number?.trim() || null,
    email || null,
    phone || null,
    address || null,
    notes || null,
  );
  const row = db.prepare('SELECT * FROM customers WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json(row);
});

customersRouter.patch('/:id', (req, res) => {
  const { name, company_name, registration_number, email, phone, address, notes } = req.body;
  const row = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Customer not found' });
  db.prepare(`
    UPDATE customers SET name = ?, company_name = ?, registration_number = ?, email = ?, phone = ?, address = ?, notes = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(
    name ?? row.name,
    company_name !== undefined ? (company_name?.trim() || null) : row.company_name,
    registration_number !== undefined ? (registration_number?.trim() || null) : row.registration_number,
    email ?? row.email,
    phone ?? row.phone,
    address ?? row.address,
    notes ?? row.notes,
    req.params.id,
  );
  res.json(db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id));
});

customersRouter.delete('/:id', (req, res) => {
  const result = db.prepare('DELETE FROM customers WHERE id = ?').run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Customer not found' });
  res.status(204).send();
});

customersRouter.post('/:id/portal-link', (req, res) => {
  const row = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Customer not found' });
  let token = row.portal_token;
  if (!token) {
    token = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    db.prepare('UPDATE customers SET portal_token = ?, updated_at = datetime("now") WHERE id = ?').run(token, req.params.id);
  }
  const baseUrl = (process.env.PORTAL_BASE_URL || 'http://localhost:5173').trim().replace(/\/+$/, '');
  const portalUrl = `${baseUrl}/portal/${token}`;
  console.log(`Portal link for customer ${row.name}: ${portalUrl}`);
  res.json({
    portal_url: portalUrl,
    token,
    pin_set: !!row.portal_pin_hash,
    pin_set_at: row.portal_pin_set_at || null,
    last_login_at: row.portal_last_login_at || null,
    signup_name: row.portal_signup_name || null,
    signup_phone: row.portal_signup_phone || null,
    signup_email: row.portal_signup_email || null,
  });
});

/** Customer forgot their PIN: clear it and log them out everywhere. Next visit they choose a new one. */
customersRouter.post('/:id/portal-pin-reset', (req, res) => {
  const row = db.prepare('SELECT id FROM customers WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Customer not found' });
  db.prepare(
    'UPDATE customers SET portal_pin_hash = NULL, portal_pin_salt = NULL, portal_pin_length = NULL, portal_pin_set_at = NULL WHERE id = ?',
  ).run(row.id);
  db.prepare('DELETE FROM portal_sessions WHERE customer_id = ?').run(row.id);
  res.json({ ok: true });
});
