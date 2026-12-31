// v8916-receipt-sizes.test.js — Jacob point 7 (2026-12-29):
// "Receipt printing should offer A4/A5/A6, thermal sizes and
// custom size." Billing/receipt printing must offer A4, A5, A6,
// Thermal 58mm, Thermal 80mm and Custom width/height in mm
// (validated), portrait/landscape where sensible, a live preview
// scaled to the paper, facility branding and clear receipt
// number/amounts/balance/payment method at every size, a thermal
// single-column cut-friendly layout, and the chosen size
// persisted as a harmless preference. The established
// two-different-patients-on-one-A4-sheet option keeps working.
// Fictional data only; no server needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('receipt engine: presets, custom bounds, @page, preference, controls, preview', () => {
  const receipts = read('shared/labcore-receipts.js');
  for (const id of ['a4-2up', 'a4', 'a5', 'a5-2up', 'a6', '58mm', '80mm', 'custom']) {
    assert.ok(receipts.includes("'" + id + "'"), 'preset ' + id + ' exists');
  }
  for (const label of ['Thermal 58mm', 'Thermal 80mm', 'Custom size',
    'two patients on one sheet']) {
    assert.ok(receipts.includes(label), 'label: ' + label);
  }
  // Custom dimensions validated to sensible bounds.
  assert.ok(receipts.includes('PAPER_MIN_MM = 40'), 'custom minimum 40mm');
  assert.ok(receipts.includes('PAPER_MAX_MM = 420'), 'custom maximum 420mm');
  assert.ok(receipts.includes('between '), 'plain bounds error');
  assert.ok(receipts.includes('Enter a custom width and height'),
    'plain missing-dimensions error');
  // Orientation where sensible; thermal/two-up fixed.
  assert.ok(receipts.includes("'landscape'"), 'landscape supported');
  assert.ok(receipts.includes('Orientation is fixed for thermal rolls'),
    'orientation disabled where it does not apply');
  // @page size per preset/custom, thermal roll length auto.
  assert.ok(receipts.includes('pageSizeCss'), 'page size derived from spec');
  assert.ok(receipts.includes("'mm auto'"), 'thermal @page length auto');
  assert.ok(receipts.includes('@page { size: A4 portrait'),
    'two-on-A4 keeps its A4 portrait @page');
  assert.ok(receipts.includes('@page { size: 297mm 210mm'),
    'A5 two-on-A4 is an A4 landscape sheet');
  assert.ok(receipts.includes('lc-th-cut'), 'thermal cut line');
  assert.ok(receipts.includes('lc-receipt-compact'), 'compact sheet layout (A5)');
  assert.ok(receipts.includes('lc-receipt-narrow'), 'narrow sheet layout (A6)');
  // Chosen size persists as a harmless preference only. The key
  // must survive labcore-storage-guard (which keeps sensitive
  // keys memory-only) without storing anything sensitive.
  assert.ok(receipts.includes("PAPER_PREF_KEY = 'printPaperPreference'"),
    'harmless preference key');
  assert.ok(!/receipt|patient|invoice|pin|token/i.test('printPaperPreference'),
    'preference key carries no sensitive marker');
  assert.ok(!/^(hms_|labcore_|lc_)/.test('printPaperPreference'),
    'preference key is not guard-blocked, so it really persists');
  assert.ok(receipts.includes('lcSaveReceiptPaperPref'), 'preference saver');
  assert.ok(receipts.includes('lcReceiptPaperPref'), 'preference reader');
  assert.ok(receipts.includes('keepPaperPref'),
    'two-on-A4 one-off does not overwrite the usual size');
  // Shared controls + scaled live preview; errors via lcToast
  // (top layer, above modals).
  assert.ok(receipts.includes('lcReceiptPaperControlsHTML'), 'controls markup');
  assert.ok(receipts.includes('lcBindReceiptPaperControls'), 'controls binder');
  assert.ok(receipts.includes("prefix + 'Pick'"),
    "select id is prefix+'Pick' (Billing keeps #receiptPaperPick)");
  assert.ok(receipts.includes("prefix + 'Orientation'"), 'orientation control');
  assert.ok(receipts.includes("prefix + 'CustomW'"), 'custom width input');
  assert.ok(receipts.includes("prefix + 'CustomH'"), 'custom height input');
  assert.ok(receipts.includes('lcRenderReceiptPreview'), 'live preview');
  assert.ok(receipts.includes("page.style.transform = 'scale('"),
    'preview scaled to fit');
  assert.ok(receipts.includes('96 / 25.4'), 'preview at real paper width (mm to px)');
  assert.ok(receipts.includes('flex-wrap:wrap'), 'controls wrap on phone widths');
  assert.ok(receipts.includes('window.lcToast(spec.error'),
    'invalid size refused via top-layer toast');
  // Two different patients on one A4 sheet still works.
  assert.ok(receipts.includes('lcPrintTwoReceipts'), 'two-receipt print kept');
  assert.ok(receipts.includes('secondReceipt'), 'second patient on the sheet');
  assert.ok(receipts.includes('Cut here'), 'cut line between the two receipts');
});

