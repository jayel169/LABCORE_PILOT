// labcore-backend/reset-admin.js
// Break-glass recovery for a forgotten ADMIN password.
//
// Anyone who can run this has shell access to the server, which is the trust
// boundary: there is no email service and no public "forgot password" endpoint,
// so nothing on the internet can be used to take over an admin account.
//
// What it does: sets a new one-time setup PIN, clears the current password,
// signs the admin out everywhere and writes an audit entry. The admin then
// signs in at /login.html with the PIN and chooses a new strong password.
//
// Usage (local or from the Render shell):
//   ADMIN_EMAIL=you@example.com npm run admin:reset
//   ADMIN_EMAIL=you@example.com ADMIN_PIN=48201937 npm run admin:reset   # choose the PIN yourself
'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('./db');
const { writeAudit } = require('./utils/audit');

async function main() {
  await db.ready;

  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (!email) throw new Error('ADMIN_EMAIL is required, e.g. ADMIN_EMAIL=you@example.com npm run admin:reset');

  let pin = String(process.env.ADMIN_PIN || '').trim();
  if (pin && !/^\d{6,}$/.test(pin)) throw new Error('ADMIN_PIN must contain at least 6 digits.');
  if (!pin) pin = String(crypto.randomInt(10000000, 100000000)); // 8 random digits

  const staff = await db.prepare('SELECT * FROM staff WHERE LOWER(email) = ?').get(email);
  if (!staff) throw new Error('No staff account uses that email.');
  if (staff.role !== 'admin') {
    throw new Error('That account is not an admin. Admins reset other staff from Staff accounts > Reset PIN.');
  }
  if (staff.status !== 'active') {
    throw new Error('That admin account is disabled. Enable it from Staff accounts (using another admin) first.');
  }

  await db.prepare('UPDATE staff SET pin_hash = ?, password_hash = NULL, pin_expires_at = ?, failed_login_count = 0, locked_until = NULL WHERE id = ?')
    .run(bcrypt.hashSync(pin, 12), new Date(Date.now() + 72 * 3600 * 1000).toISOString(), staff.id);
  await db.prepare('UPDATE sessions SET revoked = 1 WHERE staff_id = ?').run(staff.id);
  await writeAudit({ user: { id: staff.id, name: staff.name, role: staff.role } }, 'account.admin_recovery', {
    entity: 'staff', entityId: staff.id,
    note: 'Admin password reset from the server shell; one-time setup PIN issued and all sessions revoked'
  });

  console.log('Admin recovery complete for ' + staff.name + ' <' + staff.email + '>');
  console.log('');
  console.log('   One-time setup PIN: ' + pin);
  console.log('');
  console.log('Sign in at /login.html with the email and this PIN. You will be asked to set a new password.');
  console.log('The PIN is shown once and is not stored in readable form. Clear this terminal and remove ADMIN_EMAIL / ADMIN_PIN from the shell environment.');
}

main()
  .catch(err => {
    console.error('[reset-admin] FAILED:', err.message);
    process.exitCode = 1;
  })
  .finally(() => db.close());
