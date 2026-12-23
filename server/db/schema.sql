-- Workshop Management - Chequered Flag
-- Schema inspired by MechanicDesk-style workflow

-- Customers
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  company_name TEXT,
  registration_number TEXT,
  email TEXT,
  phone TEXT,
  address TEXT,
  notes TEXT,
  portal_token TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Vehicles (optional primary owner – job bill-to is separate)
CREATE TABLE IF NOT EXISTS vehicles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  registration TEXT,
  make TEXT,
  model TEXT,
  year INTEGER,
  vin TEXT,
  odometer INTEGER,
  notes TEXT,
  next_service_km INTEGER,
  next_service_date TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Job types (templates for common jobs e.g. logbook service)
CREATE TABLE IF NOT EXISTS job_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT,
  default_labour_hours REAL DEFAULT 0,
  default_labour_rate REAL DEFAULT 0,
  checklist_json TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Admin users (internal team) and permissions
CREATE TABLE IF NOT EXISTS admin_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  -- Workshop mechanic: Time logs, Assigned parts, and active Jobs (test drives); all other permissions forced off.
  is_mechanic INTEGER NOT NULL DEFAULT 0,
  is_askari INTEGER NOT NULL DEFAULT 0,
  -- ZKTeco device User ID / PIN (e.g. 1001) mapped to this team member
  biometric_pin TEXT,

  -- Action permissions (initial set)
  can_create_lpos INTEGER NOT NULL DEFAULT 0,
  can_create_iprs INTEGER NOT NULL DEFAULT 0,
  can_finalize_lpos INTEGER NOT NULL DEFAULT 0,
  can_finalize_iprs INTEGER NOT NULL DEFAULT 0,
  can_approve_lpo_ipr INTEGER NOT NULL DEFAULT 0,
  can_assign_lpo_ipr_receivers INTEGER NOT NULL DEFAULT 0,
  can_record_invoice_payments INTEGER NOT NULL DEFAULT 0,
  can_record_supplier_payments INTEGER NOT NULL DEFAULT 0,

  -- Management / view permissions
  can_manage_team_members INTEGER NOT NULL DEFAULT 0,
  can_view_statistics_reports INTEGER NOT NULL DEFAULT 1,
  can_view_lpo_ipr INTEGER NOT NULL DEFAULT 1,
  can_view_stores INTEGER NOT NULL DEFAULT 1,
  can_log_test_drives INTEGER NOT NULL DEFAULT 1,
  can_reopen_completed_jobs INTEGER NOT NULL DEFAULT 0,

  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Admin sessions (token-based)
