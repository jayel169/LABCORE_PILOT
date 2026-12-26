-- LabCore v8.9.6 permanent reserved IDs (SQLite + PostgreSQL via postgresSchema()).
-- reserved_ids is a tombstone registry: once an ID is issued for an entity
-- type it is never handed out again, even after the entity row is deleted,
-- refunded, voided, cancelled or wiped by a factory reset (the factory
-- reset deliberately does NOT clear these tables; see routes/backup.js).
-- id_sequences holds the monotonic high-water mark per allocation series so
-- server-allocated numbers only ever move forward within their period.
CREATE TABLE IF NOT EXISTS reserved_ids (
  entity_type TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  owner_ref   TEXT,
  source      TEXT,
  issued_at   TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_reserved_ids_owner ON reserved_ids(entity_type, owner_ref);

CREATE TABLE IF NOT EXISTS id_sequences (
  sequence_key TEXT PRIMARY KEY,
  period       TEXT NOT NULL DEFAULT '',
  last_value   INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL
);
