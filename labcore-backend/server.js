// server.js
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
require('express-async-errors');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const fs = require('fs');

if (process.env.NODE_ENV === 'production' && !process.env.DATABASE_URL) {
  throw new Error('Production requires DATABASE_URL; SQLite is reserved for local development.');
}
if (process.env.NODE_ENV === 'production' &&
    process.env.ALLOW_NO_REMOTE_BACKUP !== 'true' &&
    (!process.env.BACKUP_S3_BUCKET || !process.env.AWS_REGION)) {
  throw new Error('Production requires BACKUP_S3_BUCKET and AWS_REGION for automated backups.');
}
if (process.env.NODE_ENV === 'production') {
  if (!process.env.BACKUP_ENCRYPTION_KEY &&
      process.env.ALLOW_UNENCRYPTED_BACKUP !== 'true') {
    throw new Error('Production requires BACKUP_ENCRYPTION_KEY so backups are encrypted ' +
      '(or set ALLOW_UNENCRYPTED_BACKUP=true to accept the risk explicitly).');
  }
  if (process.env.PUBLIC_APP_URL &&
      !/^https:\/\//i.test(process.env.PUBLIC_APP_URL)) {
    throw new Error('PUBLIC_APP_URL must be https:// in production.');
  }
  if ((process.env.CORS_ORIGIN || '').split(',').map(x => x.trim()).includes('*')) {
    throw new Error('CORS_ORIGIN must not be * in production.');
  }
  if (process.env.ADMIN_PIN) {
    console.warn('[security] ADMIN_PIN is still set — remove ADMIN_* variables after first admin creation.');
  }
}
const db = require('./db');
const criticalAlertsRouter = require('./routes/critical-alerts');

const app = express();
app.disable('x-powered-by');
// Trust proxy ONLY when explicitly configured (Render/nginx). Blindly
// trusting X-Forwarded-For lets direct clients spoof IPs and bypass
// login/PIN rate limits. Set TRUST_PROXY=1 behind a known proxy.
if (process.env.TRUST_PROXY) {
  const tp = process.env.TRUST_PROXY;
  app.set('trust proxy', /^\d+$/.test(tp) ? Number(tp) : tp);
}
const PORT = process.env.PORT || 4000;
const frontendRoot = path.resolve(__dirname, '..');
const frontendPages = new Set(
  fs.readdirSync(frontendRoot, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.html'))
    .map(entry => entry.name)
);

/* ---------- SECURITY & MIDDLEWARE ---------- */
// Per-request CSP nonce: inline <script> blocks in our own pages get the
// nonce injected at serve time; injected markup without it cannot run.
// script-src-attr stays 'unsafe-inline' for legacy onclick handlers —
// documented residual risk in SECURITY.md; stored-XSS sinks are escaped
// and the session cookie is HttpOnly so script cannot steal it.
const crypto = require('crypto');
app.use((req, res, next) => {
  res.locals.cspNonce = crypto.randomBytes(16).toString('base64');
  next();
});
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      'default-src': ["'self'"],
      'script-src': ["'self'", (req, res) => `'nonce-${res.locals.cspNonce}'`],
      'script-src-attr': ["'unsafe-inline'"],
      'style-src': ["'self'", "'unsafe-inline'"],
      'style-src-attr': ["'unsafe-inline'"],
      'img-src': ["'self'", 'data:', 'blob:'],
      'font-src': ["'self'", 'data:'],
      'worker-src': ["'self'", 'blob:'],
      'connect-src': ["'self'"],
      'object-src': ["'none'"],
      'base-uri': ["'self'"],
      'form-action': ["'self'"],
      'frame-ancestors': ["'self'"] // v8.9.31: Payments tab embeds income-list.html same-origin; external framing still blocked
    }
  },
  hsts: process.env.NODE_ENV === 'production'
    ? { maxAge: 31536000, includeSubDomains: true } : false,
  referrerPolicy: { policy: 'no-referrer' },
  crossOriginOpenerPolicy: { policy: 'same-origin' },
  crossOriginResourcePolicy: { policy: 'same-origin' }
}));
app.use((req, res, next) => {
  res.set('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), payment=()');
  res.set('X-Request-Id', crypto.randomUUID());
  next();
});
const allowedOrigins = (process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map(s => s.trim())
  : (process.env.NODE_ENV === 'production' ? [] : ['http://localhost:5500', 'http://127.0.0.1:5500'])
).concat(process.env.NODE_ENV === 'production' ? [] : [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);

app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    if (allowedOrigins.indexOf(origin) !== -1) {
      return callback(null, true);
    }
    console.warn('[cors] blocked origin:', origin);
    return callback(null, false); // no CORS headers for unknown origins
  },
  credentials: true
}));
// Body-size limits: small by default, larger only where attachments /
// imports legitimately need it.
const jsonSmall = express.json({ limit: '1mb' });
const jsonLarge = express.json({
  limit: '12mb',
  verify: (req, res, buffer) => {
    if (req.path === '/api/billing/paystack/webhook' || req.path === '/api/whatsapp/webhook') req.rawBody = Buffer.from(buffer);
  }
});
const LARGE_BODY_PATHS = ['/api/encounters', '/api/patients', '/api/labpower', '/api/golive', '/api/settings', '/api/whatsapp/webhook', '/api/billing/paystack/webhook'];
app.use((req, res, next) => {
  const large = LARGE_BODY_PATHS.some(p => req.path === p || req.path.startsWith(p + '/'));
  (large ? jsonLarge : jsonSmall)(req, res, next);
});
app.use(require('./utils/security').prototypeGuard);
// Validate embedded data-URL attachments anywhere in API payloads
// (result attachments, logo, signature): type allowlist + sniff + caps.
app.use('/api', (req, res, next) => {
  if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.body && typeof req.body === 'object') {
    const err = require('./utils/security').validateDataUrlsDeep(req.body);
    if (err) return res.status(400).json({ error: err, message: 'Attachment must be a PNG/JPEG/WebP image or PDF within size limits.' });
  }
  next();
});
// Access log without query strings (patient IDs / tokens never logged).
morgan.token('path-only', req => String(req.path || '').slice(0, 200));
app.use(morgan(':method :path-only :status :response-time ms'));
app.use(db.requestContext);

