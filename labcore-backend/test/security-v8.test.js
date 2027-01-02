// LabCore Pilot v8 attack-test harness.
//
// Boots the REAL server against an isolated temporary SQLite database
// with fictional demo data only, then attempts the attacks found in the
// v8 audit: auth bypass / brute force, IDOR + role matrix, patient
// mass-assignment (mark-paid / delete / fabricate validated results),
// price + receipt tampering, audit forgery, unauthenticated / targeted
// notification XSS, CSRF, SQL injection, prototype pollution, data-URL
// XSS, DICOM path traversal, imaging polyglot upload, webhook forgery,
// delivery-PIN abuse, four-eyes bypass, race double-refund, MFA replay,
// backup encryption and audit-chain tamper detection.
// Every attack must fail safely; legitimate workflows must still work.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const BACKEND = path.join(__dirname, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8-security-'));
const dbPath = path.join(tempDir, 'security.sqlite');
const PORT = 21000 + Math.floor(Math.random() * 15000);
const BASE = 'http://127.0.0.1:' + PORT;
const BACKUP_KEY = crypto.randomBytes(32).toString('hex');

const ENV = Object.assign({}, process.env, {
  NODE_ENV: 'development',
  PORT: String(PORT),
  DB_PATH: dbPath,
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  MFA_ENCRYPTION_KEY: crypto.randomBytes(24).toString('hex'),
  BACKUP_ENCRYPTION_KEY: BACKUP_KEY,
  AUDIT_HMAC_KEY: crypto.randomBytes(24).toString('hex'),
  ADMIN_EMAIL: 'admin@demo.local',
  ADMIN_NAME: 'Admin Demo',
  ADMIN_PIN: '73928146',
  DISABLE_DEFAULT_CATALOGUE_SEED: 'true',
  IMAGING_DISK_ROOT: path.join(tempDir, 'imaging'),
  CORS_ORIGIN: 'http://127.0.0.1:' + PORT,
  LOGIN_RATE_LIMIT_MAX: '500'
});
delete ENV.DATABASE_URL;
delete ENV.PAYSTACK_SECRET_KEY;
delete ENV.WHATSAPP_APP_SECRET;
delete ENV.WHATSAPP_TOKEN;

let server = null;
let serverLog = '';

function startServer() {
  serverLog = '';
  server = spawn(process.execPath, ['server.js'], {
    cwd: BACKEND, env: ENV, stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', d => { serverLog += d; });
  server.stderr.on('data', d => { serverLog += d; });
  return server;
}
async function waitHealthy() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (server.exitCode != null) throw new Error('server exited: ' + serverLog);
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return;
    } catch (e) { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server did not start: ' + serverLog);
}
async function stopServer() {
  if (!server || server.exitCode != null) return;
  const done = new Promise(r => server.once('exit', r));
  server.kill('SIGTERM');
  await Promise.race([done, new Promise(r => setTimeout(r, 5000))]);
  if (server.exitCode == null) server.kill('SIGKILL');
}

async function req(method, route, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  let body;
  if (opts.form) {
    body = opts.form;
  } else if (opts.rawBody != null) {
    body = opts.rawBody;
    headers['content-type'] = headers['content-type'] || 'application/json';
  } else if (opts.body != null) {
    body = JSON.stringify(opts.body);
    headers['content-type'] = 'application/json';
  }
  if (opts.token) headers.authorization = 'Bearer ' + opts.token;
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.csrf) headers['x-csrf-token'] = opts.csrf;
  const res = await fetch(BASE + route, { method, headers, body, redirect: 'manual' });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* binary/text */ }
  return { status: res.status, json, text, buf, headers: res.headers };
}
function cookiesFrom(res) {
  const raw = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  const jar = {};
  for (const line of raw) {
    const pair = String(line).split(';')[0];
    const idx = pair.indexOf('=');
    if (idx > 0) jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return {
    header: Object.entries(jar).map(([k, v]) => k + '=' + v).join('; '),
    csrf: jar.labcore_csrf ? decodeURIComponent(jar.labcore_csrf) : null,
    raw: raw.join('\n')
  };
}

const PASSWORDS = {
  admin: 'Str0ngPassphrase!42',
  admin2: 'An0therPassphrase!43',
  scientist: 'LabBenchPass!234',
  scientist2: 'ValidatorPass!234',
  receptionist: 'FrontDeskPass!234',
  billing: 'LedgerPass!2345',
  radiographer: 'ImagingPass!2345'
};

async function loginWithPin(email, pin, password) {
  const first = await req('POST', '/api/auth/login', { body: { email, pin } });
  assert.equal(first.status, 200, 'pin login ' + email + ': ' + first.text);
  assert.equal(first.json.setupRequired, true, email + ' must enrol a password');
  const setup = await req('POST', '/api/auth/security-setup', {
    token: first.json.token, body: { password }
  });
  assert.equal(setup.status, 200, 'setup ' + email + ': ' + setup.text);
  // v8.9.23: setting the password does not log you in — sign in fresh.
  assert.equal(setup.json.signInRequired, true, 'setup sends user back to login');
  assert.ok(!setup.json.token, 'no session issued by password setup');
  const relogin = await req('POST', '/api/auth/login', { body: { email, password } });
  assert.equal(relogin.status, 200, 'fresh login ' + email + ': ' + relogin.text);
  assert.ok(relogin.json.token, 'full session after fresh login');
  return { token: relogin.json.token, cookies: cookiesFrom(relogin), user: relogin.json.user };
}
async function createStaff(adminToken, name, role, email, pin) {
  const r = await req('POST', '/api/staff', {
    token: adminToken, body: { name, role, email, pin,
      adminPermissions: role === 'admin' ? 'all' : undefined }
  });
  assert.equal(r.status, 200, 'create ' + role + ': ' + r.text);
  return r.json;
}
function totpCode(secret, stepOffset = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0; let value = 0; const bytes = [];
  for (const ch of secret.toUpperCase().replace(/=+$/, '')) {
    value = (value << 5) | alphabet.indexOf(ch); bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + stepOffset));
  const digest = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
}

