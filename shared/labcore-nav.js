// shared/labcore-nav.js
// LabCore shared navigation — v4.0
// - SVG icons via labcore-icons.js
// - Role-aware sections (Main / Laboratory / Configuration / Administration)
// - Administation → Staff Accounts visible to admin only
// - Mobile toggle + overlay
// - Notification module owns the bell; sidebar has logout only
(function () {
  'use strict';

  if (window.__lcNavLoaded) return;
  window.__lcNavLoaded = true;

  /* Desktop collapse state (ignored on phones/tablets, which use the slide-over menu) */
  var COLLAPSE_KEY = 'lc_nav_collapsed';
  function readCollapsed() { try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch (e) { return false; } }
  function applyCollapsed(on, remember) {
    document.documentElement.classList.toggle('lc-nav-collapsed', !!on);
    if (remember) { try { localStorage.setItem(COLLAPSE_KEY, on ? '1' : '0'); } catch (e) {} }
    var b = document.getElementById('lcNavReopen');
    if (b) b.setAttribute('aria-expanded', String(!on));
    var c = document.getElementById('lcNavCollapse');
    if (c) c.setAttribute('aria-expanded', String(!on));
  }
  if (readCollapsed()) document.documentElement.classList.add('lc-nav-collapsed');
  /* v8.7 icon-rail mode (Glassy Dark / Emerald refs): collapse to icons
     instead of hiding, on desktop only. */
  var RAIL_KEY = 'lc_nav_rail';
  function readRail() { try { return localStorage.getItem(RAIL_KEY) === '1'; } catch (e) { return false; } }
  function railCapable() {
    var st = document.documentElement.getAttribute('data-sidebar') || '';
    return ['glassy-dark','emerald','workspace','glassy-light','midnight','teal-glass','sunset','mono','royal','ocean','forest'].indexOf(st) >= 0;
  }
  function applyRail(on, remember) {
    document.documentElement.classList.toggle('lc-nav-rail', !!on && window.innerWidth > 960);
    if (remember) { try { localStorage.setItem(RAIL_KEY, on ? '1' : '0'); } catch (e) {} }
  }
  if (readRail()) applyRail(true, false);
  window.lcApplyNavRail = applyRail;
  /* switch transitions on only after first paint so the saved state does not animate on load */
  requestAnimationFrame(function () { requestAnimationFrame(function () {
    document.documentElement.classList.add('lc-nav-ready');
  }); });


  /* =========================================================
     DRAGGABLE FLOATING WIDGETS (v8.7)
     Jacob: "The notification icon can't be moved anywhere."
     Root causes: the bell had no drag code at all, and the pill
     relied on pointer capture alone — Android Chrome fires
     pointercancel when the page starts scrolling, killing the
     drag. Fix: touch-action:none (CSS), movement threshold so
     taps still work, pointer capture in try/catch, edge snap,
     persisted UI-pref position, double-tap/Settings reset.
     ========================================================= */
  window.lcMakeDraggable = function (el, opts) {
    opts = opts || {};
    if (!el || el.dataset.lcDraggable) return el;
    el.dataset.lcDraggable = '1';
    el.classList.add('lc-draggable');
    var key = opts.key || null;
    function clamp(x, y) {
      var r = el.getBoundingClientRect();
      return {
        x: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)),
        y: Math.max(8, Math.min(y, window.innerHeight - r.height - 8))
      };
    }
    function place(x, y) {
      var c = clamp(x, y);
      el.style.left = c.x + 'px'; el.style.top = c.y + 'px';
      el.style.right = 'auto'; el.style.bottom = 'auto';
      el.dataset.moved = '1';
      return c;
    }
    function restore() {
      if (!key) return;
      try {
        var s = JSON.parse(localStorage.getItem(key) || 'null');
        if (s && isFinite(s.x) && isFinite(s.y)) place(s.x, s.y);
      } catch (e) {}
    }
    el.lcDragReset = function () {
      if (key) { try { localStorage.removeItem(key); } catch (e) {} }
      el.style.left = ''; el.style.top = ''; el.style.right = ''; el.style.bottom = '';
      delete el.dataset.moved;
      if (opts.onReset) opts.onReset(el);
    };
    restore();
    var start = null, moved = false, lastTap = 0;
    el.addEventListener('pointerdown', function (e) {
      if (e.button != null && e.button !== 0) return;
      var r = el.getBoundingClientRect();
      start = { id: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top, sx: e.clientX, sy: e.clientY };
      moved = false;
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
    });
    el.addEventListener('pointermove', function (e) {
      if (!start || e.pointerId !== start.id) return;
      if (Math.abs(e.clientX - start.sx) + Math.abs(e.clientY - start.sy) > 6) moved = true;
      if (!moved) return;
      e.preventDefault();
      el.classList.add('lc-dragging');
      place(e.clientX - start.dx, e.clientY - start.dy);
    });
    function end(e) {
      if (!start || e.pointerId !== start.id) return;
      start = null;
      el.classList.remove('lc-dragging');
      if (moved) {
        el.dataset.lcJustDragged = '1';
        setTimeout(function () { delete el.dataset.lcJustDragged; }, 350);
        var r = el.getBoundingClientRect();
        var snapX = (r.left + r.width / 2 < window.innerWidth / 2) ? 8 : window.innerWidth - r.width - 8;
        el.style.transition = 'left .25s cubic-bezier(.22,1,.36,1), top .25s cubic-bezier(.22,1,.36,1)';
        var c = place(snapX, r.top);
        if (key) { try { localStorage.setItem(key, JSON.stringify(c)); } catch (err) {} }
        setTimeout(function () { el.style.transition = ''; }, 280);
        if (opts.onDrop) opts.onDrop(c);
      } else {
        var now = Date.now();
        if (now - lastTap < 350) { el.lcDragReset(); lastTap = 0; el.dataset.lcJustDragged='1'; setTimeout(function(){delete el.dataset.lcJustDragged;},400); }
        else lastTap = now;
      }
      moved = false;
    }
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('click', function (e) {
      if (el.dataset.lcJustDragged) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    window.addEventListener('resize', function () {
      if (el.dataset.moved) { var r = el.getBoundingClientRect(); place(r.left, r.top); }
    });
    return el;
  };
  window.lcResetFloatingWidgets = function () {
    ['lc_pill_pos', 'lc_bell_pos'].forEach(function (k) { try { localStorage.removeItem(k); } catch (e) {} });
    document.querySelectorAll('.lc-draggable').forEach(function (el) { if (el.lcDragReset) el.lcDragReset(); });
  };

  function brandLogoUrl() {
    try { return (window.lcSettings && window.lcSettings.logoDataUrl && window.lcSettings.logoDataUrl()) || ''; }
    catch (e) { return ''; }
  }
  function refreshBrandMark() {
    var mark = document.querySelector('.lc-brand-mark');
    if (!mark) return;
    var url = brandLogoUrl();
    if (url && /^data:image\//i.test(url)) {
      var img = mark.querySelector('img.lc-brand-img');
      if (!img) {
        mark.innerHTML = '';
        img = document.createElement('img');
        img.className = 'lc-brand-img';
        img.alt = '';
        mark.appendChild(img);
      }
      if (img.getAttribute('src') !== url) img.setAttribute('src', url);
      mark.classList.add('has-logo');
    } else if (mark.classList.contains('has-logo')) {
      mark.classList.remove('has-logo');
      mark.innerHTML = window.lcIcon ? window.lcIcon('logo', 22) : 'LC';
    }
  }
  // v8.7.1: refresh the facility NAME + short code too, not just the logo.
  // The sidebar is built before settings sync from the server finishes, and
  // it used to read a legacy storage key nothing writes any more — so the
  // saved facility name never appeared ("Diagnostic Centre" forever).
  function refreshBrand() {
    refreshBrandMark();
    var name = '', sub = '';
    try {
      var s = (window.lcSettings && window.lcSettings.get) ? window.lcSettings.get() : {};
      name = (s && s.facilityName) || '';
      sub = (s && s.facilityShort) || '';
      if (!name) name = localStorage.getItem('lc_facility_name') || '';
      if (!sub) sub = localStorage.getItem('lc_facility_short') || '';
    } catch (e) {}
    if (!name) name = 'Diagnostic Centre';
    var nameEl = document.querySelector('.lc-brand-text .name');
    var subEl = document.querySelector('.lc-brand-text .sub');
    if (nameEl) { nameEl.textContent = name; nameEl.title = name; }
    if (subEl) subEl.textContent = sub;
    if (document.title && /labcore/i.test(document.title) && name !== 'Diagnostic Centre') {
      document.title = document.title.replace(/labcore/ig, name);
    }
  }
  window.lcNavRefreshBrand = refreshBrand;
  window.addEventListener('lc-settings-updated', refreshBrand);
  window.addEventListener('storage', refreshBrand);
  if (window.lcSettings && window.lcSettings.ready && window.lcSettings.ready.then) {
    window.lcSettings.ready.then(function () { refreshBrand(); }).catch(function () {});
  }

  var current = (location.pathname.split('/').pop() || 'dashboard.html').toLowerCase();

  /* =========================================================
     NAV DEFINITION
     [iconName, label, href, section, rolesArray|null]
     roles null = visible to everyone
     ========================================================= */
    window.lcNavLinks = [
    ['dashboard',    'Dashboard',           'dashboard.html',              'main', null],
    ['account',      'My Account',          'my-account.html',             'main', null],
    ['patients',     'Register Patient',    'patient-registration.html',   'main', ['receptionist', 'admin', 'scientist', 'nurse', 'doctor']],
    ['billing',      'Billing & Receipts',  'billing.html',                'main', ['billing', 'receptionist', 'admin']],
    ['billing',      'Income & Payments',   'income-list.html',            'main', ['billing', 'receptionist', 'admin']],
    ['billing',      'Income Report',       'income-report.html',          'main', ['billing', 'receptionist', 'admin']],
    ['billing',      'Refunds & Voids',     'refunds.html',                'main', ['billing', 'receptionist', 'admin']],
    ['billing',      'End-of-Day Close',    'day-close.html',              'main', ['billing', 'receptionist', 'admin']],
    ['requests',     'Diagnostic Requests', 'requests.html',               'main', null],
    ['reports',      'Validated Results',   'diagnostic-reports.html',     'main', null],
    ['specimens',    'Sample Registration', 'lab-reception.html',          'lab',  ['scientist', 'nurse', 'admin']],
    ['results',      'Results Entry',       'result-entry.html',           'lab',  ['scientist', 'doctor', 'admin']],
    ['results',      'Quality Control',     'quality-control.html',        'lab',  ['scientist', 'admin']],
    ['critical',     'Critical Values',     'critical-followup.html',      'lab',  ['scientist', 'doctor', 'admin']],
    ['specimens',    'Stock',               'stock.html',                  'lab',  ['scientist', 'radiographer', 'sonographer', 'radiologist', 'admin']],
    ['requests',     'Stock Requests',      'stock-requests.html',         'lab',  ['scientist', 'radiographer', 'sonographer', 'radiologist', 'admin']],
    ['reports',      'Turnaround Time',     'turnaround-monitor.html',     'lab',  ['scientist', 'admin']],
    ['reports',      'Lab Workload',        'lab-workload.html',           'lab',  ['scientist', 'admin']],
    ['reports',      'Referral Tracking',   'referral-tracking.html',      'lab',  ['scientist', 'receptionist', 'admin']],
    ['reports',      'Analytics',           'reports.html',                'lab',  ['scientist', 'receptionist', 'admin', 'billing', 'radiographer', 'sonographer']],
    ['results',      'Analyser Integration','analyser.html',               'lab',  ['scientist', 'admin']],
    ['specimens',    'Specimen Tracking',   'specimen-tracking.html',      'lab',  ['scientist', 'nurse', 'admin']],
    ['imaging',      'DICOM Viewer',        'dicom-viewer.html',           'lab',  ['radiographer', 'radiologist', 'admin']], // v8.9.8: sonographer does not see DICOM Viewer
    ['reports',      'TAT Dashboard',       'tat-dashboard.html',          'lab',  ['scientist', 'admin', 'billing', 'receptionist']],
    ['imaging',      'Radiographer',        'radiographer.html',           'lab',  ['radiographer', 'admin']],
    ['imaging',      'Sonographer',         'sonographer.html',            'lab',  ['sonographer', 'admin']],
    ['imaging',      'Radiologist',         'radiologist-console.html',    'lab',  ['radiologist', 'admin']],
    ['prices',       'Price Management',    'price-management.html',       'config', null],
    ['testPanels',   'Test Panels',         'test-configuration.html',     'config', ['scientist', 'admin']],
    ['labels',       'Label Designer',      'label-designer.html',         'config', ['scientist', 'admin']],
    ['staff',        'Staff Accounts',      'staff-accounts.html',         'admin', ['admin']],
    ['settings',     'Settings',            'settings.html',               'admin', ['admin']],
    ['audit',        'Audit Log',           'audit-log.html',              'admin', ['admin']],
    ['lock',         'Security Dashboard',  'security-dashboard.html',     'admin', ['admin']],
    ['lock',         'Order Corrections',   'admin-orders.html',           'admin', ['admin']],
    ['settings',     'Go-Live Checklist',   'go-live.html',                'admin', ['admin']],
    ['reports',      'WhatsApp Messages',   'whatsapp.html',               'admin', ['admin', 'receptionist', 'billing']],
    ['mail',         'Email Messages',      'email.html',                  'admin', ['admin', 'receptionist', 'billing']],
    ['reports',      'Management Reports',  'management-reports.html',     'admin', ['admin', 'billing']]
    ];

  var SECTION_LABELS = {
    main:   'Main',
    lab:    'Laboratory',
    config: 'Configuration',
    admin:  'Administration'
  };

  /* =========================================================
     USER HELPERS
     ========================================================= */
  function getUser() {
    if (typeof window.lcGetUser === 'function') return window.lcGetUser();
    try {
      var raw = localStorage.getItem('labcore_current_user');
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function doLogout() {
    function proceed() {
      if (typeof window.lcLogout === 'function') {
        try { window.lcLogout('Manual logout'); return; }
        catch (e) { console.warn('lcLogout failed, falling back:', e); }
      }
      try {
        localStorage.removeItem('labcore_current_user');
        localStorage.removeItem('labcore_current_session');
      } catch (e) {}
      window.location.href = 'login.html';
    }
    if (window.lcConfirm) { window.lcConfirm('Log out of the system?', proceed); return; }
    proceed();
  }

  /* =========================================================
     BUILD SIDEBAR
     ========================================================= */
  function buildSidebar() {
    var aside = document.querySelector('aside.sidebar');
    if (!aside) return;
    if (current === 'login.html' || current === 'report-viewer.html') return;

    var user = getUser();
    var roleId = user ? (user.role || user.id) : null;
    if (roleId === 'accountant') roleId = 'receptionist';
    if (roleId === 'radiology') roleId = 'radiographer';
    // v8.9.5 custom roles: pages show when the page's role list
    // intersects the role's effective base roles. Admin-only pages show
    // only with admin powers (effective 'admin'); Settings also shows
    // for settings.view / settings.edit_limited.
    var isCustom = typeof roleId === 'string' && roleId.indexOf('custom:') === 0;
    var effectiveRoles = isCustom && user && Array.isArray(user.effectiveRoles)
      ? user.effectiveRoles : [];
    var customPerms = isCustom && user && Array.isArray(user.permissions)
      ? user.permissions : [];
    var customLabel = isCustom && user
      ? (user.roleLabel || user.customRoleName || user.label || roleId.slice(7)) : '';

    aside.innerHTML = '';
    aside.className = 'sidebar';

    var wrap = document.createElement('div');
    wrap.className = 'lc-shared-nav';

    /* --- Brand --- */
    var brand = document.createElement('div');
    brand.className = 'lc-brand';
    var brandName = 'Diagnostic Centre';
    var brandSub = '';
    try {
      var s = (window.lcSettings && window.lcSettings.get) ? window.lcSettings.get() : {};
      if (s && s.facilityName) brandName = s.facilityName;
      if (s && s.facilityShort) brandSub = s.facilityShort;
      if (brandName === 'Diagnostic Centre') {
        var cached = localStorage.getItem('lc_facility_name');
        if (cached) brandName = cached;
      }
      if (!brandSub) brandSub = localStorage.getItem('lc_facility_short') || '';
    } catch (e) {}
    if (document.title && /labcore/i.test(document.title)) {
      document.title = document.title.replace(/labcore/ig, brandName);
    }
    brand.innerHTML =
      '<div class="lc-brand-mark">' + (window.lcIcon ? window.lcIcon('logo', 22) : (window.lcEsc ? window.lcEsc(brandSub.slice(0,2) || 'LC') : 'LC')) + '</div>' +
      '<div class="lc-brand-text">' +
        '<div class="name">' + (window.lcEsc ? window.lcEsc(brandName) : brandName) + '</div>' +
        '<div class="sub">' + (window.lcEsc ? window.lcEsc(brandSub) : brandSub) + '</div>' +
      '</div>';
    wrap.appendChild(brand);

    /* --- Collapse button (desktop) + reopen tab --- */
    var collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.id = 'lcNavCollapse';
    collapseBtn.className = 'lc-collapse-btn';
    collapseBtn.title = 'Hide menu (Ctrl+B)';
    collapseBtn.setAttribute('aria-label', 'Hide navigation');
    collapseBtn.setAttribute('aria-expanded', String(!readCollapsed()));
    collapseBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6l-6 6 6 6"/></svg>';
    collapseBtn.title = 'Collapse menu (Ctrl+B)';
    collapseBtn.addEventListener('click', function () {
      if (railCapable()) applyRail(!document.documentElement.classList.contains('lc-nav-rail'), true);
      else applyCollapsed(true, true);
    });
    brand.appendChild(collapseBtn);

    /* Close button (mobile slide-over) */
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'lc-nav-close-btn';
    closeBtn.setAttribute('aria-label', 'Close navigation');
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', function () {
      var sidebar = document.querySelector('.sidebar');
      var overlay = document.querySelector('.lc-sidebar-overlay');
      var toggle = document.querySelector('.lc-mobile-toggle');
      if (sidebar) sidebar.classList.remove('open');
      if (overlay) overlay.classList.remove('active');
      if (toggle) { toggle.classList.remove('active'); toggle.setAttribute('aria-expanded', 'false'); }
      document.body.classList.remove('lc-nav-open');
      document.body.style.overflow = '';
    });
    brand.appendChild(closeBtn);

    if (!document.getElementById('lcNavReopen')) {
      var reopen = document.createElement('button');
      reopen.type = 'button';
      reopen.id = 'lcNavReopen';
      reopen.className = 'lc-reopen-btn';
      reopen.title = 'Show menu (Ctrl+B)';
      reopen.setAttribute('aria-label', 'Show navigation');
      reopen.setAttribute('aria-expanded', String(!readCollapsed()));
      reopen.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
      reopen.addEventListener('click', function () { applyCollapsed(false, true); });
      document.body.appendChild(reopen);
      document.addEventListener('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'b' || e.key === 'B') && window.innerWidth > 960) {
          var t = e.target, tag = t && t.tagName;
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
          e.preventDefault();
          if (railCapable()) applyRail(!document.documentElement.classList.contains('lc-nav-rail'), true);
          else applyCollapsed(!document.documentElement.classList.contains('lc-nav-collapsed'), true);
        }
      });
    }
    refreshBrandMark();

    /* --- v8.7: account header (Glassy Dark) + menu search (Workspace) ---
       Both are in the DOM for every style; CSS shows each only for the
       sidebar variations that use it. Search filters the link list. */
    var acct = document.createElement('div');
    acct.className = 'lc-account-head';
    var acctName = (user && user.name) || 'Not signed in';
    var acctRole = customLabel || (user && user.label) || '';
    var acctInit = acctName.split(/\s+/).map(function (w) { return w[0]; }).join('').slice(0, 2).toUpperCase();
    acct.innerHTML = '<div class="lc-avatar">' + (window.lcEsc ? window.lcEsc(acctInit) : acctInit) + '</div>' +
      '<div class="lc-user-meta"><strong>' + (window.lcEsc ? window.lcEsc(acctName) : acctName) + '</strong>' +
      '<span>' + (window.lcEsc ? window.lcEsc(acctRole) : acctRole) + '</span></div>';
    wrap.appendChild(acct);

    var searchWrap = document.createElement('div');
    searchWrap.className = 'lc-nav-search';
    searchWrap.innerHTML = '<input type="search" id="lcNavSearch" placeholder="Search menu…" aria-label="Search menu" autocomplete="off">';
    wrap.appendChild(searchWrap);

    /* --- Nav --- */
    var nav = document.createElement('nav');
    nav.className = 'lc-nav';

    var lastSection = '';
    var seen = {};
        window.lcNavLinks.forEach(function (item) {
      var iconName = item[0];
      var label = item[1];
      var href = item[2];
      var section = item[3];
      var roles = item[4];
      if (seen[href]) return;
      seen[href] = true;
      // v8.9.8: DICOM Viewer never shows for sonographer-only users,
      // even if a page-visibility override says otherwise.
      if (href === 'dicom-viewer.html' && window.lcIsSonographerOnly && window.lcIsSonographerOnly(user)) return;
      var overrides = null;
      try { overrides = JSON.parse(localStorage.getItem('lc_role_pages') || 'null'); } catch (e) {}
      if (isCustom) {
        // Page-visibility overrides are for standard roles; custom roles
        // follow their ticked permissions / effective roles only.
        if (roles) {
          var adminOnlyPage = roles.length === 1 && roles[0] === 'admin';
          var settingsPage = href === 'settings.html' &&
            (customPerms.indexOf('settings.view') !== -1 ||
             customPerms.indexOf('settings.edit_limited') !== -1);
          var intersects = effectiveRoles.some(function (r) {
            return roles.indexOf(r) !== -1;
          });
          if (adminOnlyPage && effectiveRoles.indexOf('admin') === -1 && !settingsPage) return;
          if (!adminOnlyPage && !intersects && !settingsPage) return;
          // Money pages need a ticked billing/financial permission.
          var moneyPage = ['billing.html', 'income-list.html', 'income-report.html',
            'refunds.html', 'day-close.html', 'management-reports.html'].indexOf(href) !== -1;
          var moneyOk = effectiveRoles.indexOf('admin') !== -1 ||
            customPerms.some(function (p) {
              return ['billing.view', 'billing.payments', 'billing.refunds',
                'reports.financial'].indexOf(p) !== -1;
            });
          if (moneyPage && !moneyOk) return;
          var messagingPage = href === 'whatsapp.html' || href === 'email.html';
          if (messagingPage && effectiveRoles.indexOf('admin') === -1 &&
              customPerms.indexOf('patients.messaging') === -1) return;
          var imagingPage = ['dicom-viewer.html', 'radiographer.html',
            'sonographer.html', 'radiologist-console.html'].indexOf(href) !== -1;
          var imagingOk = effectiveRoles.indexOf('admin') !== -1 ||
            customPerms.some(function (p) {
              return ['imaging.view', 'imaging.upload', 'imaging.report'].indexOf(p) !== -1;
            });
          if (imagingPage && !imagingOk) return;
        }
      } else {
        if (overrides && roleId && overrides[roleId] && overrides[roleId][href] === false) return;
        if (overrides && roleId && overrides[roleId] && overrides[roleId][href] === true) {
          // explicitly allowed — skip default role gate
        } else {
          if (roles && roleId && roles.indexOf(roleId) === -1) return;
          if (roles && !roleId) return;
        }
      }

      // Section header
      if (section !== lastSection) {
        var s = document.createElement('div');
        s.className = 'lc-section';
        s.textContent = SECTION_LABELS[section] || section;
        nav.appendChild(s);
        lastSection = section;
      }

      var a = document.createElement('a');
      a.className = 'lc-link' + (current === href.toLowerCase() ? ' active' : '');
      a.href = href;
      a.setAttribute('data-label', label);
      a.title = label;
      if ((href === 'whatsapp.html' || href === 'email.html') && roleId === 'receptionist') {
        // v8.9.10: receptionist sees messaging only once channel marked live
        a.style.display = 'none';
        a.setAttribute('data-messaging-link', href === 'whatsapp.html' ? 'whatsapp' : 'email');
      }
      a.innerHTML =
        (window.lcIcon ? window.lcIcon(iconName, 18, 'lc-icon') : '<span class="lc-icon"></span>') +
        '<span>' + label + '</span>' +
        ((href === 'whatsapp.html' || href === 'email.html')
          ? '<span class="lc-nav-badge" data-messaging-badge="' + (href === 'whatsapp.html' ? 'whatsapp' : 'email') + '" style="display:none">In progress</span>' : '');
      nav.appendChild(a);
    });

    wrap.appendChild(nav);
    // v8.8.2: In-progress badges on Email/WhatsApp nav items.
    if (window.lcApiFetch) {
      window.lcApiFetch('/settings/messaging-status').then(function (st) {
        nav.querySelectorAll('[data-messaging-badge]').forEach(function (b) {
          var ch = b.getAttribute('data-messaging-badge');
          if (st && st[ch] && st[ch].inProgress) b.style.display = '';
        });
        nav.querySelectorAll('[data-messaging-link]').forEach(function (a) {
          var ch = a.getAttribute('data-messaging-link');
          if (st && st[ch] && st[ch].live) a.style.display = '';
        });
      }).catch(function () {
        nav.querySelectorAll('[data-messaging-badge]').forEach(function (b) { b.style.display = ''; });
      });
    }
    var searchInput = searchWrap.querySelector('input');
    if (searchInput) searchInput.addEventListener('input', function () {
      var q = searchInput.value.trim().toLowerCase();
      nav.querySelectorAll('.lc-link').forEach(function (a) {
        a.style.display = (!q || a.textContent.toLowerCase().indexOf(q) >= 0) ? '' : 'none';
      });
      nav.querySelectorAll('.lc-section').forEach(function (sec) {
        var el = sec.nextElementSibling, any = false;
        while (el && !el.classList.contains('lc-section')) {
          if (el.classList.contains('lc-link') && el.style.display !== 'none') any = true;
          el = el.nextElementSibling;
        }
        sec.style.display = any ? '' : 'none';
      });
    });

    /* --- User box --- */
    var userBox = document.createElement('div');
    userBox.className = 'lc-user';

    var initials = '—';
    if (user) {
      var display = user.name || user.label || 'User';
      initials = display
        .split(/\s+/)
        .map(function (w) { return w[0]; })
        .join('')
        .slice(0, 2)
        .toUpperCase();
    }

    userBox.innerHTML =
      '<div class="lc-avatar">' + (window.lcEsc ? window.lcEsc(initials) : initials) + '</div>' +
      '<div class="lc-user-meta">' +
        '<strong>' + (window.lcEsc ? window.lcEsc((user && user.name) || 'Not signed in') : 'Not signed in') + '</strong>' +
        '<span>' + (window.lcEsc ? window.lcEsc(customLabel || (user && user.label) || '') : '') + '</span>' +
      '</div>';
    wrap.appendChild(userBox);

    /* --- Tools row: logout only --- */
    var tools = document.createElement('div');
    tools.className = 'lc-nav-tools';
    tools.innerHTML =
      '<button type="button" id="lcNavLogoutBtn" class="lc-logout-btn" title="Logout">' +
        (window.lcIcon ? window.lcIcon('logout', 14) : '') +
        '<span>Logout</span>' +
      '</button>';
    wrap.appendChild(tools);

    aside.appendChild(wrap);

    /* Keep the current page's link visible even when it sits low in the
       list (e.g. Price Management on shorter screens). */
    var activeLink = nav.querySelector('.lc-link.active');
    if (activeLink && activeLink.scrollIntoView) {
      try { activeLink.scrollIntoView({ block: 'nearest' }); } catch (e) { activeLink.scrollIntoView(); }
    }

    /* --- Wire logout --- */
    var logoutBtn = document.getElementById('lcNavLogoutBtn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        doLogout();
      });
    }
  }

  /* =========================================================
     MOBILE TOGGLE
     ========================================================= */
  function setupMobileToggle() {
    var toggle = document.querySelector('.lc-mobile-toggle');
    if (!toggle) {
      toggle = document.createElement('button');
      toggle.className = 'lc-mobile-toggle';
      toggle.setAttribute('aria-label', 'Toggle navigation');
      toggle.innerHTML = '&#9776;';
      document.body.prepend(toggle);
    }

    var overlay = document.querySelector('.lc-sidebar-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'lc-sidebar-overlay';
      document.body.prepend(overlay);
    }

    if (toggle.dataset.bound) return;
    toggle.dataset.bound = '1';
    toggle.setAttribute('aria-controls', 'lcPrimaryNavigation');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', 'Open navigation');
    var nav = document.querySelector('.sidebar .lc-nav');
    if (nav) nav.id = 'lcPrimaryNavigation';

    function setSidebarOpen(open) {
      var sidebar = document.querySelector('.sidebar');
      if (!sidebar) return;
      sidebar.classList.toggle('open', open);
      toggle.classList.toggle('active', open);
      overlay.classList.toggle('active', open);
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
      document.body.classList.toggle('lc-nav-open', open);
      document.body.style.overflow = open ? 'hidden' : '';
    }

    // v8.7.1: let Settings open the real sidebar to preview a style on
    // phones, where it is otherwise hidden off-canvas and a tapped card
    // looked like it changed nothing.
    window.lcSetSidebarOpen = setSidebarOpen;
    toggle.addEventListener('click', function () {
      var sidebar = document.querySelector('.sidebar');
      if (sidebar) setSidebarOpen(!sidebar.classList.contains('open'));
    });
    overlay.addEventListener('click', function () { setSidebarOpen(false); });
    document.querySelectorAll('.sidebar .lc-link').forEach(function (link) {
      link.addEventListener('click', function () { setSidebarOpen(false); });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        var sidebar = document.querySelector('.sidebar');
        if (sidebar && sidebar.classList.contains('open')) setSidebarOpen(false);
      }
    });
    window.addEventListener('resize', function () {
      if (window.innerWidth > 960) setSidebarOpen(false);
    });
  }

  /* =========================================================
     DEPENDENCY FALLBACK — load auth if missing
     ========================================================= */
  function loadDeps() {
    if (typeof window.lcGetUser === 'undefined') {
      var s = document.createElement('script');
      s.src = 'shared/labcore-auth.js';
      s.onload = function () {
        if (current !== 'login.html' && typeof window.lcRequireAuth === 'function') {
          window.lcRequireAuth();
        }
      };
      document.head.appendChild(s);
    } else if (current !== 'login.html' && current !== 'report-viewer.html' && window.lcRequireAuth) {
      window.lcRequireAuth();
    }
  }

  /* =========================================================
     INIT
     ========================================================= */
  function init() {
    try {
      loadDeps();
      buildSidebar();
      setupMobileToggle();
      refreshBrandMark();
      window.addEventListener('load', refreshBrandMark);
      setTimeout(refreshBrandMark, 800);
    } catch (err) {
      console.error('LabCore nav failed to initialise:', err);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    setTimeout(init, 20);
  }

  console.log('🧭 LabCore Navigation v4.0 loaded');
})();
/* PWA install + offline backup */
(function(){
  if (!document.querySelector('link[rel="manifest"]')) {
    var m = document.createElement('link');
    m.rel = 'manifest';
    m.href = '/manifest.json';
    document.head.appendChild(m);
  }
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function(){
      navigator.serviceWorker.register('/service-worker.js').catch(function(){});
    });
  }
  var s = document.createElement('script');
  s.src = 'shared/labcore-offline.js';
  document.head.appendChild(s);

  if (!document.querySelector('script[src*="labcore-connectivity.js"]') &&
      !/login\.html|report-viewer\.html/.test(location.pathname)) {
    var connectivity = document.createElement('script');
    connectivity.src = 'shared/labcore-connectivity.js';
    connectivity.defer = true;
    document.body.appendChild(connectivity);
  }
  if (!document.querySelector('script[src*="labcore-notifications.js"]')) {
    var notifications = document.createElement('script');
    notifications.src = 'shared/labcore-notifications.js';
    notifications.defer = true;
    document.body.appendChild(notifications);
  }
})();

