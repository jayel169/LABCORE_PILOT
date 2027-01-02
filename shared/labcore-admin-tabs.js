// v8.9.18: Admin & Management merged area — one top tab bar across the
// admin/management pages. Tabs are plain links to the existing pages
// (permissions unchanged server-side); the bar only shows tabs the
// signed-in role may open.
(function () {
  // [label, page, roles, delegatedAdminPermissionKey]
  var TABS = [
    ['Overview', 'admin-management.html', ['admin', 'billing'], 'overview'],
    ['Admin Reports', 'activity-reports.html', ['admin'], 'admin_reports'],
    ['Management Reports', 'management-reports.html', ['admin', 'billing'], 'management_reports'],
    ['Income & Payments', 'income-report.html', ['admin', 'billing', 'receptionist'], 'income'],
    ['Order Corrections', 'admin-orders.html', ['admin'], 'deletion_approvals'],
    ['Staff & Roles', 'staff-accounts.html', ['admin'], 'staff_roles'],
    ['Settings', 'settings.html', ['admin'], 'settings'],
    ['Security', 'security-dashboard.html', ['admin'], 'security'],
    ['Readiness', 'go-live.html', ['admin'], 'readiness', true], // builder-only
    ['Backup', 'backup.html', ['admin'], 'backup'],
    ['Audit Log', 'audit-log.html', ['admin'], 'audit_log']
  ];
  function currentUser() {
    try {
      return window.lcGetUser ? window.lcGetUser()
        : JSON.parse(localStorage.getItem('labcore_current_user') || 'null');
    } catch (e) { return null; }
  }
  function role() {
    var u = currentUser();
    return (u && u.role) || '';
  }
  // v8.9.23: owner sees everything; delegated admins only their ticks.
  function tabAllowed(tab) {
    var u = currentUser();
    // v8.9.44: Readiness/go-live is Builder-only, even for co-owner.
    if (tab[4]) return Boolean(u && u.isBuilderAdmin);
    if (!u || u.isOwner || !u.delegatedAdmin) return true;
    return Array.isArray(u.adminPermissions) &&
      u.adminPermissions.indexOf(tab[3]) !== -1;
  }
  function render() {
    if (document.getElementById('lcAdminTabs')) return;
    var here = (location.pathname.split('/').pop() || '').toLowerCase();
    var r = role();
    var visible = TABS.filter(function (t) {
      return t[2].indexOf(r) !== -1 && tabAllowed(t);
    });
    // Direct-open guard: a delegated admin opening an unticked
    // Admin & Management page is sent back to the dashboard (the APIs
    // also 403 server-side).
    var hereTab = TABS.filter(function (t) { return t[1] === here; })[0];
    if (hereTab && !tabAllowed(hereTab)) {
      if (window.lcToast) {
        window.lcToast(hereTab[4] ? 'Readiness/go-live setup is builder-only.' : 'An Owner Admin has not given you access to this section.', 'warning');
      }
      location.replace('dashboard.html');
      return;
    }
    if (!visible.length) return;
    var style = document.createElement('style');
    style.textContent =
      '.lc-admin-tabs{display:flex;gap:6px;overflow-x:auto;flex-wrap:wrap;padding:6px;margin:0 0 16px;' +
      'background:#fff;border:1px solid #e6e4e0;border-radius:14px;scrollbar-width:thin;' +
      '-webkit-overflow-scrolling:touch;max-width:100%}' +
      '.lc-admin-tabs a{flex:0 0 auto;padding:9px 14px;border-radius:10px;font-weight:700;' +
      'font-size:13.5px;color:#6b6864;text-decoration:none;white-space:nowrap}' +
      '.lc-admin-tabs a[aria-current="page"]{background:var(--lc-brand-primary,#0E6B61);color:#fff}' +
      '@media print{.lc-admin-tabs{display:none!important}}';
    document.head.appendChild(style);
    var nav = document.createElement('nav');
    nav.className = 'lc-admin-tabs';
    nav.id = 'lcAdminTabs';
    nav.setAttribute('aria-label', 'Admin and Management');
    nav.innerHTML = visible.map(function (t) {
      var current = t[1] === here ? ' aria-current="page"' : '';
      return '<a href="' + t[1] + '"' + current + '>' + t[0] + '</a>';
    }).join('');
    var main = document.querySelector('.main, main, .content, .page');
    if (main) main.insertBefore(nav, main.firstChild);
    else document.body.insertBefore(nav, document.body.firstChild);
    var active = nav.querySelector('[aria-current="page"]');
    if (active && active.scrollIntoView) {
      try { active.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch (e) {}
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', render);
  } else render();
})();
