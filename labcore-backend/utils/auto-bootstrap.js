// Creates the FIRST admin automatically on startup when the staff table is empty and
// ADMIN_EMAIL / ADMIN_NAME / ADMIN_PIN are set. Needed on hosts with no shell (Render free).
// Does nothing once any staff row exists. Remove the three variables after first login.
'use strict';
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');
const db = require('../db');
const employeeIds = require('./employee-ids');

async function bootstrapFirstAdmin() {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const name = String(process.env.ADMIN_NAME || '').trim();
  const pin = String(process.env.ADMIN_PIN || '').trim();
  if (!email || !name || !pin) return;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{8,}$/.test(pin)) {
    console.warn('[bootstrap] ADMIN_EMAIL must be valid and ADMIN_PIN at least 8 digits; skipping.');
    return;
  }
  const existing = await db.prepare('SELECT COUNT(*) AS n FROM staff').get();
  if (Number(existing.n) > 0) return;
  // v8.9.52: fresh install — first employee is plain 1 (the registry
  // still wins after a reset that kept tombstones; see employee-ids).
  const firstId = uuid();
  const firstEmployee = await employeeIds.allocateFirstEmployeeId(firstId);
  await db.prepare(`
    INSERT INTO staff (id, employee_id, name, role, department, email, pin_hash, pin_expires_at, status, created_at, created_by, is_owner, is_builder_admin)
    VALUES (?, ?, ?, 'admin', 'Administration', ?, ?, ?, 'active', ?, 'bootstrap', 1, 1)
  `).run(firstId, firstEmployee.id, name, email, bcrypt.hashSync(pin, 12),
    new Date(Date.now() + 72 * 3600 * 1000).toISOString(), new Date().toISOString());
  console.log('[bootstrap] First admin created for', email, '- sign in and set a password, then remove ADMIN_* variables.');
}
module.exports = { bootstrapFirstAdmin };
