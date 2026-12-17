-- ============================================================
-- LabCore — Pharmacy schema (additive migration)
-- Applies to: Pharmacy dispense + inventory
-- ISO 15189 §7.6 — every stock movement auditable;
-- every dispense traceable to a batch and a person.
-- ============================================================

-- The drug catalogue. One row per (drug, form, strength).
-- Not to be confused with the existing 'prices' table,
-- which is lookup-only pricing data for billing.
CREATE TABLE IF NOT EXISTS pharmacy_drugs (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,               -- "Paracetamol"
  form            TEXT,                        -- "Tablet" | "Syrup" | "Injection" | ...
  strength        TEXT,                        -- "500 mg" | "100 mg/mL"
  default_unit    TEXT,                        -- "tablet" | "mL" | "vial"
  reorder_level   INTEGER NOT NULL DEFAULT 20, -- alert below this
  active          INTEGER NOT NULL DEFAULT 1,
  notes           TEXT,
  created_at      TEXT NOT NULL,
  created_by      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pharmacy_drugs_name   ON pharmacy_drugs(name);
CREATE INDEX IF NOT EXISTS idx_pharmacy_drugs_active ON pharmacy_drugs(active);

-- Each physical batch in stock. FEFO dispensing uses expiry_date.
CREATE TABLE IF NOT EXISTS pharmacy_batches (
  id              TEXT PRIMARY KEY,
  drug_id         TEXT NOT NULL,
  batch_number    TEXT NOT NULL,
  expiry_date     TEXT,                        -- ISO date; NULL if non-perishable
  quantity        INTEGER NOT NULL DEFAULT 0,  -- units on hand
  unit_cost       REAL,
  received_at     TEXT NOT NULL,
  received_by_id  TEXT,
  received_by_name TEXT,
  supplier        TEXT,
  UNIQUE (drug_id, batch_number),
  FOREIGN KEY (drug_id) REFERENCES pharmacy_drugs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pharmacy_batches_drug   ON pharmacy_batches(drug_id);
CREATE INDEX IF NOT EXISTS idx_pharmacy_batches_expiry ON pharmacy_batches(expiry_date);

-- Append-only ledger of every stock change. Never updated, never deleted.
-- The sum of all movements for a batch equals the batch's current quantity.
CREATE TABLE IF NOT EXISTS pharmacy_movements (
  id              TEXT PRIMARY KEY,
  batch_id        TEXT NOT NULL,
  drug_id         TEXT NOT NULL,
  movement_type   TEXT NOT NULL,
                  -- received | dispensed | returned | expired | adjusted | wrote_off
  quantity        INTEGER NOT NULL,            -- positive = in, negative = out
  reason          TEXT,
  reference_id    TEXT,                        -- dispense id, receipt id, etc.
  at              TEXT NOT NULL,
  by_id           TEXT,
  by_name         TEXT NOT NULL,
  FOREIGN KEY (batch_id) REFERENCES pharmacy_batches(id) ON DELETE CASCADE,
  FOREIGN KEY (drug_id)  REFERENCES pharmacy_drugs(id)  ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pharmacy_movements_batch ON pharmacy_movements(batch_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_pharmacy_movements_drug  ON pharmacy_movements(drug_id, at DESC);

-- One row per dispense event against a prescription.
-- A single dispense may consume multiple batches (FEFO across batches).
CREATE TABLE IF NOT EXISTS pharmacy_dispenses (
  id                TEXT PRIMARY KEY,
  patient_id        TEXT NOT NULL,
  visit_id          TEXT NOT NULL,
  order_id          TEXT,                      -- the Pharmacy order from consultation
  drug_id           TEXT NOT NULL,
  drug_name         TEXT NOT NULL,             -- denormalised for fast history display
  quantity          INTEGER NOT NULL,
  dose_instructions TEXT,
  status            TEXT NOT NULL DEFAULT 'Dispensed',
                    -- Dispensed | Returned | Cancelled
  dispensed_at      TEXT NOT NULL,
  dispensed_by_id   TEXT,
  dispensed_by_name TEXT NOT NULL,
  returned_at       TEXT,
  returned_reason   TEXT,
  notes             TEXT,
  FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
  FOREIGN KEY (visit_id)   REFERENCES encounters(visit_id) ON DELETE CASCADE,
  FOREIGN KEY (drug_id)    REFERENCES pharmacy_drugs(id)
);

CREATE INDEX IF NOT EXISTS idx_pharmacy_dispenses_patient ON pharmacy_dispenses(patient_id, dispensed_at DESC);
CREATE INDEX IF NOT EXISTS idx_pharmacy_dispenses_visit   ON pharmacy_dispenses(visit_id, dispensed_at DESC);
CREATE INDEX IF NOT EXISTS idx_pharmacy_dispenses_order   ON pharmacy_dispenses(order_id);

-- Join table: which batch(es) a dispense consumed, and how much from each.
-- Enables batch-level traceability (recall by batch number) without
-- bloating pharmacy_dispenses with arrays.
CREATE TABLE IF NOT EXISTS pharmacy_dispense_batches (
  id           TEXT PRIMARY KEY,
  dispense_id  TEXT NOT NULL,
  batch_id     TEXT NOT NULL,
  quantity     INTEGER NOT NULL,
  FOREIGN KEY (dispense_id) REFERENCES pharmacy_dispenses(id) ON DELETE CASCADE,
  FOREIGN KEY (batch_id)    REFERENCES pharmacy_batches(id)
);

CREATE INDEX IF NOT EXISTS idx_pdb_dispense ON pharmacy_dispense_batches(dispense_id);
CREATE INDEX IF NOT EXISTS idx_pdb_batch    ON pharmacy_dispense_batches(batch_id);