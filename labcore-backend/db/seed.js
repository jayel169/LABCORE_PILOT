// db/seed.js — demo seed: default admin + settings + starter catalogue.
// Refused on PostgreSQL/production (use admin:bootstrap there; the starter
// catalogue still seeds automatically on server startup).
const db = require('./index');
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');

async function main() {
await db.ready;
if (db.postgres || process.env.NODE_ENV === 'production') {
  throw new Error('The demo seed is disabled for PostgreSQL and production; use npm run admin:bootstrap.');
}
const now = new Date().toISOString();

// Demo admin with a RANDOM one-time setup PIN, printed once below.
// There is no known default credential in v8.
const crypto = require('crypto');
const demoPin = String(crypto.randomInt(10000000, 100000000));
const adminPinHash = bcrypt.hashSync(demoPin, 12);

const existing = await db.prepare("SELECT id FROM staff WHERE email = ?").get('admin@labcore.local');

if (!existing) {
  // v8.9.52: fresh install — first employee is plain 1. If other
  // staff already exist (demo seed on a used database), keep the
  // legacy series instead of establishing plain IDs out of order.
  const employeeIds = require('../utils/employee-ids');
  const staffCount = await db.prepare('SELECT COUNT(*) AS n FROM staff').get();
  const seedStaffId = uuid();
  const seedEmployee = Number(staffCount.n) === 0
    ? await employeeIds.allocateFirstEmployeeId(seedStaffId)
    : await employeeIds.allocateNextEmployeeId(seedStaffId, 'seed');
  await db.prepare(`
    INSERT INTO staff (id, employee_id, name, role, department, email, pin_hash,
                       pin_expires_at, status, created_at, created_by, is_owner, is_builder_admin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 'seed', 1, 1)
  `).run(
    seedStaffId,
    seedEmployee.id,
    'System Administrator',
    'admin',
    'Administration',
    'admin@labcore.local',
    adminPinHash,
    new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
    now
  );
  console.log('✅ Demo admin created: admin@labcore.local / one-time setup PIN ' + demoPin + ' (shown once — sign in and set a strong password)');
} else {
  console.log('ℹ️  Admin already exists');
}

// Seed empty settings row
const settingsRow = await db.prepare("SELECT key FROM settings WHERE key = 'facility'").get();
if (!settingsRow) {
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?)")
    .run(JSON.stringify({
      facilityName: '',
      facilityShort: '',
      currency: 'GHS',
      defaultTatHours: 24,
      dateFormat: 'DD/MM/YYYY',
      timeFormat: '24h',
      brandPrimary: '#2A2656',
      brandAccent: '#C23B6A',
      receiptPaper: 'a5',
      receiptWidth: '148mm',
      receiptHeight: '210mm',
      receiptPaperDefaultVersion: '8.9.49-a5'
    }));
  console.log('✅ Default settings seeded');
}
// Starter panels / imaging exams / units / placeholder prices (idempotent;
// only fills empty tables). The same seeder runs automatically on server
// startup, including PostgreSQL/production where this demo seed is refused.
const { seedDefaultCatalogue } = require('../utils/seed-catalogue');
await seedDefaultCatalogue();

console.log('🎉 Seed complete');
}
main().catch(error => {
  console.error('[seed] failed:', error.message);
  process.exitCode = 1;
}).finally(() => db.close());