/* ---------- NO-CACHE FOR API RESPONSES ---------- */
app.use('/api', async (req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
});

/* ---------- FINANCIAL VISIBILITY (receptionist) ---------- */
const { moneyPolicy } = require('./middleware/money-policy');
app.use('/api', moneyPolicy);

/* ---------- RATE LIMIT LOGIN ---------- */
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.API_RATE_LIMIT_PER_MINUTE || 600),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too_many_requests', message: 'Try again shortly.' }
});
app.use('/api', apiLimiter);
const loginLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: Number(process.env.LOGIN_RATE_LIMIT_MAX || 20),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too_many_requests', message: 'Try again later.' }
});

/* ---------- ROUTES ---------- */
// Limiter guards credential guessing on the login endpoint only. It used
// to wrap the whole auth router, so first-time password setup for several
// staff (plus normal logins from one facility IP) exhausted the budget
// and locked everyone out for 5 minutes.
app.use('/api/auth/login',   loginLimiter);
// Default-deny: every /api route requires a session except the explicit
// public allowlist (login/setup/MFA challenges, PIN delivery viewer,
// signed webhooks, health). A new router that forgets requireAuth is
// still protected.
const PUBLIC_API = [
  /^\/auth\/login$/,
  /^\/auth\/security-setup$/,
  /^\/auth\/security-setup\/cancel$/,
  /^\/auth\/security\/setup$/,
  /^\/auth\/mfa\/verify$/,
  /^\/auth\/mfa\/enroll\/(start|confirm)$/,
  /^\/deliveries\/public\//,
  /^\/billing\/paystack\/webhook$/,
  /^\/whatsapp\/webhook$/,
  /^\/telegram\/webhook$/,
  /^\/health$/,
  /^\/client-errors$/
];
// v8.9.39: browser error forwarding for Sentry. Public (login-page
// errors matter too) but strictly capped and scrubbed server-side;
// a no-op when SENTRY_DSN is not configured.
const clientErrorLimiter = rateLimit({
  windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests', message: 'Try again shortly.' }
});
app.post('/api/client-errors', clientErrorLimiter, express.json({ limit: '16kb' }), (req, res) => {
  const sentry = require('./utils/sentry');
  let role = 'anonymous';
  try {
    const auth = require('./middleware/auth');
    if (auth.tryGetUser) { const u = auth.tryGetUser(req); if (u) role = u.role; }
  } catch (_) {}
  sentry.captureClientError(req.body || {}, role);
  try { require('./utils/telegram').notifyError('Browser error: ' + String((req.body || {}).message || 'unknown').slice(0, 200)); } catch (_) {}
  res.status(202).json({ ok: true, sentry: sentry.isEnabled() });
});
// v8.9.43 private Telegram tracking bot webhook (secret-header +
// allowlisted chat IDs inside the handler; read-only commands).
const telegramLimiter = rateLimit({
  windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests', message: 'Try again shortly.' }
});
app.post('/api/telegram/webhook', telegramLimiter, express.json({ limit: '64kb' }), async (req, res) => {
  try {
    const out = await require('./utils/telegram')
      .handleUpdate(req.body || {}, req.get('x-telegram-bot-api-secret-token'));
    res.status(out.status).json(out.body);
  } catch (_) { res.status(200).json({ ok: true }); }
});
app.use('/api', (req, res, next) => {
  // v8.7.1: facility branding (name/short/logo only) for the login screen
  if (req.method === 'GET' && (req.path === '/settings/branding' || req.path === '/settings/manifest.webmanifest')) return next();
  if (PUBLIC_API.some(re => re.test(req.path))) return next();
  return require('./middleware/auth').requireAuth(req, res, next);
});
// v8.9.11 per-user sidebar permissions: when an admin has ticked a
// specific page list for this person (or their custom role), APIs
// primarily belonging to unticked pages 403. No-op when sidebarPages
// is null (role defaults). Runs after requireAuth so req.user is set.
app.use('/api', require('./middleware/page-access').pageAccess);
// v8.9.23 owner/delegated-admin hierarchy: delegated admins only reach
// the Admin & Management APIs the owner ticked for them.
app.use('/api', require('./middleware/delegated-admin').delegatedAdminGate);
// v8.9.39: offline-queued writes carry an idempotency key; a replay
// returns the original response instead of writing twice.
app.use('/api', require('./middleware/idempotency').idempotency);
app.use('/api/auth',         require('./routes/auth'));
app.use('/api/patients',     require('./routes/patients'));
app.use('/api/encounters',   require('./routes/encounters'));
app.use('/api/appointments', require('./routes/appointments'));
app.use('/api/specimens',    require('./routes/specimens'));
app.use('/api/qc',           require('./routes/qc'));
app.use('/api/critical-alerts', criticalAlertsRouter);
app.use('/api/turnaround',   require('./routes/turnaround'));
app.use('/api/referrals',    require('./routes/referrals'));
app.use('/api/activity',     require('./routes/activity'));
app.use('/api/audit',        require('./routes/audit'));
app.use('/api/staff',        require('./routes/staff'));
app.use('/api/custom-roles', require('./routes/custom-roles'));
app.use('/api/settings',     require('./routes/settings'));
app.use('/api/backup',       require('./routes/backup'));
app.use('/api/deletion-requests', require('./routes/deletion-requests'));
app.use('/api/lab-amendment-requests', require('./routes/lab-amendment-requests'));
app.use('/api/ids',          require('./routes/ids'));            // ← NEW
app.use('/api/deliveries',   require('./routes/deliveries'));
app.use('/api/collections', require('./routes/collections'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/config',       require('./routes/config'));         // ← NEW
app.use('/api/analytics',    require('./routes/analytics'));
app.use('/api/reports/public', require('./routes/public-reports'));
app.use('/api/imaging',      require('./routes/imaging'));
app.use('/api/pharmacy',     require('./routes/pharmacy'));
app.use('/api/stock-requests', require('./routes/stock-requests'));
app.use('/api/stock',        require('./routes/stock'));
app.use('/api/billing',      require('./routes/billing'));
app.use('/api',              require('./routes/commission')); // income, commission, referring doctors
app.use('/api/refunds',      require('./routes/refunds'));
app.use('/api/golive',       require('./routes/golive'));
app.use('/api/whatsapp',     require('./routes/whatsapp'));
app.use('/api/email',        require('./routes/email'));
app.use('/api/labpower',     require('./routes/labpower'));
app.use('/api/dicom',        require('./routes/dicom'));
app.use('/api/management',   require('./routes/management-reports'));
app.use('/api/admin-reports', require('./routes/admin-reports')); // v8.9.12 admin retrieval
app.use('/api/security',     require('./routes/security'));
app.use('/api',              require('./routes/misc'));

/* ---------- TELEGRAM BOT STATUS (Builder only, no secrets) ---------- */
app.get('/api/telegram/status',
  require('./utils/builder-admin').requireBuilder('telegram-setup'),
  (req, res) => {
    res.json(require('./utils/telegram').status());
  });

/* ---------- HEALTH ---------- */
// v8.9.39 uptime-monitor health: fast, no patient data, honest
// app+database check with a short timeout and a 5-second result
// cache so a 1-minute monitor can never overload the database.
// 200 = healthy, 503 = database unreachable (monitor should alert).
let healthCache = { at: 0, ok: true };
app.get('/api/health', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const now = Date.now();
  if (now - healthCache.at < 5000) {
    return res.status(healthCache.ok ? 200 : 503).json({
      ok: healthCache.ok, database: db.postgres ? 'postgresql' : 'sqlite',
      at: new Date(healthCache.at).toISOString(),
      version: require('../package.json').version, cached: true
    });
  }
  let ok = true;
  try {
    const check = db.prepare('SELECT 1 AS connected').get();
    await Promise.race([
      check,
      new Promise((_, reject) => setTimeout(() => reject(new Error('db_timeout')), 3000))
    ]);
  } catch (_) { ok = false; }
  healthCache = { at: now, ok };
  res.status(ok ? 200 : 503).json({
    ok, database: db.postgres ? 'postgresql' : 'sqlite',
    at: new Date(now).toISOString(),
    version: require('../package.json').version
  });
});

/* ---------- FRONTEND ---------- */
app.get('/', async (req, res) => res.redirect('/login.html'));
app.get('/:page.html', async (req, res, next) => {
  const page = `${req.params.page}.html`;
  if (!frontendPages.has(page)) return next();
  try {
    let html = await fs.promises.readFile(path.join(frontendRoot, page), 'utf8');
    const nonce = res.locals.cspNonce;
    html = html.replace(/<script(?![^>]*\bsrc=)(?![^>]*\bnonce=)/gi, `<script nonce="${nonce}"`);
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(html);
  } catch (e) { next(e); }
});
app.get('/manifest.json', (req, res) => res.sendFile(path.join(frontendRoot, 'manifest.json')));
app.get('/service-worker.js', (req, res) => {
  res.set('Service-Worker-Allowed', '/');
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(frontendRoot, 'service-worker.js'));
});
app.get('/shared/vendor/qrcode-generator/qrcode.js', (req, res) => {
  res.sendFile(path.join(__dirname, 'node_modules', 'qrcode-generator', 'qrcode.js'));
});
// v8.9.13: shared assets are referenced with ?v=<version> in every
// page, so a versioned URL may cache for a year — it can never be a
// stale copy of new code. An unversioned request must revalidate:
// the old blanket 1h cache left phones running yesterday's CSS/JS
// after a deploy (Jacob: messages still behind the modal).
app.use('/shared', express.static(path.join(frontendRoot, 'shared'), {
  index: false, dotfiles: 'deny',
  setHeaders(res, filePath) {
    if (/[?&]v=/.test(res.req.originalUrl || '')) {
      res.set('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.set('Cache-Control', 'no-cache');
    }
  }
}));

/* ---------- 404 & ERRORS ---------- */
app.use(async (req, res) => res.status(404).json({ error: 'not_found', path: req.path }));
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) {
    console.error('[error]', req.method, req.path, err.message);
    try { require('./utils/sentry').captureException(err, req); } catch (_) {}
    try { require('./utils/telegram').notifyError(req.method + ' ' + req.path + ' — ' + err.message); } catch (_) {}
  }
  const expose = status < 500 || process.env.NODE_ENV !== 'production';
  res.status(status).json({
    error: status === 413 ? 'payload_too_large' : 'server_error',
    message: expose ? err.message : 'An unexpected error occurred. Quote the request ID if reporting this.',
    requestId: res.get('X-Request-Id')
  });
});

