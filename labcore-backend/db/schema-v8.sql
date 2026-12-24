-- LabCore Pilot v8 security hardening schema (migration version 5).
-- New tables only here; columns on existing tables are added by the
-- engine-specific migration code in db/index.js (SQLite has no
-- ADD COLUMN IF NOT EXISTS).

-- Persistent login/PIN throttling (per account, per IP, per delivery link).
CREATE TABLE IF NOT EXISTS auth_throttle (
  throttle_key TEXT PRIMARY KEY,
  window_start TEXT NOT NULL,
  fail_count INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT NOT NULL
);

-- Security events are also written to audit_log; this table is the
-- fast-query projection for the admin security dashboard.
CREATE TABLE IF NOT EXISTS security_events (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  staff_id TEXT,
  by_name TEXT,
  ip TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_security_events_at ON security_events(at);
CREATE INDEX IF NOT EXISTS idx_security_events_kind ON security_events(kind, at);

-- staff.pin_expires_at added by migration code (column guard)
