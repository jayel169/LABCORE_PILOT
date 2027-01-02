// v8.9.49 — Jacob chose A5 as the default receipt size (2027-01-02).
// Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');

const root = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8949-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8949.sqlite');
const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      req.user = { id: 'test-admin', name: 'Test Admin', role: 'admin' };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next() : res.status(403).json({ error: 'Forbidden' });
    }
  }
};
const { migrateReceiptDefaultToA5, RECEIPT_DEFAULT_MARKER } =
  require('../utils/receipt-default');
const app = express();
app.use(express.json());
app.use('/api/settings', require('../routes/settings'));
let server; let baseUrl;

async function facility() {
  const row = await db.prepare("SELECT value FROM settings WHERE key='facility'").get();
  return row ? JSON.parse(row.value) : null;
}
async function setFacility(value) {
  await db.prepare("INSERT INTO settings (key,value) VALUES ('facility',?) " +
    'ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(JSON.stringify(value));
}
async function putSettings(body) {
  const res = await fetch(baseUrl + '/api/settings', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

test.before(async () => {
  await db.ready;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

test('fresh install migrates to A5 once with audit; restart does not reset', async () => {
  await db.prepare("DELETE FROM settings WHERE key='facility'").run();
  const first = await migrateReceiptDefaultToA5();
  assert.equal(first.migrated, true);
  let s = await facility();
  assert.equal(s.receiptPaper, 'a5');
  assert.equal(s.receiptWidth, '148mm');
  assert.equal(s.receiptHeight, '210mm');
  assert.equal(s.receiptPaperDefaultVersion, RECEIPT_DEFAULT_MARKER);
  const second = await migrateReceiptDefaultToA5();
  assert.equal(second.migrated, false);
  const audits = await db.prepare(
    "SELECT * FROM audit_log WHERE event='settings.receipt_default_migrated'").all();
  assert.equal(audits.length, 1);
  assert.match(audits[0].note, /A5/);
});

test('upgraded A4/unset default becomes A5 once and preserves other settings', async () => {
  await setFacility({ facilityName: 'Demo Centre', receiptPaper: 'a4', payEnforce: false });
  const result = await migrateReceiptDefaultToA5();
  assert.equal(result.migrated, true);
  const s = await facility();
  assert.equal(s.receiptPaper, 'a5');
  assert.equal(s.facilityName, 'Demo Centre');
  assert.equal(s.payEnforce, false);
  assert.equal(s.receiptPaperDefaultVersion, RECEIPT_DEFAULT_MARKER);
});

test('admin later A6/A4 choice persists; marker cannot be forged or removed', async () => {
  let r = await putSettings({ receiptPaper: 'a6', receiptPaperDefaultVersion: 'forged' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.settings.receiptPaper, 'a6');
  assert.equal(r.body.settings.receiptPaperDefaultVersion, RECEIPT_DEFAULT_MARKER);
  let result = await migrateReceiptDefaultToA5();
  assert.equal(result.migrated, false);
  assert.equal((await facility()).receiptPaper, 'a6', 'restart keeps admin A6');

  r = await putSettings({ receiptPaper: 'a4' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  result = await migrateReceiptDefaultToA5();
  assert.equal(result.migrated, false);
  assert.equal((await facility()).receiptPaper, 'a4', 'restart keeps admin A4');

  r = await putSettings({ receiptPaper: 'a4-2up' });
  assert.equal(r.status, 400, 'two-up can never become normal facility default');
  assert.equal((await facility()).receiptPaper, 'a4');
});

function loadReceipts(stored, settings) {
  const store = Object.assign({}, stored || {});
  const sandbox = {
    console, Date, JSON, Math, Number, String, Array, Object,
    localStorage: {
      getItem: k => Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null,
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; }
    },
    document: {
      getElementById: () => null,
      querySelectorAll: () => [],
      head: { appendChild() {} },
      createElement: () => ({ style: {}, setAttribute() {} })
    },
    addEventListener() {}
  };
  sandbox.window = sandbox;
  sandbox.window.lcSettings = { get: () => Object.assign({}, settings || {}) };
  vm.createContext(sandbox);
  vm.runInContext(read('shared/labcore-receipts.js'), sandbox);
  return { sandbox, store };
}

test('facility A5 defeats stale device A4; explicit other sizes still exact', () => {
  let { sandbox, store } = loadReceipts(
    { printPaperPreference: JSON.stringify({ paper: 'a4', orientation: 'portrait' }) },
    { receiptPaper: 'a5', receiptWidth: '148mm', receiptHeight: '210mm' });
  assert.equal(sandbox.lcReceiptPaperPref().paper, 'a5');
  assert.equal(JSON.parse(store.printPaperPreference).paper, 'a5',
    'stale device A4 overwritten by facility default');
  assert.equal(sandbox.lcReceiptPaperSpec('a4').pageSizeCss, '210mm 297mm');
  assert.equal(sandbox.lcReceiptPaperSpec('a5').pageSizeCss, '148mm 210mm');
  assert.equal(sandbox.lcReceiptPaperSpec('a6').pageSizeCss, '105mm 148mm');
  assert.equal(sandbox.lcReceiptPaperSpec('58mm').widthMm, 58);
  assert.equal(sandbox.lcReceiptPaperSpec('80mm').widthMm, 80);

  ({ sandbox } = loadReceipts(
    { printPaperPreference: JSON.stringify({ paper: 'a4' }) },
    { receiptPaper: 'a6' }));
  assert.equal(sandbox.lcReceiptPaperPref().paper, 'a6',
    'later admin facility choice opens everywhere');

  ({ sandbox } = loadReceipts({}, {}));
  assert.equal(sandbox.lcReceiptPaperPref().paper, 'a5', 'unset defaults A5');
  ({ sandbox } = loadReceipts({}, { receiptPaper: 'a4-2up' }));
  assert.equal(sandbox.lcReceiptPaperPref().paper, 'a5',
    'legacy two-up neutralised to one-person A5');
});

test('all receipt entry points and Settings open from facility A5 default', () => {
  const billing = read('billing.html');
  const income = read('income-list.html');
  const receiptsPage = read('receipts.html');
  const settings = read('settings.html');
  const settingsJs = read('shared/labcore-settings.js');
  const print = read('shared/labcore-print.js');
  assert.match(billing, /<option value="a5" selected>A5 \(148 × 210mm\)/);
  assert.match(billing, /lcBindReceiptPaperControls\('receiptPaper'/);
  assert.match(billing, /lcReceiptPaperControlsHTML\('modalPaper'\)/);
  assert.match(income, /lcReceiptPaperControlsHTML\('ppPaper'\)/);
  assert.match(receiptsPage, /lcReceiptPaperControlsHTML\('reprintPaper'\)/);
  for (const page of [billing, income, receiptsPage]) {
    assert.match(page, /lcBindReceiptPaperControls/,
      'shared controls initialise from facility default');
    assert.doesNotMatch(page, /\{ paper: 'a4' \}/, 'no A4 fallback entry point');
  }
  assert.match(settings, /Default receipt paper \(one person\)/);
  assert.match(settings, /A5 unless an administrator changes it/);
  assert.match(settingsJs, /receiptPaper: 'a5'/);
  assert.match(settingsJs, /receiptPaperDefaultVersion: '8\.9\.49-a5'/);
  assert.match(print, /setting\('receiptPaper', 'a5'\)/);
  assert.doesNotMatch(print, /getItem\('printPaperPreference'\)/,
    'print fallback ignores stale device preference');
});

test('v8.9.49 preserves labels, no-image warning, breadcrumbs and version', () => {
  assert.equal(JSON.parse(read('package.json')).version, '8.9.50');
  assert.ok(read('service-worker.js').includes('labcore-v8.9.50'));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.50"));
  assert.ok(read('dashboard.html').includes('Receipts now open at A5 by default'));
  assert.ok(read('settings.html').includes('50 × 30 mm (standard)'));
  assert.ok(read('shared/labcore-imaging-sync.js').includes('No image attached'));
  assert.ok(read('shared/labcore-nav.js').includes('lc-breadcrumb'));
  assert.ok(read('labcore-backend/server.js').includes('migrateReceiptDefaultToA5'));
});

test('v8.9.49 phone/PC fluid layout: shell mount, no phantom offsets, no right blank', () => {
  const nav = read('shared/labcore-nav.js');
  const lively = read('shared/labcore-lively.js');
  const responsive = read('shared/labcore-responsive.css');
  const testConfig = read('shared/pages/test-configuration.css');
  // Breadcrumb mounts in the real shell, never greeting/overlay.
  assert.match(nav, /querySelector\('main\.main, \.main'\)/);
  assert.match(nav, /main:not\(\.workspace\):not\(\[hidden\]\)/);
  assert.doesNotMatch(nav, /querySelector\('main, \.main, \.content, \.page-content, \.app > div'\)/);
  assert.match(lively, /main\.content/);
  // Fluid width: no content cap, nested content no second offset.
  assert.match(responsive, /--lc-content-max:none/);
  assert.match(responsive, /body \.main \.content,body main \.content,body \.app \.content/);
  assert.match(responsive, /@media\(max-width:1024px\)/);
  assert.match(responsive, /\.lc-search-wrap input\{width:100%!important/);
  assert.doesNotMatch(read('shared/labcore-nav.css'), /lc-breadcrumb-bar \{ margin-left: 52px/);
  // Test Panels: fluid main, full search/filters/cards.
  assert.match(testConfig, /\.main\{margin-left:var\(--lc-sidebar-w,244px\);width:auto;max-width:none/);
  assert.match(testConfig, /#panelSearchInput\{flex:2 1 340px;width:auto;min-width:0;max-width:none/);
  assert.match(testConfig, /\.ranges-controls\{display:grid/);
  assert.match(testConfig, /\.unit-row\{display:grid/);
  assert.ok(read('dashboard.html').includes('Phone and PC layout fixed'));
});

test('v8.9.49 mini login: email prefilled, page preserved, MFA kept', () => {
  const ui = read('shared/labcore-ui.js');
  const auth = read('shared/labcore-auth.js');
  const api = read('shared/labcore-api.js');
  const guard = read('shared/labcore-storage-guard.js');
  assert.match(ui, /lcShowSessionLogin/);
  assert.match(ui, /id="lcLockEmail"[^>]*readonly/);
  assert.match(ui, /Sign in again/);
  assert.match(ui, /Use another account/);
  assert.match(ui, /Forgot password\?/);
  assert.match(ui, /mfaRequired/);
  assert.match(ui, /auth\/mfa\/verify/);
  assert.doesNotMatch(ui, /localStorage\.setItem\([^)]*pass/i);
  assert.match(api, /email: apiUser\.email/);
  assert.match(guard, /'name', 'email', 'id'/);
  assert.match(auth, /lcShowSessionLogin\('idle'\)/);
  assert.match(auth, /lcShowSessionLogin\('expired'\)/);
  assert.doesNotMatch(auth, /Session expired — please log in again/);
  assert.ok(read('dashboard.html').includes('Mini login on timeout'));
});

test('v8.9.49 uploaded documents print: PDF/image/DOCX/text direct, DOC/sheet honest', () => {
  const helper = read('shared/labcore-attachment-print.js');
  assert.match(helper, /lcPrintAttachment/);
  assert.match(helper, /docxHtml/);
  assert.match(helper, /Open this file to print it/);
  assert.match(helper, /credentials: 'same-origin'/);
  assert.match(read('shared/pages/result-entry.js'), /printPanelAttachment/);
  assert.match(read('shared/pages/result-entry.js'), /printParamAttachment/);
  assert.match(read('sonographer.html'), /lcBindAttachmentButtons/);
  assert.match(read('radiologist-console.html'), /lcBindAttachmentButtons/);
  assert.match(read('radiographer.html'), /Attached documents/);
  assert.match(read('dicom-viewer.html'), /btnPrintDicom/);
  assert.match(read('labcore-backend/routes/imaging.js'), /imaging\.file\.print_preview/);
  assert.ok(read('dashboard.html').includes('Uploaded documents can be printed'));
});

test('v8.9.49 clear also clears stock + stock requests, preserves catalogue/QC', () => {
  const clear = read('labcore-backend/utils/patient-clear.js');
  for (const t of ['stock_items', 'stock_movements', 'stock_requests']) {
    assert.ok(clear.split('PRESERVE_TABLES')[0].includes(t), t + ' in CLEAR_TABLES');
  }
  assert.ok(clear.includes('specimen_catalogue'));
  assert.ok(read('backup.html').includes('QC is not stock-linked'));
  const backup = read('backup.html');
  assert.ok(backup.includes('stock items:'));
  assert.ok(!backup.includes('Stock/pharmacy catalogues and quantities'));
});

test('v8.9.49 notifications clearable per user, tasks untouched', () => {
  const misc = read('labcore-backend/routes/misc.js');
  assert.match(misc, /notifications\/mark-all-read/);
  assert.match(misc, /notifications\/clear/);
  assert.match(misc, /notification_user_state/);
  const panel = read('shared/labcore-notifications.js');
  for (const label of ['Mark all as read', 'Clear read', 'Clear all', 'Action required', 'All clear']) {
    assert.ok(panel.includes(label), label);
  }
});

test('v8.9.49 specimen catalogue + price tag off + tube labels', () => {
  const config = read('labcore-backend/routes/config.js');
  assert.match(config, /specimen-catalogue/);
  assert.ok(config.includes('SST Tube') && config.includes('Pleural Fluid'));
  assert.match(config, /duplicate_entry/);
  const tc = read('test-configuration.html');
  assert.ok(tc.includes('Sample Types &amp; Containers'));
  assert.ok(tc.includes('+ Add new sample type'));
  assert.ok(read('shared/labcore-pricing.js').includes('labcore:prices-changed'));
  assert.ok(read('shared/pages/test-configuration.js').includes('labcore:prices-changed'));
  assert.ok(read('labcore-backend/utils/needs-pricing.js').includes('resolvePriceNeeded'));
  const labels = read('shared/labcore-labels.js');
  assert.ok(labels.includes('blood tube, default'));
  assert.ok(labels.includes('showSpecimenType: true'));
  assert.ok(labels.includes('showVisitId: false'));
});
