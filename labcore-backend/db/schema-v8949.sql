-- v8.9.49: per-user notification read/dismiss state (broadcast rows are
-- shared, so clearing must never delete another user's copy) and the
-- facility specimen catalogue (sample types + containers).
CREATE TABLE IF NOT EXISTS notification_user_state (
  user_id TEXT NOT NULL,
  notification_id TEXT NOT NULL,
  read_at TEXT,
  dismissed_at TEXT,
  PRIMARY KEY (user_id, notification_id)
);
CREATE TABLE IF NOT EXISTS specimen_catalogue (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  code TEXT,
  description TEXT,
  colour TEXT,
  additive TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TEXT,
  updated_at TEXT,
  UNIQUE (kind, name_key)
);