db.ready
  .then(() => require('./utils/receipt-default').migrateReceiptDefaultToA5())
  .then(() => require('./utils/auto-bootstrap').bootstrapFirstAdmin())
  .then(() => require('./utils/admin-recovery').recoverAdminFromEnv())
  .then(() => require('./utils/seed-catalogue').seedDefaultCatalogue())
  .then(() => {
  const server = app.listen(PORT, () => {
    require('./utils/backup-scheduler').startBackupScheduler();
    try { require('./utils/whatsapp').startWorker(); } catch (e) { console.error('[whatsapp] worker failed:', e.message); }
    try { require('./utils/email').startWorker(); } catch (e) { console.error('[email] worker failed:', e.message); }
    try { require('./utils/labpower').startEscalationSweep(); } catch (e) { console.error('[labpower] sweep failed:', e.message); }
    // escalate unacknowledged critical results even when nobody has the page open
    setInterval(function () {
      criticalAlertsRouter.notifyOverdueAlerts().catch(function (e) { console.error('[critical] escalation sweep failed:', e.message); });
    }, 2 * 60 * 1000).unref();
    const criticalEscalationTimer = setInterval(() => {
      criticalAlertsRouter.notifyOverdueAlerts().catch(error => {
        console.error('[critical-alerts] scheduled escalation failed:', error);
      });
    }, 60 * 1000);
    criticalEscalationTimer.unref();
    criticalAlertsRouter.notifyOverdueAlerts().catch(error => {
      console.error('[critical-alerts] startup escalation failed:', error);
    });
    try {
      const tg = require('./utils/telegram');
      tg.startDailySummary();
      tg.notify('🟢 LabCore started / deployed\nVersion v' + require('../package.json').version +
        '\n' + new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
        { category: 'system', dedupeKey: 'start:' + require('../package.json').version, cooldownMs: 5 * 60 * 1000 });
    } catch (_) {}
    console.log(`🧪 LabCore app listening on http://localhost:${PORT}`);
    console.log(`   Health: http://localhost:${PORT}/api/health`);
    server.once('close', () => clearInterval(criticalEscalationTimer));
  });
  const shutdown = async () => server.close(async () => {
    await db.close();
    process.exit(0);
  });
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}).catch(error => {
  console.error('[db] startup failed:', error);
  process.exitCode = 1;
});
