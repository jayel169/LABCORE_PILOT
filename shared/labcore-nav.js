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
  window.lcNavSectionLabels = SECTION_LABELS;

  /* v8.9.11 sidebar tick lists. Dashboard + My Account always show. */
  var SIDEBAR_ALWAYS = ['dashboard.html', 'my-account.html'];
  window.lcSidebarAlwaysPages = window.lcSidebarAlwaysPages || SIDEBAR_ALWAYS.slice();

  /* Pages a set of standard roles sees by default (preview for the
     checklist when an admin switches from defaults to a tick list).
     Exact for standard roles; for custom roles it follows their
     effective base roles — money/imaging/messaging permission gates
     can still trim this in the real sidebar. */
  window.lcDefaultSidebarPages = function (roles) {
    var list = Array.isArray(roles) ? roles : [roles];
    var seen = {};
    var out = [];
    window.lcNavLinks.forEach(function (item) {
      var href = item[2];
      var pageRoles = item[4];
      if (seen[href]) return;
      seen[href] = true;
      if (!pageRoles || list.some(function (r) { return pageRoles.indexOf(r) !== -1; })) {
        out.push(href);
      }
    });
    return out;
  };

  /* =========================================================
     SIDEBAR CHECKLIST (v8.9.11)
     Reusable grouped tick list of EVERY sidebar item, used by
     Settings > Roles (custom role editor) and Staff Accounts
     (edit user). Two modes mirror the server contract:
       role defaults  -> value null
       custom list    -> value [href, …] (ticked pages only;
                         Dashboard + My Account always included)
     Usage:
       var ctl = window.lcRenderSidebarChecklist(hostEl, {
         selected: null | [hrefs],      // saved value
         defaultPages: [hrefs] | null,  // preview / starting ticks
         defaultsLabel: 'Role defaults',
         defaultsHint: '…', customHint: '…'
       });
       ctl.getValue()  -> null | [hrefs]
       ctl.setValue(selected, defaultPages)
     ========================================================= */
  function sidebarChecklistCss() {
    if (document.getElementById('lc-sidebar-checklist-css')) return;
    var style = document.createElement('style');
    style.id = 'lc-sidebar-checklist-css';
    style.textContent =
      '.lc-sb{border:1px solid var(--lc-border,#e6e4e0);border-radius:12px;padding:14px;background:var(--lc-surface,#fff)}' +
      '.lc-sb-modes{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px}' +
      '@media(max-width:560px){.lc-sb-modes{grid-template-columns:1fr}}' +
      '.lc-sb-mode{display:flex;gap:9px;align-items:flex-start;padding:11px 12px;border:1.5px solid var(--lc-border,#e6e4e0);border-radius:10px;cursor:pointer;font-size:13px;line-height:1.45;background:var(--lc-surface,#fff)}' +
      '.lc-sb-mode input{margin-top:2px;width:18px;height:18px;accent-color:var(--lc-brand-primary,#0E6B61);flex:0 0 auto}' +
      '.lc-sb-mode.on{border-color:var(--lc-brand-primary,#0E6B61);background:rgba(14,107,97,.06)}' +
      '.lc-sb-mode strong{display:block;font-size:13.5px}' +
      '.lc-sb-mode span{color:var(--lc-text-muted,#64748b);font-size:12px}' +
      '.lc-sb-status{font-size:12.5px;color:var(--lc-text-muted,#64748b);margin:2px 0 10px;line-height:1.5}' +
      '.lc-sb-status strong{color:var(--lc-text,#1c1b1a)}' +
      '.lc-sb-tools{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px}' +
      '.lc-sb-search{flex:1 1 180px;min-height:42px;padding:9px 12px;border:1px solid var(--lc-border-strong,#cbd5e1);border-radius:9px;font:inherit;font-size:14px;background:var(--lc-surface,#fff);color:var(--lc-text,#1c1b1a)}' +
      '.lc-sb-tool{min-height:42px;padding:8px 13px;border:1px solid var(--lc-border-strong,#cbd5e1);border-radius:9px;background:var(--lc-surface,#fff);color:var(--lc-text,#1c1b1a);font:inherit;font-size:13px;font-weight:600;cursor:pointer}' +
      '.lc-sb-groups{max-height:460px;overflow:auto;-webkit-overflow-scrolling:touch;padding-right:2px}' +
      '@media(max-width:560px){.lc-sb-groups{max-height:380px}}' +
      '.lc-sb-group{margin:0 0 12px}' +
      '.lc-sb-group-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 2px;border-bottom:1px solid var(--lc-border,#e6e4e0);margin-bottom:6px}' +
      '.lc-sb-group-head strong{font-size:12px;letter-spacing:.05em;text-transform:uppercase;color:var(--lc-text-muted,#64748b)}' +
      '.lc-sb-group-head .lc-sb-count{font-size:11.5px;color:var(--lc-text-muted,#64748b);font-weight:600}' +
      '.lc-sb-group-actions{display:flex;gap:4px}' +
      '.lc-sb-mini{border:0;background:transparent;color:var(--lc-brand-primary,#0E6B61);font:inherit;font-size:12px;font-weight:700;cursor:pointer;padding:6px 7px;border-radius:6px;min-height:32px}' +
      '.lc-sb-items{display:grid;grid-template-columns:1fr;gap:2px}' +
      '@media(min-width:680px){.lc-sb-items{grid-template-columns:1fr 1fr}}' +
      '.lc-sb-item{display:flex;gap:10px;align-items:center;min-height:46px;padding:7px 9px;border-radius:9px;cursor:pointer;font-size:13.5px;line-height:1.35}' +
      '.lc-sb-item:hover{background:rgba(14,107,97,.05)}' +
      '.lc-sb-item input{width:20px;height:20px;accent-color:var(--lc-brand-primary,#0E6B61);flex:0 0 auto;margin:0}' +
      '.lc-sb-item .lc-sb-label{flex:1;min-width:0}' +
      '.lc-sb-item .lc-sb-href{display:block;font-size:11px;color:var(--lc-text-subtle,#94a3b8);font-family:ui-monospace,Menlo,Consolas,monospace;overflow-wrap:anywhere}' +
      '.lc-sb-always{flex:0 0 auto;font-size:10.5px;font-weight:700;letter-spacing:.03em;color:var(--lc-brand-primary,#0E6B61);background:rgba(14,107,97,.1);border-radius:999px;padding:3px 8px}' +
      '.lc-sb-outside{flex:0 0 auto;font-size:10.5px;font-weight:600;color:var(--lc-text-muted,#64748b);background:rgba(100,116,139,.12);border-radius:999px;padding:3px 8px}' +
      '.lc-sb.is-defaults .lc-sb-groups,.lc-sb.is-defaults .lc-sb-tools{opacity:.45}' +
      '.lc-sb-empty{font-size:13px;color:var(--lc-text-muted,#64748b);padding:10px 2px}';
    document.head.appendChild(style);
  }

  var sidebarChecklistSeq = 0;
  window.lcRenderSidebarChecklist = function (host, opts) {
    if (!host) return null;
    opts = opts || {};
    sidebarChecklistCss();
    var uid = 'lcSb' + (++sidebarChecklistSeq);
    var esc = window.lcEsc || function (v) {
      return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    };
    var normalize = window.lcNormalizeSidebarPages || function (v) {
      return Array.isArray(v) ? v.slice() : null;
    };

    /* Group every sidebar item by section, in nav order, de-duplicated. */
    var groups = [];
    var bySection = {};
    var seenHref = {};
    var allHrefs = [];
    window.lcNavLinks.forEach(function (item) {
      var href = String(item[2] || '').toLowerCase();
      if (!href || seenHref[href]) return;
      seenHref[href] = true;
      allHrefs.push(href);
      var section = item[3] || 'main';
      if (!bySection[section]) {
        bySection[section] = { section: section, items: [] };
        groups.push(bySection[section]);
      }
      bySection[section].items.push({ label: item[1], href: href });
    });

    var mode = 'defaults';       // 'defaults' | 'custom'
    var ticked = {};             // href -> true (custom list being edited)
    var defaultPages = null;     // preview ticks in defaults mode

    function setTicked(list) {
      ticked = {};
      (list || []).forEach(function (href) { ticked[String(href).toLowerCase()] = true; });
      SIDEBAR_ALWAYS.forEach(function (href) { ticked[href] = true; });
    }
    function applyValue(selected, defaults) {
      defaultPages = Array.isArray(defaults) ? defaults.slice() : null;
      var saved = normalize(selected);
      if (Array.isArray(saved)) {
        mode = 'custom';
        setTicked(saved);
      } else {
        mode = 'defaults';
        /* Starting ticks if the admin switches to a custom list:
           the role defaults when known, otherwise only the pages
           everybody gets — never silently grant every page. */
        setTicked(defaultPages || window.lcDefaultSidebarPages([]));
      }
    }
    applyValue(opts.selected, opts.defaultPages);

    host.innerHTML =
      '<div class="lc-sb" id="' + uid + '">' +
        '<div class="lc-sb-modes" role="radiogroup" aria-label="Sidebar pages mode">' +
          '<label class="lc-sb-mode" data-sb-mode-label="defaults">' +
            '<input type="radio" name="' + uid + '-mode" value="defaults">' +
            '<span><strong>' + esc(opts.defaultsLabel || 'Role defaults') + '</strong>' +
            '<span>' + esc(opts.defaultsHint || 'Sidebar follows the role. Nothing extra to maintain.') + '</span></span>' +
          '</label>' +
          '<label class="lc-sb-mode" data-sb-mode-label="custom">' +
            '<input type="radio" name="' + uid + '-mode" value="custom">' +
            '<span><strong>Custom tick list</strong>' +
            '<span>' + esc(opts.customHint || 'Tick exactly the pages that should show.') + '</span></span>' +
          '</label>' +
        '</div>' +
        '<p class="lc-sb-status" data-sb-status role="status"></p>' +
        '<div class="lc-sb-tools">' +
          '<input type="search" class="lc-sb-search" data-sb-search placeholder="Search pages…" aria-label="Search sidebar pages" autocomplete="off">' +
          '<button type="button" class="lc-sb-tool" data-sb-all>Tick all</button>' +
          '<button type="button" class="lc-sb-tool" data-sb-none>Clear</button>' +
        '</div>' +
        '<div class="lc-sb-groups" data-sb-groups>' +
          groups.map(function (group) {
            return '<div class="lc-sb-group" data-sb-group="' + esc(group.section) + '">' +
              '<div class="lc-sb-group-head">' +
                '<strong>' + esc(SECTION_LABELS[group.section] || group.section) + '</strong>' +
                '<span class="lc-sb-count" data-sb-count></span>' +
                '<span class="lc-sb-group-actions">' +
                  '<button type="button" class="lc-sb-mini" data-sb-group-all="' + esc(group.section) + '">All</button>' +
                  '<button type="button" class="lc-sb-mini" data-sb-group-none="' + esc(group.section) + '">None</button>' +
                '</span>' +
              '</div>' +
              '<div class="lc-sb-items">' +
                group.items.map(function (item) {
                  var always = SIDEBAR_ALWAYS.indexOf(item.href) !== -1;
                  return '<label class="lc-sb-item" data-sb-item="' + esc(item.href) + '" data-sb-text="' +
                    esc((item.label + ' ' + item.href).toLowerCase()) + '">' +
                    '<input type="checkbox" data-sb-page="' + esc(item.href) + '"' +
                      (always ? ' checked disabled' : '') + '>' +
                    '<span class="lc-sb-label">' + esc(item.label) +
                      '<span class="lc-sb-href">' + esc(item.href) + '</span></span>' +
                    (always ? '<span class="lc-sb-always">Always</span>'
                      : '<span class="lc-sb-outside" data-sb-outside style="display:none" title="Outside the role defaults — ticking it does not grant access">Outside defaults</span>') +
                  '</label>';
                }).join('') +
              '</div>' +
            '</div>';
          }).join('') +
          '<div class="lc-sb-empty" data-sb-empty style="display:none">No pages match your search.</div>' +
        '</div>' +
      '</div>';

    var root = host.firstElementChild;
    var statusEl = root.querySelector('[data-sb-status]');
    var searchEl = root.querySelector('[data-sb-search]');

    function tickedList() {
      return allHrefs.filter(function (href) { return !!ticked[href]; });
    }
    function refresh() {
      root.classList.toggle('is-defaults', mode === 'defaults');
      root.querySelectorAll('input[name="' + uid + '-mode"]').forEach(function (radio) {
        radio.checked = radio.value === mode;
      });
      root.querySelectorAll('[data-sb-mode-label]').forEach(function (label) {
        label.classList.toggle('on', label.getAttribute('data-sb-mode-label') === mode);
      });
      var shown = mode === 'defaults'
        ? (defaultPages || SIDEBAR_ALWAYS) : tickedList();
      var shownSet = {};
      shown.forEach(function (href) { shownSet[String(href).toLowerCase()] = true; });
      SIDEBAR_ALWAYS.forEach(function (href) { shownSet[href] = true; });
      root.querySelectorAll('input[data-sb-page]').forEach(function (box) {
        var href = box.getAttribute('data-sb-page');
        box.checked = !!shownSet[href];
        box.disabled = mode === 'defaults' || SIDEBAR_ALWAYS.indexOf(href) !== -1;
      });
      var defaultsSet = null;
      if (defaultPages) {
        defaultsSet = {};
        defaultPages.forEach(function (href) { defaultsSet[String(href).toLowerCase()] = true; });
      }
      root.querySelectorAll('[data-sb-item]').forEach(function (item) {
        var badge = item.querySelector('[data-sb-outside]');
        if (!badge) return;
        var href = item.getAttribute('data-sb-item');
        badge.style.display = defaultsSet && !defaultsSet[href] ? '' : 'none';
      });
      root.querySelectorAll('[data-sb-group]').forEach(function (groupEl) {
        var boxes = groupEl.querySelectorAll('input[data-sb-page]');
        var on = 0;
        boxes.forEach(function (box) { if (box.checked) on++; });
        var count = groupEl.querySelector('[data-sb-count]');
        if (count) count.textContent = on + ' of ' + boxes.length + ' ticked';
        groupEl.querySelectorAll('.lc-sb-mini').forEach(function (btn) {
          btn.disabled = mode === 'defaults';
          btn.style.opacity = mode === 'defaults' ? '.45' : '';
        });
      });
      root.querySelectorAll('.lc-sb-tool').forEach(function (btn) {
        btn.disabled = mode === 'defaults';
      });
      searchEl.disabled = mode === 'defaults';
      if (mode === 'defaults') {
        statusEl.innerHTML = '<strong>Using ' + esc((opts.defaultsLabel || 'role defaults').toLowerCase()) + '.</strong> ' +
          (defaultPages
            ? 'The greyed ticks preview what shows today. Switch to Custom tick list to change them.'
            : 'Switch to Custom tick list to choose pages yourself.');
      } else {
        var n = tickedList().length;
        statusEl.innerHTML = '<strong>Custom list: ' + n + ' of ' + allHrefs.length + ' pages ticked.</strong> ' +
          'Only ticked pages show in the sidebar. Dashboard and My Account always show. Ticking a page outside the role\u2019s normal access does not grant it.';
      }
    }

    root.addEventListener('change', function (event) {
      var target = event.target;
      if (target.name === uid + '-mode') {
        mode = target.value === 'custom' ? 'custom' : 'defaults';
        refresh();
        return;
      }
      var href = target.getAttribute && target.getAttribute('data-sb-page');
      if (href && mode === 'custom') {
        if (target.checked) ticked[href] = true; else delete ticked[href];
        SIDEBAR_ALWAYS.forEach(function (page) { ticked[page] = true; });
        refresh();
      }
    });
    root.addEventListener('click', function (event) {
      if (mode !== 'custom') return;
      var btn = event.target.closest ? event.target.closest('button') : null;
      if (!btn) return;
      if (btn.hasAttribute('data-sb-all')) { setTicked(allHrefs); refresh(); return; }
      if (btn.hasAttribute('data-sb-none')) { setTicked([]); refresh(); return; }
      var allSection = btn.getAttribute('data-sb-group-all');
      var noneSection = btn.getAttribute('data-sb-group-none');
      var section = allSection || noneSection;
      if (!section || !bySection[section]) return;
      bySection[section].items.forEach(function (item) {
        if (allSection) ticked[item.href] = true;
        else if (SIDEBAR_ALWAYS.indexOf(item.href) === -1) delete ticked[item.href];
      });
      refresh();
    });
    searchEl.addEventListener('input', function () {
      var query = searchEl.value.trim().toLowerCase();
      var anyVisible = false;
      root.querySelectorAll('[data-sb-item]').forEach(function (item) {
        var show = !query || item.getAttribute('data-sb-text').indexOf(query) !== -1;
        item.style.display = show ? '' : 'none';
        if (show) anyVisible = true;
      });
      root.querySelectorAll('[data-sb-group]').forEach(function (groupEl) {
        var any = false;
        groupEl.querySelectorAll('[data-sb-item]').forEach(function (item) {
          if (item.style.display !== 'none') any = true;
        });
        groupEl.style.display = any ? '' : 'none';
      });
      var empty = root.querySelector('[data-sb-empty]');
      if (empty) empty.style.display = anyVisible ? 'none' : '';
    });

    refresh();
    return {
      getValue: function () { return mode === 'defaults' ? null : tickedList(); },
      isCustom: function () { return mode === 'custom'; },
      setValue: function (selected, defaults) {
        applyValue(selected, defaults);
        searchEl.value = '';
        searchEl.dispatchEvent(new Event('input'));
        refresh();
      },
      setDefaultPages: function (defaults) {
        var wasCustom = mode === 'custom';
        var current = tickedList();
        defaultPages = Array.isArray(defaults) ? defaults.slice() : null;
        if (!wasCustom) setTicked(defaultPages || window.lcDefaultSidebarPages([]));
        else setTicked(current);
        refresh();
      }
    };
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
      // v8.9.11: admin tick list (user.sidebarPages array) — only
      // ticked pages show, plus Dashboard and My Account. Ticked
      // pages still pass the normal role/permission gates below:
      // the list takes pages away, it never grants new ones.
      var sidebarPages = user && Array.isArray(user.sidebarPages) ? user.sidebarPages : null;
      if (sidebarPages) {
        var tickedPage = sidebarPages.some(function (page) {
          return String(page).toLowerCase() === href.toLowerCase();
        });
        if (!tickedPage && SIDEBAR_ALWAYS.indexOf(href.toLowerCase()) === -1) return;
      }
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