test('billing: paper pick, reprint list, receipt modal preview', () => {
  const billing = read('billing.html');
  assert.ok(billing.includes('id="receiptPaperPick"'), 'receiptPaperPick kept');
  for (const value of ['a4', 'a5', 'a6', '58mm', '80mm', 'custom']) {
    assert.ok(billing.includes('value="' + value + '"'),
      'billing one-person paper option ' + value);
  }
  assert.ok(!billing.includes('value="a4-2up"'),
    'two-patient paper is not a normal single-reprint option');
  assert.ok(billing.includes("lcBindReceiptPaperControls('receiptPaper'"),
    'reprint-list controls bound (orientation + custom added)');
  assert.ok(billing.includes('id="receiptPaperPreview"'), 'reprint-list preview');
  assert.ok(billing.includes('updateReceiptPaperPreview'), 'preview updates live');
  assert.ok(billing.includes('billingPaperOpts(true)'),
    'reprint validates the chosen size');
  assert.ok(billing.includes('window.lcPrintReceipt(Object.assign({}, r, { isReprint: true }), opts)'),
    'reprint prints through the receipt engine at the chosen size');
  assert.ok(!billing.includes("window.lcPrint('receipt'"),
    'broken lcPrint reprint path gone');
  assert.ok(billing.includes('printSelectedReceipts'),
    'two-patients-on-one-A4 button kept');
  assert.ok(billing.includes('lcPrintTwoReceipts(a, b)'),
    'two selected receipts print together on A4');
  // Receipt modal after payment: controls + live preview, prints
  // at the chosen size instead of hard-coded A4 half page.
  assert.ok(billing.includes("lcReceiptPaperControlsHTML('modalPaper')"),
    'modal paper controls');
  assert.ok(billing.includes('id="receiptModalPreview"'), 'modal live preview');
  assert.ok(billing.includes('lcRenderReceiptPreview'), 'modal preview rendered');
  assert.ok(billing.includes('modalPaper.get(true)'),
    'modal print validates the chosen size');
  assert.ok(!billing.includes("lcPrintReceipt(receipt, 'a4-2up')"),
    'modal no longer hard-codes A4 half page');
});

test('receipts archive: reprint modal offers every size with preview', () => {
  const page = read('receipts.html');
  assert.ok(page.includes('id="reprintPaperControls"'), 'controls host');
  assert.ok(page.includes("lcReceiptPaperControlsHTML('reprintPaper')"),
    'archive paper controls rendered');
  assert.ok(page.includes("lcBindReceiptPaperControls('reprintPaper'"),
    'archive controls bound');
  assert.ok(page.includes('id="reprintPreview"'), 'archive live preview');
  assert.ok(page.includes('renderReprintPreview'), 'preview updates live');
  assert.ok(page.includes('reprintPaper.get(true)'),
    'reprint validates the chosen size');
  assert.ok(page.includes('lcReprintReceipt(pendingReceiptNumber, opts'),
    'reprint prints at the chosen size');
  assert.ok(!page.includes('size-choice'), 'old three-size picker replaced');
  assert.ok(page.includes('overflow-x: hidden'), 'modal never scrolls sideways');
});

