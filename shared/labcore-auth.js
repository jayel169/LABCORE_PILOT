// shared/labcore-auth.js
// LabCore Auth — server session (HttpOnly cookie) + minimal tab profile.
// No PINs/passwords/tokens in browser storage (v8.9.43).
(function () {
  'use strict';

  const STORAGE_KEY = 'labcore_current_user';
  const LOCK_KEY = 'labcore_login_lockouts';
  const ATTEMPTS_KEY = 'labcore_login_attempts';
  const IDLE_TIMEOUT_MS = 15 * 60 * 1000;     // 15 min idle → logout
  const LOCKOUT_MS = 5 * 60 * 1000;            // 5 min after 5 failures
  const MAX_ATTEMPTS = 5;

  const ROLES = {
    scientist: {
      id: 'scientist', label: 'Lab Scientist', short: 'LS',
            pages: [
        'dashboard.html', 'patient-registration.html', 'patient-merge.html',
        'lab-reception.html', 'result-entry.html', 'amendment-requests.html', 'test-configuration.html',
        'price-management.html', 'reports.html', 'requests.html',
        'label-designer.html', 'data-management.html', 'qc.html',
        'micro-worklist.html', 'micro-report.html', 'messages.html',
        'tat-board.html',
        'nursing-station.html', 'ward-board.html', 'critical-followup.html'
      ],
      canEnterResults: true, canValidate: true, canAmend: true,
      canRejectSpecimen: true, canConfig: true, canConsult: false,
      canBill: false, canImaging: false
    },
    lab_manager: {
      id: 'lab_manager', label: 'Lab Manager', short: 'LM',
      pages: [
        'dashboard.html', 'patient-registration.html', 'patient-merge.html',
        'lab-reception.html', 'result-entry.html', 'amendment-requests.html',
        'test-configuration.html', 'price-management.html', 'reports.html',
        'requests.html', 'label-designer.html', 'data-management.html',
        'qc.html', 'micro-worklist.html', 'micro-report.html', 'messages.html',
        'tat-board.html', 'nursing-station.html', 'ward-board.html',
        'critical-followup.html'
      ],
      canEnterResults: true, canValidate: true, canAmend: true,
      canReviewAmendments: true,
      canRejectSpecimen: true, canConfig: true, canConsult: false,
      canBill: false, canImaging: false
    },
    doctor: {
      id: 'doctor', label: 'Doctor', short: 'DR',
      pages: [
        'dashboard.html', 'patient-registration.html', 'patient-merge.html',
        'result-entry.html', 'reports.html', 'price-management.html',
        'imaging-worklist.html', 'messages.html', 'tat-board.html',
        'critical-followup.html'
      ],
      canEnterResults: false, canValidate: false, canAmend: false,
      canRejectSpecimen: false, canConfig: false, canConsult: true,
      canBill: false, canImaging: true
    },
    pharmacist: {
      id: 'pharmacist', label: 'Pharmacist', short: 'PH',
      pages: [
        'dashboard.html', 'patient-registration.html', 'pharmacy.html',
        'price-management.html', 'messages.html'
      ],
      canEnterResults: false, canValidate: false, canAmend: false,
      canRejectSpecimen: false, canConfig: false, canConsult: false,
      canBill: false, canImaging: false
    },
    receptionist: {
      id: 'receptionist', label: 'Receptionist', short: 'RC',
      pages: [
        'dashboard.html', 'my-account.html', 'patient-registration.html',
        'appointments.html', 'billing.html', 'receipts.html',
        'income-list.html', 'income-report.html', 'refunds.html', 'day-close.html',
        'tat-dashboard.html', 'cash-up.html', 'daily-summary.html', 'referral-tracking.html',
        'results-ready.html', 'price-management.html',
        'diagnostic-reports.html', 'reports.html', 'whatsapp.html', 'email.html'
      ],
      canEnterResults: false, canValidate: false, canAmend: false,
      canRejectSpecimen: false, canConfig: false, canConsult: false,
      canBill: true, canImaging: false
    },
    billing: {
      id: 'billing', label: 'Billing', short: 'BL',
      pages: [
        'dashboard.html', 'receipts.html', 'patient-registration.html', 'billing.html',
        'income-report.html', 'income-list.html', 'cash-up.html',
        'price-management.html', 'reports.html', 'messages.html',
        'whatsapp.html', 'email.html'
      ],
      canEnterResults: false, canValidate: false, canAmend: false,
      canRejectSpecimen: false, canConfig: false, canConsult: false,
      canBill: true, canImaging: false
    },
    nurse: {
      id: 'nurse', label: 'Nurse', short: 'RN',
            pages: [
        'dashboard.html', 'patient-registration.html', 'requests.html',
        'nursing-station.html', 'ward-board.html',
        'lab-reception.html', 'label-designer.html', 'messages.html', 'price-management.html',
        'tat-board.html'
      ],
      canEnterResults: false, canValidate: false, canAmend: false,
      canRejectSpecimen: false, canConfig: false, canConsult: true,
      canBill: false, canImaging: false
    },
    sonographer: {
      id: 'sonographer', label: 'Sonographer', short: 'SO',
      pages: [
        'dashboard.html', 'patient-registration.html', 'imaging-worklist.html',
        'price-management.html', 'messages.html'
      ],
      canEnterResults: false, canValidate: false, canAmend: false,
      canRejectSpecimen: false, canConfig: false, canConsult: false,
      canBill: false, canImaging: true, imagingModality: 'Ultrasound'
    },
    radiographer: {
      id: 'radiographer', label: 'Radiographer', short: 'RG',
      pages: [
        'dashboard.html', 'patient-registration.html', 'imaging-worklist.html',
        'price-management.html', 'messages.html'
      ],
      canEnterResults: false, canValidate: false, canAmend: false,
      canRejectSpecimen: false, canConfig: false, canConsult: false,
      canBill: false, canImaging: true, imagingModality: 'X-Ray / CT / MRI'
    },
    radiologist: {
      id: 'radiologist', label: 'Radiologist', short: 'RD',
      pages: [
        'dashboard.html', 'patient-registration.html', 'radiologist-console.html',
        'price-management.html', 'messages.html'
      ],
      canEnterResults: false, canValidate: false, canAmend: false,
      canRejectSpecimen: false, canConfig: false, canConsult: false,
      canBill: false, canImaging: true
    },
    admin: {
      id: 'admin', label: 'Administrator', short: 'AD',
      pages: [
        'dashboard.html','receipts.html', 'patient-registration.html', 'patient-merge.html',
        'income-report.html', 'income-list.html', 'cash-up.html',
        'lab-reception.html', 'result-entry.html', 'amendment-requests.html',
        'test-configuration.html', 'price-management.html', 'billing.html',
        'imaging-worklist.html', 'radiologist-console.html', 'reports.html', 'requests.html',
        'label-designer.html', 'data-management.html', 'qc.html',
        'micro-worklist.html', 'micro-report.html', 'messages.html',
        'tat-board.html', 'critical-followup.html', 'whatsapp.html', 'email.html'
      ],
      canEnterResults: true, canValidate: true, canAmend: true,
      canRejectSpecimen: true, canConfig: true, canConsult: true,
      canBill: true, canImaging: true
    }
  };

  window.lcRoles = ROLES;
  // v8.5 main roles (legacy definitions above remain so old accounts can sign in)
  window.lcMainRoleIds = ['admin', 'receptionist', 'scientist', 'lab_manager', 'radiographer', 'radiologist', 'sonographer'];
  window.lcMainRoles = {};
  window.lcMainRoleIds.forEach(function (id) { window.lcMainRoles[id] = ROLES[id]; });

  /* v8.9.43: legacy browser role-PIN code (weak hash + stored PIN
     hashes) removed. Login is server-authenticated only; no PIN or
     password material ever lives in browser storage. */

  /* =========================================================
     LOCKOUT
  ========================================================= */
  function readAttempts() {
    try { return JSON.parse(localStorage.getItem(ATTEMPTS_KEY) || '{}'); }
    catch (e) { return {}; }
  }
  function writeAttempts(obj) {
    try { localStorage.setItem(ATTEMPTS_KEY, JSON.stringify(obj)); } catch (e) {}
  }
  function readLocks() {
    try { return JSON.parse(localStorage.getItem(LOCK_KEY) || '{}'); }
    catch (e) { return {}; }
  }
  function writeLocks(obj) {
    try { localStorage.setItem(LOCK_KEY, JSON.stringify(obj)); } catch (e) {}
  }

  window.lcIsRoleLocked = function (roleId) {
    const locks = readLocks();
    const until = locks[roleId];
    if (!until) return false;
    if (Date.now() >= until) {
      delete locks[roleId];
      writeLocks(locks);
      writeAttempts({});
      return false;
    }
    return true;
  };

  window.lcRoleLockRemainingMs = function (roleId) {
    const locks = readLocks();
    const until = locks[roleId];
    if (!until) return 0;
    return Math.max(0, until - Date.now());
  };

  function recordFailedAttempt(roleId) {
    const attempts = readAttempts();
    attempts[roleId] = (attempts[roleId] || 0) + 1;
    writeAttempts(attempts);
    if (attempts[roleId] >= MAX_ATTEMPTS) {
      const locks = readLocks();
      locks[roleId] = Date.now() + LOCKOUT_MS;
      writeLocks(locks);
      attempts[roleId] = 0;
      writeAttempts(attempts);
      return { locked: true, remainingMs: LOCKOUT_MS };
    }
    return { locked: false, remaining: MAX_ATTEMPTS - attempts[roleId] };
  }

  function clearFailedAttempts(roleId) {
    const attempts = readAttempts();
    delete attempts[roleId];
    writeAttempts(attempts);
  }

  /* =========================================================
     SESSION
  ========================================================= */
  // v8.9.5 custom roles: role = 'custom:<slug>', label/permissions/
  // effectiveRoles come from the server login DTO (never invented here).
  function isCustomRoleId(role) {
    return typeof role === 'string' && role.indexOf('custom:') === 0 && role.length > 7;
  }
  window.lcIsCustomRole = isCustomRoleId;

  /* v8.9.8 (Jacob): sonographer does not see the DICOM viewer, and
     prices are edited only by admin + receptionist. Custom roles use
     their effective base roles. A custom role that also carries
     radiographer/radiologist/admin keeps DICOM (it is not
     sonographer-only). */
  function effectiveRoleList(u) {
    if (!u) return [];
    var role = u.role || u.id || '';
    if (isCustomRoleId(role)) return Array.isArray(u.effectiveRoles) ? u.effectiveRoles.slice() : [];
    if (role === 'lab_manager') return ['lab_manager', 'scientist'];
    return role ? [role] : [];
  }
  window.lcEffectiveRoles = function (u) {
    return effectiveRoleList(u || (window.lcGetUser && window.lcGetUser()));
  };
  window.lcIsSonographerOnly = function (u) {
    var roles = effectiveRoleList(u || (window.lcGetUser && window.lcGetUser()));
    return roles.indexOf('sonographer') !== -1 &&
      !roles.some(function (r) { return ['radiographer', 'radiologist', 'admin'].indexOf(r) !== -1; });
  };
  /* All-categories price editor (incl. delete/clear): admin/receptionist. */
  window.lcCanEditPrices = function (u) {
    var roles = effectiveRoleList(u || (window.lcGetUser && window.lcGetUser()));
    return roles.indexOf('admin') !== -1 || roles.indexOf('receptionist') !== -1;
  };
  /* v8.9.44 (Jacob): Lab Scientist / Lab Manager add+update
     Laboratory prices only — no delete/clear, no other category. */
  window.lcCanEditLabPrices = function (u) {
    var user = u || (window.lcGetUser && window.lcGetUser());
    var role = user && (user.role || user.id);
    return role === 'scientist' || role === 'lab_manager';
  };

  /* v8.9.11 sidebar pages (Jacob): an admin may tick exactly which
     sidebar pages a custom role / individual staff account sees.
     Contract with the server: the auth DTO carries
     user.sidebarPages = null (follow role defaults) or an array of
     sidebar hrefs (custom tick list). Dashboard + My Account always
     show/open so nobody can be locked out of their own account.
     A ticked list only ever takes pages away: unticked sidebar
     pages hide and bounce on direct URL, but ticking a page never
     grants one the role cannot normally use (sonographer-only
     never gets the DICOM viewer; receptionist messaging only once
     the channel is live; doctor commission stays admin-only
     inside Income Report). The server enforces the same rule. */
  var SIDEBAR_ALWAYS_PAGES = ['dashboard.html', 'my-account.html'];
  window.lcSidebarAlwaysPages = SIDEBAR_ALWAYS_PAGES.slice();
  function normalizeSidebarPages(value) {
    if (!Array.isArray(value)) return null;
    var seen = {};
    var out = [];
    value.forEach(function (href) {
      var page = String(href == null ? '' : href).trim().toLowerCase();
      // Sidebar hrefs only — never store paths, queries or junk.
      if (!/^[a-z0-9][a-z0-9-]*\.html$/.test(page) || seen[page]) return;
      seen[page] = true;
      out.push(page);
    });
    return out;
  }
  window.lcNormalizeSidebarPages = normalizeSidebarPages;
  window.lcUserSidebarPages = function (u) {
    var user = u || (window.lcGetUser && window.lcGetUser());
    return user ? normalizeSidebarPages(user.sidebarPages) : null;
  };

  window.lcGetUser = function () {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const u = JSON.parse(raw);
      if (!u || !u.role || (!ROLES[u.role] && !isCustomRoleId(u.role))) return null;

      /* v8.9.49: idle timeout no longer deletes the profile or
         bounces to the full login page. The mini login card
         (labcore-ui.js) locks the current page with the email
         already typed; re-signing in returns to the same place. */

      if (isCustomRoleId(u.role)) {
        var eff = Array.isArray(u.effectiveRoles) ? u.effectiveRoles : [];
        return {
          id: u.role,
          role: u.role,
          label: u.roleLabel || u.customRoleName || u.role.slice(7),
          customRoleName: u.customRoleName || null,
          permissions: Array.isArray(u.permissions) ? u.permissions : [],
          effectiveRoles: eff,
          sidebarPages: normalizeSidebarPages(u.sidebarPages),
          isOwner: u.isOwner === true,
          isBuilderAdmin: u.isBuilderAdmin === true,
          delegatedAdmin: u.delegatedAdmin === true,
          adminPermissions: Array.isArray(u.adminPermissions) ? u.adminPermissions : [],
          hasAdminPower: eff.indexOf('admin') !== -1,
          short: 'CR',
          pages: ['dashboard.html', 'my-account.html'],
          name: u.name || u.roleLabel || 'Staff',
          email: u.email || null,
          staffId: u.staffId || u.id,
          employeeId: u.employeeId,
          department: u.department,
          wardIds: u.wardIds || [],
          loggedInAt: u.loggedInAt,
          lastActivityAt: u.lastActivityAt
        };
      }
      return Object.assign({}, ROLES[u.role], {
        role: u.role,
        permissions: Array.isArray(u.permissions) ? u.permissions : [],
        effectiveRoles: Array.isArray(u.effectiveRoles) ? u.effectiveRoles : [],
        name: u.name || ROLES[u.role].label,
        email: u.email || null,
        sidebarPages: normalizeSidebarPages(u.sidebarPages),
        isOwner: u.isOwner === true,
          isBuilderAdmin: u.isBuilderAdmin === true,
        delegatedAdmin: u.delegatedAdmin === true,
        adminPermissions: Array.isArray(u.adminPermissions) ? u.adminPermissions : [],
        loggedInAt: u.loggedInAt,
        lastActivityAt: u.lastActivityAt
      });
    } catch (e) {
      return null;
    }
  };

    /* =========================================================
     CUSTOM STAFF SESSION (labcore-staff.js bridge)
     When the login page authenticates a custom staff account,
     it calls lcSetStaffUser() instead of lcSetUser().
  ========================================================= */
  window.lcSetStaffUser = function (staff) {
    if (!staff || !staff.role || (!ROLES[staff.role] && !isCustomRoleId(staff.role))) return false;
    var now = new Date().toISOString();
    var payload = {
      role: staff.role,
      roleLabel: staff.roleLabel || null,
      customRoleName: staff.customRoleName || null,
      permissions: staff.permissions || [],
      effectiveRoles: staff.effectiveRoles || [],
      sidebarPages: normalizeSidebarPages(staff.sidebarPages),
      isOwner: staff.isOwner === true,
      isBuilderAdmin: staff.isBuilderAdmin === true,
      delegatedAdmin: staff.delegatedAdmin === true,
      adminPermissions: Array.isArray(staff.adminPermissions) ? staff.adminPermissions : [],
      name: staff.name,
      email: staff.email || null,
      staffId: staff.id,
      employeeId: staff.employeeId,
      department: staff.department,
      wardIds: staff.wardIds || [],
      loggedInAt: now,
      lastActivityAt: now
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    clearFailedAttempts(staff.role);

    try {
      if (window.lcAudit) {
        window.lcAudit('session.login', {
          entity: 'staff',
          entityId: staff.id,
          note: 'Login: ' + staff.name + ' (' + staff.employeeId + ')'
        });
      }
    } catch (e) {}
    return true;
  };

  window.lcSetUser = function (roleId, name) {
    if (!ROLES[roleId]) return false;
    const now = new Date().toISOString();
    const payload = {
      role: roleId,
      name: name || ROLES[roleId].label,
      sidebarPages: null, // legacy role login: role defaults
      loggedInAt: now,
      lastActivityAt: now
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    clearFailedAttempts(roleId);
    try {
      if (window.lcAudit) {
        window.lcAudit('session.login', {
          entity: 'user',
          entityId: roleId,
          note: 'Login: ' + payload.name
        });
      }
    } catch (e) {}
    return true;
  };

  window.lcLogout = async function (reason) {
    // v8.9.39: warn before signing out with unsynced work; the
    // encrypted queue is preserved for the same staff member.
    if (!reason && window.lcOfflineBeforeLogout) {
      try {
        if (!(await window.lcOfflineBeforeLogout())) return;
      } catch (e) {}
    }
    const u = window.lcGetUser();
    try {
      if (window.lcAudit && u) {
        window.lcAudit('session.logout', {
          entity: 'user',
          entityId: u.id,
          note: reason || 'Manual logout'
        });
      }
    } catch (e) {}
    var revokeError = null;
    if (window.lcApiLogout) {
      try { await window.lcApiLogout(); } catch (e) { revokeError = e; }
    }
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem('labcore_token');
    localStorage.removeItem('labcore_current_session');
    // Purge sensitive browser stores on logout (memory cache, session
    // profile, legacy localStorage keys). The encrypted offline queue
    // is preserved for its owner (v8.9.39).
    if (window.lcPurgeSensitiveStorage) window.lcPurgeSensitiveStorage();
    if (revokeError && window.lcToast) {
      window.lcToast('Signed out locally, but the server session could not be revoked.', 'warning');
    }
    window.location.href = 'login.html';
  };

  /* =========================================================
     IDLE ACTIVITY TRACKER
  ========================================================= */
  let _idleTimer = null;
  function startIdleTracker() {
    if (_idleTimer) clearInterval(_idleTimer);

    function touch() {
      const u = lcGetUser();
      if (!u) return;
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      try {
        const obj = JSON.parse(raw);
        obj.lastActivityAt = new Date().toISOString();
        localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
      } catch (e) {}
    }

    ['click', 'keydown', 'mousemove', 'scroll', 'touchstart'].forEach(function (evt) {
      document.addEventListener(evt, touch, { passive: true });
    });

    function checkIdle() {
      const page = (location.pathname.split('/').pop() || '').toLowerCase();
      if (!page || page === 'login.html' || page === 'report-viewer.html') return;
      let raw = null;
      try { raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (e) {}
      if (!raw) return;
      const lastActivity = raw.lastActivityAt ? new Date(raw.lastActivityAt).getTime() : 0;
      if (lastActivity && (Date.now() - lastActivity) > IDLE_TIMEOUT_MS &&
          window.lcShowSessionLogin && !(window.lcSessionLocked && window.lcSessionLocked())) {
        window.lcShowSessionLogin('idle');
      }
    }
    setTimeout(checkIdle, 800);
    _idleTimer = setInterval(checkIdle, 15 * 1000);
  }

  /* v8.9.43: refresh the minimal tab profile from the server.
     The full staff profile lives server-side; browser storage holds
     only the sanitized fields the storage guard allows. */
  window.lcRefreshUserFromServer = function () {
    var page = (location.pathname.split('/').pop() || '').toLowerCase();
    if (page === 'login.html' || page === 'report-viewer.html') return Promise.resolve(null);
    var existing = null;
    try { existing = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (e) {}
    if (!existing) return Promise.resolve(null);
    return fetch('/api/auth/me', { credentials: 'same-origin' }).then(function (r) {
      if (r.status === 401) {
        /* Server session fully expired: keep the minimal profile
           (name/email/role) so the mini login can prefill the email
           over the current page instead of losing the user's place. */
        if (window.lcShowSessionLogin) window.lcShowSessionLogin('expired');
        else window.location.href = 'login.html';
        return null;
      }
      if (!r.ok) return existing;
      return r.json().then(function (me) {
        if (!me || !me.role) return existing;
        var payload = Object.assign({}, me, {
          loggedInAt: existing.loggedInAt || new Date().toISOString(),
          lastActivityAt: existing.lastActivityAt || new Date().toISOString()
        });
        localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
        try { window.dispatchEvent(new CustomEvent('lc:user-refreshed')); } catch (e) {}
        return payload;
      });
    }).catch(function () { return existing; }); // offline: keep tab profile
  };
  try { window.lcRefreshUserFromServer(); } catch (e) {}

  /* =========================================================
     REQUIRE AUTH
  ========================================================= */
    window.lcRequireAuth = function (opts) {
    opts = opts || {};
    const user = window.lcGetUser();
    const page = (location.pathname.split('/').pop() || 'dashboard.html').toLowerCase();

    // Public pages
    if (page === 'login.html' || page === 'report-viewer.html') {
      return user;
    }

       if (!user) {
      window.location.href = 'login.html';
      return null;
    }
    /* v8.9.11 custom sidebar tick list: direct-URL gate. Only sidebar
       pages are gated here — sub-pages reached from inside a ticked
       page (receipts, cash-up, appointments…) keep their normal role
       checks below. Dashboard + My Account always open. */
    var sidebarPages = normalizeSidebarPages(user.sidebarPages);
    if (Array.isArray(sidebarPages) &&
        SIDEBAR_ALWAYS_PAGES.indexOf(page) === -1 &&
        Array.isArray(window.lcNavLinks) &&
        window.lcNavLinks.some(function (link) {
          return String(link[2] || '').toLowerCase() === page;
        })) {
      if (sidebarPages.indexOf(page) === -1) {
        if (typeof window.lcToast === 'function') {
          window.lcToast('This page is not in your sidebar list. Ask an administrator if you need it.', 'warning');
        }
        window.location.href = 'dashboard.html';
        return user;
      }
      /* Ticked pages fall through to the normal role/money gates
         below: a tick list can only take pages away from the role
         defaults, never grant a page the role cannot normally use
         (the server enforces the same rule). */
    }
    // Money pages: direct-URL gate (server APIs enforce the same matrix).
    // Income report = admin + billing + receptionist (v8.9.11, Jacob:
    // receptionist sees income; doctor commission sections stay
    // admin-only and the server omits commission data for her);
    // billing desk / receipts / income list / cash-up also allow the
    // receptionist while she handles payments.
    var PAGE_ROLES = {
      'income-report.html': ['admin', 'billing', 'receptionist'],
      'income-list.html': ['admin', 'billing', 'receptionist'],
      'cash-up.html': ['admin', 'billing', 'receptionist'],
      'billing.html': ['admin', 'billing', 'receptionist'],
      'receipts.html': ['admin', 'billing', 'receptionist'],
      'daily-summary.html': ['admin', 'billing', 'receptionist']
    };
    if (PAGE_ROLES[page]) {
      var role = user.role || user.id;
      var receptionHidden = role === 'receptionist' &&
        window.lcSettings && window.lcSettings.get &&
        window.lcSettings.get('receptionSeesMoney') === false;
      // Custom role: money pages need a ticked billing/financial
      // permission (or admin powers), not just the base-role mapping.
      var customMoneyOk = !isCustomRoleId(role) || user.hasAdminPower ||
        (user.permissions || []).some(function (p) {
          return ['billing.view', 'billing.payments', 'billing.refunds',
            'reports.financial'].indexOf(p) !== -1;
        });
      var roleOk = PAGE_ROLES[page].indexOf(role) !== -1 ||
        (isCustomRoleId(role) && (user.effectiveRoles || []).some(function (r) {
          return PAGE_ROLES[page].indexOf(r) !== -1;
        }));
      if (!roleOk || receptionHidden || !customMoneyOk) {
        if (typeof window.lcToast === 'function') window.lcToast('Billing and amounts are not available to your role', 'warning');
        window.location.href = 'dashboard.html';
        return user;
      }
      return user;
    }

    // v8.9.10: receptionist messaging pages only after channel live
    if ((page === 'whatsapp.html' || page === 'email.html') &&
        (user.role || user.id) === 'receptionist' && window.lcApiFetch) {
      var ch = page === 'whatsapp.html' ? 'whatsapp' : 'email';
      window.lcApiFetch('/settings/messaging-status').then(function (st) {
        if (!st || !st[ch] || !st[ch].live) {
          if (typeof window.lcToast === 'function') window.lcToast('Messaging is still in progress', 'warning');
          window.location.href = 'dashboard.html';
        }
      }).catch(function () { window.location.href = 'dashboard.html'; });
    }
    const navLinks = window.lcNavLinks;
    if (Array.isArray(navLinks) && navLinks.length) {
      const pageLink = navLinks.find(function (link) {
        return String(link[2] || '').toLowerCase() === page;
      });

      // If the page is defined in the nav AND restricted to certain roles,
      // enforce those roles. If it's not in the nav (e.g. a sub-page),
      // allow it — the sidebar simply won't show a link for it.
      if (pageLink && Array.isArray(pageLink[4])) {
        var pageRoleOk = pageLink[4].indexOf(user.role || user.id) !== -1 ||
          (isCustomRoleId(user.role) && (
            // Settings page: settings.view / edit_limited custom roles
            // may open it (read-only / contact-details only there).
            (page === 'settings.html' && (user.hasAdminPower ||
              (user.permissions || []).some(function (p) {
                return p === 'settings.view' || p === 'settings.edit_limited';
              }))) ||
            (page === 'amendment-requests.html' && (user.hasAdminPower ||
              (user.permissions || []).indexOf('lab.amendments.review') !== -1)) ||
            // Admin-only pages never open for custom roles unless they
            // hold admin powers (effective 'admin').
            (user.effectiveRoles || []).some(function (r) {
              return pageLink[4].indexOf(r) !== -1 &&
                !(pageLink[4].length === 1 && pageLink[4][0] === 'admin' && r !== 'admin');
            })));
        if (!pageRoleOk) {
          if (typeof window.lcToast === 'function') {
            window.lcToast('Your role cannot access this page', 'warning');
          }
          window.location.href = 'dashboard.html';
          return user;
        }
      }
      return user;
    }

    // Fallback: nav links not loaded yet — use the role's pages[] array
    if (user.pages && user.pages.indexOf(page) === -1) {
      if (typeof window.lcToast === 'function') {
        window.lcToast('Your role cannot access this page', 'warning');
      }
      window.location.href = 'dashboard.html';
      return user;
    }

    return user;
  };

  /* ---------- Financial visibility ----------
     Amounts, bills, receipts, income and cash-up are only for roles that handle money.
     The receptionist sees them by default; an admin can switch this off in
     Settings > Workflow > "Receptionist handles payments". The server enforces the same rule. */
  var MONEY_PAGES = ['billing.html', 'receipts.html', 'income-report.html', 'cash-up.html', 'pharmacy.html']; // v8.2 prices quotable by all staff
  window.lcMoneyPages = MONEY_PAGES;
  window.lcCanSeeMoney = function () {
    var u = window.lcGetUser && window.lcGetUser();
    var role = u && (u.role || u.id);
    if (isCustomRoleId(role)) {
      if (u.hasAdminPower) return true;
      return (u.permissions || []).some(function (p) {
        return ['billing.view', 'billing.payments', 'billing.refunds',
          'reports.financial'].indexOf(p) !== -1;
      });
    }
    if (['scientist', 'lab_manager', 'radiographer', 'radiologist', 'sonographer'].indexOf(role) !== -1) return false;
    if (role !== 'receptionist') return true;
    try { return !(window.lcSettings && window.lcSettings.get && window.lcSettings.get('receptionSeesMoney') === false); }
    catch (e) { return true; }
  };
  function applyMoneyClass() {
    try { document.documentElement.classList.toggle('lc-no-money', !window.lcCanSeeMoney()); } catch (e) {}
  }
  applyMoneyClass();
  window.addEventListener('lc-settings-updated', applyMoneyClass);
  window.lcApplyMoneyClass = applyMoneyClass;

  window.lcCan = function (permission) {
    const user = window.lcGetUser();
    if (!user) return false;
    // Custom-role catalogue permission, e.g. lcCan('billing.payments').
    if ((isCustomRoleId(user.role) || user.role === 'lab_manager') &&
        String(permission).indexOf('.') !== -1) {
      return user.hasAdminPower || (user.permissions || []).indexOf(permission) !== -1 ||
        (user.role === 'lab_manager' && permission === 'lab.amendments.review');
    }
    return !!user[permission];
  };

  /* =========================================================
     CRITICAL ALERTS (unchanged from v1)
  ========================================================= */
  window.lcGetCriticalAlerts = function () {
    const patients = window.lcMemPatients();
    const alerts = [];
    patients.forEach(function (p) {
      (p.encounters || []).forEach(function (enc) {
        (enc.orders || []).forEach(function (o) {
          if (o.type !== 'Laboratory') return;
          const results = o.results || {};
          Object.keys(results).forEach(function (param) {
            const r = results[param];
            if (!r) return;
            const flag = (r.flag || '').toUpperCase();
            if (flag !== 'LL' && flag !== 'HH') return;
            if (r.criticalAcked) return;
            alerts.push({
              patientId: p.id, patientName: p.fullName,
              visitId: enc.visitId, panel: o.item,
              param: param, value: r.value, flag: flag,
              unit: r.unit || '', specimenId: o.specimenId || '',
              at: r.enteredAt || o.validatedAt || o.updatedAt || enc.date
            });
          });
        });
      });
    });
    alerts.sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); });
    return alerts;
  };

  window.lcAckCritical = function (patientId, visitId, panel, param) {
    const patients = window.lcMemPatients();
    const p = patients.find(function (x) { return x.id === patientId; });
    if (!p) return false;
    const enc = (p.encounters || []).find(function (e) { return e.visitId === visitId; });
    if (!enc) return false;
    const order = (enc.orders || []).find(function (o) {
      return o.type === 'Laboratory' && o.item === panel;
    });
    if (!order || !order.results || !order.results[param]) return false;
    order.results[param].criticalAcked = true;
    order.results[param].criticalAckedAt = new Date().toISOString();
    order.results[param].criticalAckedBy = (window.lcGetUser() || {}).name || 'User';
    order.auditTrail = order.auditTrail || [];
    order.auditTrail.push({
      event: 'Critical acknowledged',
      by: (window.lcGetUser() || {}).name || 'User',
      at: new Date().toISOString(),
      note: param + ' = ' + order.results[param].value + ' (' + order.results[param].flag + ')'
    });
    window.lcMemSetPatients(patients);
    return true;
  };

  /* =========================================================
     AUTO-START
  ========================================================= */
  document.addEventListener('DOMContentLoaded', function () {
    const page = (location.pathname.split('/').pop() || '').toLowerCase();
    if (page !== 'login.html' && page !== 'report-viewer.html') {
      startIdleTracker();
    }
  });

  console.log('🔐 LabCore Auth v2.0 loaded — PIN + timeout + lockout');
  console.log('   Server sign-in required; no default PINs.');
  console.log('                 billing=4444 · nurse=5555 · sonographer=6666');
  console.log('                 radiographer=7777 · admin=8888');

    /* =========================================================
     STAFF AUTH FALLBACK
     lcGetUser() returns the live staff record when logged in as
     a custom account. When logged in as a built-in role, the
     record is synthesised from ROLES.
  ========================================================= */
  var _origGetUser = window.lcGetUser;
  window.lcGetUser = function () {
    var u = _origGetUser();
    if (!u) return null;
    if (u.staffId && window.lcGetStaff) {
      var live = window.lcGetStaff(u.staffId);
      if (live) {
        // Merge live staff data on top of the ROLES-derived permissions
        return Object.assign({}, u, {
          name: live.name,
          employeeId: live.employeeId,
          department: live.department,
          wardIds: live.wardIds || []
        });
      }
    }
    return u;
  };
})();