-- Stock requests raised by Laboratory / Radiography / Sonography and handled by the administrator
CREATE TABLE IF NOT EXISTS stock_requests (
  id TEXT PRIMARY KEY,
  department TEXT NOT NULL,
  item_name TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 1,
  unit TEXT,
  urgency TEXT NOT NULL DEFAULT 'normal',
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_by_id TEXT,
  requested_by_name TEXT NOT NULL,
  requested_by_role TEXT,
  handled_by_name TEXT,
  handled_at TEXT,
  admin_note TEXT,
  stock_item_id TEXT,  -- v6: stock_items row this was raised from (optional)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stock_requests_status ON stock_requests(status);
CREATE INDEX IF NOT EXISTS idx_stock_requests_user ON stock_requests(requested_by_id);
