-- LabCore v7 schema additions (SQLite + PostgreSQL via postgresSchema()).
-- All tables CREATE IF NOT EXISTS so existing databases gain them in place.

CREATE TABLE IF NOT EXISTS refund_requests (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  payment_id TEXT,
  kind TEXT NOT NULL DEFAULT 'refund', -- refund | void
  amount REAL NOT NULL DEFAULT 0,
  method TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending|approved|rejected|completed
  requested_by_id TEXT, requested_by_name TEXT, requested_by_role TEXT,
  reviewed_by_id TEXT, reviewed_by_name TEXT, review_note TEXT,
  credit_note_number TEXT,
  data_json TEXT,
  created_at TEXT NOT NULL, reviewed_at TEXT, completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_refunds_visit ON refund_requests(visit_id, created_at);
CREATE INDEX IF NOT EXISTS idx_refunds_status ON refund_requests(status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_refunds_credit_note ON refund_requests(credit_note_number) WHERE credit_note_number IS NOT NULL;

CREATE TABLE IF NOT EXISTS day_closes (
  id TEXT PRIMARY KEY,
  close_date TEXT NOT NULL,
  period_start TEXT, period_end TEXT, timezone TEXT,
  status TEXT NOT NULL DEFAULT 'closed', -- closed|reopened
  totals_json TEXT, counted_json TEXT, discrepancies_json TEXT,
  commission_liability REAL DEFAULT 0,
  signed_by_id TEXT, signed_by_name TEXT, signed_at TEXT,
  reopened_by_id TEXT, reopened_by_name TEXT, reopen_reason TEXT, reopened_at TEXT,
  collector_id TEXT, collector_name TEXT, scope TEXT, -- v8.9.40 own-collected shift close
  data_json TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_runs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'scheduled', -- scheduled|manual|restore-test
  status TEXT NOT NULL DEFAULT 'running', -- running|success|failed
  destination TEXT, size_bytes INTEGER DEFAULT 0,
  checksum TEXT, detail TEXT,
  started_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_backup_runs_started ON backup_runs(started_at);

CREATE TABLE IF NOT EXISTS whatsapp_optins (
  patient_id TEXT PRIMARY KEY,
  phone TEXT, opted_in INTEGER NOT NULL DEFAULT 0,
  source TEXT, updated_by TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS whatsapp_outbox (
  id TEXT PRIMARY KEY,
  patient_id TEXT, visit_id TEXT,
  template TEXT NOT NULL,
  phone TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', -- queued|sending|sent|delivered|read|failed|simulated
  provider TEXT NOT NULL DEFAULT 'simulated',
  provider_message_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT, last_error TEXT,
  dedupe_key TEXT UNIQUE,
  data_json TEXT,
  created_at TEXT NOT NULL, sent_at TEXT, updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_wa_outbox_status ON whatsapp_outbox(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_wa_outbox_patient ON whatsapp_outbox(patient_id, created_at);

CREATE TABLE IF NOT EXISTS analysers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL, department TEXT DEFAULT 'Laboratory',
  protocol TEXT NOT NULL DEFAULT 'csv', -- hl7|astm|csv
  config_json TEXT, active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS analyser_mappings (
  id TEXT PRIMARY KEY,
  analyser_id TEXT NOT NULL,
  analyser_code TEXT NOT NULL,
  panel TEXT NOT NULL, analyte TEXT NOT NULL, unit TEXT,
  UNIQUE(analyser_id, analyser_code)
);

CREATE TABLE IF NOT EXISTS analyser_imports (
  id TEXT PRIMARY KEY,
  analyser_id TEXT, source TEXT, filename TEXT,
  status TEXT NOT NULL DEFAULT 'processed',
  matched INTEGER DEFAULT 0, unmatched INTEGER DEFAULT 0, duplicates INTEGER DEFAULT 0,
  detail TEXT, created_by TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS analyser_unmatched (
  id TEXT PRIMARY KEY,
  import_id TEXT, analyser_id TEXT,
  specimen_id TEXT, analyser_code TEXT, value TEXT, unit TEXT,
  raw TEXT, status TEXT NOT NULL DEFAULT 'pending', -- pending|resolved|ignored
  resolved_order_id TEXT, resolved_by TEXT, resolved_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_analyser_unmatched_status ON analyser_unmatched(status, created_at);

CREATE TABLE IF NOT EXISTS specimen_rejections (
  id TEXT PRIMARY KEY,
  specimen_id TEXT NOT NULL, patient_id TEXT, visit_id TEXT,
  reason TEXT NOT NULL, detail TEXT,
  recollection_specimen_id TEXT, recollection_order_id TEXT,
  status TEXT NOT NULL DEFAULT 'rejected', -- rejected|recollection-requested|recollected|closed
  rejected_by_id TEXT, rejected_by_name TEXT,
  notified INTEGER DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_rejections_specimen ON specimen_rejections(specimen_id);

CREATE TABLE IF NOT EXISTS dicom_instances (
  id TEXT PRIMARY KEY,
  study_id TEXT, patient_id TEXT, visit_id TEXT,
  study_uid TEXT, series_uid TEXT, sop_uid TEXT,
  modality TEXT, study_description TEXT, series_description TEXT,
  instance_number INTEGER DEFAULT 1,
  rows_count INTEGER, columns_count INTEGER,
  bits_allocated INTEGER, pixel_representation INTEGER,
  window_center REAL, window_width REAL,
  transfer_syntax TEXT, supported INTEGER DEFAULT 1,
  file_path TEXT, file_size INTEGER DEFAULT 0,
  metadata_json TEXT,
  uploaded_by TEXT, created_at TEXT NOT NULL,
  -- v8.9 imaging sync (also ALTER-added in db/index.js for old databases)
  uploaded_by_id TEXT, original_filename TEXT,
  metadata_only INTEGER DEFAULT 0, metadata_only_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_dicom_study ON dicom_instances(study_id, series_uid, instance_number);
CREATE INDEX IF NOT EXISTS idx_dicom_patient ON dicom_instances(patient_id, created_at);