CREATE TABLE IF NOT EXISTS admin_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_user_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  created_at TEXT DEFAULT (datetime('now')),
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions(admin_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_biometric_pin ON admin_users(biometric_pin) WHERE biometric_pin IS NOT NULL AND biometric_pin != '';

-- Biometric clock-in/out events from ZKTeco devices
CREATE TABLE IF NOT EXISTS attendance_events (
  id TEXT PRIMARY KEY,
  admin_user_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL, -- clock_in, clock_out
  occurred_at TEXT NOT NULL,
  device_id TEXT,
  source_event_id TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_attendance_admin ON attendance_events(admin_user_id);
CREATE INDEX IF NOT EXISTS idx_attendance_occurred ON attendance_events(occurred_at DESC);

-- Workshop-wide settings (key/value)
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_real REAL,
  updated_at TEXT DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO app_settings (key, value_real) VALUES ('average_labour_cost_per_hour', 0);

-- Suppliers (before stock_items for FK)
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  address TEXT,
  pin TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Stock / Inventory
CREATE TABLE IF NOT EXISTS stock_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT,
  name TEXT NOT NULL,
  description TEXT,
  quantity REAL DEFAULT 0,
  unit TEXT DEFAULT 'each',
  reorder_level REAL DEFAULT 0,
  cost_price REAL DEFAULT 0,
  sell_price REAL DEFAULT 0,
  supplier_id INTEGER REFERENCES suppliers(id),
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Jobs (vehicle = which car; customer_id = bill-to / who we invoice)
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_number TEXT UNIQUE,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  job_type_id INTEGER REFERENCES job_types(id),
  status TEXT DEFAULT 'in_progress', -- in_progress, vehicle_released, completed, cancelled
  description TEXT,
  notes TEXT,
  order_number TEXT,
  odometer_in INTEGER,
  odometer_out INTEGER,
  fuel_in TEXT,
  fuel_out TEXT,
  valuables_in_vehicle TEXT,
  vehicle_tested_at TEXT,
  vehicle_tested_by TEXT,
  due_date TEXT,
  completed_at TEXT,
  vehicle_released_at TEXT,
  customer_rating INTEGER,
  customer_feedback TEXT,
  customer_rated_at TEXT,
  labour_hours_frozen REAL,
  labour_rate_frozen REAL,
  labour_cost_frozen REAL,
  quote_prepared_at TEXT,
  is_repeat_job INTEGER NOT NULL DEFAULT 0,
  related_job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  repeat_reason TEXT, -- workmanship | faulty_part | misdiagnosis | not_our_fault | other
  repeat_reason_notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Tasks for a job (e.g. "Check shock absorbers", "Respray the car")
CREATE TABLE IF NOT EXISTS job_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  sort_order INTEGER DEFAULT 0,
  completed INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS job_test_drives (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  admin_user_id INTEGER REFERENCES admin_users(id),
  odometer INTEGER NOT NULL,
  fuel TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Team member time entries against jobs
CREATE TABLE IF NOT EXISTS job_time_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  admin_user_id INTEGER NOT NULL REFERENCES admin_users(id),
  hours REAL NOT NULL,
  notes TEXT,
  worked_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_job_time_logs_job ON job_time_logs(job_id);

-- Photos / documents attached to a job (files live on disk next to the database)
CREATE TABLE IF NOT EXISTS job_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER,
  note TEXT,
  uploaded_by_admin_user_id INTEGER REFERENCES admin_users(id),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_job_attachments_job ON job_attachments(job_id);

-- Outside / external mechanics who worked on a job (name only; they have no login)
CREATE TABLE IF NOT EXISTS job_external_mechanics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  added_by_admin_user_id INTEGER REFERENCES admin_users(id),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_job_external_mechanics_job ON job_external_mechanics(job_id);

-- Mechanics a supervisor has assigned to a job (they can only log hours on these while in progress)
CREATE TABLE IF NOT EXISTS job_mechanics (
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  admin_user_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  assigned_by_admin_user_id INTEGER REFERENCES admin_users(id),
  assigned_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (job_id, admin_user_id)
);
CREATE INDEX IF NOT EXISTS idx_job_mechanics_user ON job_mechanics(admin_user_id);

-- Employees responsible for a repeat job (cost splits equally among them once the job is closed)
CREATE TABLE IF NOT EXISTS repeat_job_responsibles (
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  admin_user_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  assigned_by_admin_user_id INTEGER REFERENCES admin_users(id),
  assigned_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (job_id, admin_user_id)
);
CREATE INDEX IF NOT EXISTS idx_repeat_job_responsibles_user ON repeat_job_responsibles(admin_user_id);

-- Customer portal: M-Pesa confirmation codes customers submit; staff confirm them into real payments
CREATE TABLE IF NOT EXISTS portal_payment_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  customer_id INTEGER REFERENCES customers(id),
  amount REAL NOT NULL,
  mpesa_code TEXT NOT NULL,
  payer_phone TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
  reject_reason TEXT,
  payment_id INTEGER REFERENCES invoice_payments(id) ON DELETE SET NULL,
  reviewed_by_admin_user_id INTEGER REFERENCES admin_users(id),
  reviewed_at TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_portal_payment_claims_invoice ON portal_payment_claims(invoice_id, status);

-- Team Stats: minor / major errors made by team members
CREATE TABLE IF NOT EXISTS team_member_errors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_user_id INTEGER NOT NULL REFERENCES admin_users(id),
  severity TEXT NOT NULL CHECK (severity IN ('minor', 'major')),
  description TEXT NOT NULL,
  job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  occurred_on TEXT NOT NULL,
  logged_by_admin_user_id INTEGER REFERENCES admin_users(id),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_team_member_errors_user ON team_member_errors(admin_user_id, occurred_on);

-- Bookings (diary)
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  job_id INTEGER REFERENCES jobs(id),
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  status TEXT DEFAULT 'scheduled', -- scheduled, confirmed, arrived, completed, no_show, cancelled
  notes TEXT,
  reminder_sent INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Invoices / Quotes
CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_number TEXT UNIQUE,
  job_id INTEGER REFERENCES jobs(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  vehicle_id INTEGER REFERENCES vehicles(id),
  type TEXT NOT NULL, -- quote, invoice
  status TEXT DEFAULT 'draft', -- draft, sent, paid, overdue, cancelled
  subtotal REAL DEFAULT 0,
  tax_rate REAL DEFAULT 0,
  tax_amount REAL DEFAULT 0,
  total REAL DEFAULT 0,
  discount_percent REAL DEFAULT 0,
  discount_amount REAL DEFAULT 0,
  due_date TEXT,
  paid_at TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Invoice line items (unit_price = sale price to customer; purchase_price = cost from supplier)
CREATE TABLE IF NOT EXISTS invoice_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  quantity REAL DEFAULT 1,
  unit_price REAL NOT NULL,
  purchase_price REAL DEFAULT 0,
  type TEXT DEFAULT 'labour', -- labour, part, other
  stock_item_id INTEGER REFERENCES stock_items(id),
  stock_deducted_qty REAL DEFAULT 0,
  approved INTEGER DEFAULT 0,
  lpo_ref TEXT,
  ipr_ref TEXT,
  supplier_id INTEGER REFERENCES suppliers(id),
  vat_rate REAL DEFAULT 16,
  vat_exempt INTEGER DEFAULT 0,
  sort_order INTEGER DEFAULT 0,
  subtext TEXT,
  discount_percent REAL DEFAULT 0,
  approved_at TEXT,
  lpo_issued_at TEXT,
  lpo_issued_by TEXT,
  received_at TEXT,
  received_by TEXT,
  fitted_at TEXT,
  fitted_by TEXT,
  tested_at TEXT,
  tested_by TEXT,
  moved_to_invoice_at TEXT,
  declined_at TEXT,
  quote_item_id INTEGER,
  price_estimated INTEGER NOT NULL DEFAULT 0,
  price_estimate_note TEXT,
  used_price REAL,
  new_price REAL,
  part_condition TEXT NOT NULL DEFAULT 'new',
  used_requested_at TEXT,
  used_unavailable_at TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Payments to suppliers (reduces amount owed for LPO / purchase costs)
CREATE TABLE IF NOT EXISTS supplier_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  amount REAL NOT NULL,
  paid_at TEXT NOT NULL DEFAULT (datetime('now')),
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_supplier_payments_supplier ON supplier_payments(supplier_id);

-- LPO documents: one supplier per LPO; lines allocate supplier costs to invoice line items
CREATE TABLE IF NOT EXISTS lpos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER REFERENCES invoices(id) ON DELETE CASCADE,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  ref TEXT NOT NULL,
  notes TEXT,
  approved INTEGER NOT NULL DEFAULT 0,
  approved_at TEXT,
  approved_by_admin_user_id INTEGER REFERENCES admin_users(id),
  finalized INTEGER NOT NULL DEFAULT 0,
  public_verify_token TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_lpos_invoice ON lpos(invoice_id);
CREATE INDEX IF NOT EXISTS idx_lpos_supplier ON lpos(supplier_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lpos_public_verify_token ON lpos(public_verify_token);

CREATE TABLE IF NOT EXISTS lpo_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lpo_id INTEGER NOT NULL REFERENCES lpos(id) ON DELETE CASCADE,
  invoice_item_id INTEGER REFERENCES invoice_items(id) ON DELETE CASCADE,
  stock_item_id INTEGER REFERENCES stock_items(id),
  description TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 1,
  unit_cost REAL NOT NULL DEFAULT 0,
  vat_rate REAL NOT NULL DEFAULT 0,
  vat_exempt INTEGER NOT NULL DEFAULT 0,
  assigned_admin_user_id INTEGER REFERENCES admin_users(id),
  received_confirmed INTEGER NOT NULL DEFAULT 0,
  received_confirmed_at TEXT,
  received_confirmed_by_admin_user_id INTEGER REFERENCES admin_users(id),
  fitted_confirmed INTEGER NOT NULL DEFAULT 0,
  fitted_confirmed_at TEXT,
  fitted_confirmed_by_admin_user_id INTEGER REFERENCES admin_users(id),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_lpo_lines_lpo ON lpo_lines(lpo_id);
CREATE INDEX IF NOT EXISTS idx_lpo_lines_invoice_item ON lpo_lines(invoice_item_id);

-- Internal requisitions (stock issued to invoice lines); draft until finalised
CREATE TABLE IF NOT EXISTS iprs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  ref TEXT NOT NULL,
  notes TEXT,
  approved INTEGER NOT NULL DEFAULT 0,
  approved_at TEXT,
  approved_by_admin_user_id INTEGER REFERENCES admin_users(id),
  finalized INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_iprs_invoice ON iprs(invoice_id);

CREATE TABLE IF NOT EXISTS ipr_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ipr_id INTEGER NOT NULL REFERENCES iprs(id) ON DELETE CASCADE,
  invoice_item_id INTEGER NOT NULL REFERENCES invoice_items(id) ON DELETE CASCADE,
  stock_item_id INTEGER NOT NULL REFERENCES stock_items(id),
  description TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 1,
  unit_cost REAL NOT NULL DEFAULT 0,
  vat_rate REAL NOT NULL DEFAULT 0,
  vat_exempt INTEGER NOT NULL DEFAULT 0,
  assigned_admin_user_id INTEGER REFERENCES admin_users(id),
  received_confirmed INTEGER NOT NULL DEFAULT 0,
  received_confirmed_at TEXT,
  received_confirmed_by_admin_user_id INTEGER REFERENCES admin_users(id),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ipr_lines_ipr ON ipr_lines(ipr_id);
CREATE INDEX IF NOT EXISTS idx_ipr_lines_invoice_item ON ipr_lines(invoice_item_id);

-- Payments against invoices (deposits and instalments); not used for quotes
CREATE TABLE IF NOT EXISTS invoice_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  amount REAL NOT NULL,
  paid_at TEXT NOT NULL DEFAULT (datetime('now')),
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_invoice_payments_invoice ON invoice_payments(invoice_id);

-- Job parts (parts used on a job - links job to stock)
CREATE TABLE IF NOT EXISTS job_parts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  stock_item_id INTEGER NOT NULL REFERENCES stock_items(id),
  quantity REAL NOT NULL DEFAULT 1,
  unit_price REAL,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Indexes for search and joins
CREATE INDEX IF NOT EXISTS idx_vehicles_customer ON vehicles(customer_id);
CREATE INDEX IF NOT EXISTS idx_vehicles_registration ON vehicles(registration);
CREATE INDEX IF NOT EXISTS idx_jobs_vehicle ON jobs(vehicle_id);
CREATE INDEX IF NOT EXISTS idx_jobs_customer ON jobs(customer_id);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_related ON jobs(related_job_id);
CREATE INDEX IF NOT EXISTS idx_job_tasks_job ON job_tasks(job_id);
CREATE INDEX IF NOT EXISTS idx_job_test_drives_job ON job_test_drives(job_id);
CREATE INDEX IF NOT EXISTS idx_bookings_start ON bookings(start_at);
CREATE INDEX IF NOT EXISTS idx_invoices_job ON invoices(job_id);
CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id);
CREATE INDEX IF NOT EXISTS idx_invoices_type_created ON invoices(type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
CREATE INDEX IF NOT EXISTS idx_invoices_created ON invoices(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items(invoice_id);
CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name);
CREATE INDEX IF NOT EXISTS idx_job_parts_job ON job_parts(job_id);

-- Team Stats: positives (praise / good work) logged for a team member, shown in the weekly report
CREATE TABLE IF NOT EXISTS team_member_positives (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_user_id INTEGER NOT NULL REFERENCES admin_users(id),
  description TEXT NOT NULL,
  job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  occurred_on TEXT NOT NULL,
  logged_by_admin_user_id INTEGER REFERENCES admin_users(id),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_team_member_positives_user ON team_member_positives(admin_user_id, occurred_on);

-- Customer portal: tips for the mechanics on a job (M-Pesa code confirmed by the office, split between them)
CREATE TABLE IF NOT EXISTS job_tips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  customer_id INTEGER REFERENCES customers(id),
  amount REAL NOT NULL,
  mpesa_code TEXT NOT NULL,
  message TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
  reject_reason TEXT,
  reviewed_by_admin_user_id INTEGER REFERENCES admin_users(id),
  reviewed_at TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_job_tips_job ON job_tips(job_id, status);
CREATE TABLE IF NOT EXISTS job_tip_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tip_id INTEGER NOT NULL REFERENCES job_tips(id) ON DELETE CASCADE,
  admin_user_id INTEGER NOT NULL REFERENCES admin_users(id),
  amount REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_tip_allocations_user ON job_tip_allocations(admin_user_id);
