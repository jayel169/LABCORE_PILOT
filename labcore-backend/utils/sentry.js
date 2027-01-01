'use strict';
/* v8.9.39 — Sentry error alerts, env-gated and privacy-scrubbed.
 *
 * Disabled cleanly when SENTRY_DSN is absent/invalid. When enabled,
 * only a scrubbed error name/message/stack-frame list is sent:
 * never request bodies, headers, cookies, query strings, patient
 * names/IDs, result values, emails, phones or billing details.
 * User context is role only. Sending is fire-and-forget with a
 * per-minute cap + fingerprint dedupe, so a Sentry outage or rate
 * limit can never break or slow LabCore.
 *
 * Env: SENTRY_DSN (Jacob enters in Render, never in chat),
 *      SENTRY_ENVIRONMENT (default production),
 *      SENTRY_RELEASE (default labcore@<package version>),
 *      SENTRY_ENABLED=false to force-disable.
 */
const crypto = require('crypto');

let pkgVersion = '0.0.0';
try { pkgVersion = require('../../package.json').version || pkgVersion; } catch (_) {}

function parseDsn(dsn) {
  try {
    const u = new URL(String(dsn || '').trim());
    const projectId = u.pathname.replace(/\//g, '');
    if (!u.username || !projectId || !/^\d+$/.test(projectId)) return null;
    return {
      publicKey: u.username,
      host: u.host,
      projectId,
      envelopeUrl: `${u.protocol}//${u.host}/api/${projectId}/envelope/`
    };
  } catch (_) { return null; }
}
function config() {
  if (String(process.env.SENTRY_ENABLED || '').toLowerCase() === 'false') return null;
  const parsed = parseDsn(process.env.SENTRY_DSN);
  if (!parsed) return null;
  return Object.assign(parsed, {
    environment: process.env.SENTRY_ENVIRONMENT || 'production',
    release: process.env.SENTRY_RELEASE || ('labcore@' + pkgVersion)
  });
}
function isEnabled() { return Boolean(config()); }

/* Scrub anything that could identify a patient/person or leak a
 * secret. Applied to every string that leaves the server. */
function scrub(value) {
  let s = String(value == null ? '' : value);
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
  s = s.replace(/https?:\/\/[^\s'")]+/gi, '[url]');
  s = s.replace(/\b(?:\+?233|0)\d{9}\b/g, '[phone]');
  s = s.replace(/\b\d{7,}\b/g, '[number]');
  s = s.replace(/\b[A-Za-z]{2,}-[A-Za-z0-9-]{4,}\b/g, '[id]');
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[uuid]');
  s = s.replace(/(password|pin|token|secret|cookie|authorization|dsn)\s*[:=]\s*\S+/gi, '$1=[redacted]');
  s = s.replace(/\b[A-Za-z0-9+/=_-]{32,}\b/g, '[token]');
  return s.slice(0, 500);
}
function scrubPath(path) {
  return String(path || '')
    .split('?')[0]
    .split('/').map(seg =>
      (/\d/.test(seg) && seg.length >= 4) || seg.length >= 24 ? ':id' : seg
    ).join('/')
    .slice(0, 200);
}
function scrubStack(stack) {
  return String(stack || '').split('\n').slice(1, 16).map(line => {
    const m = line.match(/at\s+(.+?)\s+\((.+):(\d+):(\d+)\)/) ||
      line.match(/at\s+(.+):(\d+):(\d+)/);
    if (!m) return null;
    const fn = scrub(m[1]).slice(0, 120);
    const file = String(m[2] || '').split(/[\\/]/).slice(-2).join('/');
    return { function: fn, filename: scrub(file), lineno: Number(m[3]) || null };
  }).filter(Boolean);
}

let sentInWindow = 0;
let windowStarted = Date.now();
const recentFingerprints = new Map();
function allowSend(fingerprint) {
  const now = Date.now();
  if (now - windowStarted > 60000) { windowStarted = now; sentInWindow = 0; }
  if (sentInWindow >= 30) return false;
  const last = recentFingerprints.get(fingerprint) || 0;
  if (now - last < 60000) return false;
  recentFingerprints.set(fingerprint, now);
  if (recentFingerprints.size > 500) recentFingerprints.clear();
  sentInWindow++;
  return true;
}

function buildEvent({ name, message, stack, level, tags, request }) {
  const cfg = config();
  const scrubbedMessage = scrub(message || 'Unknown error');
  const fingerprint = crypto.createHash('sha256')
    .update(String(name || 'Error') + '|' + scrubbedMessage + '|' +
      (request ? request.method + ' ' + scrubPath(request.path) : ''))
    .digest('hex').slice(0, 32);
  return {
    event_id: crypto.randomBytes(16).toString('hex'),
    timestamp: new Date().toISOString(),
    platform: 'node',
    level: level || 'error',
    environment: cfg ? cfg.environment : 'production',
    release: cfg ? cfg.release : ('labcore@' + pkgVersion),
    fingerprint: [fingerprint],
    exception: {
      values: [{
        type: scrub(name || 'Error').slice(0, 120),
        value: scrubbedMessage,
        stacktrace: { frames: scrubStack(stack).reverse() }
      }]
    },
    tags: Object.assign({ app: 'labcore' }, tags || {}),
    request: request
      ? { method: request.method, url: scrubPath(request.path) }
      : undefined,
    // Deliberately no user, headers, cookies, body, query, breadcrumbs.
    _fingerprint: fingerprint
  };
}

async function sendEvent(event) {
  const cfg = config();
  if (!cfg) return { sent: false, reason: 'disabled' };
  if (!allowSend(event._fingerprint)) return { sent: false, reason: 'capped' };
  const payload = Object.assign({}, event);
  delete payload._fingerprint;
  const envelope = [
    JSON.stringify({ event_id: payload.event_id, sent_at: new Date().toISOString(), dsn: process.env.SENTRY_DSN }),
    JSON.stringify({ type: 'event', length: Buffer.byteLength(JSON.stringify(payload)) }),
    JSON.stringify(payload)
  ].join('\n');
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(cfg.envelopeUrl, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
        'X-Sentry-Auth': 'Sentry sentry_version=7, sentry_client=labcore/1.0, sentry_key=' + cfg.publicKey
      },
      body: envelope
    });
    clearTimeout(timer);
    return { sent: res.ok, status: res.status };
  } catch (_) {
    return { sent: false, reason: 'unreachable' };
  }
}

