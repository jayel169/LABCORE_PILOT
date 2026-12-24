-- ============================================================
-- LabCore — Server-side stock (additive migration, v6)
-- Replaces the browser-localStorage stock list (labcore_stock)
-- that only existed on one computer and had no expiry date.
-- One row per (department, item, batch/lot): the same item can
-- be held in several batches with different expiry dates, and
-- fulfilment deducts FEFO (earliest expiry first).
-- CREATE TABLE IF NOT EXISTS is the migration: it applies to
-- fresh installs and existing databases on SQLite + PostgreSQL.
-- ============================================================

CREATE TABLE IF NOT EXISTS stock_items (
  id            TEXT PRIMARY KEY,
  department    TEXT NOT NULL,                 -- Laboratory | Radiography | Sonography
  name          TEXT NOT NULL,
  name_key      TEXT NOT NULL,                 -- LOWER(TRIM(name)) for matching
  batch_number  TEXT,                          -- lot/batch, NULL if not tracked
  batch_key     TEXT NOT NULL DEFAULT '',      -- LOWER(TRIM(batch_number)) or ''
  expiry_date   TEXT,                          -- ISO date YYYY-MM-DD, NULL if none
  quantity      REAL NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  unit          TEXT NOT NULL DEFAULT 'pcs',
  min_level     REAL NOT NULL DEFAULT 5 CHECK (min_level >= 0), -- low-stock threshold
  active        INTEGER NOT NULL DEFAULT 1,
  legacy_id     TEXT UNIQUE,                   -- old localStorage id, import dedupe
  created_at    TEXT NOT NULL,
  created_by    TEXT,
  updated_at    TEXT NOT NULL,
  updated_by    TEXT,
  UNIQUE (department, name_key, batch_key)
);

CREATE INDEX IF NOT EXISTS idx_stock_items_dept   ON stock_items(department, active);
CREATE INDEX IF NOT EXISTS idx_stock_items_expiry ON stock_items(expiry_date);
CREATE INDEX IF NOT EXISTS idx_stock_items_name   ON stock_items(department, name_key);

-- Append-only ledger of every stock change. Never updated, never deleted
-- (factory reset excepted). movement_type: receive | issue | adjust | expire.
-- quantity_delta is signed (in positive, out negative); quantity_after is
-- the item balance immediately after the movement.
CREATE TABLE IF NOT EXISTS stock_movements (
  id              TEXT PRIMARY KEY,
  item_id         TEXT NOT NULL,
  department      TEXT NOT NULL,
  item_name       TEXT NOT NULL,
  batch_number    TEXT,
  movement_type   TEXT NOT NULL,
  quantity_delta  REAL NOT NULL,
  quantity_after  REAL NOT NULL,
  reason          TEXT,
  reference_id    TEXT,                        -- stock request id when fulfilled
  at              TEXT NOT NULL,
  by_id           TEXT,
  by_name         TEXT NOT NULL,
  by_role         TEXT,
  FOREIGN KEY (item_id) REFERENCES stock_items(id)
);

CREATE INDEX IF NOT EXISTS idx_stock_movements_item ON stock_movements(item_id, at);
CREATE INDEX IF NOT EXISTS idx_stock_movements_at   ON stock_movements(at);
CREATE INDEX IF NOT EXISTS idx_stock_movements_ref  ON stock_movements(reference_id);
