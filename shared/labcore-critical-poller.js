// Polls for new critical alerts and shows a toast + browser notification
(function () {
  if (!window.lcApiGetCriticalAlerts || !window.lcGetToken) return;
  var seen = {};
  function check() {
    if (!window.lcGetToken()) return;
    window.lcApiGetCriticalAlerts().then(function (data) {
      var list = Array.isArray(data) ? data : (data && data.alerts) || [];
      list.forEach(function (a) {
        if (!a || !a.id || seen[a.id]) return;
        if (a.status === 'acknowledged' || a.acknowledged) return;
        seen[a.id] = true;
        var msg = 'CRITICAL: ' + (a.patientName || a.testName || 'Result') +
                  (a.value ? ' = ' + a.value : '');
        if (window.lcToast) window.lcToast(msg, 'error');
        else console.warn(msg);
        if (window.Notification && Notification.permission === 'granted') {
          try { new Notification('Critical Result', { body: msg }); } catch (e) {}
        }
      });
    }).catch(function () {});
  }
  // Ask for notification permission once
  if (window.Notification && Notification.permission === 'default') {
    Notification.requestPermission();
  }
  setTimeout(check, 3000);
  setInterval(check, 30000);
})();
