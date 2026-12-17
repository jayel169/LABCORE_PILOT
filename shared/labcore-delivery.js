// shared/labcore-delivery.js
// LabCore Secure Report Delivery — Email / WhatsApp / Telegram / printed QR
// Pattern: short-lived viewer link + separate PIN + audit trail + watermark.
// Security model (ISO 15189 aware):
//   1. Message body contains NO patient data.
//   2. Delivery links are PIN-gated; printed QR links allow repeat access for 7 days.
//   3. PIN is delivered out-of-band (staff reads it aloud / separate message).
//   4. Every open and revoke is logged.
(function () {
  'use strict';

  var STORAGE_KEY = 'labcore_deliveries';
  var MAX_ENTRIES = 2000;

  var DEFAULT_TTL_HOURS = 24;
  var MAX_DOWNLOADS_PER_LINK = 1;
  var MAX_SENDS_PER_REPORT_PER_DAY = 3;

  /* =========================================================
     STORAGE
     ========================================================= */

  function loadAll() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function saveAll(list) {
    try {
      if (list.length > MAX_ENTRIES) list = list.slice(list.length - MAX_ENTRIES);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
      return true;
    } catch (e) {
      console.warn('delivery store write failed', e);
      return false;
    }
  }

  function newId() {
    return 'DLV-' + Date.now().toString(36).toUpperCase() + '-' +
           Math.random().toString(36).slice(2, 6).toUpperCase();
  }

  function newPin() {
    // 6 digits, cryptographically reasonable (not Math.random for real prod)
    var buf = new Uint32Array(1);
    try { crypto.getRandomValues(buf); } catch (e) { buf[0] = Math.random() * 1e9; }
    return String(buf[0] % 1000000).padStart(6, '0');
  }

  function currentUser() {
    try {
      if (window.lcGetUser) {
        var u = window.lcGetUser();
        if (u) return { name: u.name || u.label || 'User', role: u.id || u.role || 'unknown' };
      }
    } catch (e) {}
    return { name: 'System', role: 'system' };
  }

  /* =========================================================
     CORE API
     ========================================================= */

  /**
   * Create a delivery record. Returns the record with the viewer link.
   * @param {object} opts — { reportRef, patientId, visitId, channel, recipient,
   *                          recipientName, ttlHours }
   */
  window.lcCreateDelivery = async function (opts) {
    opts = opts || {};
    var isPrintedQr = opts.channel === 'print';
    if (!opts.channel || ['email', 'whatsapp', 'telegram', 'print'].indexOf(opts.channel) === -1) {
      throw new Error('Invalid channel. Use email, whatsapp, telegram, or print.');
    }
    if (!isPrintedQr && !opts.recipient) throw new Error('recipient required');
    if (!opts.reportRef) throw new Error('reportRef required');

    var ttlHours = isPrintedQr ? 168 : (Number(opts.ttlHours) || DEFAULT_TTL_HOURS);
    if (!window.lcApiCreateDelivery) throw new Error('Backend delivery API is unavailable.');
    var rec = await window.lcApiCreateDelivery({
      channel: opts.channel,
      recipient: isPrintedQr ? 'Printed report QR' : opts.recipient,
      recipientName: opts.recipientName || '',
      reportRef: opts.reportRef,
      patientId: opts.patientId || null,
      visitId: opts.visitId || null,
      ttlHours: ttlHours,
      note: opts.note || ''
    });
    rec.createdByRole = currentUser().role;
    rec.downloadLimit = isPrintedQr ? 0 : MAX_DOWNLOADS_PER_LINK;
    rec.downloads = 0;
    rec.opened = false;
    rec.revoked = false;
    rec.openLog = [];
    rec.note = opts.note || '';

    return rec;
  };

  window.lcPrintStandardWithSecureQr = async function (context) {
    context = context || {};
    var patient = context.patient || {};
    var encounter = context.encounter || {};
    var orders = Array.isArray(context.orders) ? context.orders : [];
    if (!patient.id || !encounter.visitId || !orders.length) {
      throw new Error('Patient, encounter, and report orders are required.');
    }
    if (typeof window.lcPrintOpen !== 'function') throw new Error('Print module is unavailable.');
    var printWindow = window.open('', '_blank', 'width=900,height=800');
    if (!printWindow) throw new Error('Allow popups to prepare the report for printing.');
    printWindow.document.write('<!doctype html><title>Preparing secure report</title><p>Creating secure report link…</p>');

    try {
      if (window.lcSettings && window.lcSettings.ready) {
        var settingsSync = await window.lcSettings.ready;
        if (settingsSync.source !== 'server') {
          throw new Error('Facility settings could not be loaded from the server. Reload the page before printing.');
        }
      }
      var reportRef = 'LAB-' + encounter.visitId + '-' + new Date().toISOString().slice(0, 10);
      var delivery = await window.lcCreateDelivery({
        reportRef: reportRef,
        patientId: patient.id,
        visitId: encounter.visitId,
        channel: 'print',
        ttlHours: 168
      });
      var localHostWarning = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(window.location.hostname)
        ? '\n\nThis app is using localhost. A phone cannot open that address; use a network-reachable LabCore URL before sharing the QR.'
        : '';
      window.alert('Secure report QR created. Relay this 6-digit PIN separately to the recipient: ' + delivery.pin +
        '\n\nThe QR link allows repeat access for 7 days and can be revoked in Delivery History.' + localHostWarning);
      return await window.lcPrintOpen('standard', Object.assign({}, context, {
        reportUrl: window.lcDeliveryViewerURL(delivery.id),
        printWindow: printWindow
      }));
    } catch (error) {
      printWindow.close();
      throw error;
    }
  };

  /**
   * Get a delivery by ID. Returns null if missing.
   */
  window.lcGetDelivery = function (id) {
    var all = loadAll();
    return all.find(function (d) { return d.id === id; }) || null;
  };

  /**
   * Verify the PIN. Returns { ok, reason } — never throws.
   */
  window.lcVerifyDeliveryPin = function (id, pin) {
    var d = window.lcGetDelivery(id);
    if (!d) return { ok: false, reason: 'not_found' };
    if (d.revoked) return { ok: false, reason: 'revoked' };
    if (new Date(d.expiresAt).getTime() < Date.now()) return { ok: false, reason: 'expired' };
    if (Number(d.downloadLimit) > 0 && d.downloads >= d.downloadLimit) return { ok: false, reason: 'limit' };
    if (String(pin) !== String(d.pin)) return { ok: false, reason: 'wrong_pin' };
    return { ok: true };
  };

  /**
   * Record an open event (once PIN is verified).
   */
  window.lcRecordDeliveryOpen = function (id) {
    var all = loadAll();
    var i = all.findIndex(function (d) { return d.id === id; });
    if (i < 0) return null;
    var d = all[i];
    var evt = {
      at: new Date().toISOString(),
      ua: navigator.userAgent.slice(0, 140),
      ref: document.referrer || ''
    };
    d.openLog.push(evt);
    d.opened = true;
    all[i] = d;
    saveAll(all);

       if (window.lcAudit) {
      window.lcAudit('report.link_opened', {
        entity: 'delivery',
        entityId: d.id,
        patientId: d.patientId,
        visitId: d.visitId,
        note: 'Viewer opened'
      });
    }
    return d;
  };

  /**
   * Increment download counter (call when user clicks download / print).
   */
  window.lcRecordDeliveryDownload = function (id) {
    var all = loadAll();
    var i = all.findIndex(function (d) { return d.id === id; });
    if (i < 0) return false;
    var d = all[i];
    d.downloads++;
    all[i] = d;
    saveAll(all);
    return true;
  };

  /**
   * Revoke a link. Any subsequent open shows "revoked".
   */
  window.lcRevokeDelivery = async function (id, reason) {
    if (!window.lcApiRevokeDelivery) throw new Error('Backend delivery API is unavailable.');
    await window.lcApiRevokeDelivery(id, reason);
    if (window.lcAudit) {
      window.lcAudit('report.link_revoked', {
        entity: 'delivery',
        entityId: id,
        note: reason || 'Revoked'
      });
    }
    return true;
  };

  /**
   * Purge expired deliveries older than N days. Call from a maintenance view.
   */
  window.lcPurgeExpiredDeliveries = function (olderThanDays) {
    olderThanDays = Number(olderThanDays) || 30;
    var cutoff = Date.now() - olderThanDays * 24 * 3600 * 1000;
    var all = loadAll();
    var kept = all.filter(function (d) {
      return new Date(d.expiresAt).getTime() > cutoff;
    });
    saveAll(kept);
    return all.length - kept.length;
  };

  /* =========================================================
     VIEWER URL
     ========================================================= */

  /**
   * Build the viewer URL for a delivery.
   * Uses file:// when running as a local file; otherwise uses the current origin.
   */
  window.lcDeliveryViewerURL = function (id) {
    var base = window.location.href.split('#')[0].split('?')[0];
    var idx = base.lastIndexOf('/');
    if (idx >= 0) base = base.substring(0, idx + 1);
    return base + 'report-viewer.html?t=' + encodeURIComponent(id);
  };

  /* =========================================================
     MESSAGE COMPOSITION
     ========================================================= */

  /**
   * Short notification text. Contains NO patient data.
   */
  window.lcDeliveryMessageText = function (delivery) {
    var url = window.lcDeliveryViewerURL(delivery.id);
    var expiry = new Date(delivery.expiresAt);
    var ttlHours = Math.round((expiry - new Date(delivery.createdAt)) / 3600000);
    return 'LabCore: A laboratory report is ready.\n' +
           'View securely (expires in ' + ttlHours + 'h):\n' +
           url + '\n' +
           'You will be asked for a 6-digit PIN, sent separately by the lab.';
  };

  /* =========================================================
     CHANNEL DELIVERY
     ========================================================= */

  /**
   * Open a Gmail draft. A staff member must review and send it.
   */
  window.lcSendEmailDelivery = function (delivery) {
    var subject = 'LabCore: Your laboratory report is ready';
    var url = 'https://mail.google.com/mail/?view=cm&fs=1' +
      '&to=' + encodeURIComponent(delivery.recipient) +
      '&su=' + encodeURIComponent(subject) +
      '&body=' + encodeURIComponent(window.lcDeliveryMessageText(delivery));
    return !!window.open(url, '_blank');
  };

  /**
   * WhatsApp click-to-send. Opens wa.me with pre-filled text.
   * The message contains the viewer URL — PIN is delivered separately.
   */
  window.lcSendWhatsAppDelivery = function (delivery) {
    var number = String(delivery.recipient || '').replace(/\D/g, '');
    if (!number) throw new Error('Invalid WhatsApp number');
    var text = encodeURIComponent(window.lcDeliveryMessageText(delivery));
    var url = 'https://wa.me/' + number + '?text=' + text;
    var w = window.open(url, '_blank');
    return !!w;
  };

  /**
   * Open Telegram's native share flow; the staff member chooses and confirms the recipient.
   */
  window.lcSendTelegramDelivery = function (delivery) {
    var url = 'https://t.me/share/url' +
      '?url=' + encodeURIComponent(window.lcDeliveryViewerURL(delivery.id)) +
      '&text=' + encodeURIComponent('LabCore: A laboratory report is ready. You will be asked for a 6-digit PIN, sent separately by the lab.');
    return !!window.open(url, '_blank');
  };

  /* =========================================================
     RENDERING HELPERS
     ========================================================= */

  window.lcRenderDeliveryStatus = function (delivery) {
    if (delivery.revoked) return { label: 'Revoked', cls: 'badge-reject' };
    if (new Date(delivery.expiresAt).getTime() < Date.now()) return { label: 'Expired', cls: 'badge-await' };
    if (Number(delivery.downloadLimit) > 0 && delivery.downloads >= delivery.downloadLimit) return { label: 'Used', cls: 'badge-val' };
    if (delivery.opened) return { label: 'Opened', cls: 'badge-prelim' };
    return { label: 'Pending', cls: 'badge-await' };
  };

  function maskRecipient(r, channel) {
    r = String(r || '');
    if (channel === 'email') {
      var at = r.indexOf('@');
      if (at > 1) return r[0] + '***' + r.substring(at);
      return r;
    }
    if (r.length > 4) return '***' + r.slice(-4);
    return r;
  }
  window.lcMaskRecipient = maskRecipient;

  /**
   * List all deliveries for a report reference.
   */
  window.lcDeliveriesForReport = function (reportRef) {
    return loadAll().filter(function (d) { return d.reportRef === reportRef; })
                    .sort(function (a, b) { return b.createdAt.localeCompare(a.createdAt); });
  };

  /**
   * List all deliveries for a patient.
   */
  window.lcDeliveriesForPatient = function (patientId) {
    return loadAll().filter(function (d) { return d.patientId === patientId; })
                    .sort(function (a, b) { return b.createdAt.localeCompare(a.createdAt); });
  };

  console.log('🔐 LabCore Delivery Module loaded');
  console.log('   Channels: email, whatsapp, telegram, print QR');
  console.log('   Default TTL:', DEFAULT_TTL_HOURS, 'hours · Download limit:', MAX_DOWNLOADS_PER_LINK);
})();