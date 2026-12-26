// shared/labcore-receipts.js
// LabCore Receipt Engine — save, lookup, print, reprint
(function () {
  'use strict';

  if (window.__lcReceiptsLoaded) return;
  window.__lcReceiptsLoaded = true;

  var STORAGE_KEY = 'labcore_receipts';
  var MAX_ENTRIES = 5000;

  /* =========================================================
     FACILITY — always read live from lcSettings
     Receipts reflect the CURRENT facility configuration.
     For reprints of historical receipts, the receipt record's
     `.facility` snapshot (if present) takes precedence so old
     receipts keep showing what the facility was at issue time.
     ========================================================= */
  function buildAddressString(s) {
    if (!s) return '';
    var parts = [];
    if (s.addressLine1) parts.push(s.addressLine1);
    if (s.addressLine2) parts.push(s.addressLine2);
    var loc = [s.city, s.region, s.country].filter(Boolean).join(', ');
    if (loc) parts.push(loc);
    return parts.join(', ');
  }

  function buildFacilityForReceipt(receiptRecord) {
    // 1. Prefer snapshot on the receipt record (historical accuracy)
    if (receiptRecord && receiptRecord.facility && receiptRecord.facility.name) {
      var snap = receiptRecord.facility;
      return {
        name:    snap.name || '',
        tagline: 'Laboratory Information System',
        address: snap.address || '',
        phone:   snap.phone || '',
        email:   snap.email || '',
        logoDataUrl: snap.logoDataUrl || '',
        directorName: snap.directorName || '',
        signatureDataUrl: snap.signatureDataUrl || '',
        footer:  snap.footer || 'Thank you for choosing our laboratory.',
        taxId:   ''
      };
    }

    // 2. Otherwise read live from lcSettings
    var s = (window.lcSettings && window.lcSettings.get) ? window.lcSettings.get() : {};

    return {
      name:    s.facilityName || 'Diagnostic Centre',
      tagline: 'Laboratory Information System',
      address: buildAddressString(s),
      phone:   [s.phonePrimary, s.phoneSecondary].filter(Boolean).join(' / '),
      email:   s.email || '',
      logoDataUrl: s.logoDataUrl || '',
      directorName: s.directorName || '',
      signatureDataUrl: s.signatureDataUrl || '',
      footer:  s.reportFooter || 'Thank you for choosing our laboratory.',
      taxId:   ''
    };
  }

  // Backwards-compatible API — returns the live facility object
  window.lcReceiptFacility = function (receiptRecord) {
    return buildFacilityForReceipt(receiptRecord);
  };

  // Kept for backward compat — writes into lcSettings instead of a local override
  window.lcReceiptSetFacility = function (opts) {
    if (!opts || typeof opts !== 'object') return;
    if (!window.lcSettings || !window.lcSettings.setAll) {
      console.warn('lcReceiptSetFacility: lcSettings not loaded');
      return;
    }
    var patch = {};
    if (opts.name)    patch.facilityName = opts.name;
    if (opts.address) patch.addressLine1 = opts.address;
    if (opts.phone)   patch.phonePrimary = opts.phone;
    if (opts.email)   patch.email = opts.email;
    if (opts.footer)  patch.reportFooter = opts.footer;
    window.lcSettings.setAll(patch);
  };

  /* =========================================================
     STORAGE
  ========================================================= */
  function loadAll() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); }
    catch (e) { return []; }
  }
  function saveAll(list) {
    if (list.length > MAX_ENTRIES) list = list.slice(list.length - MAX_ENTRIES);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)); return true; }
    catch (e) { return false; }
  }
  function actor() {
    var u = (window.lcGetUser && window.lcGetUser()) || null;
    return { name: (u && u.name) || 'Cashier' };
  }

  /* =========================================================
     RECEIPT NUMBER (v8.9.6: server-issued only)
     Receipt numbers are issued by the server — with the payment
     (billing) or by saving the receipt without a number
     (lcSaveReceiptAsync below). There is deliberately no local
     sequence any more: a browser counter reissues numbers after a
     refund, a cleared browser, or on a second computer, and IDs
     once issued are never reused.
  ========================================================= */

  /* =========================================================
     SAVE
  ========================================================= */
  // Cache/print a receipt whose number the server already issued
  // (e.g. the receipt returned with a payment). For a brand-new
  // receipt use lcSaveReceiptAsync, which omits the number and
  // uses the one the server returns.
  window.lcSaveReceipt = function (opts) {
    opts = opts || {};
    if (!String(opts.receiptNumber || '').trim()) {
      throw new Error('Receipt numbers are issued by the server — ' +
        'use lcSaveReceiptAsync (or the receipt returned with the payment).');
    }
    var now = new Date();
    var dateKey = now.toISOString().slice(0, 10).replace(/-/g, '');
    var built = { number: String(opts.receiptNumber).trim(),
      sequence: opts.sequence || null };

    // Snapshot the facility at issue time so reprints stay accurate
    var facilitySnapshot = (function () {
      var s = (window.lcSettings && window.lcSettings.get) ? window.lcSettings.get() : {};
      return {
        name:    s.facilityName || '',
        address: buildAddressString(s),
        phone:   [s.phonePrimary, s.phoneSecondary].filter(Boolean).join(' / '),
        email:   s.email || '',
        logoDataUrl: s.logoDataUrl || '',
        directorName: s.directorName || '',
        signatureDataUrl: s.signatureDataUrl || '',
        footer:  s.reportFooter || ''
      };
    })();

    var rec = {
      id: built.number,
      receiptNumber: built.number,
      sequence: built.sequence,
      dateKey: dateKey,
      printedAt: now.toISOString(),
      printedBy: actor().name,

      // Facility snapshot at issue time
      facility: facilitySnapshot,

      // Patient
      patientId: opts.patientId || '',
      patientName: opts.patientName || '',
      patientMobile: opts.patientMobile || '',
      patientSex: opts.patientSex || '',
      patientDob: opts.patientDob || '',

      // Encounter
      visitId: opts.visitId || '',
      service: opts.service || '',
      encounterDate: opts.encounterDate || '',

      // Billing
      items: Array.isArray(opts.items) ? opts.items.slice() : [],
      totalCharged: Number(opts.totalCharged) || 0,
      previousPaid: Number(opts.previousPaid) || 0,
      amountPaid: Number(opts.amountPaid) || 0,
      balanceRemaining: Number(opts.balanceRemaining) || 0,

      // Payment
      paymentMethod: opts.paymentMethod || 'Cash',
      paymentNote: opts.paymentNote || '',

      // Meta
      isReprint: false,
      reprintLog: []
    };

    var list = loadAll();
    list.push(rec);
    saveAll(list);

    if (window.lcAudit) {
      window.lcAudit('receipt.printed', {
        entity: 'receipt',
        entityId: rec.receiptNumber,
        patientId: rec.patientId,
        patientName: rec.patientName,
        visitId: rec.visitId,
        after: { amountPaid: rec.amountPaid, method: rec.paymentMethod },
        note: 'Receipt ' + rec.receiptNumber + ' · GHS ' + rec.amountPaid.toFixed(2)
      });
    }

    return rec;
  };

  // New receipt: omit the number, the server issues the next
  // permanent one and returns it; only that returned number is
  // cached/printed. A 409 reserved_id_conflict is shown plainly.
  window.lcSaveReceiptAsync = async function (opts) {
    opts = opts || {};
    if (!window.lcApiSaveReceipt) {
      throw new Error('Receipt numbers are issued by the server — sign in and try again.');
    }
    var payload = Object.assign({}, opts);
    delete payload.receiptNumber;
    var res;
    try {
      res = await window.lcApiSaveReceipt(payload);
    } catch (e) {
      var plain = window.lcReservedIdMessage && window.lcReservedIdMessage(e);
      if (plain) throw new Error(plain);
      throw e;
    }
    if (!res || !res.receiptNumber) {
      throw new Error('The server did not issue a receipt number.');
    }
    return window.lcSaveReceipt(
      Object.assign({}, opts, { receiptNumber: res.receiptNumber }));
  };

  window.lcCacheReceipt = function (receipt) {
    if (!receipt || !receipt.receiptNumber) throw new Error('receiptNumber is required');
    var list = loadAll();
    var index = list.findIndex(function (item) { return item.receiptNumber === receipt.receiptNumber; });
    if (index >= 0) list[index] = receipt;
    else list.push(receipt);
    saveAll(list);
    return receipt;
  };

  window.lcGetReceipt = function (receiptNumber) {
    return loadAll().find(function (r) { return r.receiptNumber === receiptNumber; }) || null;
  };

  window.lcListReceipts = function (filter) {
    filter = filter || {};
    var list = loadAll();

    if (filter.dateFrom) {
      list = list.filter(function (r) { return r.printedAt >= filter.dateFrom; });
    }
    if (filter.dateTo) {
      list = list.filter(function (r) { return r.printedAt <= filter.dateTo; });
    }
    if (filter.patientId) {
      list = list.filter(function (r) { return r.patientId === filter.patientId; });
    }
    if (filter.visitId) {
      list = list.filter(function (r) { return r.visitId === filter.visitId; });
    }
    if (filter.search) {
      var q = String(filter.search).toLowerCase();
      list = list.filter(function (r) {
        return (r.receiptNumber || '').toLowerCase().indexOf(q) >= 0 ||
               (r.patientName || '').toLowerCase().indexOf(q) >= 0 ||
               (r.patientId || '').toLowerCase().indexOf(q) >= 0 ||
               (r.visitId || '').toLowerCase().indexOf(q) >= 0;
      });
    }

    list.sort(function (a, b) { return String(b.printedAt).localeCompare(String(a.printedAt)); });
    return list;
  };

  window.lcRecordReceiptReprint = function (receiptNumber) {
    var list = loadAll();
    var i = list.findIndex(function (r) { return r.receiptNumber === receiptNumber; });
    if (i < 0) return false;
    list[i].reprintLog = list[i].reprintLog || [];
    list[i].reprintLog.push({
      at: new Date().toISOString(),
      by: actor().name
    });
    saveAll(list);

    if (window.lcAudit) {
      window.lcAudit('receipt.reprinted', {
        entity: 'receipt',
        entityId: receiptNumber,
        patientId: list[i].patientId,
        patientName: list[i].patientName,
        note: 'Reprinted by ' + actor().name
      });
    }
    return true;
  };

  /* =========================================================
     DAILY SUMMARY
  ========================================================= */
  window.lcTodayReceiptsSummary = function () {
    var today = new Date().toISOString().slice(0, 10);
    var list = loadAll().filter(function (r) {
      return (r.printedAt || '').slice(0, 10) === today;
    });

    var byMethod = {};
    var total = 0;
    list.forEach(function (r) {
      byMethod[r.paymentMethod] = (byMethod[r.paymentMethod] || 0) + Number(r.amountPaid || 0);
      total += Number(r.amountPaid || 0);
    });

    return {
      date: today,
      count: list.length,
      total: total,
      byMethod: byMethod,
      receipts: list
    };
  };

  /* =========================================================
     RENDER — RECEIPT HTML
  ========================================================= */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function money(n) {
    n = Number(n) || 0;
    return 'GHS ' + n.toFixed(2);
  }
  function fmtDate(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  }
  function fmtTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }

  window.lcBuildReceiptHTML = function (receipt, size) {
    size = size || 'a4-2up';
    var r = receipt;
    var f = buildFacilityForReceipt(r);

    if (size === '58mm' || size === '80mm') {
      return buildThermalReceipt(r, size, f);
    }
    if (size === 'a4-2up') {
      // Two DIFFERENT patients' receipts on ONE A4 sheet, cut apart.
      // A single receipt occupies the top half; the bottom half stays
      // blank so the sheet can be reused for the next patient.
      var second = r.secondReceipt || null;
      return '<div class="lc-a4-sheet">' +
        buildA4Receipt(r, f, true) +
        '<div class="lc-cut-line"><span>✂ Cut here</span></div>' +
        (second ? buildA4Receipt(second, buildFacilityForReceipt(second), true)
                : '<div class="lc-receipt lc-receipt-a4 lc-receipt-half lc-receipt-blank"></div>') +
        '</div>';
    }
    return buildA4Receipt(r, f);
  };

  /* ---------------------------------------------------------
     A4 LAYOUT
  --------------------------------------------------------- */
  function buildA4Receipt(r, f, halfPage) {
    f = f || buildFacilityForReceipt(r);
    var itemRows = (r.items || []).map(function (it, i) {
      return '<tr>' +
        '<td style="text-align:center;width:30px;">' + (i + 1) + '</td>' +
        '<td>' + esc(it.item || it.name || '') + '</td>' +
        '<td style="text-align:right;white-space:nowrap;">' + money(it.amount || 0) + '</td>' +
      '</tr>';
    }).join('');

    if (!itemRows) {
      itemRows = '<tr><td colspan="3" style="text-align:center;color:#888;font-style:italic;">No charge lines</td></tr>';
    }

    // Logo block — use uploaded logo, or fall back to 2-letter initials
    var logoSnippet = f.logoDataUrl
      ? '<div class="lc-rcpt-logo" style="background:#fff;padding:2px"><img src="' + esc(f.logoDataUrl) + '" alt="logo" style="max-width:100%;max-height:100%;object-fit:contain"></div>'
      : '<div class="lc-rcpt-logo">' + esc((f.name || 'LC').slice(0, 2).toUpperCase()) + '</div>';

    // Contact line for header
    var contactBits = [];
    if (f.address) contactBits.push(esc(f.address));
    if (f.phone)   contactBits.push(esc(f.phone));
    if (f.email)   contactBits.push(esc(f.email));
    var contactLine = contactBits.join(' · ');

    var many = (r.items || []).length > 14 ? ' lc-many-items lc-very-many-items'
      : (r.items || []).length > 8 ? ' lc-many-items' : '';
    return '' +
    '<div class="lc-receipt lc-receipt-a4' + (halfPage ? ' lc-receipt-half' : '') + many + '">' +
      // Header
      '<div class="lc-rcpt-header">' +
        '<div class="lc-rcpt-brand">' +
          logoSnippet +
          '<div>' +
            '<div class="lc-rcpt-facility">' + esc(f.name) + '</div>' +
            '<div class="lc-rcpt-tagline">' + esc(f.tagline) + '</div>' +
            (contactLine ? '<div class="lc-rcpt-addr">' + contactLine + '</div>' : '') +
          '</div>' +
        '</div>' +
        '<div class="lc-rcpt-meta">' +
          '<div class="lc-rcpt-title">PAYMENT RECEIPT</div>' +
          (r.isReprint ? '<div class="lc-rcpt-reprint">REPRINT</div>' : '') +
          '<div class="lc-rcpt-num">' + esc(r.receiptNumber) + '</div>' +
          '<div class="lc-rcpt-date">' + fmtDate(r.printedAt) + ' · ' + fmtTime(r.printedAt) + '</div>' +
        '</div>' +
      '</div>' +

      '<div class="lc-rcpt-rule"></div>' +

      // Patient info grid
      '<div class="lc-rcpt-patient">' +
        '<div><span>Patient</span>' + esc(r.patientName) + '</div>' +
        '<div><span>Patient ID</span>' + esc(r.patientId) + '</div>' +
        '<div><span>Encounter</span>' + esc(r.visitId) + '</div>' +
        '<div><span>Sex</span>' + esc(r.patientSex) + '</div>' +
        '<div><span>Mobile</span>' + esc(r.patientMobile) + '</div>' +
        '<div><span>Service</span>' + esc(r.service) + '</div>' +
      '</div>' +

      // Line items
      '<table class="lc-rcpt-items">' +
        '<thead>' +
          '<tr>' +
            '<th style="text-align:center;width:30px;">#</th>' +
            '<th>Item</th>' +
            '<th style="text-align:right;">Amount</th>' +
          '</tr>' +
        '</thead>' +
        '<tbody>' + itemRows + '</tbody>' +
      '</table>' +

      // Totals
      '<div class="lc-rcpt-totals">' +
        '<div class="lc-rcpt-row"><span>Total Charged</span><strong>' + money(r.totalCharged) + '</strong></div>' +
        '<div class="lc-rcpt-row"><span>Previously Paid</span><strong>' + money(r.previousPaid) + '</strong></div>' +
        '<div class="lc-rcpt-row lc-rcpt-highlight"><span>Amount Paid Now</span><strong>' + money(r.amountPaid) + '</strong></div>' +
        '<div class="lc-rcpt-row lc-rcpt-balance"><span>Balance Remaining</span><strong>' + money(r.balanceRemaining) + '</strong></div>' +
      '</div>' +

      // Payment method
      '<div class="lc-rcpt-paymethod">' +
        '<span>Payment Method</span>' +
        '<strong>' + esc(r.paymentMethod) + '</strong>' +
        (r.paymentNote ? '<em> · ' + esc(r.paymentNote) + '</em>' : '') +
      '</div>' +

      // Signatures
      '<div class="lc-rcpt-signatures">' +
        '<div class="lc-rcpt-sign-block">' +
          '<div class="lc-rcpt-sign-line"></div>' +
          '<div>Received by: ' + esc(r.printedBy || '—') + '</div>' +
        '</div>' +
        '<div class="lc-rcpt-sign-block">' +
          '<div class="lc-rcpt-sign-line"></div>' +
          '<div>Patient / Guardian signature</div>' +
        '</div>' +
      '</div>' +

      // Footer
      '<div class="lc-rcpt-footer">' +
        '<div>' + esc(f.footer) + '</div>' +
        '<div class="lc-rcpt-printed">Printed: ' + fmtDate(r.printedAt) + ' · ' + fmtTime(r.printedAt) + '</div>' +
      '</div>' +
    '</div>';
  }

  /* ---------------------------------------------------------
     THERMAL LAYOUT (58mm / 80mm)
  --------------------------------------------------------- */
  function buildThermalReceipt(r, size, f) {
    f = f || buildFacilityForReceipt(r);
    var wide = size === '80mm';

    var itemRows = (r.items || []).map(function (it) {
      var name = it.item || it.name || '';
      return '<div class="lc-th-line">' +
        '<div class="lc-th-name">' + esc(name) + '</div>' +
        '<div class="lc-th-amount">' + money(it.amount || 0) + '</div>' +
      '</div>';
    }).join('');

    if (!itemRows) {
      itemRows = '<div class="lc-th-line"><div class="lc-th-name" style="color:#666;">No charge lines</div><div></div></div>';
    }

    // Logo above facility name on thermal
    var logoSnippet = f.logoDataUrl
      ? '<div class="lc-th-center" style="margin-bottom:3px">' +
          '<img src="' + esc(f.logoDataUrl) + '" alt="logo" style="max-height:' +
            (wide ? '22mm' : '14mm') + ';max-width:' + (wide ? '68mm' : '48mm') +
            ';object-fit:contain">' +
        '</div>'
      : '';

    return '' +
    '<div class="lc-receipt lc-receipt-thermal ' + (wide ? 'lc-receipt-80mm' : 'lc-receipt-58mm') + '">' +
      logoSnippet +
      '<div class="lc-th-center lc-th-facility">' + esc(f.name) + '</div>' +
      (f.address ? '<div class="lc-th-center lc-th-addr">' + esc(f.address) + '</div>' : '') +
      (f.phone   ? '<div class="lc-th-center lc-th-addr">Tel: ' + esc(f.phone) + '</div>' : '') +
      (f.email   ? '<div class="lc-th-center lc-th-addr">' + esc(f.email) + '</div>' : '') +
      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-center lc-th-title">PAYMENT RECEIPT</div>' +
      (r.isReprint ? '<div class="lc-th-center lc-th-reprint">*** REPRINT ***</div>' : '') +
      '<div class="lc-th-center lc-th-num">' + esc(r.receiptNumber) + '</div>' +
      '<div class="lc-th-center lc-th-date">' + fmtDate(r.printedAt) + ' ' + fmtTime(r.printedAt) + '</div>' +

      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-row"><span>Patient:</span><strong>' + esc(r.patientName) + '</strong></div>' +
      '<div class="lc-th-row"><span>Patient ID:</span><strong>' + esc(r.patientId) + '</strong></div>' +
      '<div class="lc-th-row"><span>Encounter:</span><strong>' + esc(r.visitId) + '</strong></div>' +
      (r.patientSex ? '<div class="lc-th-row"><span>Sex:</span><strong>' + esc(r.patientSex) + '</strong></div>' : '') +

      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-items">' + itemRows + '</div>' +

      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-total"><span>Total Charged</span><strong>' + money(r.totalCharged) + '</strong></div>' +
      '<div class="lc-th-total"><span>Prev. Paid</span><strong>' + money(r.previousPaid) + '</strong></div>' +
      '<div class="lc-th-total lc-th-paid"><span>Paid Now</span><strong>' + money(r.amountPaid) + '</strong></div>' +
      '<div class="lc-th-total lc-th-balance"><span>Balance</span><strong>' + money(r.balanceRemaining) + '</strong></div>' +

      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-row"><span>Method:</span><strong>' + esc(r.paymentMethod) + '</strong></div>' +
      (r.paymentNote ? '<div class="lc-th-row"><span>Reference:</span><strong>' + esc(r.paymentNote) + '</strong></div>' : '') +
      '<div class="lc-th-row"><span>Served by:</span><strong>' + esc(r.printedBy) + '</strong></div>' +

      '<div class="lc-th-divider">--------------------------------</div>' +

      '<div class="lc-th-center lc-th-thanks">Thank you!</div>' +
      '<div class="lc-th-center lc-th-footer">' + esc(f.footer) + '</div>' +
      '<div style="height:24px;"></div>' +
    '</div>';
  }

  /* =========================================================
     PRINT STYLES
  ========================================================= */
  window.lcReceiptStyles = function (size) {
    size = size || 'a4-2up';
    var base = '' +
      '.lc-receipt { color: #111; background: #fff; font-family: "Segoe UI", Arial, sans-serif; box-sizing: border-box; }' +
      '.lc-receipt * { box-sizing: border-box; }' +

      /* A4 */
      '.lc-receipt-a4 { width: 100%; max-width: none; margin: 0; padding: 8mm 10mm 16px; font-size: 12px; box-sizing: border-box; }' +
      '.lc-a4-sheet { width: 210mm; height: 297mm; padding: 5mm 0; margin: 0 auto; box-sizing: border-box; overflow: hidden; background: #fff; }' +
      '.lc-receipt-half { height: 141mm; max-height: 141mm; overflow: hidden; padding: 4mm 9mm 3mm; font-size: 11.5px; position: relative; }' +
      '.lc-copy-label { position: absolute; top: 3mm; right: 9mm; font-size: 9px; font-weight: 800; letter-spacing: 1.2px; color: #245b86; border: 1px solid #245b86; border-radius: 3px; padding: 2px 7px; }' +
      '.lc-cut-line { height: 5mm; margin: 0 8mm; border-top: 1.5px dashed #666; text-align: center; }' +
      '.lc-cut-line span { position: relative; top: -8px; background: #fff; padding: 0 8px; font-size: 9px; color: #555; letter-spacing: 1px; }' +
      '.lc-receipt-half .lc-rcpt-logo { width: 34px; height: 34px; font-size: 15px; }' +
      '.lc-receipt-half .lc-rcpt-facility { font-size: 14px; }' +
      '.lc-receipt-half .lc-rcpt-rule { margin: 7px 0 8px; }' +
      '.lc-receipt-half .lc-rcpt-patient { padding: 7px 10px; gap: 5px 14px; margin-bottom: 8px; font-size: 11.5px; }' +
      '.lc-receipt-half .lc-rcpt-items { margin-bottom: 8px; font-size: 11.5px; }' +
      '.lc-receipt-half .lc-rcpt-items th { padding: 5px 8px; }' +
      '.lc-receipt-half .lc-rcpt-items td { padding: 4px 8px; }' +
      '.lc-receipt-half .lc-rcpt-row { padding: 3px 0; font-size: 11.5px; }' +
      '.lc-receipt-half .lc-rcpt-highlight, .lc-receipt-half .lc-rcpt-balance { padding: 5px 8px; margin-top: 4px; font-size: 12px; }' +
      '.lc-receipt-half .lc-rcpt-paymethod { margin-top: 8px; padding: 6px 10px; }' +
      '.lc-receipt-half .lc-rcpt-signatures { margin-top: 16px; }' +
      '.lc-receipt-half .lc-rcpt-sign-line { height: 14px; }' +
      '.lc-receipt-half .lc-rcpt-footer { margin-top: 8px; padding-top: 6px; }' +
      '.lc-many-items .lc-rcpt-items td { padding: 2px 8px; font-size: 11px; }' +
      '.lc-many-items .lc-rcpt-signatures { margin-top: 8px; }' +
      '.lc-very-many-items .lc-rcpt-items td { padding: 1px 8px; font-size: 10px; }' +
      '.lc-very-many-items .lc-rcpt-patient { padding: 5px 10px; margin-bottom: 5px; }' +
      '.lc-very-many-items .lc-rcpt-footer { display: none; }' +
      '.lc-rcpt-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }' +
      '.lc-rcpt-brand { display: flex; gap: 12px; align-items: center; }' +
      '.lc-rcpt-logo { width: 48px; height: 48px; background: #d5b36a; color: #1a3a5c; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 20px; overflow: hidden; }' +
      '.lc-rcpt-facility { font-size: 16px; font-weight: 800; color: #1a3a5c; letter-spacing: 0.4px; }' +
      '.lc-rcpt-tagline { font-size: 10px; color: #6b7a8a; text-transform: uppercase; letter-spacing: 1px; margin-top: 2px; }' +
      '.lc-rcpt-addr { font-size: 10px; color: #6b7a8a; margin-top: 4px; }' +
      '.lc-rcpt-meta { text-align: right; }' +
      '.lc-rcpt-title { font-size: 13px; font-weight: 800; color: #1a3a5c; letter-spacing: 1px; }' +
      '.lc-rcpt-reprint { display: inline-block; background: #b74b43; color: #fff; font-size: 9px; font-weight: 800; padding: 2px 8px; border-radius: 3px; margin-top: 4px; letter-spacing: 1px; }' +
      '.lc-rcpt-num { font-size: 12px; font-weight: 700; color: #1a3a5c; margin-top: 4px; font-family: "Courier New", monospace; }' +
      '.lc-rcpt-date { font-size: 10px; color: #6b7a8a; margin-top: 2px; }' +
      '.lc-rcpt-rule { height: 2px; background: #1a3a5c; margin: 12px 0 14px; }' +
      '.lc-rcpt-patient { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px 16px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px 14px; margin-bottom: 14px; font-size: 12px; }' +
      '.lc-rcpt-patient > div span { display: block; font-size: 8px; text-transform: uppercase; letter-spacing: 0.6px; color: #6b7a8a; font-weight: 700; margin-bottom: 2px; }' +
      '.lc-rcpt-items { width: 100%; border-collapse: collapse; font-size: 12px; margin-bottom: 14px; }' +
      '.lc-rcpt-items th { background: #f1f4f8; padding: 8px 10px; text-align: left; font-size: 9px; text-transform: uppercase; color: #5a6a7a; border-bottom: 1px solid #e2e8f0; }' +
      '.lc-rcpt-items td { padding: 7px 10px; border-bottom: 1px solid #edf0f2; }' +
      '.lc-rcpt-totals { margin-left: auto; width: 320px; max-width: 100%; }' +
      '.lc-rcpt-row { display: flex; justify-content: space-between; padding: 5px 0; font-size: 12px; border-bottom: 1px solid #eee; }' +
      '.lc-rcpt-row strong { font-variant-numeric: tabular-nums; }' +
      '.lc-rcpt-highlight { background: #e8f5ee; padding: 8px 10px; margin-top: 6px; border-radius: 4px; font-size: 13px; border: 1px solid #b6dcc2; }' +
      '.lc-rcpt-highlight strong { color: #2d7a46; }' +
      '.lc-rcpt-balance { background: #fde8e8; padding: 8px 10px; margin-top: 6px; border-radius: 4px; font-size: 13px; border: 1px solid #f0c0c0; }' +
      '.lc-rcpt-balance strong { color: #b74b43; }' +
      '.lc-rcpt-paymethod { margin-top: 14px; padding: 8px 12px; background: #f8fafc; border-left: 3px solid #245b86; font-size: 12px; }' +
      '.lc-rcpt-paymethod span { font-size: 9px; text-transform: uppercase; color: #6b7a8a; font-weight: 700; letter-spacing: 0.5px; display: block; }' +
      '.lc-rcpt-paymethod strong { font-size: 13px; }' +
      '.lc-rcpt-paymethod em { color: #6b7a8a; font-size: 11px; }' +
      '.lc-rcpt-signatures { display: flex; justify-content: space-between; gap: 40px; margin-top: 40px; }' +
      '.lc-rcpt-sign-block { flex: 1; font-size: 11px; color: #6b7a8a; }' +
      '.lc-rcpt-sign-line { border-top: 1px solid #1a1a2e; margin-bottom: 4px; height: 30px; }' +
      '.lc-rcpt-footer { margin-top: 30px; padding-top: 10px; border-top: 1px solid #e2e8f0; font-size: 10px; color: #6b7a8a; text-align: center; }' +
      '.lc-rcpt-printed { font-size: 9px; margin-top: 4px; }' +

      /* THERMAL — base */
      '.lc-receipt-thermal { font-family: "Courier New", monospace; font-size: 11px; line-height: 1.35; padding: 2mm 3mm 4mm; margin: 0 auto; }' +
      '.lc-receipt-58mm { width: 58mm; }' +
      '.lc-receipt-80mm { width: 80mm; font-size: 12px; }' +
      '.lc-th-center { text-align: center; }' +
      '.lc-th-facility { font-weight: 800; font-size: 13px; letter-spacing: 0.5px; }' +
      '.lc-receipt-80mm .lc-th-facility { font-size: 15px; }' +
      '.lc-th-addr { font-size: 9px; }' +
      '.lc-receipt-80mm .lc-th-addr { font-size: 10px; }' +
      '.lc-th-divider { text-align: center; font-size: 10px; color: #000; margin: 4px 0; }' +
      '.lc-th-title { font-weight: 800; font-size: 12px; letter-spacing: 1px; margin-top: 4px; }' +
      '.lc-receipt-80mm .lc-th-title { font-size: 13px; }' +
      '.lc-th-reprint { font-weight: 800; font-size: 11px; color: #b74b43; letter-spacing: 1px; margin-top: 2px; }' +
      '.lc-th-num { font-weight: 700; font-size: 11px; margin-top: 3px; }' +
      '.lc-th-date { font-size: 10px; }' +
      '.lc-th-row { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; padding: 1px 0; }' +
      '.lc-th-row span { color: #555; }' +
      '.lc-th-row strong { text-align: right; word-break: break-word; }' +
      '.lc-th-items { margin-top: 4px; }' +
      '.lc-th-line { display: flex; justify-content: space-between; gap: 6px; font-size: 11px; padding: 1px 0; }' +
      '.lc-th-name { flex: 1; word-break: break-word; }' +
      '.lc-th-amount { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }' +
      '.lc-th-total { display: flex; justify-content: space-between; font-size: 11px; padding: 1px 0; }' +
      '.lc-th-paid { font-weight: 800; font-size: 12px; padding-top: 3px; }' +
      '.lc-th-balance { font-weight: 800; font-size: 12px; }' +
      '.lc-th-thanks { font-weight: 800; margin-top: 3px; font-size: 12px; }' +
      '.lc-th-footer { font-size: 9px; margin-top: 2px; }';

    var print = '';
    if (size === '58mm') {
      print = '@page { size: 58mm auto; margin: 0; } body { margin: 0; }';
    } else if (size === '80mm') {
      print = '@page { size: 80mm auto; margin: 0; } body { margin: 0; }';
    } else {
      print = '@page { size: A4 portrait; margin: 0; } html, body { margin: 0 !important; padding: 0 !important; width: 210mm !important; height: 297mm !important; overflow: hidden !important; } .lc-a4-sheet { width: 210mm !important; height: 297mm !important; } .lc-receipt-a4 { width: 100% !important; max-width: none !important; margin: 0 !important; } .lc-receipt-half { height: 141mm !important; max-height: 141mm !important; padding: 4mm 9mm 3mm !important; }';
    }

    return base + '@media print { ' + print + ' .no-print { display: none !important; } }';
  };

  /* =========================================================
     PRINT OPEN
  ========================================================= */
 window.lcPrintReceipt = function (receipt, size) {
  size = size || 'a4-2up';
  var html = window.lcBuildReceiptHTML(receipt, size);
  var css = window.lcReceiptStyles(size);

  var win = window.open('', '_blank', 'width=' + ((size === 'a4' || size === 'a4-2up') ? 900 : 400) + ',height=800');
  if (!win) {
    if (window.lcToast) window.lcToast('Popup blocked — allow popups for printing', 'warning');
    return false;
  }
  var doc = win.document;
  doc.open();
  doc.write('<!DOCTYPE html><html><head><meta charset="UTF-8"><title>' +
    esc(receipt.receiptNumber) + '</title><style>' +
    'html { color-scheme: light; }\n' +
    'html, body { background: #ffffff; margin: 0; padding: 0; width: 100%; }\nbody { display: block; }\n' +
    '*, body, body * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }\n' +
    css +
    '@media print { body { background: #fff; padding: 0; } }\n' +
    '</style></head><body>' +
    html +
    '</body></html>');
  doc.close();

  setTimeout(function () {
    try { win.focus(); win.print(); } catch (e) { console.warn('print failed', e); }
  }, 500);

  return true;
};

  window.lcReprintReceipt = function (receiptNumber, size) {
    var r = window.lcGetReceipt(receiptNumber);
    if (!r) {
      if (window.lcToast) window.lcToast('Receipt not found', 'error');
      return false;
    }
    var copy = Object.assign({}, r, { isReprint: true });
    window.lcRecordReceiptReprint(receiptNumber);
    return window.lcPrintReceipt(copy, size || 'a4-2up');
  };

  // Print TWO different patients' receipts together on one A4 sheet.
  // Each receipt is recorded/audited as a reprint individually.
  window.lcPrintTwoReceipts = function (first, second) {
    function resolve(x) {
      if (!x) return null;
      return typeof x === 'string' ? window.lcGetReceipt(x) : x;
    }
    var a = resolve(first), b = resolve(second);
    if (!a || !b) {
      if (window.lcToast) window.lcToast('Select two receipts to print on one A4 sheet', 'warning');
      return false;
    }
    [a, b].forEach(function (r) {
      if (r.receiptNumber) window.lcRecordReceiptReprint(r.receiptNumber);
    });
    var top = Object.assign({}, a, { isReprint: true,
      secondReceipt: Object.assign({}, b, { isReprint: true }) });
    return window.lcPrintReceipt(top, 'a4-2up');
  };

  console.log('🧾 LabCore Receipts Engine loaded');
})();