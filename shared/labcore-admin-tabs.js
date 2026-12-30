// v8.9.18: Admin & Management merged area — one top tab bar across the
// admin/management pages. Tabs are plain links to the existing pages
// (permissions unchanged server-side); the bar only shows tabs the
// signed-in role may open.
(function () {
  var TABS = [
    ['Overview', 'admin-management.html', ['admin', 'billing']],
    ['Admin Reports', 'activity-reports.html', ['admin']],
    ['Management Reports', 'management-reports.html', ['admin', 'billing']],
    ['Income & Payments', 'income-report.html', ['admin', 'billing', 'receptionist']],
    ['Staff & Roles', 'staff-accounts.html', ['admin']],
    ['Settings', 'settings.html', ['admin']],
    ['Security', 'security-dashboard.html', ['admin']],
    ['Readiness', 'go-live.html', ['admin']],
    ['Backup', 'backup.html', ['admin']],
    ['Audit Log', 'audit-log.html', ['admin']]
  ];
  function role() {
    try {
      var u = window.lcGetUser ? window.lcGetUser()
        : JSON.parse(localStorage.getItem('labcore_current_user') || 'null');
      return (u && u.role) || '';
    } catch (e) { return ''; }
  }
  function render() {
    if (document.getElementById('lcAdminTabs')) return;
    var here = (location.pathname.split('/').pop() || '').toLowerCase();
    var r = role();
    var visible = TABS.filter(function (t) { return t[2].indexOf(r) !== -1; });
    if (!visible.length) return;
    var style = document.createElement('style');
    style.textContent =
      '.lc-admin-tabs{display:flex;gap:6px;overflow-x:auto;padding:6px;margin:0 0 16px;' +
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
