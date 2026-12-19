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
const db = require('./db');
const criticalAlertsRouter = require('./routes/critical-alerts');

const app = express();
app.set('trust proxy', 1); // behind Render's proxy: real client IPs for rate limiting
const PORT = process.env.PORT || 4000;
const frontendRoot = path.resolve(__dirname, '..');
const frontendPages = new Set(
  fs.readdirSync(frontendRoot, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.html'))
    .map(entry => entry.name)
);

/* ---------- SECURITY & MIDDLEWARE ---------- */
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      'script-src': ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://cdnjs.cloudflare.com'],
      'script-src-attr': ["'unsafe-inline'"],
      'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      'style-src-attr': ["'unsafe-inline'"],
      'img-src': ["'self'", 'data:', 'blob:'],
      'font-src': ["'self'", 'data:', 'https://fonts.gstatic.com']
    }
  }
}));
const allowedOrigins = (process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map(s => s.trim())
  : ['http://localhost:5500', 'http://127.0.0.1:5500']
).concat([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);

app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    if (allowedOrigins.indexOf(origin) !== -1) {
      return callback(null, true);
    }
    console.warn('[cors] blocked origin:', origin);
    return callback(new Error('Not allowed by CORS: ' + origin));
  },
  credentials: true
}));
app.use(express.json({
  limit: '25mb',
  verify: (req, res, buffer) => {
    if (req.originalUrl === '/api/billing/paystack/webhook') req.rawBody = Buffer.from(buffer);
  }
}));   // lab results + attachments can be big
app.use(morgan('dev'));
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
const loginLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too_many_requests', message: 'Try again later.' }
});

/* ---------- ROUTES ---------- */
app.use('/api/auth',         loginLimiter, require('./routes/auth'));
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
app.use('/api/settings',     require('./routes/settings'));
app.use('/api/backup',       require('./routes/backup'));
app.use('/api/deletion-requests', require('./routes/deletion-requests'));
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
app.use('/api/billing',      require('./routes/billing'));
app.use('/api',              require('./routes/misc'));

/* ---------- HEALTH ---------- */
app.get('/api/health', async (req, res) => {
  if (db.postgres) await db.prepare('SELECT 1 AS connected').get();
  res.json({ ok: true, database: db.postgres ? 'postgresql' : 'sqlite', at: new Date().toISOString(), version: '1.0.0' });
});

/* ---------- FRONTEND ---------- */
app.get('/', async (req, res) => res.redirect('/login.html'));
app.get('/:page.html', async (req, res, next) => {
  const page = `${req.params.page}.html`;
  if (!frontendPages.has(page)) return next();
  res.sendFile(path.join(frontendRoot, page));
});
app.get('/manifest.json', (req, res) => res.sendFile(path.join(frontendRoot, 'manifest.json')));
app.get('/service-worker.js', (req, res) => {
  res.set('Service-Worker-Allowed', '/');
  res.sendFile(path.join(frontendRoot, 'service-worker.js'));
});
app.use('/shared/vendor/qrcode-generator', express.static(
  path.join(__dirname, 'node_modules', 'qrcode-generator'),
  { index: false }
));
app.use('/shared', express.static(path.join(frontendRoot, 'shared'), { index: false }));

/* ---------- 404 & ERRORS ---------- */
app.use(async (req, res) => res.status(404).json({ error: 'not_found', path: req.path }));
app.use((err, req, res, next) => {
  console.error('[error]', err);
  res.status(err.status || err.statusCode || 500).json({ error: 'server_error', message: err.message });
});

db.ready.then(() => require('./utils/auto-bootstrap').bootstrapFirstAdmin()).then(() => {
  const server = app.listen(PORT, () => {
    require('./utils/backup-scheduler').startBackupScheduler();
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
