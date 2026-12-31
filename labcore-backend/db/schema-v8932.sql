-- v8.9.32 Lab Manager amendment requests.
-- Requests themselves reuse deletion_requests (request_type =
-- 'Change validated result'); this table carries the respond thread
-- between requester and Lab Manager / admin.
CREATE TABLE IF NOT EXISTS lab_amendment_responses (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  author_id TEXT,
  author_name TEXT,
  author_role TEXT,
  kind TEXT NOT NULL DEFAULT 'comment',
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_amendment_responses_request
  ON lab_amendment_responses(request_id, created_at);
