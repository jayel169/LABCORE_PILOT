// shared/labcore-search.js
// LabCore Global Command Palette — Cmd+K / Ctrl+K
(function () {
  'use strict';

  if (window.__lcSearchLoaded) return;
  window.__lcSearchLoaded = true;

  var isOpen = false;
  var activeIndex = 0;
  var results = [];
  var overlayEl = null;
  var inputEl = null;
  var listEl = null;
  var FULL_INDEX = [];
  var serverPatients = [];
  var serverSpecimens = [];
  var searchTimer = null;
  var searching = false;

  /* Role-aware access (H7): a result/action is offered only when
     this user can actually open its page — sidebar tick list AND
     the nav role gate, same rules as the sidebar itself. */
  function currentUser() {
    try { return (window.lcGetUser && window.lcGetUser()) ||
      JSON.parse(localStorage.getItem('labcore_current_user') || 'null'); }
    catch (e) { return null; }
  }
  function canAccess(page) {
    if (!page) return true;
    if (page === 'dashboard.html' || page === 'my-account.html') return true;
    var user = currentUser();
    if (!user) return false;
    if (Array.isArray(user.sidebarPages) &&
        user.sidebarPages.map(function (x) { return String(x).toLowerCase(); }).indexOf(page) < 0) {
      return false;
    }
    var roles = [user.role || user.id].concat(user.effectiveRoles || []);
    if (user.hasAdminPower || roles.indexOf('admin') >= 0) return true;
    var links = window.lcNavLinks || [];
    for (var i = 0; i < links.length; i++) {
      if (String(links[i][2]).toLowerCase() === page) {
        var pageRoles = links[i][4];
        if (!pageRoles) return true;
        return roles.some(function (r) { return pageRoles.indexOf(r) >= 0; });
      }
    }
    var def = window.lcRoles && window.lcRoles[user.role || user.id];
    if (def && Array.isArray(def.pages)) return def.pages.indexOf(page) >= 0;
    return false;
  }

  /* =========================================================
     DATA SOURCES
  ========================================================= */
  function loadPatients() {
    var mem = [];
    try { mem = window.lcMemPatients() || []; } catch (e) {}
    // Memory is empty on pages that never loaded patients (H7
    // "search is empty") — merge server search results by id.
    var byId = {};
    mem.concat(serverPatients).forEach(function (p) { if (p && p.id) byId[p.id] = p; });
    return Object.keys(byId).map(function (k) { return byId[k]; });
  }

  function loadSpecimens() {
    var local = [];
    try { local = JSON.parse(localStorage.getItem('labcore_specimens') || '[]'); } catch (e) {}
    var byId = {};
    local.concat(serverSpecimens).forEach(function (x) {
      if (x && x.specimenId) byId[x.specimenId] = x;
    });
    return Object.keys(byId).map(function (k) { return byId[k]; });
  }

  function buildIndex() {
    var items = [];
    var patients = loadPatients();

    patients.forEach(function (p) {
      if (!p || !p.id) return;
      if (canAccess('patient-registration.html')) items.push({
        type: 'patient',
        label: p.fullName,
        sub: p.id + ' · ' + (p.sex || '—') + ' · ' + (p.mobile || '—'),
        keywords: (p.fullName + ' ' + p.id + ' ' + (p.mobile || '') + ' ' + (p.nationalId || '')).toLowerCase(),
        action: function () {
          window.location.href = 'patient-registration.html?focus=' + encodeURIComponent(p.id);
        }
      });

      (p.encounters || []).forEach(function (e) {
        if (canAccess('requests.html')) items.push({
          type: 'visit',
          label: e.visitId + ' · ' + p.fullName,
          sub: (e.service || '—') + ' · ' + (e.date || '—') + ' · ' + (e.consultant || '—'),
          keywords: (e.visitId + ' ' + p.fullName + ' ' + p.id + ' ' + (e.service || '')).toLowerCase(),
          action: function () {
            window.location.href = 'requests.html?patient=' + encodeURIComponent(p.id) + '&visit=' + encodeURIComponent(e.visitId);
          }
        });

        (e.orders || []).forEach(function (o) {
          if (o.type !== 'Laboratory' || !canAccess('result-entry.html')) return;
          items.push({
            type: 'lab-order',
            label: o.item,
            sub: p.fullName + ' · ' + e.visitId + ' · ' + (o.specimenId || '—') + ' · ' + (o.resultStatus || o.status || ''),
            keywords: (o.item + ' ' + p.fullName + ' ' + e.visitId + ' ' + (o.specimenId || '')).toLowerCase(),
            action: function () {
              window.location.href = 'result-entry.html?patient=' + encodeURIComponent(p.id) + '&visit=' + encodeURIComponent(e.visitId);
            }
          });
        });
      });
    });

    loadSpecimens().forEach(function (s) {
      if (!canAccess('label-designer.html')) return;
      items.push({
        type: 'specimen',
        label: s.specimenId,
        sub: s.patientName + ' · ' + (s.tests || []).join(', ').slice(0, 60),
        keywords: (s.specimenId + ' ' + s.patientName + ' ' + (s.visitId || '')).toLowerCase(),
        action: function () {
          window.location.href = 'label-designer.html?focus=' + encodeURIComponent(s.specimenId);
        }
      });
    });

    return items;
  }

  /* =========================================================
     STATIC PAGE ACTIONS
  ========================================================= */
  var PAGE_ACTIONS = [
    { label: 'Go to Dashboard',        page: 'dashboard.html' },
    { label: 'New Patient',            page: 'patient-registration.html' },
    { label: 'Diagnostic Requests',    page: 'requests.html' },
    { label: 'Sample Registration',    page: 'lab-reception.html' },
    { label: 'Result Entry',           page: 'result-entry.html' },
    { label: 'Radiographer',           page: 'radiographer.html' },
    { label: 'Sonographer',            page: 'sonographer.html' },
    { label: 'Radiologist Console',    page: 'radiologist-console.html' },
    { label: 'Label Designer',         page: 'label-designer.html' },
    { label: 'Test Configuration',     page: 'test-configuration.html' },
    { label: 'Price Management',       page: 'price-management.html' },
    { label: 'Billing Desk',           page: 'billing.html' },
    { label: 'Reports & Analytics',    page: 'reports.html' },
    { label: 'Logout',                 page: null, sub: 'End session',
      action: function () { if (window.lcLogout) window.lcLogout('Command palette'); } }
  ].map(function (a) {
    return {
      label: a.label, page: a.page, sub: a.sub || a.page,
      action: a.action || function () { location.href = a.page; }
    };
  });

  /* =========================================================
     FUZZY MATCH
  ========================================================= */
  function fuzzyScore(needle, haystack) {
    needle = needle.toLowerCase();
    haystack = haystack.toLowerCase();
    if (!needle) return 1;
    if (haystack.indexOf(needle) >= 0) return 1000 - haystack.indexOf(needle);
    var idx = 0;
    var score = 0;
    for (var i = 0; i < haystack.length && idx < needle.length; i++) {
      if (haystack[i] === needle[idx]) { idx++; score += 1; }
    }
    return idx === needle.length ? score : 0;
  }

  function search(query) {
    var q = (query || '').trim();
    if (!q) {
      return PAGE_ACTIONS.filter(function (a) { return canAccess(a.page); }).map(function (a) {
        return { type: 'action', label: a.label, sub: a.sub, action: a.action };
      });
    }

    var pool = [];
    PAGE_ACTIONS.forEach(function (a) {
      if (!canAccess(a.page)) return;
      pool.push({ type: 'action', label: a.label, sub: a.sub, action: a.action, _kw: (a.label + ' ' + a.sub).toLowerCase() });
    });
    FULL_INDEX.forEach(function (it) {
      pool.push({ type: it.type, label: it.label, sub: it.sub, action: it.action, _kw: it.keywords });
    });

    var scored = pool.map(function (it) {
      return { it: it, s: fuzzyScore(q, it._kw) };
    }).filter(function (x) { return x.s > 0; })
      .sort(function (a, b) { return b.s - a.s; })
      .slice(0, 12);

    return scored.map(function (x) {
      return { type: x.it.type, label: x.it.label, sub: x.it.sub, action: x.it.action };
    });
  }

  /* =========================================================
     BUILD DOM
  ========================================================= */
  function buildOverlay() {
    if (overlayEl) return;

    overlayEl = document.createElement('div');
    overlayEl.className = 'lc-cmdk-overlay';
    overlayEl.innerHTML =
      '<div class="lc-cmdk-box" role="dialog" aria-label="Command palette">' +
        '<div class="lc-cmdk-inputwrap">' +
          '<span class="lc-cmdk-icon">⌕</span>' +
          '<input class="lc-cmdk-input" type="text" placeholder="Search patients, specimens, panels, or jump to a page…" autocomplete="off" spellcheck="false">' +
          '<button type="button" class="lc-cmdk-clear" aria-label="Clear search" style="display:none;border:0;background:none;font-size:20px;cursor:pointer;min-width:44px;min-height:44px;color:inherit">×</button>' +
          '<kbd class="lc-cmdk-esc">ESC</kbd>' +
        '</div>' +
        '<div class="lc-cmdk-list" role="listbox"></div>' +
        '<div class="lc-cmdk-foot">' +
          '<span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>' +
          '<span><kbd>↵</kbd> open</span>' +
          '<span><kbd>ESC</kbd> close</span>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlayEl);

    inputEl = overlayEl.querySelector('.lc-cmdk-input');
    listEl = overlayEl.querySelector('.lc-cmdk-list');

    overlayEl.addEventListener('mousedown', function (e) {
      if (e.target === overlayEl) close();
    });

    var clearBtn = overlayEl.querySelector('.lc-cmdk-clear');
    clearBtn.addEventListener('click', function () {
      inputEl.value = ''; clearBtn.style.display = 'none';
      render(''); inputEl.focus();
    });
    inputEl.addEventListener('input', function () {
      clearBtn.style.display = inputEl.value ? '' : 'none';
      render(inputEl.value);
      // Server-backed patient search so results exist even when
      // this page never loaded the patient list into memory.
      var q = inputEl.value.trim();
      if (searchTimer) clearTimeout(searchTimer);
      if (q.length >= 2 && window.lcApiSearchPatients) {
        searching = true;
        searchTimer = setTimeout(function () {
          window.lcApiSearchPatients(q).then(function (rows) {
            searching = false;
            if (!isOpen || inputEl.value.trim() !== q) return;
            serverPatients = Array.isArray(rows) ? rows : [];
            FULL_INDEX = buildIndex();
            render(q);
          }).catch(function () { searching = false; });
        }, 250);
      }
    });

    inputEl.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'Enter') { e.preventDefault(); run(); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
  }

  function render(query) {
    results = search(query);
    activeIndex = 0;
    if (!results.length) {
      listEl.innerHTML = '<div class="lc-cmdk-empty">' +
        (searching ? 'Searching the server…'
          : 'No matches for "' + escHtml(query) + '" — try a patient name, patient ID, visit or specimen number.') +
        '</div>';
      return;
    }
    listEl.innerHTML = results.map(function (r, i) {
      return '<div class="lc-cmdk-item' + (i === 0 ? ' active' : '') + '" data-i="' + i + '">' +
        '<span class="lc-cmdk-type lc-cmdk-type-' + r.type + '">' + typeIcon(r.type) + '</span>' +
        '<div class="lc-cmdk-text">' +
          '<div class="lc-cmdk-label">' + escHtml(r.label) + '</div>' +
          '<div class="lc-cmdk-sub">' + escHtml(r.sub) + '</div>' +
        '</div>' +
      '</div>';
    }).join('');

    Array.prototype.forEach.call(listEl.querySelectorAll('.lc-cmdk-item'), function (el) {
      el.addEventListener('mouseenter', function () {
        activeIndex = Number(el.dataset.i);
        updateActive();
      });
      el.addEventListener('click', function () {
        activeIndex = Number(el.dataset.i);
        run();
      });
    });
  }

  function move(dir) {
    if (!results.length) return;
    activeIndex = (activeIndex + dir + results.length) % results.length;
    updateActive();
  }

  function updateActive() {
    Array.prototype.forEach.call(listEl.querySelectorAll('.lc-cmdk-item'), function (el, i) {
      el.classList.toggle('active', i === activeIndex);
    });
    var active = listEl.querySelector('.lc-cmdk-item.active');
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  function run() {
    var r = results[activeIndex];
    if (!r) return;
    close();
    setTimeout(function () { if (r.action) r.action(); }, 30);
  }

  function typeIcon(type) {
    if (type === 'patient') return '♙';
    if (type === 'encounter') return '▤';
    if (type === 'lab-order') return '⚗';
    if (type === 'specimen') return '▦';
    if (type === 'action') return '⚡';
    return '•';
  }

  function escHtml(s) {
    return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }

  function open() {
    buildOverlay();
    FULL_INDEX = buildIndex();
    if (window.lcApiGetSpecimens) {
      window.lcApiGetSpecimens().then(function (rows) {
        serverSpecimens = Array.isArray(rows) ? rows : [];
        if (isOpen) { FULL_INDEX = buildIndex(); render(inputEl.value); }
      }).catch(function () {});
    }
    overlayEl.classList.add('show');
    inputEl.value = '';
    render('');
    setTimeout(function () { inputEl.focus(); }, 30);
    isOpen = true;
    document.body.style.overflow = 'hidden';
  }

  function close() {
    if (!overlayEl) return;
    overlayEl.classList.remove('show');
    isOpen = false;
    document.body.style.overflow = '';
  }

  window.lcOpenCommandPalette = open;

  document.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      if (isOpen) close(); else open();
      return;
    }
    if (e.key === 'Escape' && isOpen) {
      e.preventDefault();
      close();
    }
  });

  console.log('🔍 LabCore Command Palette loaded — press Cmd/Ctrl+K');
})();