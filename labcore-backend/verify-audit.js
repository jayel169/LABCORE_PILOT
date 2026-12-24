// labcore-backend/verify-audit.js
// Verify the tamper-evident audit hash chain (v8). Exit 0 = intact,
// 1 = broken links found. Pre-v8 rows without hashes are reported as
// legacy and do not fail verification.
'use strict';

const db = require('./db');
const { verifyAuditChain } = require('./utils/audit');

(async () => {
  await db.ready;
  const result = await verifyAuditChain();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    console.error('[audit] BROKEN CHAIN — investigate before trusting the log.');
    process.exit(1);
  }
  console.log('[audit] chain intact (' + result.chained + ' chained, ' +
    result.legacy + ' legacy pre-v8 rows)');
  process.exit(0);
})().catch(e => {
  console.error('[audit] verification failed:', e.message);
  process.exit(1);
});