test('v8 attack harness: every audited attack fails safely', { timeout: 240000 }, async (t) => {
  startServer();
  try {
    await waitHealthy();

    await t.test('security headers + CSP nonce, no script unsafe-inline', async () => {
      const page = await req('GET', '/login.html');
      assert.equal(page.status, 200);
      const csp = page.headers.get('content-security-policy') || '';
      assert.match(csp, /script-src 'self' 'nonce-[^']+'/);
      const scriptSrc = (csp.match(/script-src [^;]+/) || [''])[0];
      assert.doesNotMatch(scriptSrc, /unsafe-inline/);
      assert.match(csp, /object-src 'none'/);
      assert.match(csp, /frame-ancestors 'self'/); // v8.9.31: same-origin Payments embed; external framing still blocked
      assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(page.headers.get('x-powered-by'), null);
    });

    await t.test('unauthenticated + forged-token access is denied (default-deny)', async () => {
      for (const route of ['/api/patients', '/api/panels', '/api/notifications',
        '/api/staff', '/api/audit', '/api/security/overview', '/api/backup/status']) {
        const r = await req('GET', route);
        assert.equal(r.status, 401, route + ' unauthenticated -> ' + r.status);
      }
      const forged = await req('GET', '/api/patients', {
        token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4Iiwicm9sZSI6ImFkbWluIn0.forgedsignature'
      });
      assert.equal(forged.status, 401);
      const notif = await req('POST', '/api/notifications', {
        body: { title: '<img src=x onerror=alert(1)>', icon: '<svg onload=alert(1)>', link: 'javascript:alert(1)' }
      });
      assert.equal(notif.status, 401, 'unauthenticated notification XSS blocked');
    });

    await t.test('SQL injection login + enumeration get one generic failure', async () => {
      const sqli = await req('POST', '/api/auth/login', {
        body: { email: "' OR '1'='1' --", password: 'whatever' }
      });
      assert.equal(sqli.status, 401);
      const unknown = await req('POST', '/api/auth/login', {
        body: { email: 'nobody@demo.local', password: 'WrongPass!2345' }
      });
      assert.equal(unknown.status, 401);
      assert.equal(unknown.json.error, sqli.json.error);
    });

    // ---- bootstrap admin + staff -------------------------------------
    const admin = await loginWithPin('admin@demo.local', '73928146', PASSWORDS.admin);
    assert.match(admin.cookies.raw, /labcore_session=[^;]+; HttpOnly/);
    assert.match(admin.cookies.raw, /SameSite=Strict/);

    await t.test('temporary PIN is destroyed after password enrolment', async () => {
      const again = await req('POST', '/api/auth/login', {
        body: { email: 'admin@demo.local', pin: '73928146' }
      });
      assert.equal(again.status, 401);
    });

    await t.test('creating another admin requires step-up re-auth', async () => {
      const denied = await req('POST', '/api/staff', {
        token: admin.token,
        body: { name: 'Second Admin Demo', role: 'admin', email: 'admin2@demo.local', pin: '58394172' }
      });
      assert.equal(denied.status, 403);
      assert.equal(denied.json.error, 'step_up_required');
      const step = await req('POST', '/api/auth/step-up', {
        token: admin.token, body: { password: PASSWORDS.admin }
      });
      assert.equal(step.status, 200, step.text);
    });
    await createStaff(admin.token, 'Second Admin Demo', 'admin', 'admin2@demo.local', '58394172');
    const admin2 = await loginWithPin('admin2@demo.local', '58394172', PASSWORDS.admin2);

    const sciRow = await createStaff(admin.token, 'Scientist One Demo', 'scientist', 'sci1@demo.local', '48173920');
    await createStaff(admin.token, 'Scientist Two Demo', 'scientist', 'sci2@demo.local', '59284716');
    await createStaff(admin.token, 'Reception Demo', 'receptionist', 'rec@demo.local', '62849173');
    await createStaff(admin.token, 'Billing Desk Demo', 'receptionist', 'bill@demo.local', '73918462'); // v8.5 billing is legacy; receptionist is billing desk
    await createStaff(admin.token, 'Radiographer Demo', 'radiographer', 'rad@demo.local', '81739465');
    const sci = await loginWithPin('sci1@demo.local', '48173920', PASSWORDS.scientist);
    const sci2 = await loginWithPin('sci2@demo.local', '59284716', PASSWORDS.scientist2);
    const rec = await loginWithPin('rec@demo.local', '62849173', PASSWORDS.receptionist);
    const bill = await loginWithPin('bill@demo.local', '73918462', PASSWORDS.billing);
    const rad = await loginWithPin('rad@demo.local', '81739465', PASSWORDS.radiographer);
    assert.ok(sciRow.id);

    await t.test('CSRF: cookie session without token cannot mutate, with token can', async () => {
      const noCsrf = await req('POST', '/api/notifications', {
        cookie: admin.cookies.header, body: { title: 'csrf probe', staffName: 'Admin Demo' }
      });
      assert.equal(noCsrf.status, 403);
      assert.equal(noCsrf.json.error, 'csrf_failed');
      const withCsrf = await req('POST', '/api/notifications', {
        cookie: admin.cookies.header, csrf: admin.cookies.csrf,
        body: { title: 'csrf ok', staffName: 'Admin Demo' }
      });
      assert.equal(withCsrf.status, 200, withCsrf.text);
    });

    await t.test('IDOR / role matrix: clinical + front-desk roles hit 403s', async () => {
      const matrix = [
        [sci.token, 'GET', '/api/staff'],
        [sci.token, 'GET', '/api/audit'],
        [sci.token, 'GET', '/api/security/overview'],
        [sci.token, 'GET', '/api/management/reports'],
        [sci.token, 'GET', '/api/refunds'],
        [sci.token, 'GET', '/api/backup/status'],
        [sci.token, 'GET', '/api/whatsapp/status'],
        [sci.token, 'POST', '/api/pharmacy/dispenses'],
        [sci.token, 'GET', '/api/dicom/instances'],
        [sci.token, 'GET', '/api/imaging/studies'],
        [rec.token, 'GET', '/api/pharmacy/drugs'],
        [rec.token, 'GET', '/api/dicom/instances'],
        // v8.5 billing desk is receptionist: imaging list + patient ID are registration functions
        [rad.token, 'GET', '/api/refunds'],
        [rad.token, 'GET', '/api/audit']
      ];
      for (const [token, method, route] of matrix) {
        const r = await req(method, route, { token });
        assert.equal(r.status, 403, route + ' -> ' + r.status + ' ' + r.text.slice(0, 120));
      }
      // Performer must scope DICOM listing to a study.
      const unscoped = await req('GET', '/api/dicom/instances', { token: rad.token });
      assert.equal(unscoped.status, 400);
    });

    await t.test('price scope: scientist lab only, radiographer refused (v8.9.44)', async () => {
      // Radiographer cannot write any price; scientist cannot write
      // imaging. (Scientist Laboratory add/update is allowed v8.9.44.)
      const radLab = await req('PUT', '/api/prices/labTests/Full%20Blood%20Count%20(FBC)', {
        token: rad.token, body: { price: 0 }
      });
      assert.equal(radLab.status, 403);
      const sciImaging = await req('PUT', '/api/prices/imaging/Chest%20X-Ray', {
        token: sci.token, body: { price: 0 }
      });
      assert.equal(sciImaging.status, 403);
      await req('POST', '/api/auth/step-up', {
        token: admin.token, body: { password: PASSWORDS.admin }
      });
      let ok = await req('PUT', '/api/prices/labTests/Full%20Blood%20Count%20(FBC)', {
        token: admin.token, body: { price: 100, name: 'Full Blood Count (FBC)' }
      });
      if (ok.status === 202) {
        await req('POST', '/api/auth/step-up', {
          token: admin2.token, body: { password: PASSWORDS.admin2 }
        });
        const approve = await req('POST',
          '/api/security/approvals/' + ok.json.approvalId + '/approve',
          { token: admin2.token, body: {} });
        assert.equal(approve.status, 200, approve.text);
        ok = await req('PUT', '/api/prices/labTests/Full%20Blood%20Count%20(FBC)', {
          token: admin.token, headers: { 'x-approval-id': ok.json.approvalId },
          body: { price: 100, name: 'Full Blood Count (FBC)' }
        });
      }
      assert.equal(ok.status, 200, ok.text);
    });

    await t.test('prototype pollution + data-URL XSS payloads are rejected', async () => {
      const proto = await req('POST', '/api/patients', {
        token: rec.token, rawBody: '{"__proto__":{"polluted":"yes"},"id":"PAT-PWN-1"}'
      });
      assert.equal(proto.status, 400, proto.text);
      assert.equal({}.polluted, undefined);
      const dataUrl = await req('POST', '/api/patients', {
        token: rec.token,
        body: {
          id: 'PAT-PWN-2', fullName: 'Demo', encounters: [],
          attachmentDataUrl: 'data:image/svg+xml;base64,' +
            Buffer.from('<svg onload=alert(1)>').toString('base64')
        }
      });
      assert.equal(dataUrl.status, 400, dataUrl.text);
    });

    // ---- patient mass-assignment attack ------------------------------
    const today = new Date().toISOString().slice(0, 10);
    const patientPayload = {
      id: 'PAT-SEC-1',
      fullName: '<img src=x onerror=alert(1)> Demo Patient',
      dob: '1990-01-01', sex: 'Female', mobile: '0244000000',
      email: 'patient@demo.local', status: 'deleted',
      nationalId: 'GHA-DEMO-123', address: 'Demo Street',
      encounters: [{
        visitId: 'VIS-SEC-1', date: today, service: 'Laboratory',
        department: 'Laboratory', status: 'Waiting', priority: 'Routine',
        amountPaid: 999, paymentStatus: 'paid', paidBy: 'Forged',
        payments: [{ amount: 999, method: 'Cash' }],
        billing: [{ item: 'Full Blood Count (FBC)', amount: 100, category: 'labTests' }],
        orders: [{
          id: 'ORD-SEC-1', type: 'Laboratory', item: 'Full Blood Count (FBC)',
          status: 'Validated', resultStatus: 'Validated',
          results: { Hemoglobin: 13.5 }, validatedBy: 'Forged Scientist'
        }]
      }]
    };
    await t.test('mass assignment cannot mark paid, delete, or fabricate results', async () => {
      const save = await req('POST', '/api/patients', { token: rec.token, body: patientPayload });
      assert.equal(save.status, 200, save.text);
      const got = await req('GET', '/api/patients/PAT-SEC-1', { token: admin.token });
      assert.equal(got.status, 200);
      assert.equal(got.json.status, 'active');
      const enc = got.json.encounters.find(e => e.visitId === 'VIS-SEC-1');
      assert.equal(Number(enc.amountPaid), 0, 'client amountPaid ignored');
      assert.equal(enc.paymentStatus, 'unpaid');
      assert.deepEqual(enc.payments, []);
      const order = enc.orders.find(o => o.id === 'ORD-SEC-1');
      assert.equal(order.status, 'Pending');
      assert.ok(!order.results || !order.results.Hemoglobin, 'fabricated results stripped');
      assert.ok(!order.validatedBy, 'fabricated validator stripped');
      // Role DTO strips national ID / address for non-clinical roles.
      const radView = await req('GET', '/api/patients/PAT-SEC-1', { token: rad.token });
      assert.ok(!radView.json.nationalId, 'nationalId stripped for radiographer');
      // SQLi search returns nothing rather than dumping the table.
      const sqli = await req('GET', "/api/patients?q=" + encodeURIComponent("' OR '1'='1"), { token: rec.token });
      assert.equal(sqli.status, 200);
      assert.equal(sqli.json.length, 0);
    });

    await t.test('payment gate: specimen before payment is refused', async () => {
      const r = await req('PUT', '/api/encounters/VIS-SEC-1/specimens', {
        token: sci.token,
        body: { orders: [{ id: 'ORD-SEC-1', specimenId: 'SP-SEC-1', specimenReceivedDate: today, specimenReceivedTime: '10:00', container: 'EDTA' }] }
      });
      assert.notEqual(r.status, 200, 'unpaid specimen must not register: ' + r.text);
    });

    await t.test('real payment settles; overpay + receipt forgery refused', async () => {
      const pay = await req('POST', '/api/billing/payments', {
        token: bill.token,
        body: { patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1', amount: 100, method: 'Cash' }
      });
      assert.equal(pay.status, 201, pay.text);
      const over = await req('POST', '/api/billing/payments', {
        token: bill.token,
        body: { patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1', amount: 1, method: 'Cash' }
      });
      assert.equal(over.status, 400);
      const negative = await req('POST', '/api/billing/payments', {
        token: bill.token,
        body: { patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1', amount: -50, method: 'Cash' }
      });
      assert.equal(negative.status, 400);
      const forgedReceipt = await req('POST', '/api/receipts', {
        token: bill.token,
        body: { receiptNumber: 'RCPT-SEC-1', patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1', amountPaid: 999, balanceRemaining: 0, paymentMethod: 'Cash' }
      });
      assert.equal(forgedReceipt.status, 409, forgedReceipt.text);
      // v8.9.29 (C3): settlement already auto-receipted the 100, so a
      // second manual receipt for the same money is a duplicate 409.
      const duplicateReceipt = await req('POST', '/api/receipts', {
        token: bill.token,
        body: { patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1', amountPaid: 100, balanceRemaining: 0, paymentMethod: 'Cash' }
      });
      assert.equal(duplicateReceipt.status, 409, duplicateReceipt.text);
      // Reprinting the settlement receipt with forged fields cannot
      // overwrite it (amount/printer/date stay server-stamped).
      const settlementReceipt = pay.json.receipt.receiptNumber;
      const receipt = await req('POST', '/api/receipts', {
        token: bill.token,
        body: { receiptNumber: settlementReceipt, patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1', amountPaid: 100, balanceRemaining: 0, paymentMethod: 'Cash', printedBy: 'Forged Cashier', printedAt: '2020-01-01T00:00:00Z' }
      });
      assert.equal(receipt.status, 200, receipt.text);
      const reprint = await req('POST', '/api/receipts', {
        token: bill.token,
        body: { receiptNumber: settlementReceipt, patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1', amountPaid: 999, balanceRemaining: 0 }
      });
      assert.equal(reprint.json.reprint, true);
      const list = await req('GET', '/api/receipts', { token: bill.token });
      const stored = list.json.find(r => r.receiptNumber === settlementReceipt);
      assert.equal(Number(stored.amountPaid), 100, 'reprint cannot overwrite amount');
      assert.notEqual(stored.printedBy, 'Forged Cashier');
      assert.ok(!String(stored.printedAt).startsWith('2020'), 'no backdating');
    });

    await t.test('audit forgery: client cannot mint server money events', async () => {
      const forge = await req('POST', '/api/audit', {
        token: sci.token, body: { event: 'refund.completed', note: 'fake refund' }
      });
      assert.equal(forge.status, 403);
      const list = await req('GET', '/api/audit?event=refund.completed', { token: admin.token });
      assert.equal(list.json.length, 0);
    });

    await t.test('notification targeting + javascript: link are neutralised', async () => {
      const target = await req('POST', '/api/notifications', {
        token: sci.token,
        body: { staffName: 'Admin Demo', title: 'phish', link: 'javascript:alert(1)' }
      });
      assert.equal(target.status, 403);
      const own = await req('POST', '/api/notifications', {
        token: sci.token,
        body: { title: '<svg onload=alert(1)>', icon: '<svg onload=alert(1)>', link: 'javascript:alert(1)' }
      });
      assert.equal(own.status, 200, own.text);
      const inbox = await req('GET', '/api/notifications', { token: sci.token });
      const mine = inbox.json.find(n => n.id === own.json.id);
      assert.ok(mine);
      assert.ok(!mine.link, 'javascript: link stripped');
      // The bell renderer escapes icon/title (stored-XSS sink closed).
      const bell = fs.readFileSync(
        path.join(BACKEND, '..', 'shared', 'labcore-notifications.js'), 'utf8');
      assert.match(bell, /escapeHtml\(notifIcon\(n\)\)/);
      assert.doesNotMatch(bell, /\+ n\.icon \+/);
    });

    await t.test('webhook forgery fails closed (WhatsApp + Paystack unconfigured)', async () => {
      const wa = await req('POST', '/api/whatsapp/webhook', {
        body: { entry: [{ changes: [{ value: { messages: [{ from: '233244000000', text: { body: 'STOP' } }] } }] }] }
      });
      assert.equal(wa.status, 503);
      const ps = await req('POST', '/api/billing/paystack/webhook', {
        body: { event: 'charge.success', data: { reference: 'LC-forged' } }
      });
      assert.equal(ps.status, 503);
    });

    // ---- clinical workflow + four-eyes --------------------------------
    await t.test('specimen, result entry, four-eyes validation', async () => {
      const spec = await req('PUT', '/api/encounters/VIS-SEC-1/specimens', {
        token: sci.token,
        body: { orders: [{ id: 'ORD-SEC-1', specimenId: 'SP-SEC-1', specimenReceivedDate: today, specimenReceivedTime: '10:00', container: 'EDTA' }] }
      });
      assert.equal(spec.status, 200, spec.text);
      const prelim = await req('PUT', '/api/encounters/VIS-SEC-1/orders/ORD-SEC-1', {
        token: sci.token,
        body: { id: 'ORD-SEC-1', resultStatus: 'Preliminary', status: 'Preliminary', results: { Hemoglobin: 13.5 } }
      });
      assert.equal(prelim.status, 200, prelim.text);
      const submit = await req('PUT', '/api/encounters/VIS-SEC-1/orders/ORD-SEC-1', {
        token: sci.token,
        body: { id: 'ORD-SEC-1', resultStatus: 'Awaiting Validation', status: 'Awaiting Validation', results: { Hemoglobin: 13.5 } }
      });
      assert.equal(submit.status, 200, submit.text);
      const selfValidate = await req('PUT', '/api/encounters/VIS-SEC-1/orders/ORD-SEC-1', {
        token: sci.token,
        body: { id: 'ORD-SEC-1', resultStatus: 'Validated', status: 'Validated' }
      });
      assert.equal(selfValidate.status, 403, 'four-eyes default ON: ' + selfValidate.text);
      assert.equal(selfValidate.json.error, 'four_eyes_required');
      const validate = await req('PUT', '/api/encounters/VIS-SEC-1/orders/ORD-SEC-1', {
        token: sci2.token,
        body: { id: 'ORD-SEC-1', resultStatus: 'Validated', status: 'Validated' }
      });
      assert.equal(validate.status, 200, validate.text);
    });

    await t.test('delivery link: recipient binding, PIN lockout path, single-open, reissue revokes', async () => {
      const exfil = await req('POST', '/api/deliveries', {
        token: sci.token,
        body: { channel: 'whatsapp', recipient: '0209999999', reportRef: 'RPT-1', patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1' }
      });
      assert.equal(exfil.status, 403);
      assert.equal(exfil.json.error, 'recipient_not_on_file');
      const created = await req('POST', '/api/deliveries', {
        token: sci.token,
        body: { channel: 'whatsapp', recipient: '0244000000', reportRef: 'RPT-1', patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1' }
      });
      assert.equal(created.status, 200, created.text);
      assert.match(created.json.id, /^DLV-[0-9A-F]{32}$/, '128-bit link id');
      assert.match(created.json.pin, /^\d{8}$/);
      const meta = await req('GET', '/api/deliveries/public/' + created.json.id);
      assert.equal(meta.status, 200);
      assert.deepEqual(Object.keys(meta.json).sort(), ['expiresAt', 'id'],
        'pre-PIN metadata leaks nothing');
      const wrongPin = created.json.pin === '73928146' ? '11111111' : '73928146';
      for (let i = 0; i < 3; i++) {
        const bad = await req('POST', '/api/deliveries/public/' + created.json.id + '/verify',
          { body: { pin: wrongPin } });
        assert.equal(bad.status, 401);
      }
      const good = await req('POST', '/api/deliveries/public/' + created.json.id + '/verify',
        { body: { pin: created.json.pin } });
      assert.equal(good.status, 200, good.text);
      const replay = await req('POST', '/api/deliveries/public/' + created.json.id + '/verify',
        { body: { pin: created.json.pin } });
      assert.notEqual(replay.status, 200, 'single-open link cannot replay');
      const reissue = await req('POST', '/api/deliveries', {
        token: sci.token,
        body: { channel: 'whatsapp', recipient: '0244000000', reportRef: 'RPT-1', patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1' }
      });
      assert.equal(reissue.status, 200, reissue.text);
      const oldMeta = await req('GET', '/api/deliveries/public/' + created.json.id);
      assert.equal(oldMeta.status, 403, 'reissue revokes the earlier link');
    });

    await t.test('DICOM traversal + polyglot uploads are refused', async () => {
      const html = new Blob(['<html><script>alert(1)</script></html>'], { type: 'text/html' });
      const form = new FormData();
      form.append('file', html, 'x.html');
      form.append('studyId', '../../shared');
      const traversal = await req('POST', '/api/dicom/upload', { token: rad.token, form });
      assert.notEqual(traversal.status, 201, traversal.text);
      assert.ok(!fs.existsSync(path.join(BACKEND, '..', 'shared', 'x.html')));
      const form2 = new FormData();
      form2.append('file', new Blob(['<html>not dicom</html>'], { type: 'application/dicom' }), 'evil.dcm');
      const polyglot = await req('POST', '/api/dicom/upload', { token: admin.token, form: form2 });
      assert.equal(polyglot.status, 400, polyglot.text);
    });

    await t.test('imaging upload sniffs content; HTML rejected, PNG-as-.html canonicalised', async () => {
      const study = await req('POST', '/api/imaging/studies', {
        token: rad.token,
        body: { patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1', modality: 'XR', studyDescription: 'X-Ray Chest PA' }
      });
      assert.equal(study.status, 201, study.text);
      const studyId = study.json.id || (study.json.study && study.json.study.id);
      assert.ok(studyId);
      const checklist = await req('PUT', '/api/imaging/studies/' + studyId + '/safety-checklist', {
        token: rad.token,
        body: { identityConfirmed: true, examConfirmed: true, pregnancyStatus: 'not_applicable' }
      });
      assert.equal(checklist.status, 200, checklist.text);
      const htmlForm = new FormData();
      htmlForm.append('file', new Blob(['<script>alert(1)</script>'], { type: 'image/png' }), 'x.png');
      htmlForm.append('category', 'image');
      const htmlUp = await req('POST', '/api/imaging/studies/' + studyId + '/files',
        { token: rad.token, form: htmlForm });
      assert.equal(htmlUp.status, 415, htmlUp.text);
      const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(64, 7)
      ]);
      const pngForm = new FormData();
      pngForm.append('file', new Blob([png], { type: 'text/html' }), 'evil.html');
      pngForm.append('category', 'image');
      const pngUp = await req('POST', '/api/imaging/studies/' + studyId + '/files',
        { token: rad.token, form: pngForm });
      assert.equal(pngUp.status, 201, pngUp.text);
      assert.equal(pngUp.json.mimeType || pngUp.json.mime_type, 'image/png');
      assert.ok(!String(pngUp.json.storageKey || pngUp.json.storage_key || '').endsWith('.html'),
        'stored extension is canonical, never attacker-chosen');
    });

    await t.test('race: double refund approval completes exactly once', async () => {
      const created = await req('POST', '/api/refunds', {
        token: bill.token,
        body: { patientId: 'PAT-SEC-1', visitId: 'VIS-SEC-1', kind: 'refund', amount: 40, reason: 'Demo partial refund' }
      });
      assert.equal(created.status, 201, created.text);
      const refundId = created.json.id;
      const [a, b] = await Promise.all([
        req('POST', '/api/refunds/' + refundId + '/approve', { token: admin.token, body: {} }),
        req('POST', '/api/refunds/' + refundId + '/approve', { token: admin2.token, body: {} })
      ]);
      const statuses = [a.status, b.status].sort();
      assert.equal(statuses[0], 200, a.text + ' / ' + b.text);
      assert.equal(statuses[1], 409, 'second approval must conflict');
      const money = await req('GET', '/api/refunds/visit/PAT-SEC-1/VIS-SEC-1', { token: bill.token });
      assert.equal(Number(money.json.refundedTotal), 40, 'refunded once, not twice');
      assert.equal(Number(money.json.paid), 60);
    });

    await t.test('brute force: parallel wrong passwords lock the account', async () => {
      const attempts = await Promise.all(Array.from({ length: 6 }, () =>
        req('POST', '/api/auth/login', { body: { email: 'bill@demo.local', password: 'WrongPass!9999' } })));
      assert.ok(attempts.every(r => r.status === 401 || r.status === 403 || r.status === 429));
      const correct = await req('POST', '/api/auth/login', {
        body: { email: 'bill@demo.local', password: PASSWORDS.billing }
      });
      assert.notEqual(correct.status, 200, 'locked account refuses even the right password');
      const overview = await req('GET', '/api/security/overview', { token: admin.token });
      assert.equal(overview.status, 200);
      const locked = (overview.json.lockedAccounts || []).find(a => a.email === 'bill@demo.local');
      assert.ok(locked, 'lockout visible on security dashboard');
      const unlock = await req('POST', '/api/security/accounts/' + locked.id + '/unlock',
        { token: admin.token, body: {} });
      assert.equal(unlock.status, 200, unlock.text);
      const relogin = await req('POST', '/api/auth/login', {
        body: { email: 'bill@demo.local', password: PASSWORDS.billing }
      });
      assert.equal(relogin.status, 200, relogin.text);
    });

    await t.test('backup download needs step-up and is AES-GCM encrypted', async () => {
      const freshAdmin2 = await req('POST', '/api/auth/login', {
        body: { email: 'admin2@demo.local', password: PASSWORDS.admin2 }
      });
      admin2.token = freshAdmin2.json.token;
      const noStep = await req('GET', '/api/backup/download', { token: admin2.token });
      assert.equal(noStep.status, 403);
      assert.equal(noStep.json.error, 'step_up_required');
      const step = await req('POST', '/api/auth/step-up', {
        token: admin.token, body: { password: PASSWORDS.admin }
      });
      assert.equal(step.status, 200);
      let dl = await req('GET', '/api/backup/download', { token: admin.token });
      if (dl.status === 202) {
        // v8.9.23 second-admin approval for backup download.
        await req('POST', '/api/auth/step-up', {
          token: admin2.token, body: { password: PASSWORDS.admin2 }
        });
        const approve = await req('POST',
          '/api/security/approvals/' + dl.json.approvalId + '/approve',
          { token: admin2.token, body: {} });
        assert.equal(approve.status, 200, approve.text);
        dl = await req('GET', '/api/backup/download', {
          token: admin.token, headers: { 'x-approval-id': dl.json.approvalId }
        });
      }
      assert.equal(dl.status, 200);
      assert.equal(dl.buf.subarray(0, 5).toString(), 'LCBK1', 'encrypted envelope');
      process.env.BACKUP_ENCRYPTION_KEY = BACKUP_KEY;
      const sec = require('../utils/security');
      const plain = sec.decryptBackup(dl.buf);
      assert.ok(plain.subarray(0, 6).toString() === 'SQLite', 'decrypts to the database');
      process.env.BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
      assert.throws(() => sec.decryptBackup(dl.buf), 'wrong key cannot decrypt');
      process.env.BACKUP_ENCRYPTION_KEY = BACKUP_KEY;
      // CSV formula injection + sniffing units.
      assert.equal(sec.csvSafeCell('=2+5'), "'=2+5");
      assert.equal(sec.csvSafeCell('@SUM(A1)'), "'@SUM(A1)");
      assert.equal(sec.sniffBuffer(Buffer.from('<html>')), null);
    });

    await t.test('MFA enrolment, challenge, recovery-code single use', async () => {
      const start = await req('POST', '/api/auth/mfa/enroll/start', { token: admin.token, body: { password: PASSWORDS.admin } }); // v8.9.50
      assert.equal(start.status, 200, start.text);
      const confirm = await req('POST', '/api/auth/mfa/enroll/confirm', {
        token: admin.token, body: { code: totpCode(start.json.secret) }
      });
      assert.equal(confirm.status, 200, confirm.text);
      assert.equal(confirm.json.recoveryCodes.length, 8);
      const recovery = confirm.json.recoveryCodes[0];
      const recovery2 = confirm.json.recoveryCodes[1];
      await req('POST', '/api/auth/logout', { token: admin.token, body: {} });
      const challenge = await req('POST', '/api/auth/login', {
        body: { email: 'admin@demo.local', password: PASSWORDS.admin }
      });
      assert.equal(challenge.json.mfaRequired, true, 'password alone no longer enough');
      const badCode = await req('POST', '/api/auth/mfa/verify', {
        token: challenge.json.token, body: { code: '000000' === totpCode(start.json.secret) ? '111111' : '000000' }
      });
      assert.equal(badCode.status, 401);
      const good = await req('POST', '/api/auth/mfa/verify', {
        token: challenge.json.token, body: { code: recovery }
      });
      assert.equal(good.status, 200, good.text);
      admin.token = good.json.token;
      await req('POST', '/api/auth/logout', { token: admin.token, body: {} });
      const challenge2 = await req('POST', '/api/auth/login', {
        body: { email: 'admin@demo.local', password: PASSWORDS.admin }
      });
      const replay = await req('POST', '/api/auth/mfa/verify', {
        token: challenge2.json.token, body: { code: recovery }
      });
      assert.equal(replay.status, 401, 'recovery code cannot be replayed');
      const good2 = await req('POST', '/api/auth/mfa/verify', {
        token: challenge2.json.token, body: { code: recovery2 }
      });
      assert.equal(good2.status, 200, good2.text);
      admin.token = good2.json.token;
    });

    await t.test('audit chain verifies, then detects direct tampering', async () => {
      const verify = await req('POST', '/api/security/audit/verify', { token: admin.token, body: {} });
      assert.equal(verify.status, 200, verify.text);
      assert.equal(verify.json.ok, true, JSON.stringify(verify.json));
      assert.ok(verify.json.chained > 10, 'chained rows present');

      await stopServer();
      const tamper = spawnSync('python3', ['-c',
        'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); ' +
        "c.execute(\"UPDATE audit_log SET note='tampered' WHERE audit_id=(SELECT MAX(audit_id) FROM audit_log WHERE entry_hash IS NOT NULL)\"); " +
        'c.commit()', dbPath], { encoding: 'utf8' });
      assert.equal(tamper.status, 0, tamper.stderr);
      startServer();
      await waitHealthy();
      const relogin = await req('POST', '/api/auth/login', {
        body: { email: 'admin2@demo.local', password: PASSWORDS.admin2 }
      });
      assert.equal(relogin.status, 200, relogin.text);
      const verify2 = await req('POST', '/api/security/audit/verify',
        { token: relogin.json.token, body: {} });
      assert.equal(verify2.json.ok, false, 'tampered audit row detected');
      assert.ok(verify2.json.broken.length >= 1);
    });
  } finally {
    await stopServer();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
