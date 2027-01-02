// Polls for new critical alerts and shows a toast + browser notification.
// Once acknowledged (or dismissed locally), the same alert is never shown again.
(function () {
  if (!window.lcApiGetCriticalAlerts || !window.lcGetToken) return;
  // The critical-alerts API only serves admin/scientist/doctor; polling as any
  // other role (radiographer, radiologist, sonographer…) just logs 403s.
  var user = null;
  try { user = window.lcGetUser ? window.lcGetUser() : JSON.parse(localStorage.getItem('labcore_current_user') || 'null'); } catch (e) {}
  var role = user && (user.role || user.id);
  if (['admin', 'scientist', 'lab_manager', 'doctor'].indexOf(role) < 0) return;

  var STORAGE_KEY = 'labcore_critical_seen_v1';
  var seen = {};
  try {
    var stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    if (stored && typeof stored === 'object') seen = stored;
  } catch (e) { seen = {}; }

  function persistSeen() {
    try {
      // Keep last 200 ids only
      var keys = Object.keys(seen);
      if (keys.length > 200) {
        keys.sort(function (a, b) { return (seen[a] || 0) - (seen[b] || 0); });
        keys.slice(0, keys.length - 200).forEach(function (k) { delete seen[k]; });
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(seen));
    } catch (e) {}
  }

  // Public: mark an alert as acknowledged so toasts stop immediately
  window.lcMarkCriticalSeen = function (id) {
    if (!id) return;
    seen[String(id)] = Date.now();
    persistSeen();
  };

  function check() {
    if (!window.lcGetToken()) return;
    window.lcApiGetCriticalAlerts().then(function (data) {
      var list = Array.isArray(data) ? data : (data && data.alerts) || [];
      list.forEach(function (a) {
        if (!a || !a.id) return;
        var id = String(a.id);
        var status = String(a.status || '').toLowerCase();
        // Already handled on server or previously notified/acknowledged on this device
        if (status === 'acknowledged' || status === 'superseded' || status === 'prompted' || a.acknowledged || a.acknowledgedAt || a.contactedAt) {
          if (!seen[id]) {
            seen[id] = Date.now();
            persistSeen();
          }
          return;
        }
        if (seen[id]) return;
        // v8.9.52: do NOT mark seen just for showing it. The critical
        // toast is persistent; it is marked seen locally only when
        // the user dismisses it or taps View. Dedupe by alert id in
        // the toast stack stops the 30s poll stacking copies.
        var msg = (a.patientName || a.testName || 'Result') +
                  (a.testName && a.patientName ? ' · ' + a.testName : '') +
                  (a.value ? ' = ' + a.value : '') +
                  '. Open Critical Values to acknowledge and record follow-up.';
        if (window.lcMessage) {
          window.lcMessage(msg, 'critical', {
            title: 'Critical result',
            persistent: true,
            dedupeKey: 'critical-alert|' + id,
            action: { label: 'View', href: 'critical-followup.html' },
            onDismiss: function () { window.lcMarkCriticalSeen(id); }
          });
        } else console.warn('CRITICAL: ' + msg);
        if (window.Notification && Notification.permission === 'granted') {
          try { new Notification('Critical Result', { body: msg, requireInteraction: true }); } catch (e) {}
        }
      });
    }).catch(function () {});
  }

  if (window.Notification && Notification.permission === 'default') {
    try { Notification.requestPermission(); } catch (e) {}
  }
  setTimeout(check, 3000);
  setInterval(check, 30000);
})();