/* Shared export format controls for all pages with export/download actions. */
(function () {
  function csvForPage() {
    var lines = [];
    document.querySelectorAll('main table, .main table, .lc-content table, table').forEach(function (table) {
      table.querySelectorAll('tr').forEach(function (tr) {
        var visible = Array.from(tr.querySelectorAll('th,td')).filter(function (cell) {
          return getComputedStyle(cell).display !== 'none';
        });
        if (!visible.length) return;
        lines.push(visible.map(function (cell) {
          var value = (cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim();
          return window.lcCsvCell ? window.lcCsvCell(value) : '"' + value.replace(/"/g, '""') + '"';
        }).join(','));
      });
      lines.push('');
    });
    return lines.join('\n');
  }

  function download(filename, mime, content) {
    var blob = content instanceof Blob ? content : new Blob([content], { type: mime });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 500);
  }

  function isExportControl(el) {
    if (el.tagName !== 'BUTTON' && el.tagName !== 'A') return false;
    var text = (el.innerText || el.textContent || '').toLowerCase();
    var attr = (el.getAttribute('onclick') || '').toLowerCase();
    return /export|download|print|xlsx|pdf|csv|doc/.test(text + ' ' + attr);
  }

  function printPage(title) {
    var w = window.open('', '_blank');
    if (!w) return;
    w.document.write('<html><head><meta charset="utf-8"><title>' + escapeHtml(title) + '</title>' +
      '<style>@page{margin:12mm}body{font-family:Arial,sans-serif;font-size:11px}table{border-collapse:collapse;width:100%}' +
      'th,td{border:1px solid #777;padding:5px}th{background:#eee}</style></head><body>' +
      '<h1>' + escapeHtml(title) + '</h1>' + document.body.innerHTML + '</body></html>');
    w.document.close();
    w.focus();
    setTimeout(function () { w.print(); }, 300);
  }

  function escapeHtml(value) {
    return window.lcEsc ? window.lcEsc(value)
      : String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
          return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
  }

  function initExportFormats() {
    var stamp = new Date().toISOString().slice(0, 10);
    var existingMenus = document.querySelectorAll('select[aria-label="Export format"]');
    if (existingMenus.length > 1) {
      Array.prototype.slice.call(existingMenus).slice(1).forEach(function (menu) {
        menu.remove();
      });
    }
    if (existingMenus.length) return;
    var menuAdded = false;
    document.querySelectorAll('button,a').forEach(function (control) {
      if (!isExportControl(control) || control.dataset.lcExportMenu) return;
      if (menuAdded) return;
      if (control.textContent && control.textContent.trim().toLowerCase() === 'export' &&
          control.parentElement && control.parentElement.querySelector('#exportFormat')) return;
      if (control.parentElement &&
          control.parentElement.querySelector('select[aria-label="Export format"], #exportFormat')) return;
      control.dataset.lcExportMenu = '1';
      var select = document.createElement('select');
      menuAdded = true;
      select.setAttribute('aria-label', 'Export format');
      select.title = 'Choose export format';
      select.style.cssText = 'height:32px;margin-right:6px;border:1px solid var(--lc-border,#cbd5e1);border-radius:6px;background:#fff;color:var(--lc-text,#1f2937);font-size:12px;';
      select.innerHTML =
        '<option value="xlsx">Excel (.xlsx)</option>' +
        '<option value="csv">CSV (.csv)</option>' +
        '<option value="docx">Word (.doc)</option>' +
        '<option value="pdf">PDF (.pdf)</option>';
      control.parentNode.insertBefore(select, control);

      control.addEventListener('click', function (event) {
        var format = select.value;
        if (format === 'xlsx') return;
        event.preventDefault();
        event.stopImmediatePropagation();
        var title = document.title || 'LabCore export';
        if (format === 'csv') {
          download('LabCore_' + stamp + '.csv', 'text/csv;charset=utf-8', csvForPage());
        } else if (format === 'docx') {
          download('LabCore_' + stamp + '.doc', 'application/msword;charset=utf-8',
            '<html><head><meta charset="utf-8"></head><body><h1>' + escapeHtml(title) + '</h1>' +
            document.body.innerHTML + '</body></html>');
        } else {
          printPage(title);
        }
        if (window.lcToast) window.lcToast(format === 'pdf' ? 'Opening print dialog for PDF.' : 'Export downloaded.', 'success');
      }, true);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { setTimeout(initExportFormats, 500); });
  } else {
    setTimeout(initExportFormats, 500);
  }
})();

/* Dark mode toggle (stored in localStorage) */
(function(){
  var KEY = 'lc_dark_mode';
  function apply() {
    var on = localStorage.getItem(KEY) === '1';
    document.documentElement.classList.toggle('dark', on);
    document.documentElement.setAttribute('data-theme', on ? 'dark' : 'light');
  }
  apply();
  window.lcToggleDark = function() {
    var on = localStorage.getItem(KEY) !== '1';
    localStorage.setItem(KEY, on ? '1' : '0');
    apply();
    return on;
  };
  // Optional floating button
  window.addEventListener('load', function(){
    if (document.getElementById('lcDarkToggle')) return;
    var btn = document.createElement('button');
    btn.id = 'lcDarkToggle';
    btn.textContent = '◐';
    btn.title = 'Toggle dark mode';
    btn.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:9999;width:44px;height:44px;border-radius:50%;border:none;background:#0B3D36;color:#fff;font-size:20px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3);';
    btn.onclick = function(){ window.lcToggleDark(); btn.textContent = localStorage.getItem(KEY)==='1' ? '◐' : '◐'; };
    document.body.appendChild(btn);
  });
})();

/* v8.9.10: label table cells from their column headers so phone
   stacked-card tables (labcore-polish.css) stay readable. */
(function () {
  function labelTables(root) {
    (root || document).querySelectorAll('table').forEach(function (table) {
      var heads = Array.prototype.map.call(
        table.querySelectorAll('thead th'),
        function (th) { return (th.textContent || '').trim(); });
      if (!heads.length) return;
      table.querySelectorAll('tbody tr').forEach(function (tr) {
        Array.prototype.forEach.call(tr.children, function (td, i) {
          if (td.tagName === 'TD' && heads[i] && !td.hasAttribute('data-label')) {
            td.setAttribute('data-label', heads[i]);
          }
        });
      });
    });
  }
  function start() {
    labelTables(document);
    if (window.MutationObserver) {
      var pending = false;
      new MutationObserver(function () {
        if (pending) return; pending = true;
        setTimeout(function () { pending = false; labelTables(document); }, 250);
      }).observe(document.body, { childList: true, subtree: true });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
