// labcore-backend/verify-backup.js — v8.9.45 isolated off-site proof.
// Downloads latest encrypted manifest/backup, verifies checksum, decrypts
// and parses/restores in isolation. Never touches the live database.
'use strict';
const offsite = require('./utils/offsite-backup');
async function main() {
  const actor = { id: 'system', name: 'Verify backup CLI', role: 'admin' };
  const proof = await offsite.restoreTestOffsite(actor);
  console.log('[verify] object:', proof.objectKey);
  console.log('[verify] integrity:', proof.integrity, '| tables:', proof.tableCount);
  console.log('[verify] key table counts:', JSON.stringify(proof.counts));
  console.log('[verify] imaging:', JSON.stringify(proof.imagingProof));
  console.log(proof.ok ? '✓ Off-site backup verification passed' : '✗ Verification FAILED');
  if (!proof.ok) process.exitCode = 1;
}
main()
  .catch(e => { console.error('[verify] FAILED:', offsite.safeError(e)); process.exitCode = 1; })
  .finally(() => { try { require('./db').close(); } catch (_) {} });
