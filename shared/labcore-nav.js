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
  /* switch transitions on only after first paint so the saved state does not animate on load */
  requestAnimationFrame(function () { requestAnimationFrame(function () {
    document.documentElement.classList.add('lc-nav-ready');
  }); });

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
  window.lcNavRefreshBrand = refreshBrandMark;
  window.addEventListener('lc-settings-updated', refreshBrandMark);
  window.addEventListener('storage', refreshBrandMark);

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
    ['requests',     'Diagnostic Requests', 'requests.html',               'main', null],
    ['reports',      'Validated Results',   'diagnostic-reports.html',     'main', null],
    ['specimens',    'Sample Registration', 'lab-reception.html',          'lab',  ['scientist', 'nurse', 'admin']],
    ['results',      'Results Entry',       'result-entry.html',           'lab',  ['scientist', 'doctor', 'admin']],
    ['results',      'Quality Control',     'quality-control.html',        'lab',  ['scientist', 'admin']],
    ['critical',     'Critical Values',     'critical-followup.html',      'lab',  ['scientist', 'doctor', 'admin']],
    ['specimens',    'Stock',               'stock.html',                  'lab',  ['scientist', 'radiographer', 'sonographer', 'admin']],
    ['requests',     'Stock Requests',      'stock-requests.html',         'lab',  ['scientist', 'radiographer', 'sonographer', 'radiologist', 'admin']],
    ['reports',      'Turnaround Time',     'turnaround-monitor.html',     'lab',  ['scientist', 'admin']],
    ['reports',      'Lab Workload',        'lab-workload.html',           'lab',  ['scientist', 'admin']],
    ['reports',      'Referral Tracking',   'referral-tracking.html',      'lab',  ['scientist', 'admin']],
    ['reports',      'Analytics',           'reports.html',                'lab',  ['scientist', 'receptionist', 'admin', 'radiographer', 'sonographer']],
    ['prices',       'Price Management',    'price-management.html',       'config', null],
    ['testPanels',   'Test Panels',         'test-configuration.html',     'config', ['scientist', 'admin']],
    ['labels',       'Label Designer',      'label-designer.html',         'config', ['scientist', 'admin']],
    ['imaging',      'Radiographer',        'radiographer.html',           'lab',  ['radiographer', 'admin']],
    ['imaging',      'Sonographer',         'sonographer.html',            'lab',  ['sonographer', 'admin']],
    ['imaging',      'Radiologist',         'radiologist-console.html',    'lab',  ['radiologist', 'admin']],
    ['staff',        'Staff Accounts',      'staff-accounts.html',         'admin', ['admin']],
    ['settings',     'Settings',            'settings.html',               'admin', ['admin']],
    ['audit',        'Audit Log',           'audit-log.html',              'admin', ['admin']],
    ['lock',         'Order Corrections',   'admin-orders.html',           'admin', ['admin']]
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
      var raw = localStorage.getItem('labcore_settings');
      var s = raw ? JSON.parse(raw) : {};
      if (s.facilityName) brandName = s.facilityName;
      if (s.facilityShort) brandSub = s.facilityShort;
      if (!s.facilityName && window.lcSettings && window.lcSettings.facilityName) {
        var fn = window.lcSettings.facilityName();
        if (fn && fn.indexOf('not configured') < 0) brandName = fn;
      }
    } catch (e) {}
    if (document.title && /labcore/i.test(document.title)) {
      document.title = document.title.replace(/labcore/ig, brandName);
    }
    brand.innerHTML =
      '<div class="lc-brand-mark">' + (window.lcIcon ? window.lcIcon('logo', 22) : (brandSub.slice(0,2) || 'LC')) + '</div>' +
      '<div class="lc-brand-text">' +
        '<div class="name">' + brandName + '</div>' +
        '<div class="sub">' + brandSub + '</div>' +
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
    collapseBtn.addEventListener('click', function () { applyCollapsed(true, true); });
    brand.appendChild(collapseBtn);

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
          applyCollapsed(!document.documentElement.classList.contains('lc-nav-collapsed'), true);
        }
      });
    }
    refreshBrandMark();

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
      var overrides = null;
      try { overrides = JSON.parse(localStorage.getItem('lc_role_pages') || 'null'); } catch (e) {}
      if (overrides && roleId && overrides[roleId] && overrides[roleId][href] === false) return;
      if (overrides && roleId && overrides[roleId] && overrides[roleId][href] === true) {
        // explicitly allowed — skip default role gate
      } else {
        if (roles && roleId && roles.indexOf(roleId) === -1) return;
        if (roles && !roleId) return;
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
      a.innerHTML =
        (window.lcIcon ? window.lcIcon(iconName, 18, 'lc-icon') : '<span class="lc-icon"></span>') +
        '<span>' + label + '</span>';
      nav.appendChild(a);
    });

    wrap.appendChild(nav);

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
      '<div class="lc-avatar">' + initials + '</div>' +
      '<div class="lc-user-meta">' +
        '<strong>' + ((user && user.name) || 'Not signed in') + '</strong>' +
        '<span>' + ((user && user.label) || '') + '</span>' +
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
      document.body.style.overflow = open ? 'hidden' : '';
    }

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
    btn.textContent = '🌙';
    btn.title = 'Toggle dark mode';
    btn.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:9999;width:44px;height:44px;border-radius:50%;border:none;background:#2A2656;color:#fff;font-size:20px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3);';
    btn.onclick = function(){ window.lcToggleDark(); btn.textContent = localStorage.getItem(KEY)==='1' ? '☀️' : '🌙'; };
    document.body.appendChild(btn);
  });
})();
