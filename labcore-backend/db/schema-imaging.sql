-- ============================================================
-- LabCore — Imaging schema (additive migration)
-- Applies to: Radiographer workbench, Sonographer workbench
-- ISO 15189 §7.6 (data control) — append-only reports,
-- checksummed files, validator attribution.
--
-- v2.0 changelog:
--   - imaging_files.category ('image' | 'report') distinguishes
--     ultrasound/X-ray images from externally prepared signed
--     report documents (PDF / DOC / DOCX). Defaults to 'image'
--     so legacy rows created before this migration continue to
--     appear in the image gallery.
-- ============================================================

-- One row per imaging study (an X-ray, CT, MRI, ultrasound exam).
-- Never deleted; status transitions to 'cancelled' or 'amended'.
CREATE TABLE IF NOT EXISTS imaging_studies (
  id                 TEXT PRIMARY KEY,
  patient_id         TEXT NOT NULL,
  visit_id           TEXT NOT NULL,
  order_id           TEXT,
  accession_number   TEXT,
  modality           TEXT NOT NULL CHECK (modality IN ('XR', 'CT', 'MRI', 'US', 'MG', 'FL')),  -- XR | CT | MRI | US | MG | FL
  body_part          TEXT,
  study_description  TEXT NOT NULL,
  clinical_indication TEXT,
  priority           TEXT NOT NULL DEFAULT 'Routine' CHECK (priority IN ('Routine', 'Urgent', 'STAT')),  -- Routine | Urgent | STAT
  status             TEXT NOT NULL DEFAULT 'Requested' CHECK (status IN ('Requested', 'In Progress', 'Acquired', 'With Radiologist', 'Reported', 'Verified', 'Released', 'Amended', 'Cancelled')),
                     -- Requested → In Progress → Acquired → Reported → Verified → Amended → Cancelled
  performed_by_id    TEXT,                     -- staff.id of radiographer/sonographer
  performed_by_name  TEXT,
  performed_at       TEXT,
  reported_by_id     TEXT,
  reported_by_name   TEXT,
  reported_at        TEXT,
  verified_by_id     TEXT,                     -- doctor who verified the report
  verified_by_name   TEXT,
  verified_at        TEXT,
  cancelled_reason   TEXT,
  -- v6: pregnancy/safety checklist captured before acquisition
  -- (radiography/CT/MRI/mammography/fluoroscopy; not ultrasound).
  safety_checklist_json TEXT,
  safety_checked_by_id   TEXT,
  safety_checked_by_name TEXT,
  safety_checked_at      TEXT,
  safety_override_reason TEXT,
  -- v8.9 imaging sync: who submitted the study to the radiologist and
  -- when the radiologist claimed it (assigned_to_id/name added in v7).
  submitted_by_id    TEXT,
  submitted_by_name  TEXT,
  submitted_at       TEXT,
  claimed_at         TEXT,
  delivered_at       TEXT,
  delivered_by_name  TEXT,
  delivery_channel   TEXT,
  -- v8.9.2: assignment (radiographer chooses the radiologist, changeable
  -- until claim) is separate from claim (radiologist takes the study,
  -- which locks the assignment; only an admin override can move it).
  -- Existing databases gain these via ALTER TABLE migrations in
  -- db/index.js for both SQLite and PostgreSQL.
  assigned_to_id     TEXT,
  assigned_to_name   TEXT,
  assigned_by_id     TEXT,
  assigned_by_name   TEXT,
  assigned_at        TEXT,
  claimed_by_id      TEXT,
  claimed_by_name    TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
  FOREIGN KEY (visit_id)   REFERENCES encounters(visit_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_imaging_patient     ON imaging_studies(patient_id);
CREATE INDEX IF NOT EXISTS idx_imaging_visit       ON imaging_studies(visit_id);
CREATE INDEX IF NOT EXISTS idx_imaging_status      ON imaging_studies(status, modality);
CREATE INDEX IF NOT EXISTS idx_imaging_performed   ON imaging_studies(performed_by_id, performed_at DESC);

-- One row per file uploaded under a study.
-- Files live on disk (or S3); this table is metadata + integrity.
-- v2.0: `category` distinguishes images from report documents.
CREATE TABLE IF NOT EXISTS imaging_files (
  id              TEXT PRIMARY KEY,
  study_id        TEXT NOT NULL,
  filename        TEXT NOT NULL,              -- original filename shown to users
  storage_key     TEXT NOT NULL,              -- opaque server path / S3 key
  mime_type       TEXT NOT NULL,
  size_bytes      INTEGER NOT NULL,
  sha256          TEXT NOT NULL,              -- integrity checksum
  caption         TEXT,
  category        TEXT NOT NULL DEFAULT 'image' CHECK (category IN ('image', 'report')),  -- v2.0: 'image' | 'report'
  uploaded_by_id  TEXT,
  uploaded_by_name TEXT,
  uploaded_at     TEXT NOT NULL,
  FOREIGN KEY (study_id) REFERENCES imaging_studies(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_imaging_files_study ON imaging_files(study_id);
-- v2.0: the category index is created in db/index.js AFTER the ALTER TABLE
-- migration adds the column to existing databases. Putting it here would
-- crash on any pre-existing database (the column doesn't exist yet when
-- this file runs). Do not add it back.

-- One row per report *version*. An amendment is a new row, not an edit.
-- ISO 15189 §7.4.1.7: originals preserved; changes are additions.
CREATE TABLE IF NOT EXISTS imaging_reports (
  id                TEXT PRIMARY KEY,
  study_id          TEXT NOT NULL,
  version           INTEGER NOT NULL,          -- 1 = original, 2 = first amendment, ...
  clinical_history  TEXT,
  technique         TEXT,
  findings          TEXT,                      -- what the radiographer/sonographer saw
  impression        TEXT,                      -- conclusion
  recommendation    TEXT,
  rich_html         TEXT,
  rich_text         TEXT,
  critical_flag     INTEGER NOT NULL DEFAULT 0,
  critical_note     TEXT,
  written_by_id     TEXT,
  written_by_name   TEXT,
  written_at        TEXT NOT NULL,
  signed_by_id      TEXT,
  signed_by_name    TEXT,
  signed_at         TEXT,
  is_current        INTEGER NOT NULL DEFAULT 1,
  amended_reason    TEXT,                      -- required when version > 1
  UNIQUE (study_id, version),
  FOREIGN KEY (study_id) REFERENCES imaging_studies(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_imaging_reports_study ON imaging_reports(study_id, version DESC);

-- Shared exam catalogue used by reception, consultation, radiography, and sonography.
-- One row per named study (Chest X-Ray, Obstetric Ultrasound, …).
CREATE TABLE IF NOT EXISTS imaging_exams (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  modality    TEXT NOT NULL,            -- XR | CT | MRI | US | MG | FL
  body_part   TEXT,
  code        TEXT,
  active      INTEGER NOT NULL DEFAULT 1,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_imaging_exams_name_lower
  ON imaging_exams (LOWER(name));
CREATE INDEX IF NOT EXISTS idx_imaging_exams_modality
  ON imaging_exams(modality, active);
-- v6: accession_number is unique per study. The unique index is created
-- in db/index.js AFTER the backfill renumbers legacy studies that shared
-- their visit number; putting it here would crash startup on those
-- databases. Do not add it back.
