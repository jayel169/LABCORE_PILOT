const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { convertPlaceholders, convertNamedPlaceholders, postgresSchema } = require('./sql');
const { postgresSsl } = require('./postgres-ssl');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const storage = new AsyncLocalStorage();
const postgres = Boolean(process.env.DATABASE_URL);
let sqlite;
let pool;
let sqliteReady = Promise.resolve();

function pgQuery(sql, params) {
  const context = storage.getStore();
  return (context && context.client ? context.client : pool).query(convertPlaceholders(sql), params);
}

async function initializePostgres() {
  const { Pool } = require('pg');
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: postgresSsl(),
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });
  pool.on('error', error => console.error('[db] unexpected PostgreSQL pool error:', error.message));
  const schema = postgresSchema(
    ['schema.sql', 'schema-imaging.sql', 'schema-pharmacy.sql', 'schema-referrals.sql', 'schema-stock-requests.sql', 'schema-stock.sql', 'schema-v7.sql', 'schema-v8.sql', 'schema-v83.sql', 'schema-v89.sql', 'schema-v896.sql', 'schema-v8923.sql', 'schema-v8932.sql', 'schema-v8934.sql', 'schema-v8935.sql', 'schema-v8938.sql', 'schema-v8949.sql']
      .map(file => fs.readFileSync(path.join(__dirname, file), 'utf8'))
      .join('\n')
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS labcore_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);
  await pool.query(schema);
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS password_hash TEXT');
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS failed_login_count INTEGER DEFAULT 0');
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS locked_until TEXT');
  await pool.query('ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS staff_id TEXT');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_audit_staff_at ON audit_log(staff_id, at)');
  await pool.query(`
    UPDATE audit_log a SET staff_id = (
      SELECT MIN(s.id) FROM staff s
      WHERE LOWER(s.name) = LOWER(a.by_name) AND s.role = a.role
    )
    WHERE a.staff_id IS NULL AND (
      SELECT COUNT(*) FROM staff s
      WHERE LOWER(s.name) = LOWER(a.by_name) AND s.role = a.role
    ) = 1
  `);
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS requested_by_staff_id TEXT');
  // v6 server-side stock: link a request to the stock item it was raised from.
  // (stock_items/stock_movements themselves are CREATE TABLE IF NOT EXISTS in schema-stock.sql.)
  await pool.query('ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS stock_item_id TEXT');
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS deleted_at TEXT');
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS deleted_by TEXT');
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS delete_reason TEXT');
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at TEXT');
  await pool.query('ALTER TABLE encounters ADD COLUMN IF NOT EXISTS deleted_at TEXT');
  await pool.query('ALTER TABLE encounters ADD COLUMN IF NOT EXISTS deleted_by TEXT');
  await pool.query('ALTER TABLE encounters ADD COLUMN IF NOT EXISTS delete_reason TEXT');
  await pool.query('ALTER TABLE critical_alerts ADD COLUMN IF NOT EXISTS escalation_notified_at TEXT');
  await pool.query('ALTER TABLE critical_alerts ADD COLUMN IF NOT EXISTS acknowledgement_note TEXT');
  await pool.query('ALTER TABLE critical_alerts ADD COLUMN IF NOT EXISTS critical_reason TEXT');
  await pool.query('ALTER TABLE critical_alerts ADD COLUMN IF NOT EXISTS is_active INTEGER NOT NULL DEFAULT 1');
  await pool.query('ALTER TABLE critical_alerts ADD COLUMN IF NOT EXISTS superseded_at TEXT');
  await pool.query('ALTER TABLE critical_alerts ADD COLUMN IF NOT EXISTS superseded_by TEXT');
  await pool.query('ALTER TABLE critical_alerts ADD COLUMN IF NOT EXISTS superseded_reason TEXT');
  await pool.query('ALTER TABLE imaging_reports ADD COLUMN IF NOT EXISTS clinical_history TEXT');
  await pool.query('ALTER TABLE imaging_reports ADD COLUMN IF NOT EXISTS technique TEXT');
  await pool.query('ALTER TABLE imaging_reports ADD COLUMN IF NOT EXISTS rich_html TEXT');
  await pool.query('ALTER TABLE imaging_reports ADD COLUMN IF NOT EXISTS rich_text TEXT');
  await pool.query('ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS accession_number TEXT');
  await pool.query('ALTER TABLE critical_alerts DROP CONSTRAINT IF EXISTS critical_alerts_status_check');
  await pool.query(`ALTER TABLE critical_alerts ADD CONSTRAINT critical_alerts_status_check
    CHECK (status IN ('pending', 'acknowledged', 'unassigned', 'prompted'))`);
  await pool.query('ALTER TABLE imaging_reports ADD COLUMN IF NOT EXISTS signed_by_id TEXT');
  await pool.query('ALTER TABLE imaging_reports ADD COLUMN IF NOT EXISTS signed_by_name TEXT');
  await pool.query('ALTER TABLE imaging_reports ADD COLUMN IF NOT EXISTS signed_at TEXT');
  // (accession_number is added above via ALTER TABLE ... IF NOT EXISTS;
  // a stray SQLite PRAGMA block used to sit here and would have crashed
  // every PostgreSQL startup because `sqlite` is undefined in that mode.)
  // v2.0: category on imaging_files (image vs report document)
  await pool.query("ALTER TABLE imaging_files ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'image'");
  // 'With Radiologist' (submitted) and 'Released' (signed) must be allowed statuses.
  await pool.query('ALTER TABLE imaging_studies DROP CONSTRAINT IF EXISTS imaging_studies_status_check');
  await pool.query(`ALTER TABLE imaging_studies ADD CONSTRAINT imaging_studies_status_check
    CHECK (status IN ('Requested', 'In Progress', 'Acquired', 'With Radiologist', 'Reported', 'Verified', 'Released', 'Amended', 'Cancelled'))`);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_imaging_files_category ON imaging_files(study_id, category)');
  await pool.query('ALTER TABLE qc_controls ADD COLUMN IF NOT EXISTS sd REAL NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE qc_runs ADD COLUMN IF NOT EXISTS z_score REAL');
  await pool.query('ALTER TABLE qc_runs ADD COLUMN IF NOT EXISTS rules TEXT');
  await pool.query('ALTER TABLE qc_runs ADD COLUMN IF NOT EXISTS corrective_action TEXT');
  await pool.query('ALTER TABLE qc_runs ADD COLUMN IF NOT EXISTS reviewed_by TEXT');
  await pool.query('ALTER TABLE qc_runs ADD COLUMN IF NOT EXISTS reviewed_at TEXT');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_tat_targets_panel_lower ON tat_targets (LOWER(panel))');
  try {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_payments_momo_ref
      ON billing_payments (LOWER(reference))
      WHERE method = 'Mobile Money' AND reference IS NOT NULL AND reference <> ''`);
  } catch (e) { console.warn('[db] MoMo reference unique index not created (existing duplicates?):', e.message); }
  await pool.query(`
    INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note)
    SELECT 'legacy-received-' || md5(random()::text || clock_timestamp()::text),
      s.specimen_id, 'received',
      COALESCE(s.received_at, to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
      COALESCE(s.received_by, 'Legacy record'), 'Initial status imported from specimen record'
    FROM specimens s
    WHERE NOT EXISTS (SELECT 1 FROM specimen_events e WHERE e.specimen_id = s.specimen_id)
  `);
  // v6 imaging: safety checklist columns, per-study accession backfill,
  // then the unique index (after backfill, never before).
  await pool.query('ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS safety_checklist_json TEXT');
  await pool.query('ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS safety_checked_by_id TEXT');
  await pool.query('ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS safety_checked_by_name TEXT');
  await pool.query('ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS safety_checked_at TEXT');
  await pool.query('ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS safety_override_reason TEXT');
  try {
    const { backfillAccessions } = require('./imaging-migration');
    const q = {
      all: async (sql, ...params) => (await pool.query(convertPlaceholders(sql), params)).rows,
      get: async (sql, ...params) => (await pool.query(convertPlaceholders(sql), params)).rows[0],
      run: async (sql, ...params) => pool.query(convertPlaceholders(sql), params)
    };
    const result = await backfillAccessions(q);
    if (result.renumbered) console.log('[db] accession backfill renumbered', result.renumbered, 'imaging studies');
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_imaging_accession_unique ON imaging_studies(accession_number)');
  } catch (e) { console.warn('[db] accession backfill/unique index failed:', e.message); }
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (2, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v6 migration v3: referring_doctors / commission_rates / commission_payouts
  // are declared CREATE TABLE IF NOT EXISTS in schema.sql (applied above on
  // every startup), so existing PostgreSQL databases gain them in place.
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (3, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);

  // v7 columns on existing tables.
  for (const stmt of [
    'ALTER TABLE billing_payments ADD COLUMN IF NOT EXISTS refunded_amount REAL DEFAULT 0',
    'ALTER TABLE billing_payments ADD COLUMN IF NOT EXISTS voided_at TEXT',
    'ALTER TABLE billing_payments ADD COLUMN IF NOT EXISTS reversed_amount REAL DEFAULT 0',
    'ALTER TABLE billing_payments ADD COLUMN IF NOT EXISTS reversed_at TEXT',
    // v8.9.13: accounting date for late collections after day-close.
    'ALTER TABLE billing_payments ADD COLUMN IF NOT EXISTS accounting_date TEXT',
    'ALTER TABLE critical_alerts ADD COLUMN IF NOT EXISTS escalation_level INTEGER DEFAULT 0',
    'ALTER TABLE critical_alerts ADD COLUMN IF NOT EXISTS next_escalation_at TEXT',
    'ALTER TABLE critical_alerts ADD COLUMN IF NOT EXISTS escalated_to TEXT',
    'ALTER TABLE specimen_events ADD COLUMN IF NOT EXISTS location TEXT',
    'ALTER TABLE specimen_events ADD COLUMN IF NOT EXISTS from_location TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS assigned_to_id TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS assigned_to_name TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS dicom_study_uid TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delta_flag_json TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS rejection_id TEXT'
  ]) await pool.query(stmt);
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (4, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);

  // v8 security columns on existing tables.
  for (const stmt of [
    'ALTER TABLE staff ADD COLUMN IF NOT EXISTS mfa_secret_enc TEXT',
    'ALTER TABLE staff ADD COLUMN IF NOT EXISTS mfa_enabled INTEGER DEFAULT 0',
    'ALTER TABLE staff ADD COLUMN IF NOT EXISTS mfa_last_step BIGINT',
    'ALTER TABLE staff ADD COLUMN IF NOT EXISTS mfa_recovery_hashes TEXT',
    'ALTER TABLE staff ADD COLUMN IF NOT EXISTS password_changed_at TEXT',
    'ALTER TABLE staff ADD COLUMN IF NOT EXISTS pin_expires_at TEXT',
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at TEXT',
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip TEXT',
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_agent TEXT',
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS step_up_at TEXT',
    'ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS prev_hash TEXT',
    'ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS entry_hash TEXT',
    'ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS ip TEXT',
    'ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS failed_attempts INTEGER DEFAULT 0',
    'ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS locked_until TEXT'
  ]) await pool.query(stmt);
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (5, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.3: email_optins / email_outbox are CREATE TABLE IF NOT EXISTS in
  // schema-v83.sql (applied above on every startup).
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (6, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9 imaging sync: submitted/claimed stamps on the study, uploader +
  // metadata-only (compressed DICOM) flags on instances. The
  // dicom_measurements table is CREATE TABLE IF NOT EXISTS in
  // schema-v89.sql (applied above on every startup).
  for (const stmt of [
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS submitted_by_id TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS submitted_by_name TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS submitted_at TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS claimed_at TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS delivered_at TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS delivered_by_name TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS delivery_channel TEXT',
    'ALTER TABLE dicom_instances ADD COLUMN IF NOT EXISTS uploaded_by_id TEXT',
    'ALTER TABLE dicom_instances ADD COLUMN IF NOT EXISTS original_filename TEXT',
    'ALTER TABLE dicom_instances ADD COLUMN IF NOT EXISTS metadata_only INTEGER DEFAULT 0',
    'ALTER TABLE dicom_instances ADD COLUMN IF NOT EXISTS metadata_only_reason TEXT'
  ]) await pool.query(stmt);
  await pool.query(
    'UPDATE dicom_instances SET metadata_only = 1 WHERE supported = 0 AND COALESCE(metadata_only, 0) = 0');
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (7, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.2: radiologist assignment (by the radiographer, changeable) is
  // separate from the radiologist's claim (which locks it). Legacy rows
  // stamped claimed_at when assigned, so backfill claimed_by_id/name from
  // assigned_to_id/name wherever claimed_at is set.
  for (const stmt of [
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS assigned_by_id TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS assigned_by_name TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS assigned_at TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS claimed_by_id TEXT',
    'ALTER TABLE imaging_studies ADD COLUMN IF NOT EXISTS claimed_by_name TEXT'
  ]) await pool.query(stmt);
  await pool.query(
    'UPDATE imaging_studies SET claimed_by_id = assigned_to_id, ' +
    'claimed_by_name = assigned_to_name ' +
    'WHERE claimed_at IS NOT NULL AND claimed_by_id IS NULL AND assigned_to_id IS NOT NULL');
  await pool.query(
    'UPDATE imaging_studies SET assigned_at = claimed_at ' +
    'WHERE assigned_at IS NULL AND assigned_to_id IS NOT NULL AND claimed_at IS NOT NULL');
  await pool.query(
    'CREATE INDEX IF NOT EXISTS idx_imaging_assigned ON imaging_studies(assigned_to_id, status)');
  await pool.query(
    'CREATE INDEX IF NOT EXISTS idx_imaging_claimed ON imaging_studies(claimed_by_id)');
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (8, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.5 custom roles: admin-defined roles (staff.role='custom:<slug>').
  // permissions_json holds catalogue permission ids only (validated in
  // utils/custom-roles.js); effective base roles are derived, never stored.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS custom_roles (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      permissions_json TEXT NOT NULL DEFAULT '[]',
      sidebar_pages_json TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_custom_roles_slug ON custom_roles(slug)');
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (9, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.6 permanent reserved IDs: tombstone registry + monotonic
  // sequences (schema-v896.sql, applied above). Backfill every existing
  // ID so nothing already issued can ever be handed out again. Runs
  // after the accession backfill above so final accession numbers are
  // the ones reserved. Idempotent; also runs on every startup so IDs
  // created by older code paths are picked up.
  try {
    const { backfillReservedIds } = require('../utils/reserved-ids');
    const q = {
      postgres: true,
      all: async (sql, ...params) => (await pool.query(convertPlaceholders(sql), params)).rows,
      get: async (sql, ...params) => (await pool.query(convertPlaceholders(sql), params)).rows[0],
      run: async (sql, ...params) => pool.query(convertPlaceholders(sql), params)
    };
    const result = await backfillReservedIds(q);
    if (result.reserved) console.log('[db] reserved-ID backfill reserved', result.reserved, 'existing IDs');
  } catch (e) { console.warn('[db] reserved-ID backfill failed:', e.message); }
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (10, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.11 per-user sidebar permissions: NULL = role defaults, JSON
  // array = ticked sidebar hrefs (utils/sidebar-pages.js). Per-user
  // override on staff; custom roles carry their own list, used when a
  // member has no per-user override.
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS sidebar_permissions_json TEXT');
  // v8.9.23 owner/delegated-admin hierarchy. Owner = earliest-created
  // active admin when none is marked (Jacob's live account); delegated
  // admins default to NO Admin & Management ticks until owner grants.
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS is_owner INTEGER NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS admin_permissions_json TEXT');
  // v8.9.44 staff-account deletion tombstone: deleted_at/deleted_by
  // retain attribution while the login/profile disappears from use.
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS deleted_at TEXT');
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS deleted_by TEXT');
  await pool.query(`
    UPDATE staff SET is_owner = 1
    WHERE id = (SELECT id FROM staff WHERE role = 'admin' AND status = 'active'
                ORDER BY created_at ASC, id ASC LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM staff WHERE is_owner = 1)
  `);
  // v8.9.44: up to TWO Owner Administrators are allowed (Jacob +
  // Pastor Ben). Drop the short-lived one-owner index if an earlier
  // build created it; the make-owner transaction enforces max two.
  await pool.query('DROP INDEX IF EXISTS idx_staff_single_owner');
  await pool.query('ALTER TABLE custom_roles ADD COLUMN IF NOT EXISTS sidebar_pages_json TEXT');
  await pool.query('ALTER TABLE sensitive_approvals ADD COLUMN IF NOT EXISTS payload_hash TEXT');
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (11, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.29 shift/end-of-day period closes: a close covers an explicit
  // [period_start, period_end) interval (Africa/Accra), so night shifts
  // crossing midnight and multiple closes on one calendar date work.
  // Legacy calendar closes are backfilled to that full Accra day.
  for (const stmt of [
    'ALTER TABLE day_closes ADD COLUMN IF NOT EXISTS period_start TEXT',
    'ALTER TABLE day_closes ADD COLUMN IF NOT EXISTS period_end TEXT',
    'ALTER TABLE day_closes ADD COLUMN IF NOT EXISTS timezone TEXT',
    'ALTER TABLE day_closes DROP CONSTRAINT IF EXISTS day_closes_close_date_key'
  ]) await pool.query(stmt);
  await pool.query(`
    UPDATE day_closes
    SET period_start = close_date || 'T00:00:00.000Z',
        period_end = to_char((close_date::date + 1), 'YYYY-MM-DD') || 'T00:00:00.000Z',
        timezone = 'Africa/Accra'
    WHERE period_start IS NULL OR period_end IS NULL
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_day_closes_period ON day_closes(period_start, period_end, status)');
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (12, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.32 Lab Manager amendment responses (schema-v8932.sql above)
  // + one pending request per entity. Guarded: legacy duplicate
  // pending rows must not crash startup.
  try {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_dr_one_pending
      ON deletion_requests(entity_type, entity_id) WHERE status = 'pending'`);
  } catch (err) {
    console.error('[db] one-pending-request index skipped:', err.message);
  }
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (13, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.35 professional title (Jacob: MLS for lab validators).
  // NULL = role default (scientist/lab_manager -> MLS), '' = admin
  // cleared it, value = exact title. Existing lab staff therefore
  // show MLS immediately with no backfill that could override a
  // later clear.
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS professional_title TEXT');
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (14, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.35 age value/unit + estimated DOB marker.
  for (const stmt of [
    'ALTER TABLE patients ADD COLUMN IF NOT EXISTS age_value INTEGER',
    'ALTER TABLE patients ADD COLUMN IF NOT EXISTS age_unit TEXT',
    'ALTER TABLE patients ADD COLUMN IF NOT EXISTS age_recorded_at TEXT',
    'ALTER TABLE patients ADD COLUMN IF NOT EXISTS dob_estimated INTEGER DEFAULT 0'
  ]) await pool.query(stmt);
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (15, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.39 offline sync idempotency (schema-v8938.sql above).
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (16, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.40 own-collected shift close (Jacob): shift ownership is who
  // COLLECTED the money, by staff id. Backfill collector ids only
  // where the recorded name matches exactly one staff account;
  // ambiguous/blank names stay NULL and fall into the admin-only
  // "Not recorded" bucket. Existing closes are facility-wide history:
  // labelled facility-legacy, never rewritten.
  for (const stmt of [
    'ALTER TABLE billing_payments ADD COLUMN IF NOT EXISTS received_by_id TEXT',
    'ALTER TABLE receipts ADD COLUMN IF NOT EXISTS printed_by_id TEXT',
    'ALTER TABLE day_closes ADD COLUMN IF NOT EXISTS collector_id TEXT',
    'ALTER TABLE day_closes ADD COLUMN IF NOT EXISTS collector_name TEXT',
    'ALTER TABLE day_closes ADD COLUMN IF NOT EXISTS scope TEXT'
  ]) await pool.query(stmt);
  await pool.query(`
    UPDATE billing_payments SET received_by_id = (
      SELECT id FROM staff WHERE staff.name = billing_payments.received_by)
    WHERE received_by_id IS NULL AND received_by IS NOT NULL AND received_by <> ''
      AND (SELECT COUNT(*) FROM staff WHERE staff.name = billing_payments.received_by) = 1`);
  await pool.query(`
    UPDATE receipts SET printed_by_id = (
      SELECT id FROM staff WHERE staff.name = receipts.printed_by)
    WHERE printed_by_id IS NULL AND printed_by IS NOT NULL AND printed_by <> ''
      AND (SELECT COUNT(*) FROM staff WHERE staff.name = receipts.printed_by) = 1`);
  await pool.query(
    "UPDATE day_closes SET scope = 'facility-legacy' WHERE scope IS NULL");
  await pool.query('CREATE INDEX IF NOT EXISTS idx_billing_payments_collector ON billing_payments(received_by_id, received_at)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_day_closes_collector ON day_closes(collector_id, period_start, period_end, status)');
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (17, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.44 two Owner Administrators + staff deletion tombstone.
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS deleted_at TEXT');
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS deleted_by TEXT');
  await pool.query('DROP INDEX IF EXISTS idx_staff_single_owner');
  // v8.9.44 Builder (primary technical owner): exactly one, migrated
  // to the existing sole/earliest Owner Admin (Jacob on live) — never
  // a hardcoded name/email. Co-owner promotion does not grant it.
  await pool.query('ALTER TABLE staff ADD COLUMN IF NOT EXISTS is_builder_admin INTEGER NOT NULL DEFAULT 0');
  await pool.query(`
    UPDATE staff SET is_builder_admin = 0
    WHERE is_builder_admin = 1 AND id <> COALESCE(
      (SELECT id FROM staff WHERE is_builder_admin = 1
       ORDER BY created_at ASC, id ASC LIMIT 1), '')`);
  await pool.query(`
    UPDATE staff SET is_builder_admin = 1
    WHERE id = COALESCE(
      (SELECT id FROM staff WHERE role = 'admin' AND status = 'active'
         AND deleted_at IS NULL AND is_owner = 1
       ORDER BY created_at ASC, id ASC LIMIT 1),
      (SELECT id FROM staff WHERE role = 'admin' AND status = 'active'
         AND deleted_at IS NULL ORDER BY created_at ASC, id ASC LIMIT 1))
      AND NOT EXISTS (SELECT 1 FROM staff WHERE is_builder_admin = 1)`);
  try {
    await pool.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_single_builder ' +
      'ON staff(is_builder_admin) WHERE is_builder_admin = 1');
  } catch (e) { console.warn('[db] single-builder index not created:', e.message); }
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (18, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  // v8.9.52 notifications keyed by staff ID, not name: renaming yourself
  // to an admin's name must not steal their inbox, and two staff who
  // share a name must stay isolated. staff_name stays as a display
  // snapshot. Backfill only where the snapshot name matches exactly
  // one staff account (case-insensitive); ambiguous legacy rows keep
  // staff_id NULL with a non-NULL staff_name, which is NOT a broadcast
  // (broadcast = both NULL) so they become invisible rather than
  // landing in the wrong person's inbox. Runs every startup so rows
  // written by older code are picked up; idempotent.
  await pool.query('ALTER TABLE notifications ADD COLUMN IF NOT EXISTS staff_id TEXT');
  await pool.query(`
    UPDATE notifications SET staff_id = (
      SELECT s.id FROM staff s
      WHERE LOWER(s.name) = LOWER(notifications.staff_name)
      LIMIT 1)
    WHERE staff_id IS NULL AND staff_name IS NOT NULL AND staff_name <> ''
      AND (SELECT COUNT(*) FROM staff s
           WHERE LOWER(s.name) = LOWER(notifications.staff_name)) = 1`);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_notifications_staff_at ON notifications(staff_id, at)');
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (19, $1) ON CONFLICT (version) DO NOTHING
  `, [new Date().toISOString()]);
  await pool.query('SELECT 1');
}

if (!postgres) {
  const { DatabaseSync } = require('node:sqlite');
  const configuredDbPath = process.env.DB_PATH;
  const dbPath = configuredDbPath
    ? (path.isAbsolute(configuredDbPath) ? configuredDbPath : path.resolve(__dirname, '..', configuredDbPath))
    : path.join(__dirname, 'labcore.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  sqlite = new DatabaseSync(dbPath);
  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA busy_timeout = 5000;');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  ['schema.sql', 'schema-imaging.sql', 'schema-pharmacy.sql', 'schema-referrals.sql', 'schema-stock-requests.sql', 'schema-stock.sql', 'schema-v7.sql', 'schema-v8.sql', 'schema-v83.sql', 'schema-v89.sql', 'schema-v896.sql', 'schema-v8923.sql', 'schema-v8932.sql', 'schema-v8934.sql', 'schema-v8935.sql', 'schema-v8938.sql', 'schema-v8949.sql'].forEach(file => {
    sqlite.exec(fs.readFileSync(path.join(__dirname, file), 'utf8'));
  });
  const staffColumns = new Set(sqlite.prepare('PRAGMA table_info(staff)').all().map(column => column.name));
  [
    ['password_hash', 'TEXT'],
    ['failed_login_count', 'INTEGER DEFAULT 0'],
    ['locked_until', 'TEXT'],
    ['is_owner', 'INTEGER NOT NULL DEFAULT 0'],
    ['admin_permissions_json', 'TEXT'],
    ['deleted_at', 'TEXT'],
    ['deleted_by', 'TEXT'],
    ['is_builder_admin', 'INTEGER NOT NULL DEFAULT 0']
  ].forEach(([name, type]) => {
    if (!staffColumns.has(name)) sqlite.exec(`ALTER TABLE staff ADD COLUMN ${name} ${type}`);
  });
  // v8.9.23 owner backfill: earliest-created active admin becomes owner
  // when none is marked; delegated admins stay restricted (no ticks)
  // until the owner grants sections.
  sqlite.exec(`
    UPDATE staff SET is_owner = 1
    WHERE id = (SELECT id FROM staff WHERE role = 'admin' AND status = 'active'
                ORDER BY created_at ASC, id ASC LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM staff WHERE is_owner = 1)
  `);
  // v8.9.44: up to two Owner Administrators (see PostgreSQL note).
  sqlite.exec('DROP INDEX IF EXISTS idx_staff_single_owner');
  // v8.9.44 Builder flag: exactly one, earliest owner (see PG note).
  sqlite.exec(`
    UPDATE staff SET is_builder_admin = 0
    WHERE is_builder_admin = 1 AND id <> COALESCE(
      (SELECT id FROM staff WHERE is_builder_admin = 1
       ORDER BY created_at ASC, id ASC LIMIT 1), '')`);
  sqlite.exec(`
    UPDATE staff SET is_builder_admin = 1
    WHERE id = COALESCE(
      (SELECT id FROM staff WHERE role = 'admin' AND status = 'active'
         AND deleted_at IS NULL AND is_owner = 1
       ORDER BY created_at ASC, id ASC LIMIT 1),
      (SELECT id FROM staff WHERE role = 'admin' AND status = 'active'
         AND deleted_at IS NULL ORDER BY created_at ASC, id ASC LIMIT 1))
      AND NOT EXISTS (SELECT 1 FROM staff WHERE is_builder_admin = 1)`);
  try {
    sqlite.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_single_builder ' +
      'ON staff(is_builder_admin) WHERE is_builder_admin = 1');
  } catch (e) { console.warn('[db] single-builder index not created:', e.message); }
  const auditColumns = new Set(sqlite.prepare('PRAGMA table_info(audit_log)').all().map(column => column.name));
  if (!auditColumns.has('staff_id')) sqlite.exec('ALTER TABLE audit_log ADD COLUMN staff_id TEXT');
  const approvalColumns = new Set(sqlite.prepare('PRAGMA table_info(sensitive_approvals)').all().map(column => column.name));
  if (approvalColumns.size && !approvalColumns.has('payload_hash')) {
    sqlite.exec('ALTER TABLE sensitive_approvals ADD COLUMN payload_hash TEXT');
  }
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_audit_staff_at ON audit_log(staff_id, at)');
  sqlite.exec(`
    UPDATE audit_log SET staff_id = (
      SELECT s.id FROM staff s
      WHERE LOWER(s.name) = LOWER(audit_log.by_name) AND s.role = audit_log.role
      LIMIT 1
    )
    WHERE staff_id IS NULL AND (
      SELECT COUNT(*) FROM staff s
      WHERE LOWER(s.name) = LOWER(audit_log.by_name) AND s.role = audit_log.role
    ) = 1
  `);
  // v6 server-side stock: link a request to the stock item it was raised from.
  // (stock_items/stock_movements themselves are CREATE TABLE IF NOT EXISTS in schema-stock.sql.)
  const stockRequestColumns = new Set(sqlite.prepare('PRAGMA table_info(stock_requests)').all().map(column => column.name));
  if (!stockRequestColumns.has('stock_item_id')) {
    sqlite.exec('ALTER TABLE stock_requests ADD COLUMN stock_item_id TEXT');
  }
  const orderColumns = new Set(sqlite.prepare('PRAGMA table_info(orders)').all().map(column => column.name));
  if (!orderColumns.has('requested_by_staff_id')) {
    sqlite.exec('ALTER TABLE orders ADD COLUMN requested_by_staff_id TEXT');
  }
  [['deleted_at', 'TEXT'], ['deleted_by', 'TEXT'], ['delete_reason', 'TEXT'], ['updated_at', 'TEXT']]
    .forEach(([name, type]) => {
      if (!orderColumns.has(name)) sqlite.exec(`ALTER TABLE orders ADD COLUMN ${name} ${type}`);
    });
  const encounterColumns = new Set(
    sqlite.prepare('PRAGMA table_info(encounters)').all().map(column => column.name)
  );
  [
    ['deleted_at', 'TEXT'],
    ['deleted_by', 'TEXT'],
    ['delete_reason', 'TEXT']
  ].forEach(([name, type]) => {
    if (!encounterColumns.has(name)) {
      sqlite.exec(`ALTER TABLE encounters ADD COLUMN ${name} ${type}`);
    }
  });
  const criticalAlertColumns = new Set(
    sqlite.prepare('PRAGMA table_info(critical_alerts)').all().map(column => column.name)
  );
  if (!criticalAlertColumns.has('acknowledgement_note')) {
    sqlite.exec('ALTER TABLE critical_alerts ADD COLUMN acknowledgement_note TEXT');
  }
  if (!criticalAlertColumns.has('critical_reason')) {
    sqlite.exec('ALTER TABLE critical_alerts ADD COLUMN critical_reason TEXT');
  }
  if (!criticalAlertColumns.has('is_active')) {
    sqlite.exec('ALTER TABLE critical_alerts ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');
  }
  if (!criticalAlertColumns.has('superseded_at')) {
    sqlite.exec('ALTER TABLE critical_alerts ADD COLUMN superseded_at TEXT');
  }
  if (!criticalAlertColumns.has('superseded_by')) {
    sqlite.exec('ALTER TABLE critical_alerts ADD COLUMN superseded_by TEXT');
  }
  if (!criticalAlertColumns.has('superseded_reason')) {
    sqlite.exec('ALTER TABLE critical_alerts ADD COLUMN superseded_reason TEXT');
  }
  if (!criticalAlertColumns.has('escalation_notified_at')) {
    sqlite.exec('ALTER TABLE critical_alerts ADD COLUMN escalation_notified_at TEXT');
  }
  const qcControlColumns = new Set(sqlite.prepare('PRAGMA table_info(qc_controls)').all().map(column => column.name));
  if (!qcControlColumns.has('sd')) sqlite.exec('ALTER TABLE qc_controls ADD COLUMN sd REAL NOT NULL DEFAULT 0');
  const qcRunColumns = new Set(sqlite.prepare('PRAGMA table_info(qc_runs)').all().map(column => column.name));
  [['z_score', 'REAL'], ['rules', 'TEXT'], ['corrective_action', 'TEXT'], ['reviewed_by', 'TEXT'], ['reviewed_at', 'TEXT']].forEach(([name, type]) => {
    if (!qcRunColumns.has(name)) sqlite.exec(`ALTER TABLE qc_runs ADD COLUMN ${name} ${type}`);
  });
  const imagingReportColumns = new Set(
    sqlite.prepare('PRAGMA table_info(imaging_reports)').all().map(column => column.name)
  );
  [
    ['clinical_history', 'TEXT'],
    ['technique', 'TEXT'],
    ['rich_html', 'TEXT'],
    ['rich_text', 'TEXT'],
    ['signed_by_id', 'TEXT'],
    ['signed_by_name', 'TEXT'],
    ['signed_at', 'TEXT']
  ].forEach(([name, type]) => {
    if (!imagingReportColumns.has(name)) {
      sqlite.exec(`ALTER TABLE imaging_reports ADD COLUMN ${name} ${type}`);
    }
  });
  const imagingStudyColumns = new Set(
    sqlite.prepare('PRAGMA table_info(imaging_studies)').all().map(column => column.name)
  );
  if (!imagingStudyColumns.has('accession_number')) {
    sqlite.exec('ALTER TABLE imaging_studies ADD COLUMN accession_number TEXT');
  }
  ['safety_checklist_json', 'safety_checked_by_id', 'safety_checked_by_name',
   'safety_checked_at', 'safety_override_reason',
   'delivered_at', 'delivered_by_name', 'delivery_channel'].forEach(name => {
    if (!imagingStudyColumns.has(name)) {
      sqlite.exec(`ALTER TABLE imaging_studies ADD COLUMN ${name} TEXT`);
    }
  });
  // v2.0: category on imaging_files (image vs report document).
  // The ALTER must run BEFORE the index — a pre-existing database
  // will not have the column yet even though schema-imaging.sql
  // declares it in CREATE TABLE (which SQLite skips on existing tables).
  const imagingFileColumns = new Set(
    sqlite.prepare('PRAGMA table_info(imaging_files)').all().map(column => column.name)
  );
  if (!imagingFileColumns.has('category')) {
    sqlite.exec("ALTER TABLE imaging_files ADD COLUMN category TEXT NOT NULL DEFAULT 'image'");
  }
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_imaging_files_category ON imaging_files(study_id, category)');
  // v6: per-study accession backfill, then unique index. db.ready waits
  // for this so no request can allocate against un-backfilled numbers.
  sqliteReady = (async () => {
    try {
      const { backfillAccessions } = require('./imaging-migration');
      const q = {
        all: async (sql, ...params) => sqlite.prepare(sql).all(...params),
        get: async (sql, ...params) => sqlite.prepare(sql).get(...params),
        run: async (sql, ...params) => sqlite.prepare(sql).run(...params)
      };
      const result = await backfillAccessions(q);
      if (result.renumbered) console.log('[db] accession backfill renumbered', result.renumbered, 'imaging studies');
      sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_imaging_accession_unique ON imaging_studies(accession_number)');
    } catch (e) { console.warn('[db] accession backfill/unique index failed:', e.message); }
    // v8.9.6 permanent reserved IDs (see the PostgreSQL block above).
    // db.ready waits for this, so no request can allocate or save an ID
    // before every existing ID is reserved.
    try {
      const { backfillReservedIds } = require('../utils/reserved-ids');
      const q = {
        postgres: false,
        all: async (sql, ...params) => sqlite.prepare(sql).all(...params),
        get: async (sql, ...params) => sqlite.prepare(sql).get(...params),
        run: async (sql, ...params) => sqlite.prepare(sql).run(...params)
      };
      const result = await backfillReservedIds(q);
      if (result.reserved) console.log('[db] reserved-ID backfill reserved', result.reserved, 'existing IDs');
    } catch (e) { console.warn('[db] reserved-ID backfill failed:', e.message); }
  })();
  try {
    sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_payments_momo_ref
      ON billing_payments (LOWER(reference))
      WHERE method = 'Mobile Money' AND reference IS NOT NULL AND reference <> ''`);
  } catch (e) { console.warn('[db] MoMo reference unique index not created (existing duplicates?):', e.message); }

  // v7 columns on existing tables.
  const v7Columns = {
    billing_payments: [['refunded_amount','REAL DEFAULT 0'],['voided_at','TEXT'],['reversed_amount','REAL DEFAULT 0'],['reversed_at','TEXT'],['accounting_date','TEXT']],
    critical_alerts: [['escalation_level','INTEGER DEFAULT 0'],['next_escalation_at','TEXT'],['escalated_to','TEXT']],
    specimen_events: [['location','TEXT'],['from_location','TEXT']],
    imaging_studies: [['assigned_to_id','TEXT'],['assigned_to_name','TEXT'],['dicom_study_uid','TEXT']],
    orders: [['delta_flag_json','TEXT'],['rejection_id','TEXT']]
  };
  for (const [table, cols] of Object.entries(v7Columns)) {
    const have = new Set(sqlite.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    for (const [name, type] of cols) if (!have.has(name)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  // v6 migration v3: commission tables are CREATE TABLE IF NOT EXISTS in
  // schema.sql (executed above), so existing SQLite databases gain them in
  // place; record the migration for parity with PostgreSQL.
  sqlite.exec(`CREATE TABLE IF NOT EXISTS labcore_schema_migrations (
    version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (3, ?)')
    .run(new Date().toISOString());
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (4, ?)')
    .run(new Date().toISOString());
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (5, ?)')
    .run(new Date().toISOString());
  // v8.3: email tables are CREATE TABLE IF NOT EXISTS in schema-v83.sql.
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (6, ?)')
    .run(new Date().toISOString());
  // v8 security columns on existing tables.
  const v8Columns = {
    staff: [['mfa_secret_enc','TEXT'],['mfa_enabled','INTEGER DEFAULT 0'],['mfa_last_step','INTEGER'],['mfa_recovery_hashes','TEXT'],['password_changed_at','TEXT'],['pin_expires_at','TEXT']],
    sessions: [['last_seen_at','TEXT'],['ip','TEXT'],['user_agent','TEXT'],['step_up_at','TEXT']],
    audit_log: [['prev_hash','TEXT'],['entry_hash','TEXT'],['ip','TEXT']],
    deliveries: [['failed_attempts','INTEGER DEFAULT 0'],['locked_until','TEXT']]
  };
  for (const [table, cols] of Object.entries(v8Columns)) {
    const have = new Set(sqlite.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    for (const [name, type] of cols) if (!have.has(name)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }

  // v8.9 imaging sync columns (see schema-v89.sql for dicom_measurements).
  const v89Columns = {
    imaging_studies: [['submitted_by_id','TEXT'],['submitted_by_name','TEXT'],['submitted_at','TEXT'],['claimed_at','TEXT']],
    dicom_instances: [['uploaded_by_id','TEXT'],['original_filename','TEXT'],['metadata_only','INTEGER DEFAULT 0'],['metadata_only_reason','TEXT']]
  };
  for (const [table, cols] of Object.entries(v89Columns)) {
    const have = new Set(sqlite.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    for (const [name, type] of cols) if (!have.has(name)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  sqlite.exec('UPDATE dicom_instances SET metadata_only = 1 WHERE supported = 0 AND COALESCE(metadata_only, 0) = 0');
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (7, ?)')
    .run(new Date().toISOString());
  // v8.9.2: assignment vs claim columns (see the PostgreSQL block above).
  const v892Columns = {
    imaging_studies: [['assigned_by_id','TEXT'],['assigned_by_name','TEXT'],['assigned_at','TEXT'],['claimed_by_id','TEXT'],['claimed_by_name','TEXT']]
  };
  for (const [table, cols] of Object.entries(v892Columns)) {
    const have = new Set(sqlite.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    for (const [name, type] of cols) if (!have.has(name)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  sqlite.exec(
    'UPDATE imaging_studies SET claimed_by_id = assigned_to_id, ' +
    'claimed_by_name = assigned_to_name ' +
    'WHERE claimed_at IS NOT NULL AND claimed_by_id IS NULL AND assigned_to_id IS NOT NULL');
  sqlite.exec(
    'UPDATE imaging_studies SET assigned_at = claimed_at ' +
    'WHERE assigned_at IS NULL AND assigned_to_id IS NOT NULL AND claimed_at IS NOT NULL');
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_imaging_assigned ON imaging_studies(assigned_to_id, status)');
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_imaging_claimed ON imaging_studies(claimed_by_id)');
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (8, ?)')
    .run(new Date().toISOString());
  // v8.9.5 custom roles (see the PostgreSQL block above).
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS custom_roles (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      permissions_json TEXT NOT NULL DEFAULT '[]',
      sidebar_pages_json TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    )
  `);
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_custom_roles_slug ON custom_roles(slug)');
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (9, ?)')
    .run(new Date().toISOString());
  // v8.9.6 reserved IDs: tables are CREATE TABLE IF NOT EXISTS in
  // schema-v896.sql; the backfill runs in sqliteReady above.
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (10, ?)')
    .run(new Date().toISOString());
  // v8.9.11 per-user sidebar permissions (see the PostgreSQL block above).
  const v8911Columns = {
    staff: [['sidebar_permissions_json', 'TEXT']],
    custom_roles: [['sidebar_pages_json', 'TEXT']]
  };
  for (const [table, cols] of Object.entries(v8911Columns)) {
    const have = new Set(sqlite.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    for (const [name, type] of cols) if (!have.has(name)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (11, ?)')
    .run(new Date().toISOString());
  // v8.9.29 shift/end-of-day period closes (see PostgreSQL block).
  try {
    const closeCols = new Set(sqlite.prepare('PRAGMA table_info(day_closes)').all().map(c => c.name));
    ['period_start', 'period_end', 'timezone'].forEach(name => {
      if (!closeCols.has(name)) sqlite.exec(`ALTER TABLE day_closes ADD COLUMN ${name} TEXT`);
    });
    sqlite.exec(`
      UPDATE day_closes
      SET period_start = close_date || 'T00:00:00.000Z',
          period_end = date(close_date, '+1 day') || 'T00:00:00.000Z',
          timezone = 'Africa/Accra'
      WHERE period_start IS NULL OR period_end IS NULL
    `);
    const closeDef = sqlite.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'day_closes'"
    ).get();
    if (closeDef && closeDef.sql && /close_date[^,)]*UNIQUE/i.test(closeDef.sql)) {
      const fixed = closeDef.sql.replace(/(close_date\s+TEXT\s+NOT\s+NULL)\s+UNIQUE/i, '$1');
      const indexes = sqlite.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'day_closes' AND sql IS NOT NULL"
      ).all().map(row => row.sql);
      const newDef = fixed.replace(/CREATE TABLE\s+(IF NOT EXISTS\s+)?"?day_closes"?/i, 'CREATE TABLE day_closes_new');
      sqlite.exec('PRAGMA foreign_keys = OFF');
      try {
        sqlite.exec('BEGIN');
        sqlite.exec(newDef);
        sqlite.exec('INSERT INTO day_closes_new SELECT * FROM day_closes');
        sqlite.exec('DROP TABLE day_closes');
        sqlite.exec('ALTER TABLE day_closes_new RENAME TO day_closes');
        indexes.forEach(sql => sqlite.exec(sql));
        sqlite.exec('COMMIT');
      } catch (err) {
        try { sqlite.exec('ROLLBACK'); } catch (_) {}
        throw err;
      } finally {
        sqlite.exec('PRAGMA foreign_keys = ON');
      }
    }
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_day_closes_period ON day_closes(period_start, period_end, status)');
  } catch (err) {
    console.error('[db] shift-close migration failed:', err.message);
    throw err;
  }
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (12, ?)')
    .run(new Date().toISOString());
  // v8.9.32 Lab Manager amendment responses (schema-v8932.sql above).
  try {
    sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_dr_one_pending
      ON deletion_requests(entity_type, entity_id) WHERE status = 'pending'`);
  } catch (err) {
    console.error('[db] one-pending-request index skipped:', err.message);
  }
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (13, ?)')
    .run(new Date().toISOString());
  // v8.9.35 professional title (see PostgreSQL block above).
  const v8934StaffColumns = new Set(
    sqlite.prepare('PRAGMA table_info(staff)').all().map(c => c.name));
  if (!v8934StaffColumns.has('professional_title')) {
    sqlite.exec('ALTER TABLE staff ADD COLUMN professional_title TEXT');
  }
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (14, ?)')
    .run(new Date().toISOString());
  const v8935PatientColumns = new Set(sqlite.prepare('PRAGMA table_info(patients)').all().map(c => c.name));
  [['age_value','INTEGER'],['age_unit','TEXT'],['age_recorded_at','TEXT'],['dob_estimated','INTEGER DEFAULT 0']]
    .forEach(([name,type]) => { if (!v8935PatientColumns.has(name)) sqlite.exec(`ALTER TABLE patients ADD COLUMN ${name} ${type}`); });
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (15, ?)')
    .run(new Date().toISOString());
  // v8.9.39 offline sync idempotency (schema-v8938.sql above).
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (16, ?)')
    .run(new Date().toISOString());
  // v8.9.40 own-collected shift close (see PostgreSQL block above).
  for (const [table, cols] of Object.entries({
    billing_payments: ['received_by_id'],
    receipts: ['printed_by_id'],
    day_closes: ['collector_id', 'collector_name', 'scope']
  })) {
    const have = new Set(sqlite.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    for (const name of cols) {
      if (!have.has(name)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`);
    }
  }
  sqlite.exec(`
    UPDATE billing_payments SET received_by_id = (
      SELECT id FROM staff WHERE staff.name = billing_payments.received_by)
    WHERE received_by_id IS NULL AND received_by IS NOT NULL AND received_by <> ''
      AND (SELECT COUNT(*) FROM staff WHERE staff.name = billing_payments.received_by) = 1`);
  sqlite.exec(`
    UPDATE receipts SET printed_by_id = (
      SELECT id FROM staff WHERE staff.name = receipts.printed_by)
    WHERE printed_by_id IS NULL AND printed_by IS NOT NULL AND printed_by <> ''
      AND (SELECT COUNT(*) FROM staff WHERE staff.name = receipts.printed_by) = 1`);
  sqlite.exec("UPDATE day_closes SET scope = 'facility-legacy' WHERE scope IS NULL");
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_billing_payments_collector ON billing_payments(received_by_id, received_at)');
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_day_closes_collector ON day_closes(collector_id, period_start, period_end, status)');
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (17, ?)')
    .run(new Date().toISOString());
  // v8.9.52 notifications keyed by staff ID (see PostgreSQL note).
  const notificationColumns = new Set(
    sqlite.prepare('PRAGMA table_info(notifications)').all().map(c => c.name));
  if (!notificationColumns.has('staff_id')) {
    sqlite.exec('ALTER TABLE notifications ADD COLUMN staff_id TEXT');
  }
  sqlite.exec(`
    UPDATE notifications SET staff_id = (
      SELECT s.id FROM staff s
      WHERE LOWER(s.name) = LOWER(notifications.staff_name)
      LIMIT 1)
    WHERE staff_id IS NULL AND staff_name IS NOT NULL AND staff_name <> ''
      AND (SELECT COUNT(*) FROM staff s
           WHERE LOWER(s.name) = LOWER(notifications.staff_name)) = 1`);
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_notifications_staff_at ON notifications(staff_id, at)');
  sqlite.prepare('INSERT OR IGNORE INTO labcore_schema_migrations (version, applied_at) VALUES (19, ?)')
    .run(new Date().toISOString());

  // Older databases do not allow the 'With Radiologist' and 'Released' statuses,
  // so submitting to the radiologist or signing a report failed with
  // "CHECK constraint failed". SQLite cannot alter a CHECK, so rebuild the table
  // the documented way (works on every Node/SQLite version).
  try {
    const studiesDef = sqlite.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'imaging_studies'"
    ).get();
    if (studiesDef && studiesDef.sql && !studiesDef.sql.includes("'With Radiologist'")) {
      const fixed = studiesDef.sql.replace(
        /'Acquired'\s*,\s*'Reported'\s*,\s*'Verified'\s*,\s*'Amended'/,
        "'Acquired', 'With Radiologist', 'Reported', 'Verified', 'Released', 'Amended'"
      );
      if (fixed !== studiesDef.sql) {
        const indexes = sqlite.prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'imaging_studies' AND sql IS NOT NULL"
        ).all().map(row => row.sql);
        const newDef = fixed.replace(/CREATE TABLE\s+(IF NOT EXISTS\s+)?"?imaging_studies"?/i, 'CREATE TABLE imaging_studies_new');
        sqlite.exec('PRAGMA foreign_keys = OFF');
        try {
          sqlite.exec('BEGIN');
          sqlite.exec(newDef);
          sqlite.exec('INSERT INTO imaging_studies_new SELECT * FROM imaging_studies');
          sqlite.exec('DROP TABLE imaging_studies');
          sqlite.exec('ALTER TABLE imaging_studies_new RENAME TO imaging_studies');
          indexes.forEach(sql => sqlite.exec(sql));
          sqlite.exec('COMMIT');
        } catch (err) {
          try { sqlite.exec('ROLLBACK'); } catch (_) {}
          throw err;
        } finally {
          sqlite.exec('PRAGMA foreign_keys = ON');
        }
      }
    }
  } catch (err) {
    console.error('[db] imaging status migration failed:', err.message);
  }

  // 'prompted' critical-alert status (officer prompted, awaiting acknowledgement)
  // needs the same CHECK-widening rebuild on older SQLite databases.
  try {
    const alertsDef = sqlite.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'critical_alerts'"
    ).get();
    if (alertsDef && alertsDef.sql && !alertsDef.sql.includes("'prompted'")) {
      const fixed = alertsDef.sql.replace(
        /'pending'\s*,\s*'acknowledged'\s*,\s*'unassigned'/,
        "'pending', 'acknowledged', 'unassigned', 'prompted'"
      );
      if (fixed !== alertsDef.sql) {
        const indexes = sqlite.prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'critical_alerts' AND sql IS NOT NULL"
        ).all().map(row => row.sql);
        const newDef = fixed.replace(/CREATE TABLE\s+(IF NOT EXISTS\s+)?"?critical_alerts"?/i, 'CREATE TABLE critical_alerts_new');
        sqlite.exec('PRAGMA foreign_keys = OFF');
        try {
          sqlite.exec('BEGIN');
          sqlite.exec(newDef);
          sqlite.exec('INSERT INTO critical_alerts_new SELECT * FROM critical_alerts');
          sqlite.exec('DROP TABLE critical_alerts');
          sqlite.exec('ALTER TABLE critical_alerts_new RENAME TO critical_alerts');
          indexes.forEach(sql => sqlite.exec(sql));
          sqlite.exec('COMMIT');
        } catch (err) {
          try { sqlite.exec('ROLLBACK'); } catch (_) {}
          throw err;
        } finally {
          sqlite.exec('PRAGMA foreign_keys = ON');
        }
      }
    }
  } catch (err) {
    console.error('[db] critical-alert status migration failed:', err.message);
  }
}

function prepare(sql) {
  if (postgres) {
    async function execute(method, params) {
      const named = params.length === 1 && params[0] && typeof params[0] === 'object' &&
        !Array.isArray(params[0]) && /@[A-Za-z_]\w*/.test(sql);
      const query = named ? convertNamedPlaceholders(sql, params[0]) : {
        sql: convertPlaceholders(sql),
        params
      };
      const result = await pgQuery(query.sql, query.params);
      if (method === 'run') {
        return { changes: result.rowCount, lastInsertRowid: result.rows[0] && result.rows[0].id };
      }
      if (method === 'get') return result.rows[0];
      return result.rows;
    }
    return {
      run: async (...params) => execute('run', params),
      get: async (...params) => execute('get', params),
      all: async (...params) => execute('all', params)
    };
  }
  const stmt = sqlite.prepare(sql);
  return {
    run: async (...params) => stmt.run(...params),
    get: async (...params) => stmt.get(...params),
    all: async (...params) => stmt.all(...params)
  };
}

async function exec(sql) {
  if (!postgres) return sqlite.exec(sql);
  let context = storage.getStore();
  if (!context) {
    context = { client: null };
    storage.enterWith(context);
  }
  if (/^\s*BEGIN(?:\s|;|$)/i.test(sql)) {
    if (context.client) throw new Error('Nested transactions are not supported.');
    context.client = await pool.connect();
    try {
      await context.client.query('BEGIN');
    } catch (error) {
      context.client.release();
      context.client = null;
      throw error;
    }
    return;
  }
  if (/^\s*(COMMIT|ROLLBACK)\b/i.test(sql)) {
    if (!context.client) {
      if (/^\s*ROLLBACK\b/i.test(sql)) return;
      throw new Error('No active transaction.');
    }
    const client = context.client;
    try {
      await client.query(/^\s*COMMIT\b/i.test(sql) ? 'COMMIT' : 'ROLLBACK');
    } finally {
      context.client = null;
      client.release();
    }
    return;
  }
  return pgQuery(sql, []);
}

function requestContext(req, res, next) {
  storage.run({ client: null }, next);
}

const ready = postgres ? initializePostgres() : sqliteReady;

module.exports = {
  prepare,
  exec,
  query: (sql, params = []) => pgQuery(sql, params),
  ready,
  postgres,
  requestContext,
  close: async () => {
    if (pool) await pool.end();
    if (sqlite) sqlite.close();
  }
};
