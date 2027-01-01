'use strict';
/* v8.9.39 — universal idempotency for offline-queued writes.
 *
 * The offline client attaches x-idempotency-key to every queueable
 * write BEFORE the first attempt. If the network drops after the
 * server committed but before the response arrived, the replay with
 * the same key returns the stored original response instead of
 * registering/paying/resulting twice.
 *
 * Rules:
 * - Key is bound to the signed-in user; another user cannot replay it.
 * - Same key + different body/path = 422 (key reuse), never executed.
 * - Same key while the first attempt is still running = 409
 *   idempotency_in_progress; the client keeps it queued and retries.
 * - A stale in-progress claim (>2 min, e.g. server crashed mid-write)
 *   may be taken over so the queue is not stuck forever.
 * - 5xx responses are not stored: the claim is released so a retry
 *   can genuinely re-attempt. 4xx outcomes ARE stored (they are the
 *   definitive answer for that exact request).
 * - Auth/step-up/backup endpoints never participate.
 */
const crypto = require('crypto');
const db = require('../db');

const SKIP = [/^\/auth\//, /^\/backup\//, /^\/health$/];
const STALE_MS = 2 * 60 * 1000;
const MAX_RESPONSE_CHARS = 256 * 1024;

function requestHash(req) {
  const body = req.body == null ? '' : JSON.stringify(req.body);
  return crypto.createHash('sha256')
    .update(req.method + ' ' + req.path + '\n' + body).digest('hex');
}

async function pruneOld() {
  try {
    const cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    await db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(cutoff);
  } catch (_) { /* pruning must never break a write */ }
}

async function idempotency(req, res, next) {
  try {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    const key = String(req.headers['x-idempotency-key'] || req.headers['idempotency-key'] || '').trim();
    if (!key || key.length > 128 || !req.user || !req.user.id) return next();
    if (SKIP.some(re => re.test(req.path))) return next();

    const userId = String(req.user.id);
    const hash = requestHash(req);
    const now = new Date().toISOString();

    let claimed = false;
    try {
      await db.prepare(
        `INSERT INTO idempotency_keys
           (user_id, idempotency_key, method, path, request_hash, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'in_progress', ?)`
      ).run(userId, key, req.method, req.path, hash, now);
      claimed = true;
    } catch (insertErr) {
      const existing = await db.prepare(
        'SELECT * FROM idempotency_keys WHERE user_id = ? AND idempotency_key = ?'
      ).get(userId, key);
      if (!existing) throw insertErr;
      if (existing.request_hash !== hash) {
        return res.status(422).json({
          error: 'idempotency_key_reuse',
          message: 'This sync item was already used for a different change. It has not been applied again — review it in the sync queue.'
        });
      }
      if (existing.status === 'completed') {
        res.set('x-idempotent-replay', '1');
        let payload = null;
        try { payload = existing.response_json ? JSON.parse(existing.response_json) : null; } catch (_) {}
        return res.status(existing.response_status || 200).json(
          payload == null ? { ok: true, idempotentReplay: true } : payload);
      }
      const age = Date.now() - Date.parse(existing.created_at || now);
      if (age < STALE_MS) {
        return res.status(409).json({
          error: 'idempotency_in_progress',
          message: 'This change is still being saved on the server. It stays in the sync queue and will be checked again shortly.'
        });
      }
      // Stale claim: previous attempt died. Take over.
      await db.prepare(
        `UPDATE idempotency_keys SET created_at = ? WHERE user_id = ? AND idempotency_key = ?`
      ).run(now, userId, key);
      claimed = true;
    }
    if (!claimed) return next();
    pruneOld();

    const origJson = res.json.bind(res);
    let stored = false;
    res.json = function (payload) {
      if (!stored) {
        stored = true;
        const status = res.statusCode || 200;
        const finish = status >= 500
          ? db.prepare('DELETE FROM idempotency_keys WHERE user_id = ? AND idempotency_key = ?')
              .run(userId, key)
          : db.prepare(
              `UPDATE idempotency_keys
                  SET status = 'completed', response_status = ?, response_json = ?, completed_at = ?
                WHERE user_id = ? AND idempotency_key = ?`
            ).run(status,
              (() => { try {
                const s = JSON.stringify(payload == null ? null : payload);
                return s && s.length <= MAX_RESPONSE_CHARS ? s
                  : JSON.stringify({ ok: status < 400, idempotentReplay: true, truncated: true });
              } catch (_) { return null; } })(),
              new Date().toISOString(), userId, key);
        Promise.resolve(finish).catch(() => {});
      }
      return origJson(payload);
    };
    return next();
  } catch (err) {
    // Idempotency storage failure must not silently double-write:
    // fail the write plainly so the client keeps it queued.
    console.error('[idempotency]', err.message);
    return res.status(503).json({
      error: 'sync_unavailable',
      message: 'The server could not confirm this change safely. It stays in the sync queue — try again shortly.'
    });
  }
}

module.exports = { idempotency };
