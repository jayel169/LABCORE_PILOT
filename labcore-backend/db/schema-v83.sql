-- LabCore v8.3 schema additions: email notifications.
-- SQLite + PostgreSQL compatible (applied through postgresSchema() on
-- PostgreSQL, which only rewrites PRAGMA/AUTOINCREMENT/REAL/COLLATE —
-- none of which appear here). CREATE TABLE IF NOT EXISTS so existing
-- databases gain these tables in place on startup.
--
-- Privacy: email_outbox stores the rendered subject/body exactly as
-- (would be) sent. Templates are whitelisted in utils/email.js so a
-- results_ready body can only ever contain the secure link + PIN
-- instructions — never result values and never the PIN itself.
-- Provider secrets are environment-only and never stored here.

CREATE TABLE IF NOT EXISTS email_optins (
  patient_id TEXT PRIMARY KEY,
  email TEXT,
  opted_in INTEGER NOT NULL DEFAULT 0,
  source TEXT,
  updated_by TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS email_outbox (
  id TEXT PRIMARY KEY,
  patient_id TEXT,
  visit_id TEXT,
  template TEXT NOT NULL,
  email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', -- queued|sending|sent|delivered|failed|cancelled|simulated
  provider TEXT NOT NULL DEFAULT 'simulated', -- simulated|smtp|api
  provider_message_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  dedupe_key TEXT UNIQUE,
  attachment_name TEXT,
  attachment_status TEXT NOT NULL DEFAULT 'none', -- none|attached|not_available
  data_json TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_email_outbox_status ON email_outbox(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_email_outbox_patient ON email_outbox(patient_id, created_at);
CREATE INDEX IF NOT EXISTS idx_email_outbox_template ON email_outbox(template, created_at);