test('print engine receipt template: same sizes, alias, clear totals', () => {
  const print = read('shared/labcore-print.js');
  assert.ok(print.includes("'58mm'"), 'thermal 58mm in print template');
  assert.ok(print.includes("'80mm'"), 'thermal 80mm in print template');
  assert.ok(print.includes('currentReceiptSpec'), 'spec-driven receipt paper');
  assert.ok(print.includes("localStorage.getItem('printPaperPreference')"),
    'print template honours the saved size preference');
  assert.ok(print.includes('@page { size: \' + spec.pageSizeCss'),
    '@page set from the chosen size');
  assert.ok(print.includes('window.lcPrint              = lcPrintOpen'),
    'lcPrint alias for older invoice callers');
  assert.ok(print.includes('r-thermal-cut'), 'thermal cut-friendly end');
  assert.ok(print.includes('a5-2up-sheet'), 'A5 two-on-A4 sheet');
  assert.ok(print.includes('Balance Remaining'), 'balance always shown');
  assert.ok(print.includes('Payment Method'), 'payment method always shown');
  assert.ok(print.includes('window.__lcPrintStyles = css'),
    'print-preview modal gets the current print styles');
});

// Functional check of the receipt engine with fictional data:
// every size renders branding, receipt number, amounts, balance
// and payment method, with the right @page; custom bounds are
// enforced; the preference round-trips storing only paper fields.
function loadReceiptEngine() {
  const store = {};
  const sandbox = {
    console,
    localStorage: {
      getItem: k => (k in store ? store[k] : null),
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
  sandbox.window.lcSettings = {
    get: () => ({
      facilityName: 'Demo Diagnostic Centre',
      phonePrimary: '0244000000',
      addressLine1: '1 Demo Street'
    })
  };
  vm.createContext(sandbox);
  vm.runInContext(read('shared/labcore-receipts.js'), sandbox);
  return { sandbox, store };
}

const DEMO_RECEIPT = {
  receiptNumber: 'RCP-DEMO-1', patientName: 'Demo Patient',
  patientId: 'PAT-DEMO', visitId: 'VIS-DEMO', patientSex: 'Female',
  patientMobile: '0244000000', service: 'Laboratory',
  printedAt: '2026-12-29T10:00:00.000Z', printedBy: 'Demo Cashier',
  items: [
    { item: 'Full Blood Count (FBC)', amount: 150 },
    { item: 'X-Ray Chest PA', amount: 50 }
  ],
  totalCharged: 200, previousPaid: 80, amountPaid: 40,
  balanceRemaining: 80, paymentMethod: 'Mobile Money',
  paymentNote: 'REF-DEMO'
};

test('every size renders clearly with the right @page (fictional receipt)', () => {
  const { sandbox } = loadReceiptEngine();
  const cases = [
    ['a4-2up', 210, 297, 'A4 portrait'],
    ['a4', 210, 297, '210mm 297mm'],
    [{ paper: 'a4', orientation: 'landscape' }, 297, 210, '297mm 210mm'],
    ['a5', 148, 210, '148mm 210mm'],
    [{ paper: 'a5', orientation: 'landscape' }, 210, 148, '210mm 148mm'],
    ['a5-2up', 297, 210, '297mm 210mm'],
    ['a6', 105, 148, '105mm 148mm'],
    [{ paper: 'a6', orientation: 'landscape' }, 148, 105, '148mm 105mm'],
    ['58mm', 58, null, '58mm auto'],
    ['80mm', 80, null, '80mm auto'],
    [{ paper: 'custom', customWidthMm: 100, customHeightMm: 150 }, 100, 150, '100mm 150mm'],
    [{ paper: 'custom', customWidthMm: 70, customHeightMm: 200 }, 70, 200, '70mm 200mm']
  ];
  for (const [size, w, h, page] of cases) {
    const spec = sandbox.lcReceiptPaperSpec(size);
    assert.equal(spec.valid, true, JSON.stringify(size) + ' valid');
    assert.equal(spec.widthMm, w, JSON.stringify(size) + ' width');
    assert.equal(spec.heightMm, h, JSON.stringify(size) + ' height');
    const html = sandbox.lcBuildReceiptHTML(DEMO_RECEIPT, size);
    for (const needle of ['Demo Diagnostic Centre', 'RCP-DEMO-1',
      'Demo Patient', '200.00', '40.00', '80.00', 'Mobile Money']) {
      assert.ok(html.includes(needle),
        JSON.stringify(size) + ' shows ' + needle);
    }
    const css = sandbox.lcReceiptStyles(size);
    assert.ok(css.includes('@page { size: ' + page),
      JSON.stringify(size) + ' @page ' + page);
  }
  // Thermal is single-column with a cut line; narrow custom too.
  for (const size of ['58mm', '80mm',
    { paper: 'custom', customWidthMm: 70, customHeightMm: 200 }]) {
    const html = sandbox.lcBuildReceiptHTML(DEMO_RECEIPT, size);
    assert.ok(html.includes('lc-receipt-thermal'), 'thermal layout');
    assert.ok(html.includes('lc-th-cut'), 'cut-friendly end');
  }
  // v8.9.29: a single receipt never duplicates as a COPY.
  assert.ok(!sandbox.lcBuildReceiptHTML(DEMO_RECEIPT, 'a5-2up').includes('COPY'),
    'A5 two-on-A4 single has no duplicate copy');
});

test('custom size validation and preference persistence', () => {
  const { sandbox, store } = loadReceiptEngine();
  for (const bad of [
    { paper: 'custom' },
    { paper: 'custom', customWidthMm: 39, customHeightMm: 100 },
    { paper: 'custom', customWidthMm: 100, customHeightMm: 421 },
    { paper: 'custom', customWidthMm: 'wide', customHeightMm: 100 }
  ]) {
    const spec = sandbox.lcReceiptPaperSpec(bad);
    assert.equal(spec.valid, false, JSON.stringify(bad) + ' refused');
    assert.ok(spec.error.length > 0, 'plain error given');
    assert.equal(sandbox.lcSaveReceiptPaperPref(bad), false,
      'invalid size is not saved as the preference');
  }
  assert.equal(sandbox.lcReceiptPaperSpec(
    { paper: 'custom', customWidthMm: 40, customHeightMm: 420 }).valid, true,
    'boundary sizes 40mm and 420mm accepted');

  assert.equal(sandbox.lcSaveReceiptPaperPref(
    { paper: 'custom', customWidthMm: 120, customHeightMm: 180 }), true);
  const saved = JSON.parse(store.printPaperPreference);
  assert.deepEqual(Object.keys(saved).sort(),
    ['customHeightMm', 'customWidthMm', 'orientation', 'paper'],
    'preference stores paper fields only — no patient/receipt data');
  const pref = sandbox.lcReceiptPaperPref();
  assert.equal(pref.paper, 'custom', 'preference round-trips (paper)');
  assert.equal(pref.orientation, 'portrait', 'preference round-trips (orientation)');
  assert.equal(pref.customWidthMm, 120, 'preference round-trips (width)');
  assert.equal(pref.customHeightMm, 180, 'preference round-trips (height)');
  // No size argument means the last chosen size.
  assert.ok(sandbox.lcBuildReceiptHTML(DEMO_RECEIPT).includes('lc-receipt-custom'),
    'default print size follows the saved preference');
});

test('two different patients on one A4 sheet still works', () => {
  const { sandbox } = loadReceiptEngine();
  const top = Object.assign({}, DEMO_RECEIPT, {
    secondReceipt: Object.assign({}, DEMO_RECEIPT, {
      receiptNumber: 'RCP-DEMO-2', patientName: 'Second Demo Patient'
    })
  });
  const html = sandbox.lcBuildReceiptHTML(top, 'a4-2up');
  assert.ok(html.includes('RCP-DEMO-1'), 'first patient on the sheet');
  assert.ok(html.includes('RCP-DEMO-2'), 'second patient on the sheet');
  assert.ok(html.includes('Second Demo Patient'), 'second patient named');
  assert.ok(html.includes('Cut here'), 'cut line between them');
  const single = sandbox.lcBuildReceiptHTML(DEMO_RECEIPT, 'a4-2up');
  assert.ok(single.includes('lc-receipt-blank'),
    'single receipt leaves the bottom half blank for reuse');
});
