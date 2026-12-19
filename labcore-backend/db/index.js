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
    ['schema.sql', 'schema-imaging.sql', 'schema-pharmacy.sql', 'schema-referrals.sql', 'schema-stock-requests.sql']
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
  await pool.query('ALTER TABLE imaging_reports ADD COLUMN IF NOT EXISTS signed_by_id TEXT');
  await pool.query('ALTER TABLE imaging_reports ADD COLUMN IF NOT EXISTS signed_by_name TEXT');
  await pool.query('ALTER TABLE imaging_reports ADD COLUMN IF NOT EXISTS signed_at TEXT');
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
  await pool.query(`
    INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note)
    SELECT 'legacy-received-' || md5(random()::text || clock_timestamp()::text),
      s.specimen_id, 'received',
      COALESCE(s.received_at, to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
      COALESCE(s.received_by, 'Legacy record'), 'Initial status imported from specimen record'
    FROM specimens s
    WHERE NOT EXISTS (SELECT 1 FROM specimen_events e WHERE e.specimen_id = s.specimen_id)
  `);
  await pool.query(`
    INSERT INTO labcore_schema_migrations (version, applied_at)
    VALUES (2, $1) ON CONFLICT (version) DO NOTHING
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
  sqlite.exec('PRAGMA foreign_keys = ON;');
  ['schema.sql', 'schema-imaging.sql', 'schema-pharmacy.sql', 'schema-referrals.sql', 'schema-stock-requests.sql'].forEach(file => {
    sqlite.exec(fs.readFileSync(path.join(__dirname, file), 'utf8'));
  });
  const staffColumns = new Set(sqlite.prepare('PRAGMA table_info(staff)').all().map(column => column.name));
  [
    ['password_hash', 'TEXT']
  ].forEach(([name, type]) => {
    if (!staffColumns.has(name)) sqlite.exec(`ALTER TABLE staff ADD COLUMN ${name} ${type}`);
  });
  const auditColumns = new Set(sqlite.prepare('PRAGMA table_info(audit_log)').all().map(column => column.name));
  if (!auditColumns.has('staff_id')) sqlite.exec('ALTER TABLE audit_log ADD COLUMN staff_id TEXT');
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
  const orderColumns = new Set(sqlite.prepare('PRAGMA table_info(orders)').all().map(column => column.name));
  if (!orderColumns.has('requested_by_staff_id')) {
    sqlite.exec('ALTER TABLE orders ADD COLUMN requested_by_staff_id TEXT');
  }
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
    ['signed_by_id', 'TEXT'],
    ['signed_by_name', 'TEXT'],
    ['signed_at', 'TEXT']
  ].forEach(([name, type]) => {
    if (!imagingReportColumns.has(name)) {
      sqlite.exec(`ALTER TABLE imaging_reports ADD COLUMN ${name} ${type}`);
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

const ready = postgres ? initializePostgres() : Promise.resolve();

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
