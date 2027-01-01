-- v8.9.39 offline sync: server-side idempotency for queued writes.
-- A queued registration/payment/result replayed after a network drop
-- must return the original response, never write twice. Rows hold the
-- response payload, so patient-clear/factory-reset wipe this table
-- with patient data; completed rows are pruned after 7 days.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'in_progress',
  response_status INTEGER,
  response_json TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  PRIMARY KEY (user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_keys(created_at);
