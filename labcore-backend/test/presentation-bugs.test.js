// Regression tests for the four bugs found in the 2026-12-24 client
// presentation run (fictional demo data only):
//   1. Secure-link PIN: backend issues 8 digits, viewer accepted only 6.
//   2. Fresh-browser pricing: registration showed GHS 0.00 until Price
//      Management had been visited (server prices never fetched).
//   3. Printed report header blanks (sex/age/visit/requested-by/
//      collected/specimen) when callers passed only a top-level visitId.
//   4. Specimen label preview clipping (checked statically here; the
//      visual fit is verified in the live walkthrough screenshots).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function storageStub() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k)
  };
}

test('delivery PIN contract is 8 digits end to end', () => {
  const backend = read('labcore-backend/routes/deliveries.js');
  assert.match(backend, /padStart\(8, '0'\)/, 'backend issues 8-digit PIN');

  const viewer = read('report-viewer.html');
  const boxes = viewer.match(/class="pin-digit"/g) || [];
  assert.equal(boxes.length, 8, 'viewer has 8 PIN boxes');
  assert.match(viewer, /pin\.length !== 8/, 'viewer requires 8 digits');
  assert.doesNotMatch(viewer, /6-digit PIN|all 6 digits/, 'no stale 6-digit copy in viewer');

  const delivery = read('shared/labcore-delivery.js');
  assert.doesNotMatch(delivery, /6-digit PIN/, 'channel messages say 8-digit');
  assert.match(delivery, /8-digit PIN/, 'channel messages mention 8-digit PIN');
});

test('pricing module auto-loads server prices on a fresh browser', async () => {
  const localStorage = storageStub(); // empty: brand-new browser profile
  const sandbox = {
    console,
    localStorage,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    document: { readyState: 'complete', addEventListener() {} }
  };
  sandbox.window = sandbox;
  sandbox.window.localStorage = localStorage;
  sandbox.window.dispatchEvent = () => true;
  sandbox.window.lcApiGetPrices = async () => ({
    services: {},
    labTests: {
      'Full Blood Count': { price: 60, name: 'Full Blood Count' },
      'Liver Function Test': { price: 120, name: 'Liver Function Test' },
      'Malaria RDT': { price: 30, name: 'Malaria RDT' }
    },
    imaging: { 'Abdominopelvic Ultrasound': { price: 200, name: 'Abdominopelvic Ultrasound' } },
    pharmacy: {}
  });
  vm.createContext(sandbox);
  vm.runInContext(read('shared/labcore-pricing.js'), sandbox);

  assert.ok(sandbox.window.lcPricesReady, 'auto-load promise exposed');
  await sandbox.window.lcPricesReady;
  assert.equal(sandbox.window.lcGetLabTestPrice('Full Blood Count', 0), 60);
  assert.equal(sandbox.window.lcGetLabTestPrice('Liver Function Test', 0), 120);
  assert.equal(sandbox.window.lcGetLabTestPrice('Malaria RDT', 0), 30);
  assert.equal(sandbox.window.lcGetImagingPrice('Abdominopelvic Ultrasound', 0), 200);

  // Registration / consultation await prices explicitly. The income
  // report no longer prices anything in the browser (v6): its figures
  // come from the server income API.
  assert.match(read('shared/pages/patient-registration.js'), /lcEnsurePricesLoaded/);
  assert.match(read('consultation.html'), /requests\.html/); // v8.9.18 consultation removed
  assert.match(read('income-report.html'), /\/income\/summary/);
});

test('printed standard report header populates from patient encounters', () => {
  const localStorage = storageStub();
  const sandbox = { console, localStorage };
  sandbox.window = sandbox;
  sandbox.window.localStorage = localStorage;
  sandbox.window.lcAgeFromDob = () => 34;
  vm.createContext(sandbox);
  vm.runInContext(read('shared/labcore-print.js'), sandbox);

  const patient = {
    id: 'LC-DEMO-1', fullName: 'Ama Serwaa (Demo)', sex: 'Female', dob: '1992-01-01',
    encounters: [{
      visitId: 'LC-VISIT-1', consultant: 'Dr. Kyei (Demo)',
      date: '2026-12-24', collectedAt: '2026-12-24T09:15:00.000Z'
    }]
  };
  const orders = [
    { item: 'Full Blood Count', specimenId: 'SP-DEMO-0101', results: {}, validatedBy: 'Scientist B' },
    { item: 'Liver Function Test', specimenId: 'SP-DEMO-0102', results: {}, validatedBy: 'Scientist B' }
  ];
  // Caller shape that used to blank the header: top-level visitId, no encounter.
  const html = sandbox.window.lcPrintBuildHtml('standard', { patient, visitId: 'LC-VISIT-1', orders });
  for (const expected of ['Ama Serwaa (Demo)', 'LC-DEMO-1', 'Female', '34 yrs',
    'LC-VISIT-1', 'Dr. Kyei (Demo)', 'SP-DEMO-0101, SP-DEMO-0102']) {
    assert.ok(html.includes(expected), 'header includes ' + expected);
  }
  assert.doesNotMatch(html, /<label>Collected<\/label><span>—<\/span>/, 'collected time populated');

  // Callers pass the full patient/encounter and the real template id.
  assert.doesNotMatch(read('results-ready.html'), /'lab-report'/);
  assert.doesNotMatch(read('shared/pages/result-entry.js'), /'lab-report'/);
});

test('label preview reserves scaled space and barcode uses template height', () => {
  const designer = read('label-designer.html');
  assert.match(designer, /previewScale/, 'preview scale is explicit');
  assert.match(designer, /stage\.style\.margin/, 'scaled layout space reserved');
  assert.match(designer, /minHeight = \(scaledH \+ 60\)/, 'stage height fits scaled label');
  assert.doesNotMatch(designer, /height: 44/, 'no fixed 44px barcode overflowing 30mm label');
  assert.match(designer, /barcodeHeightMm \|\| 8/, 'barcode height from template mm');
});

test('two different patients receipts print on one A4 sheet', () => {
  const receipts = read('shared/labcore-receipts.js');
  assert.match(receipts, /a4-2up/);
  assert.match(receipts, /lcPrintTwoReceipts/);
  assert.match(receipts, /secondReceipt/);
  assert.match(receipts, /Cut here/);
  assert.match(receipts, /@page \{ size: A4 portrait; margin: 0; \}/);
  assert.match(receipts, /height: 141mm/);
  assert.match(read('billing.html'), /printSelectedReceipts/);
  assert.match(read('billing.html'), /two patients on one A4/);
  assert.match(read('shared/labcore-settings.js'), /receiptPaper: 'a4-2up'/);
});
