// labcore-backend/bootstrap-admin.js
// One-time script to create the FIRST admin on a fresh hosted PostgreSQL database.
// Refuses to run if ANY staff row exists.
//
// Usage (from the Render private shell, with env vars set):
//   ADMIN_EMAIL=you@example.com ADMIN_NAME="Your Name" ADMIN_PIN=1234 \
//     npm run admin:bootstrap
'use strict';

const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');
const db = require('./db');
const employeeIds = require('./utils/employee-ids');

async function main() {
  await db.ready;

  if (!db.postgres) {
    throw new Error('bootstrap-admin only runs against PostgreSQL (DATABASE_URL set). For local SQLite, use npm run seed.');
  }

  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const name = String(process.env.ADMIN_NAME || '').trim();
  const pin = String(process.env.ADMIN_PIN || '').trim();

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('ADMIN_EMAIL is required and must be a valid address.');
  }
  if (!name) throw new Error('ADMIN_NAME is required.');
  if (!pin || !/^\d{8,}$/.test(pin)) {
    throw new Error('ADMIN_PIN is required and must contain at least 8 digits.');
  }

  const existing = await db.prepare('SELECT COUNT(*) AS n FROM staff').get();
  if (Number(existing.n) > 0) {
    throw new Error('Refusing to bootstrap: the staff table is not empty. This script only creates the FIRST admin.');
  }

  const id = uuid();
  // v8.9.50: fresh install — first employee is plain 1.
  const firstEmployee = await employeeIds.allocateFirstEmployeeId(id);
  const now = new Date().toISOString();
  const pinHash = bcrypt.hashSync(pin, 12);

  await db.prepare(`
    INSERT INTO staff
      (id, employee_id, name, role, department, email, pin_hash, pin_expires_at,
       status, created_at, created_by, is_owner, is_builder_admin)
    VALUES (?, ?, ?, 'admin', 'Administration', ?, ?, ?, 'active', ?, 'bootstrap', 1, 1)
  `).run(id, firstEmployee.id, name, email, pinHash,
    new Date(Date.now() + 72 * 3600 * 1000).toISOString(), now);

  console.log('✅ Bootstrap admin created:');
  console.log('   Staff ID     :', id);
  console.log('   Employee ID  :', firstEmployee.id);
  console.log('   Email        :', email);
  console.log('   Role         : admin');
  console.log('');
  console.log('⚠️  The PIN you set is a ONE-TIME setup PIN.');
  console.log('   Sign in at /login.html and the app will ask you to choose a strong password.');
  console.log('');
  console.log('⚠️  REMOVE ADMIN_EMAIL, ADMIN_NAME, ADMIN_PIN from this shell NOW.');
}

main()
  .catch((err) => {
    console.error('[bootstrap-admin] FAILED:', err.message);
    process.exitCode = 1;
  })
  .finally(() => db.close());