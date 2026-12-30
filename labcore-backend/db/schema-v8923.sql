-- v8.9.23 security completion: password reuse history + sensitive-action approvals.
CREATE TABLE IF NOT EXISTS password_history (
  id TEXT PRIMARY KEY,
  staff_id TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_password_history_staff ON password_history (staff_id, created_at);

CREATE TABLE IF NOT EXISTS sensitive_approvals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  requested_by TEXT NOT NULL,
  requested_by_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  approved_by TEXT,
  approved_by_name TEXT,
  approved_at TEXT,
  rejected_by_name TEXT,
  rejected_at TEXT,
  executed_at TEXT,
  payload_hash TEXT,
  sole_admin_override INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sensitive_approvals_status ON sensitive_approvals (status, created_at);
