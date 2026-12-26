-- LabCore v8.9 schema additions: imaging sync (SQLite + PostgreSQL via
-- postgresSchema()). All tables CREATE IF NOT EXISTS so existing
-- databases gain them in place. Column additions on existing tables
-- (imaging_studies submitted_*/claimed_at, dicom_instances
-- uploaded_by_id/original_filename/metadata_only*) are applied as
-- ALTER TABLE migrations in db/index.js for both engines.

-- Measurements / annotations drawn on one DICOM instance in the viewer
-- (length, angle, area, ellipse, rectangle, arrow, text). Geometry is
-- stored as JSON in image coordinates so every page renders the same
-- overlay; author attribution is kept for audit.
CREATE TABLE IF NOT EXISTS dicom_measurements (
  id            TEXT PRIMARY KEY,
  instance_id   TEXT NOT NULL,
  study_id      TEXT,
  kind          TEXT NOT NULL DEFAULT 'length',
  label         TEXT,
  value         REAL,
  unit          TEXT,
  geometry_json TEXT NOT NULL,
  author_id     TEXT,
  author_name   TEXT,
  author_role   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  FOREIGN KEY (instance_id) REFERENCES dicom_instances(id) ON DELETE CASCADE,
  FOREIGN KEY (study_id) REFERENCES imaging_studies(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_dicom_measurements_instance
  ON dicom_measurements(instance_id, created_at);
CREATE INDEX IF NOT EXISTS idx_dicom_measurements_study
  ON dicom_measurements(study_id, created_at);
