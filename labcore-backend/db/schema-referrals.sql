-- Referral laboratory tracking (additive)
CREATE TABLE IF NOT EXISTS referral_tests (
  id TEXT PRIMARY KEY,
  patient_id TEXT,
  patient_name TEXT NOT NULL,
  test_name TEXT NOT NULL,
  sample_type TEXT,
  request_date TEXT NOT NULL,
  date_sent TEXT NOT NULL,
  sent_to TEXT NOT NULL,
  tat_hours REAL,
  status TEXT NOT NULL DEFAULT 'Dispatched',
  result_back_date TEXT,
  result_text TEXT,
  comment TEXT,
  source_order_id TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_referral_date_sent ON referral_tests(date_sent);
CREATE INDEX IF NOT EXISTS idx_referral_patient ON referral_tests(patient_id);
CREATE INDEX IF NOT EXISTS idx_referral_status ON referral_tests(status);
