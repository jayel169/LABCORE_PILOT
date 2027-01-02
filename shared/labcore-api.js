// shared/labcore-api.js
// Adapter between the LIS frontend and the LabCore backend.
// Load this BEFORE labcore-auth.js and labcore-utils.js.
(function () {
  'use strict';

  window.LABCORE_API_BASE = window.LABCORE_API_BASE || window.__LABCORE_API_BASE__ || window.location.origin + '/api';

  /* ---------- SESSION (v8: HttpOnly cookie, no token in localStorage) ---------- */
  // The real session token lives in an HttpOnly cookie that page script
  // cannot read, so XSS cannot steal it. lcGetToken() returns a sentinel
  // purely as a "signed in" flag for legacy page checks; the server
  // ignores non-JWT bearer values and authenticates via the cookie.
  try { localStorage.removeItem('labcore_token'); } catch (e) {}
  window.lcGetToken = function () {
    try { return localStorage.getItem('labcore_current_user') ? 'cookie-session' : null; }
    catch (e) { return null; }
  };
  window.lcSetToken = function () {
    try { localStorage.removeItem('labcore_token'); } catch (e) {}
  };
  window.lcClearToken = function () {
    try { localStorage.removeItem('labcore_token'); } catch (e) {}
  };
  window.lcCsrfToken = function () {
    var m = document.cookie.match(/(?:^|; )labcore_csrf=([^;]*)/);
    return m ? decodeURIComponent(m[1]) : '';
  };
  // HTML escaping helper for every page (stored-XSS defence).
  window.lcEsc = function (v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };
  // CSV cell: quote + neutralise spreadsheet formula injection.
  window.lcCsvCell = function (v) {
    var s = String(v == null ? '' : v);
    if (/^[\s]*[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  // Attach the CSRF header to same-origin API calls made with raw fetch()
  // anywhere in the app (cookie auth is ambient and requires it).
  if (window.fetch && !window.__lcFetchWrapped) {
    window.__lcFetchWrapped = true;
    var nativeFetch = window.fetch.bind(window);
    window.fetch = function (input, opts) {
      opts = opts || {};
      try {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        var method = String(opts.method || (input && input.method) || 'GET').toUpperCase();
        var sameOrigin = url.indexOf(window.location.origin) === 0 || url.charAt(0) === '/';
        if (sameOrigin && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          var headers = new Headers(opts.headers || (input && input.headers) || {});
          if (!headers.has('x-csrf-token')) headers.set('x-csrf-token', window.lcCsrfToken());
          opts = Object.assign({}, opts, { headers: headers, credentials: opts.credentials || 'same-origin' });
        }
      } catch (e) { /* never break a request for the wrapper */ }
      return nativeFetch(input, opts);
    };
  }

  /* ---------- STORE USER AFTER LOGIN ---------- */
  window.lcStoreUserFromLogin = function (apiUser) {
    var payload = {
      role: apiUser.role,
      roleLabel: apiUser.roleLabel || null,
      customRoleName: apiUser.customRoleName || null,
      permissions: apiUser.permissions || [],
      effectiveRoles: apiUser.effectiveRoles || [],
      // v8.9.11: null = role-default sidebar, array = admin tick list.
      sidebarPages: Array.isArray(apiUser.sidebarPages)
        ? apiUser.sidebarPages.slice() : null,
      isOwner: apiUser.isOwner === true,
      isBuilderAdmin: apiUser.isBuilderAdmin === true,
      delegatedAdmin: apiUser.delegatedAdmin === true,
      adminPermissions: Array.isArray(apiUser.adminPermissions)
        ? apiUser.adminPermissions.slice() : [],
      name: apiUser.name,
      email: apiUser.email || null,
      id: apiUser.id,
      staffId: apiUser.id,
      employeeId: apiUser.employeeId,
      department: apiUser.department,
      wardIds: apiUser.wardIds || [],
      loggedInAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString()
    };
    localStorage.setItem('labcore_current_user', JSON.stringify(payload));
  };

  /* ---------- STEP-UP MODAL (v8.5.1) ---------- */
  // Sensitive actions (creating/promoting an admin, resetting an admin PIN,
  // backup download, factory reset) require the signed-in admin to re-enter
  // their password if they have not done so in the last 10 minutes. The
  // server answers 403 {error:'step_up_required'}; lcApiFetch below shows
  // this modal, verifies via POST /auth/step-up, then retries the original
  // request exactly once. Before v8.5.1 only backup.html prompted (with a
  // plain window.prompt) and staff saving just showed the server message
  // with no way to confirm — Jacob's live bug.
  var lcStepUpPromise = null;
  window.lcStepUp = function (message) {
    if (lcStepUpPromise) return lcStepUpPromise;
    lcStepUpPromise = new Promise(function (resolve, reject) {
      var overlay = document.createElement('div');
      overlay.id = 'lcStepUpOverlay';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-labelledby', 'lcStepUpTitle');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(20,18,45,.55);' +
        'display:flex;align-items:center;justify-content:center;padding:16px';
      overlay.innerHTML =
        '<div style="background:#fff;color:#1d1b33;border-radius:14px;max-width:400px;width:100%;' +
        'padding:24px;box-shadow:0 18px 50px rgba(20,18,45,.35);font-family:inherit">' +
        '<h2 id="lcStepUpTitle" style="margin:0 0 8px;font-size:18px">Confirm it\u2019s you</h2>' +
        '<p id="lcStepUpMsg" style="margin:0 0 16px;font-size:14px;line-height:1.5;color:#55516e"></p>' +
        '<label for="lcStepUpPassword" style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">Your password</label>' +
        '<input id="lcStepUpPassword" type="password" autocomplete="current-password" ' +
        'style="width:100%;box-sizing:border-box;height:42px;padding:0 12px;border:1px solid #bdbacb;border-radius:9px;font:inherit">' +
        '<div id="lcStepUpError" role="alert" style="display:none;margin-top:10px;padding:10px 12px;border-radius:8px;' +
        'background:#fbe9e7;color:#8f1d17;font-size:13px;line-height:1.45"></div>' +
        '<div style="display:flex;gap:10px;justify-content:flex-end;margin-top:18px">' +
        '<button type="button" id="lcStepUpCancel" style="height:40px;padding:0 16px;border:1px solid #bdbacb;' +
        'background:#fff;border-radius:9px;font:600 14px inherit;cursor:pointer">Cancel</button>' +
        '<button type="button" id="lcStepUpConfirm" style="height:40px;padding:0 18px;border:0;' +
        'background:#3e3891;color:#fff;border-radius:9px;font:600 14px inherit;cursor:pointer">Confirm</button>' +
        '</div></div>';
      document.body.appendChild(overlay);
      var msg = overlay.querySelector('#lcStepUpMsg');
      msg.textContent = message ||
        'This is a sensitive action. Re-enter your password to continue — you will not be asked again for 10 minutes.';
      var input = overlay.querySelector('#lcStepUpPassword');
      var errorBox = overlay.querySelector('#lcStepUpError');
      var confirmBtn = overlay.querySelector('#lcStepUpConfirm');
      var cancelBtn = overlay.querySelector('#lcStepUpCancel');
      var settled = false;
      function cleanup() {
        document.removeEventListener('keydown', onKey, true);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        lcStepUpPromise = null;
      }
      function fail(err) { if (!settled) { settled = true; cleanup(); reject(err); } }
      function done(data) { if (!settled) { settled = true; cleanup(); resolve(data); } }
      function cancel() {
        var e = new Error('Password confirmation cancelled — nothing was saved.');
        e.code = 'step_up_cancelled';
        fail(e);
      }
      function showError(text) {
        errorBox.textContent = text;
        errorBox.style.display = 'block';
      }
      async function submit() {
        if (confirmBtn.disabled) return;
        var password = input.value;
        if (!password) { showError('Enter your password to continue.'); input.focus(); return; }
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        confirmBtn.textContent = 'Checking…';
        errorBox.style.display = 'none';
        try {
          var data = await lcApiFetchOnce('/auth/step-up', {
            method: 'POST', body: JSON.stringify({ password: password })
          });
          input.value = '';
          done(data);
        } catch (err) {
          input.value = '';
          if (err.status === 429) {
            showError((err.data && err.data.message) ||
              'Too many failed attempts. Wait a few minutes, then try again.');
            confirmBtn.disabled = true;
            confirmBtn.textContent = 'Locked — try later';
            cancelBtn.disabled = false;
            return;
          }
          showError(err.status === 401
            ? 'That password is incorrect. Check it and try again — nothing has been saved yet.'
            : ((err.data && err.data.message) || err.message || 'Could not verify your password.'));
          confirmBtn.disabled = false;
          cancelBtn.disabled = false;
          confirmBtn.textContent = 'Confirm';
          input.focus();
        }
      }
      function onKey(ev) {
        if (ev.key === 'Escape') { ev.preventDefault(); if (!confirmBtn.disabled || cancelBtn.disabled === false) cancel(); }
        else if (ev.key === 'Enter' && document.activeElement === input) { ev.preventDefault(); submit(); }
        else if (ev.key === 'Tab') {
          var focusables = [input, cancelBtn, confirmBtn].filter(function (el) { return !el.disabled; });
          var idx = focusables.indexOf(document.activeElement);
          ev.preventDefault();
          var next = ev.shiftKey
            ? focusables[(idx <= 0 ? focusables.length : idx) - 1]
            : focusables[(idx + 1) % focusables.length];
          next.focus();
        }
      }
      document.addEventListener('keydown', onKey, true);
      confirmBtn.addEventListener('click', submit);
      cancelBtn.addEventListener('click', cancel);
      overlay.addEventListener('mousedown', function (ev) { if (ev.target === overlay) cancel(); });
      setTimeout(function () { input.focus(); }, 30);
    });
    return lcStepUpPromise;
  };

  /* ---------- FETCH WRAPPER ---------- */
  // v8.9.23 sensitive-action approvals: a 202 approval_required answer
  // is remembered (in memory only) so repeating the same action after
  // the owner/another admin approves re-attaches the approval id automatically.
  // (The owner admin never receives a 202 — v8.9.25 owner rule.)
  var lcPendingApprovals = {};
  async function lcApiFetchOnce(path, opts) {
    opts = opts || {};
    var approvalKey = String(opts.method || 'GET').toUpperCase() + ' ' + path;
    var headers = Object.assign(
      { 'Content-Type': 'application/json', 'x-csrf-token': window.lcCsrfToken() },
      opts.headers || {}
    );
    if (lcPendingApprovals[approvalKey] && !headers['x-approval-id']) {
      headers['x-approval-id'] = lcPendingApprovals[approvalKey];
    }
    var res;
    try {
      res = await fetch(window.LABCORE_API_BASE + path, Object.assign({}, opts, { headers: headers }));
    } catch (netErr) {
      var e = new Error('Cannot reach backend at ' + window.LABCORE_API_BASE);
      e.status = 0;
      e.data = { error: 'network' };
      throw e;
    }
    var text = await res.text();
    var data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e2) { data = { raw: text }; }
    if (res.status === 202 && data && data.approvalRequired) {
      if (data.approvalId) lcPendingApprovals[approvalKey] = data.approvalId;
      var approvalErr = new Error(data.message ||
        'This needs the owner or another admin with approval access to approve it first.');
      approvalErr.status = 202;
      approvalErr.data = data;
      throw approvalErr;
    }
    if (res.ok && lcPendingApprovals[approvalKey]) delete lcPendingApprovals[approvalKey];
    if (data && data.waitingToSync) {
      // v8.9.39: queued offline — NOT saved on the server. Warn after
      // the calling screen's own message so it cannot read as success,
      // and do not throw (a manual retry would duplicate the change).
      window.__lcLastWaitingSyncAt = Date.now();
      // Titled + deduped with the offline layer's own toast, so one
      // queued change never produces a stack of identical warnings.
      if (window.lcMessage) window.lcMessage(
        'This change is queued on this device and is not saved on the ' +
        'server yet. Do not issue a final receipt/report from it until it syncs.',
        'warning', { title: 'Waiting to sync', dedupeKey: 'waiting-to-sync', duration: 10000 });
    }
    if (!res.ok) {
      if (res.status === 403 && data && data.error === 'security_setup_required') {
        window.lcClearToken();
        localStorage.removeItem('labcore_current_user');
        if (!/\/login\.html$/i.test(window.location.pathname)) window.location.href = 'login.html';
      }
      var err = new Error((data && (data.message || data.error)) || ('HTTP ' + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  // On 403 step_up_required: show the password modal, verify, then retry the
  // ORIGINAL request exactly once (same path/method/body/headers; CSRF token
  // is re-read on retry). A second step_up_required is surfaced, never looped.
  window.lcApiFetch = async function (path, opts) {
    try {
      return await lcApiFetchOnce(path, opts);
    } catch (err) {
      var needsStepUp = err && err.status === 403 && err.data &&
        err.data.error === 'step_up_required' && path !== '/auth/step-up';
      if (!needsStepUp) {
        /* v8.9.49: server session expired mid-work — mini login over
           the current page (email prefilled), form preserved. The
           original request still fails honestly; retry after signing
           in again. Never for the login/MFA/step-up calls themselves. */
        if (err && err.status === 401 &&
            !/^\/auth\/(login|mfa|step-up|logout)/.test(path) &&
            window.lcShowSessionLogin &&
            !(window.lcSessionLocked && window.lcSessionLocked())) {
          try {
            if (localStorage.getItem('labcore_current_user')) {
              window.lcShowSessionLogin('expired');
            }
          } catch (e) {}
        }
        throw err;
      }
      await window.lcStepUp(err.data.message);
      return lcApiFetchOnce(path, opts);
    }
  };

  window.lcApiPublicFetch = async function (path, opts) {
    opts = opts || {};
    var headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    var response;
    try {
      response = await fetch(window.LABCORE_API_BASE + path,
        Object.assign({}, opts, { headers: headers, credentials: 'omit' }));
    } catch (networkError) {
      var error = new Error('Cannot reach backend at ' + window.LABCORE_API_BASE);
      error.status = 0;
      error.data = { error: 'network' };
      throw error;
    }
    var text = await response.text();
    var data = null;
    try { data = text ? JSON.parse(text) : null; } catch (parseError) { data = { raw: text }; }
    if (!response.ok) {
      var requestError = new Error((data && (data.message || data.error)) || ('HTTP ' + response.status));
      requestError.status = response.status;
      requestError.data = data;
      throw requestError;
    }
    return data;
  };

  window.lcApiGetPublicDelivery = function (id) {
    return window.lcApiPublicFetch('/deliveries/public/' + encodeURIComponent(id));
  };

  window.lcApiVerifyPublicDelivery = function (id, pin) {
    return window.lcApiPublicFetch('/deliveries/public/' + encodeURIComponent(id) + '/verify', {
      method: 'POST', body: JSON.stringify({ pin: pin })
    });
  };

  window.lcApiCreateDelivery = function (delivery) {
    return window.lcApiFetch('/deliveries', { method: 'POST', body: JSON.stringify(delivery) });
  };

  window.lcApiReissueDelivery = function (id, reason) {
    return window.lcApiFetch('/deliveries/' + encodeURIComponent(id) + '/reissue', {
      method: 'POST',
      body: JSON.stringify({ reason: reason })
    });
  };

  window.lcApiListPatientDeliveries = function (patientId) {
    return window.lcApiFetch('/deliveries/patient/' + encodeURIComponent(patientId));
  };

  window.lcApiRevokeDelivery = function (id, reason) {
    return window.lcApiFetch('/deliveries/' + encodeURIComponent(id) + '/revoke', {
      method: 'POST',
      body: JSON.stringify({ reason: reason || 'Revoked by staff' })
    });
  };

  /* ---------- RESERVED IDs (v8.9.6) ---------- */
  // IDs once issued are never reused. Specimen / receipt numbers are
  // issued by the server (omit the ID when saving and use the number
  // the server returns); POST /ids/allocate issues a permanent number
  // up front when a screen truly needs one before saving. A number
  // that was already issued to someone else is refused 409
  // reserved_id_conflict — show that in plain words, never as a code.
  window.lcApiAllocateId = function (type) {
    return window.lcApiFetch('/ids/allocate', {
      method: 'POST', body: JSON.stringify({ type: type })
    });
  };
  window.lcIsReservedIdConflict = function (err) {
    return !!(err && err.status === 409 && err.data &&
      err.data.error === 'reserved_id_conflict');
  };
  window.lcReservedIdMessage = function (err) {
    if (!window.lcIsReservedIdConflict(err)) return null;
    var issued = err.data.entityId ? ' (' + err.data.entityId + ')' : '';
    return (err.data.message ||
      ('That number' + issued + ' has already been issued and can never be reused.')) +
      ' Nothing was saved with it — refresh and try again so the server issues a new number.';
  };

  /* ---------- LOGIN ---------- */
  window.lcApiLogin = async function (email, password) {
    var data = await window.lcApiFetch('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: email, password: password })
    });
    if (data && data.token && !data.mfaRequired) {
      window.lcSetToken(data.token);
      window.lcStoreUserFromLogin(data.user);
    }
    return data;
  };

  // v8.9.23: after setting/changing your own password the server ends
  // every session and sends you back to the login page — never straight
  // into the app. Clear the browser session copy to match.
  window.lcClearClientSession = function () {
    window.lcClearToken();
    try { localStorage.removeItem('labcore_current_user'); } catch (e) {}
    try { localStorage.removeItem('labcore_current_session'); } catch (e) {}
  };

  window.lcApiCompleteSecuritySetup = async function (details) {
    var data = await window.lcApiFetch('/auth/security/setup', {
      method: 'POST',
      body: JSON.stringify(details)
    });
    if (data && data.signInRequired) window.lcClearClientSession();
    else if (data && data.token) {
      window.lcSetToken(data.token);
      window.lcStoreUserFromLogin(data.user);
    }
    return data;
  };

  window.lcApiChangePassword = async function (details) {
    var data = await window.lcApiFetch('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify(details)
    });
    if (data && data.signInRequired) window.lcClearClientSession();
    return data;
  };

  window.lcApiGetCriticalAlerts = async function () {
    var data = await window.lcApiFetch('/critical-alerts');
    return Array.isArray(data) ? data : [];
  };

  window.lcApiGetCriticalAlertSummary = async function () {
    return await window.lcApiFetch('/critical-alerts/summary');
  };

  window.lcApiGetCriticalClinicians = async function () {
    var data = await window.lcApiFetch('/critical-alerts/clinicians');
    return Array.isArray(data) ? data : [];
  };

  window.lcApiAssignCriticalAlert = async function (alertId, staffId) {
    return await window.lcApiFetch('/critical-alerts/' + encodeURIComponent(alertId) + '/assign', {
      method: 'POST', body: JSON.stringify({ staffId: staffId })
    });
  };

  window.lcApiContactCriticalClinician = async function (alertId, method, note) {
    return await window.lcApiFetch('/critical-alerts/' + encodeURIComponent(alertId) + '/contact', {
      method: 'POST', body: JSON.stringify({ method: method, note: note })
    });
  };

  window.lcApiAcknowledgeCriticalAlert = async function (alertId, note) {
    var result = await window.lcApiFetch('/critical-alerts/' + encodeURIComponent(alertId) + '/acknowledge', {
      method: 'POST', body: JSON.stringify({ note: note || '' })
    });
    // Stop local notifications for this alert immediately
    if (window.lcMarkCriticalSeen) window.lcMarkCriticalSeen(alertId);
    return result;
  };

  window.lcApiGetTurnaround = async function () {
    return await window.lcApiFetch('/turnaround');
  };

  window.lcApiSetTurnaroundTarget = async function (panel, targetHours) {
    return await window.lcApiFetch('/turnaround/targets/' + encodeURIComponent(panel), {
      method: 'PUT', body: JSON.stringify({ targetHours: targetHours })
    });
  };

  /* ---------- LOGOUT ---------- */
  window.lcApiLogout = async function () {
    try {
      await window.lcApiFetch('/auth/logout', { method: 'POST' });
      return true;
    } finally {
      window.lcClearToken();
      localStorage.removeItem('labcore_current_user');
    }
  };

  /* ---------- HEALTH ---------- */
  window.lcApiHealth = async function () {
    try {
      var h = await window.lcApiFetch('/health');
      return h && h.ok;
    } catch (e) { return false; }
  };

  /* =========================================================
     PATIENT API
  ========================================================= */

  window.lcApiGetPatients = async function (limit) {
    var data = await window.lcApiFetch('/patients' + (limit ? '?limit=' + encodeURIComponent(limit) : ''));
    return Array.isArray(data) ? data : [];
  };

  window.lcApiGetPatient = async function (id) {
    if (!id) return null;
    try {
      return await window.lcApiFetch('/patients/' + encodeURIComponent(id));
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  };

  window.lcApiSavePatient = async function (patient) {
    if (!patient || !patient.id) throw new Error('patient.id is required');
    var res = await window.lcApiFetch('/patients', {
      method: 'POST',
      body: JSON.stringify(patient)
    });
    if (res && res.renamed && res.renamed.length) applyRenamed([patient], res.renamed);
    return res;
  };

  // v8.9.52: the server accepts at most 100 patients per save
  // (routes/patients.js). Registration loads up to 200, so sending the
  // whole list in one request was rejected and the new patient never
  // reached the server. Send sequentially in chunks the server
  // accepts; a failed chunk rejects the whole call (earlier chunks
  // are already saved and re-saving them is idempotent), so callers
  // must not show success until this resolves.
  window.lcApiSavePatients = async function (list) {
    if (!Array.isArray(list)) throw new Error('Expected an array');
    if (!list.length) return { ok: true, count: 0, renamed: [] };
    var renamed = [];
    var waitingToSync = false;
    for (var i = 0; i < list.length; i += 100) {
      const res = await window.lcApiFetch('/patients', {
        method: 'POST',
        body: JSON.stringify({ patients: list.slice(i, i + 100) })
      });
      if (res && res.waitingToSync) waitingToSync = true;
      if (res && res.renamed && res.renamed.length) {
        applyRenamed(list, res.renamed);
        renamed = renamed.concat(res.renamed);
      }
    }
    var out = { ok: true, count: list.length, renamed: renamed };
    if (waitingToSync) out.waitingToSync = true;
    return out;
  };

  // The server gives a new number when another computer already used one.
  // Update this browser's copy so the next save sends the new number.
  function applyRenamed(list, renamed) {
    const fix = function (patients) {
      renamed.forEach(function (r) {
        patients.forEach(function (p) {
          if (r.type === 'patient' && p.id === r.from && p.createdAt === r.createdAt) {
            p.id = r.to;
            (p.encounters || []).forEach(function (e) { if (e.patientId === r.from) e.patientId = r.to; });
          }
          if (r.type === 'visit' && p.id === r.patientId) {
            (p.encounters || []).forEach(function (e) {
              if (e.visitId === r.from && e.createdAt === r.createdAt) {
                e.visitId = r.to;
                (e.orders || []).forEach(function (o) { if (o.encounterId) o.encounterId = r.to; });
              }
            });
          }
        });
      });
      return patients;
    };
    fix(list);
    try {
      const stored = window.lcMemPatientsOrNull();
      if (stored) window.lcMemSetPatients(fix(stored));
    } catch (e) {}
    const text = renamed.map(function (r) { return r.from + ' is now ' + r.to; }).join(', ');
    if (window.lcToast) window.lcToast('Provisional number already issued: ' + text + ' (permanent). IDs once issued are never reused — reprint any label or receipt with the new number.', 'warning');
  }

  window.lcApiUpdateOrder = function (visitId, orderId, order) {
    return window.lcApiFetch('/encounters/' + encodeURIComponent(visitId) +
      '/orders/' + encodeURIComponent(orderId), {
        method: 'PUT',
        body: JSON.stringify(order)
      });
  };

  window.lcApiRegisterOrderSpecimens = function (visitId, orders) {
    return window.lcApiFetch('/encounters/' + encodeURIComponent(visitId) + '/specimens', {
      method: 'PUT',
      body: JSON.stringify({ orders: orders })
    });
  };

  window.lcApiGetStaff = function () {
    return window.lcApiFetch('/staff');
  };

  window.lcApiGetPrices = function () {
    return window.lcApiFetch('/prices');
  };

  window.lcApiSetPrice = function (category, key, value) {
    return window.lcApiFetch('/prices/' + encodeURIComponent(category) + '/' + encodeURIComponent(key), {
      method: 'PUT',
      body: JSON.stringify(value)
    });
  };

  window.lcApiDeletePrice = function (category, key) {
    return window.lcApiFetch('/prices/' + encodeURIComponent(category) + '/' + encodeURIComponent(key), {
      method: 'DELETE'
    });
  };

  window.lcApiPriceHistory = function () {
    return window.lcApiFetch('/prices/history?limit=100');
  };

  window.lcApiSyncPrices = function (prices) {
    return window.lcApiFetch('/prices/sync', {
      method: 'POST',
      body: JSON.stringify(prices)
    });
  };

  window.lcApiGetStaffDirectory = function () {
    return window.lcApiFetch('/staff/directory');
  };

  window.lcApiGetAppointments = function (opts) {
    opts = opts || {};
    var qs = Object.keys(opts).filter(function (key) {
      return opts[key] !== undefined && opts[key] !== null && opts[key] !== '';
    }).map(function (key) {
      return encodeURIComponent(key) + '=' + encodeURIComponent(opts[key]);
    }).join('&');
    return window.lcApiFetch('/appointments' + (qs ? '?' + qs : ''));
  };

  window.lcApiCreateAppointment = function (appointment) {
    return window.lcApiFetch('/appointments', {
      method: 'POST', body: JSON.stringify(appointment)
    });
  };

  window.lcApiUpdateAppointment = function (id, appointment) {
    return window.lcApiFetch('/appointments/' + encodeURIComponent(id), {
      method: 'PUT', body: JSON.stringify(appointment)
    });
  };

  window.lcApiSetAppointmentStatus = function (id, status) {
    return window.lcApiFetch('/appointments/' + encodeURIComponent(id) + '/status', {
      method: 'PATCH', body: JSON.stringify({ status: status })
    });
  };

  window.lcApiCreateStaff = function (staff) {
    return window.lcApiFetch('/staff', { method: 'POST', body: JSON.stringify(staff) });
  };

  window.lcApiUpdateStaff = function (id, staff) {
    return window.lcApiFetch('/staff/' + encodeURIComponent(id), {
      method: 'PUT', body: JSON.stringify(staff)
    });
  };

  window.lcApiResetStaffPin = function (id, newPin) {
    return window.lcApiFetch('/staff/' + encodeURIComponent(id) + '/reset-pin', {
      method: 'POST', body: JSON.stringify({ newPin: newPin })
    });
  };

  window.lcApiSetStaffStatus = function (id, enabled, reason) {
    return window.lcApiFetch('/staff/' + encodeURIComponent(id) + (enabled ? '/enable' : '/disable'), {
      method: 'POST', body: JSON.stringify({ reason: reason || '' })
    });
  };

  window.lcApiDeleteStaff = function (id) {
    return window.lcApiFetch('/staff/' + encodeURIComponent(id), { method: 'DELETE' });
  };

  window.lcApiRecordPayment = function (payment) {
    return window.lcApiFetch('/billing/payments', {
      method: 'POST',
      body: JSON.stringify(payment)
    });
  };

  window.lcApiCreateBankTransfer = function (transfer) {
    return window.lcApiFetch('/billing/payments/bank-transfer', {
      method: 'POST',
      body: JSON.stringify(transfer)
    });
  };

  window.lcApiGetPendingPayments = function () {
    return window.lcApiFetch('/billing/payments?status=pending');
  };

  window.lcApiReconcilePayment = function (paymentId, action, note) {
    return window.lcApiFetch('/billing/payments/' + encodeURIComponent(paymentId) + '/reconcile', {
      method: 'POST',
      body: JSON.stringify({ action: action, note: note || '' })
    });
  };

  window.lcApiStartPaystack = function (checkout) {
    return window.lcApiFetch('/billing/paystack/initialize', {
      method: 'POST',
      body: JSON.stringify(checkout)
    });
  };

  window.lcApiVerifyPaystack = function (reference) {
    return window.lcApiFetch('/billing/paystack/verify', {
      method: 'POST',
      body: JSON.stringify({ reference: reference })
    });
  };

  window.lcApiGetInsuranceClaims = function () {
    return window.lcApiFetch('/billing/claims');
  };

  window.lcApiSubmitInsuranceClaim = function (claim) {
    return window.lcApiFetch('/billing/claims', {
      method: 'POST',
      body: JSON.stringify(claim)
    });
  };

  window.lcApiUpdateInsuranceClaim = function (claimId, status, note) {
    return window.lcApiFetch('/billing/claims/' + encodeURIComponent(claimId), {
      method: 'PATCH',
      body: JSON.stringify({ status: status, note: note || '' })
    });
  };

  // Omit receiptNumber for a new receipt: the server issues the next
  // permanent number and returns it as { receiptNumber, allocated }.
  // Only send a number for a reprint of that same visit's receipt.
  window.lcApiSaveReceipt = function (receipt) {
    var payload = Object.assign({}, receipt);
    if (!String(payload.receiptNumber || '').trim()) delete payload.receiptNumber;
    return window.lcApiFetch('/receipts', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  };

  window.lcApiGetReceipts = async function () {
    var data = await window.lcApiFetch('/receipts');
    return Array.isArray(data) ? data : [];
  };

  window.lcApiDeletePatient = async function (id) {
    if (!id) return false;
    try {
      await window.lcApiFetch('/patients/' + encodeURIComponent(id), { method: 'DELETE' });
      return true;
    } catch (e) {
      return false;
    }
  };

  window.lcApiReady = function () {
    return !!(window.lcGetToken && window.lcGetToken());
  };

  /* =========================================================
     AUDIT API
  ========================================================= */

  window.lcApiAudit = function (event, payload) {
    if (!window.lcApiFetch || !window.lcGetToken || !window.lcGetToken()) return;
    payload = payload || {};
    window.lcApiFetch('/audit', {
      method: 'POST',
      body: JSON.stringify({
        event: event,
        entity: payload.entity || '',
        entityId: payload.entityId || '',
        patientId: payload.patientId || '',
        patientName: payload.patientName || '',
        visitId: payload.visitId || '',
        specimenId: payload.specimenId || '',
        panel: payload.panel || '',
        test: payload.test || '',
        department: payload.department || '',
        before: payload.before || null,
        after: payload.after || null,
        note: payload.note || '',
        durationMs: payload.durationMs || null
      })
    }).catch(function (e) {
      console.warn('[audit] server write failed:', e.message);
    });
  };

  window.lcApiGetAudit = async function (opts) {
    opts = opts || {};
    var qs = [];
    if (opts.from)  qs.push('from=' + encodeURIComponent(opts.from));
    if (opts.to)    qs.push('to=' + encodeURIComponent(opts.to));
    if (opts.by)    qs.push('by=' + encodeURIComponent(opts.by));
    if (opts.event) qs.push('event=' + encodeURIComponent(opts.event));
    if (opts.q)     qs.push('q=' + encodeURIComponent(opts.q));
    if (opts.limit) qs.push('limit=' + encodeURIComponent(opts.limit));
    var path = '/audit' + (qs.length ? '?' + qs.join('&') : '');
    var data = await window.lcApiFetch(path);
    return Array.isArray(data) ? data : [];
  };

  window.lcApiGetAuditUsers = async function () {
    var data = await window.lcApiFetch('/audit/users');
    return Array.isArray(data) ? data : [];
  };

  /* =========================================================
     SPECIMEN API
  ========================================================= */

  window.lcApiGetSpecimens = async function () {
    var data = await window.lcApiFetch('/specimens');
    return Array.isArray(data) ? data : [];
  };

  // Omit specimenId for a new specimen: the server issues the next
  // permanent number and returns it in { specimens: [{ specimenId }] }.
  // Only send an ID the server already issued for this patient/visit.
  window.lcApiSaveSpecimen = async function (specimen) {
    if (!specimen) throw new Error('specimen is required');
    var payload = Object.assign({}, specimen);
    if (!String(payload.specimenId || '').trim()) delete payload.specimenId;
    return await window.lcApiFetch('/specimens', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  };

  window.lcApiSaveSpecimens = async function (list) {
    if (!Array.isArray(list)) throw new Error('Expected an array');
    if (!list.length) return { ok: true, count: 0 };
    var payload = list.map(function (s) {
      var copy = Object.assign({}, s);
      if (!String(copy.specimenId || '').trim()) delete copy.specimenId;
      return copy;
    });
    return await window.lcApiFetch('/specimens', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  };

  window.lcApiMarkSpecimenPrinted = async function (specimenId) {
    if (!specimenId) return false;
    try {
      await window.lcApiFetch('/specimens/' + encodeURIComponent(specimenId) + '/mark-printed', {
        method: 'POST'
      });
      return true;
    } catch (e) {
      console.warn('[specimen] mark-printed failed:', e.message);
      return false;
    }
  };

  window.lcApiGetSpecimenEvents = async function (specimenId) {
    return await window.lcApiFetch('/specimens/' + encodeURIComponent(specimenId) + '/events');
  };

  window.lcApiAddSpecimenEvent = async function (specimenId, event) {
    return await window.lcApiFetch('/specimens/' + encodeURIComponent(specimenId) + '/events', {
      method: 'POST',
      body: JSON.stringify(event)
    });
  };

  window.lcApiGetQcControls = async function () {
    var data = await window.lcApiFetch('/qc/controls');
    return Array.isArray(data) ? data : [];
  };

  window.lcApiCreateQcControl = async function (control) {
    return await window.lcApiFetch('/qc/controls', {
      method: 'POST',
      body: JSON.stringify(control)
    });
  };

  window.lcApiDeactivateQcControl = async function (controlId) {
    return await window.lcApiFetch('/qc/controls/' + encodeURIComponent(controlId) + '/deactivate', {
      method: 'PATCH'
    });
  };

  window.lcApiGetQcRuns = async function (params) {
    var qs = params ? '?' + Object.keys(params).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
    }).join('&') : '';
    var data = await window.lcApiFetch('/qc/runs' + qs);
    return Array.isArray(data) ? data : [];
  };

  window.lcApiGetQcStatus = async function () {
    return await window.lcApiFetch('/qc/status');
  };

  window.lcApiGetQcChart = async function (controlId, days) {
    return await window.lcApiFetch('/qc/controls/' + encodeURIComponent(controlId) + '/chart?days=' + (days || 0));
  };

  window.lcApiReviewQcRun = async function (runId, correctiveAction) {
    return await window.lcApiFetch('/qc/runs/' + encodeURIComponent(runId) + '/review', {
      method: 'PATCH',
      body: JSON.stringify({ correctiveAction: correctiveAction })
    });
  };

  window.lcApiRecordQcRun = async function (run) {
    return await window.lcApiFetch('/qc/runs', {
      method: 'POST',
      body: JSON.stringify(run)
    });
  };

  /* =========================================================
     ENCOUNTER & ORDER API
  ========================================================= */

  window.lcApiGetEncounters = async function (patientId) {
    if (!patientId) return [];
    var data = await window.lcApiFetch('/encounters/patient/' + encodeURIComponent(patientId));
    return Array.isArray(data) ? data : [];
  };

  window.lcApiGetEncounter = async function (visitId) {
    if (!visitId) return null;
    try {
      return await window.lcApiFetch('/encounters/' + encodeURIComponent(visitId));
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  };

  window.lcApiSearchOrders = async function (opts) {
    opts = opts || {};
    var qs = [];
    if (opts.type)         qs.push('type=' + encodeURIComponent(opts.type));
    if (opts.resultStatus) qs.push('resultStatus=' + encodeURIComponent(opts.resultStatus));
    if (opts.status)       qs.push('status=' + encodeURIComponent(opts.status));
    if (opts.from)         qs.push('from=' + encodeURIComponent(opts.from));
    if (opts.to)           qs.push('to=' + encodeURIComponent(opts.to));
    if (opts.limit)        qs.push('limit=' + encodeURIComponent(opts.limit));
    var path = '/encounters' + (qs.length ? '?' + qs.join('&') : '');
    var data = await window.lcApiFetch(path);
    return Array.isArray(data) ? data : [];
  };

  window.lcApiGetLabOrders = async function (limit) {
    return await window.lcApiSearchOrders({ type: 'Laboratory', limit: limit || 500 });
  };

  /* =========================================================
     CONFIG API
  ========================================================= */

  window.lcApiGetPanels = async function () {
    var data = await window.lcApiFetch('/config/panels');
    return Array.isArray(data) ? data : [];
  };

  window.lcApiGetPanelCategories = async function () {
    var data = await window.lcApiFetch('/config/categories');
    return Array.isArray(data) ? data : [];
  };
  window.lcApiSavePanelCategories = async function (categories) {
    return await window.lcApiFetch('/config/categories', { method:'PUT', body: JSON.stringify(categories || []) });
  };
  window.lcApiSavePanel = async function (panel) {
    if (!panel || !panel.id) throw new Error('panel.id is required');
    return await window.lcApiFetch('/config/panels/' + encodeURIComponent(panel.id), {
      method: 'PUT',
      body: JSON.stringify(panel)
    });
  };

  window.lcApiDeletePanel = async function (panelId) {
    if (!panelId) return false;
    await window.lcApiFetch('/config/panels/' + encodeURIComponent(panelId), { method: 'DELETE' });
    return true;
  };

  window.lcApiGetReferenceRanges = async function () {
    var data = await window.lcApiFetch('/config/reference-ranges');
    return (data && typeof data === 'object') ? data : {};
  };

  window.lcApiSaveReferenceRanges = async function (panelId, ranges) {
    if (!panelId) throw new Error('panelId required');
    return await window.lcApiFetch('/config/reference-ranges/' + encodeURIComponent(panelId), {
      method: 'PUT',
      body: JSON.stringify(ranges || {})
    });
  };

  window.lcApiGetUnits = async function () {
    var data = await window.lcApiFetch('/config/units');
    return Array.isArray(data) ? data : [];
  };

  window.lcApiSaveUnit = async function (unit) {
    return await window.lcApiFetch('/config/units', {
      method: 'POST',
      body: JSON.stringify(unit)
    });
  };

  window.lcApiDeleteUnit = async function (unitId) {
    if (!unitId) return false;
    try {
      await window.lcApiFetch('/config/units/' + encodeURIComponent(unitId), { method: 'DELETE' });
      return true;
    } catch (e) { return false; }
  };

  /* =========================================================
     IMAGING API
  ========================================================= */

  window.lcApiGetImagingStudies = async function (opts) {
    opts = opts || {};
    var qs = [];
    if (opts.modality) qs.push('modality=' + encodeURIComponent(opts.modality));
    if (opts.status)   qs.push('status=' + encodeURIComponent(opts.status));
    if (opts.from)     qs.push('from=' + encodeURIComponent(opts.from));
    if (opts.to)       qs.push('to=' + encodeURIComponent(opts.to));
    if (opts.limit)    qs.push('limit=' + encodeURIComponent(opts.limit));
    var path = '/imaging/studies' + (qs.length ? '?' + qs.join('&') : '');
    var data = await window.lcApiFetch(path);
    if (Array.isArray(data)) return data;
    // v8.9 unified envelope: { studies:[...] } / { items:[...] }
    return (data && (data.studies || data.items || data.data)) || [];
  };

  window.lcApiGetImagingStudy = async function (studyId) {
    if (!studyId) return null;
    try {
      return await window.lcApiFetch('/imaging/studies/' + encodeURIComponent(studyId));
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  };

  window.lcApiCreateImagingStudy = function (study) {
    return window.lcApiFetch('/imaging/studies', {
      method: 'POST', body: JSON.stringify(study)
    });
  };

  window.lcApiSetImagingStudyStatus = async function (studyId, status, opts) {
    opts = opts || {};
    var path = '/imaging/studies/' + encodeURIComponent(studyId) + '/status';
    try {
      return await window.lcApiFetch(path, {
        method: 'PATCH',
        body: JSON.stringify({ status: status, reason: opts.reason || '',
          noImageAcknowledged: !!opts.noImageAcknowledged,
          noImageReason: opts.noImageReason || '' })
      });
    } catch (err) {
      // v8.9 lifecycle vocabulary: if the server only speaks
      // requested/acquired/submitted/..., retry once with that name.
      var lifecycle = { 'Requested': 'requested', 'In Progress': 'acquired',
        'Acquired': 'acquired', 'With Radiologist': 'submitted',
        'Reported': 'reporting', 'Verified': 'signed', 'Released': 'signed',
        'Cancelled': 'cancelled' }[status];
      var invalid = err && (err.status === 400 || err.status === 422) &&
        /invalid|unknown|unsupported/i.test(String(err.message || '') +
          ' ' + JSON.stringify(err.data || {}));
      if (!lifecycle || !invalid) throw err;
      return window.lcApiFetch(path, {
        method: 'PATCH',
        body: JSON.stringify({ status: lifecycle, lifecycle: lifecycle,
                               reason: opts.reason || '',
                               noImageAcknowledged: !!opts.noImageAcknowledged,
                               noImageReason: opts.noImageReason || '' })
      });
    }
  };

  window.lcApiUploadImagingFile = function (studyId, file, captionOrCategory, onProgress) {
    return new Promise(function (resolve, reject) {
      var token = window.lcGetToken();
      if (!token) return reject(new Error('Not signed in'));
      var xhr = new XMLHttpRequest();
      xhr.open('POST', window.LABCORE_API_BASE +
        '/imaging/studies/' + encodeURIComponent(studyId) + '/files');
      xhr.setRequestHeader('x-csrf-token', window.lcCsrfToken()); xhr.withCredentials = true;
      if (onProgress && xhr.upload) {
        xhr.upload.onprogress = function (e) {
          if (e.lengthComputable) onProgress(e.loaded / e.total);
        };
      }
      xhr.onload = function () {
        var data = null;
        try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300) return resolve(data);
        var err = new Error((data && data.message) || ('HTTP ' + xhr.status));
        err.status = xhr.status; err.data = data;
        reject(err);
      };
      xhr.onerror = function () { reject(new Error('Network error during upload')); };
      var form = new FormData();
      form.append('file', file);
      // Third arg can be a caption string or the category 'report' / 'image'
      var category = 'image';
      var caption = null;
      if (captionOrCategory === 'report' || captionOrCategory === 'image') {
        category = captionOrCategory;
      } else if (captionOrCategory) {
        caption = String(captionOrCategory);
      }
      form.append('category', category);
      if (caption) form.append('caption', caption);
      xhr.send(form);
    });
  };

  window.lcApiGetImagingFileUrl = function (studyId, fileId) {
    return window.LABCORE_API_BASE +
      '/imaging/studies/' + encodeURIComponent(studyId) +
      '/files/' + encodeURIComponent(fileId);
  };

  window.lcApiDeleteImagingFile = function (studyId, fileId) {
    return window.lcApiFetch(
      '/imaging/studies/' + encodeURIComponent(studyId) +
      '/files/' + encodeURIComponent(fileId),
      { method: 'DELETE' }
    );
  };

  window.lcApiSaveSafetyChecklist = function (studyId, checklist) {
    return window.lcApiFetch('/imaging/studies/' + encodeURIComponent(studyId) + '/safety-checklist', {
      method: 'PUT', body: JSON.stringify(checklist || {})
    });
  };

  window.lcApiSaveImagingReport = function (studyId, report) {
    return window.lcApiFetch('/imaging/studies/' + encodeURIComponent(studyId) + '/reports', {
      method: 'POST', body: JSON.stringify(report)
    });
  };

  /* v8.9: server report draft (autosave). Separate from POST /reports,
     which signs/amends — autosave must never spam
     versions. Callers treat 404/405 as "device-only draft" and say so. */
  window.lcApiSaveImagingReportDraft = function (studyId, report) {
    return window.lcApiFetch('/imaging/studies/' + encodeURIComponent(studyId) + '/report-draft', {
      method: 'PUT', body: JSON.stringify(report || {})
    });
  };

  /* v8.9 DICOM helpers (existing /api/dicom endpoints). */
  window.lcApiGetDicomInstances = async function (studyId) {
    var data = await window.lcApiFetch('/dicom/instances' +
      (studyId ? '?studyId=' + encodeURIComponent(studyId) : ''));
    if (Array.isArray(data)) return data;
    return (data && (data.instances || data.items || data.data)) || [];
  };
  window.lcApiGetDicomMeasurements = function (instanceId) {
    return window.lcApiFetch('/dicom/instances/' + encodeURIComponent(instanceId) + '/measurements');
  };
  window.lcApiSaveDicomMeasurement = function (instanceId, measurement) {
    return window.lcApiFetch('/dicom/instances/' + encodeURIComponent(instanceId) + '/measurements', {
      method: 'POST', body: JSON.stringify(measurement || {})
    });
  };
  window.lcApiUpdateDicomMeasurement = function (instanceId, measurementId, measurement) {
    return window.lcApiFetch('/dicom/instances/' + encodeURIComponent(instanceId) +
      '/measurements/' + encodeURIComponent(measurementId),
      { method: 'PUT', body: JSON.stringify(measurement || {}) });
  };
  window.lcApiDeleteDicomMeasurement = function (instanceId, measurementId) {
    return window.lcApiFetch('/dicom/instances/' + encodeURIComponent(instanceId) +
      '/measurements/' + encodeURIComponent(measurementId), { method: 'DELETE' });
  };
  window.lcApiClaimImagingStudy = function (studyId) {
    return window.lcApiFetch('/dicom/studies/' + encodeURIComponent(studyId) + '/claim',
      { method: 'POST', body: '{}' });
  };
  window.lcApiAssignImagingStudy = function (studyId, staffId) {
    return window.lcApiFetch('/dicom/studies/' + encodeURIComponent(studyId) + '/assign',
      { method: 'POST', body: JSON.stringify({ staffId: staffId || null }) });
  };

  window.lcApiGetPatientImaging = async function (patientId) {
    if (!patientId) return [];
    var data = await window.lcApiFetch('/imaging/patients/' + encodeURIComponent(patientId));
    if (Array.isArray(data)) return data;
    return (data && (data.studies || data.items || data.priors || data.data)) || [];
  };
    window.lcApiGetPendingImaging = async function (opts) {
    opts = opts || {};
    var qs = [];
    if (opts.modality) qs.push('modality=' + encodeURIComponent(opts.modality));
    if (opts.all) qs.push('all=1');
    var path = '/imaging/pending' + (qs.length ? '?' + qs.join('&') : '');
    var data = await window.lcApiFetch(path);
    if (Array.isArray(data)) return data;
    return (data && (data.items || data.pending || data.studies || data.data)) || [];
  };

  window.lcApiSearchPatients = async function (query) {
    if (!query) return [];
    var data = await window.lcApiFetch('/patients?q=' + encodeURIComponent(query));
    return Array.isArray(data) ? data : [];
  };

  /* =========================================================
     PHARMACY API
  ========================================================= */

  window.lcApiGetPharmacyDrugs = async function (opts) {
    opts = opts || {};
    var qs = [];
    if (opts.q) qs.push('q=' + encodeURIComponent(opts.q));
    if (opts.includeInactive) qs.push('includeInactive=1');
    var path = '/pharmacy/drugs' + (qs.length ? '?' + qs.join('&') : '');
    var data = await window.lcApiFetch(path);
    return Array.isArray(data) ? data : [];
  };

  window.lcApiCreatePharmacyDrug = function (drug) {
    return window.lcApiFetch('/pharmacy/drugs', {
      method: 'POST', body: JSON.stringify(drug)
    });
  };

  window.lcApiUpdatePharmacyDrug = function (id, changes) {
    return window.lcApiFetch('/pharmacy/drugs/' + encodeURIComponent(id), {
      method: 'PUT', body: JSON.stringify(changes)
    });
  };

  window.lcApiGetDrugBatches = async function (drugId) {
    if (!drugId) return [];
    var data = await window.lcApiFetch('/pharmacy/drugs/' + encodeURIComponent(drugId) + '/batches');
    return Array.isArray(data) ? data : [];
  };

  window.lcApiReceivePharmacyBatch = function (batch) {
    return window.lcApiFetch('/pharmacy/batches', {
      method: 'POST', body: JSON.stringify(batch)
    });
  };

  window.lcApiWriteOffBatch = function (batchId, reason) {
    return window.lcApiFetch('/pharmacy/batches/' + encodeURIComponent(batchId) + '/writeoff', {
      method: 'POST', body: JSON.stringify({ reason: reason || 'Expired' })
    });
  };

  window.lcApiDispense = function (dispense) {
    return window.lcApiFetch('/pharmacy/dispenses', {
      method: 'POST', body: JSON.stringify(dispense)
    });
  };

  window.lcApiGetDispenses = async function (opts) {
    opts = opts || {};
    var qs = [];
    if (opts.from) qs.push('from=' + encodeURIComponent(opts.from));
    if (opts.to)   qs.push('to=' + encodeURIComponent(opts.to));
    if (opts.patientId) qs.push('patientId=' + encodeURIComponent(opts.patientId));
    var path = '/pharmacy/dispenses' + (qs.length ? '?' + qs.join('&') : '');
    var data = await window.lcApiFetch(path);
    return Array.isArray(data) ? data : [];
  };

  window.lcApiReturnDispense = function (dispenseId, reason) {
    return window.lcApiFetch('/pharmacy/dispenses/' + encodeURIComponent(dispenseId) + '/return', {
      method: 'POST', body: JSON.stringify({ reason: reason })
    });
  };

  window.lcApiGetPharmacyAlerts = async function () {
    return await window.lcApiFetch('/pharmacy/alerts');
  };

  window.lcApiGetPendingPrescriptions = async function () {
    var data = await window.lcApiFetch('/pharmacy/pending');
    return Array.isArray(data) ? data : [];
  };

  /* =========================================================
     ORDER LOCK API
  ========================================================= */

  window.lcApiGetOrderLock = async function (visitId, orderId) {
    try {
      return await window.lcApiFetch('/encounters/' + encodeURIComponent(visitId) +
                                     '/orders/' + encodeURIComponent(orderId) + '/lock');
    } catch (e) { return null; }
  };

  window.lcApiClaimOrderLock = function (visitId, orderId) {
    return window.lcApiFetch('/encounters/' + encodeURIComponent(visitId) +
                             '/orders/' + encodeURIComponent(orderId) + '/lock',
                             { method: 'PUT' });
  };

  window.lcApiReleaseOrderLock = function (visitId, orderId) {
    return window.lcApiFetch('/encounters/' + encodeURIComponent(visitId) +
                             '/orders/' + encodeURIComponent(orderId) + '/lock',
                             { method: 'DELETE' });
  };
  window.lcApiGetImagingProcedures = async function (opts) {
  opts = opts || {};
  var qs = [];
  if (opts.modality) qs.push('modality=' + encodeURIComponent(opts.modality));
  var data = await window.lcApiFetch('/imaging/procedures' + (qs.length ? '?' + qs.join('&') : ''));
  return Array.isArray(data) ? data : [];
};

window.lcApiSaveImagingProcedure = function (procedure) {
  return window.lcApiFetch('/imaging/procedures', {
    method: 'POST', body: JSON.stringify(procedure)
  });
};

window.lcApiDeleteImagingProcedure = function (id) {
  return window.lcApiFetch('/imaging/procedures/' + encodeURIComponent(id), { method: 'DELETE' });
};

  console.log('🔌 LabCore API adapter loaded — backend:', window.LABCORE_API_BASE);
})();