/* Capture a server error. Fire-and-forget; never throws. */
function captureException(err, req) {
  try {
    if (!isEnabled()) return Promise.resolve({ sent: false, reason: 'disabled' });
    const event = buildEvent({
      name: err && err.name,
      message: err && err.message,
      stack: err && err.stack,
      tags: {
        source: 'backend',
        role: req && req.user ? String(req.user.role || 'unknown') : 'anonymous',
        status: String((err && (err.status || err.statusCode)) || 500)
      },
      request: req ? { method: req.method, path: req.path } : null
    });
    return sendEvent(event).catch(() => ({ sent: false, reason: 'error' }));
  } catch (_) {
    return Promise.resolve({ sent: false, reason: 'error' });
  }
}

/* Capture a browser error forwarded through /api/client-errors.
 * Input is untrusted: only name/message/stack/page are read, all
 * scrubbed again here before anything leaves the server. */
function captureClientError(input, role) {
  try {
    if (!isEnabled()) return Promise.resolve({ sent: false, reason: 'disabled' });
    const event = buildEvent({
      name: input && input.name,
      message: input && input.message,
      stack: input && input.stack,
      tags: { source: 'frontend', role: String(role || 'anonymous') },
      request: { method: 'GET', path: scrubPath(input && input.page) }
    });
    return sendEvent(event).catch(() => ({ sent: false, reason: 'error' }));
  } catch (_) {
    return Promise.resolve({ sent: false, reason: 'error' });
  }
}

/* Safe Builder-only test error: fixed text, no patient/user data. */
function captureTestEvent() {
  if (!isEnabled()) return Promise.resolve({ sent: false, reason: 'disabled' });
  const event = buildEvent({
    name: 'LabCoreTestError',
    message: 'LabCore Sentry test error sent by Builder from Backup & Monitoring. No patient data.',
    stack: new Error('test').stack,
    level: 'error', tags: { source: 'builder-test' }, request: null
  });
  return sendEvent(event).catch(() => ({ sent: false, reason: 'error' }));
}
module.exports = {
  isEnabled, captureException, captureClientError, captureTestEvent,
  _test: { scrub, scrubPath, scrubStack, buildEvent, parseDsn }
};
