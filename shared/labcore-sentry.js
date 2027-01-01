/* LabCore frontend error alerts — v8.9.39.
 * Browser errors are forwarded to our own server (/api/client-errors),
 * which scrubs them again before sending to Sentry. No DSN in the
 * browser, no patient data, no localStorage, capped at 5 per page.
 * If the server has no SENTRY_DSN configured this is a silent no-op.
 */
(function () {
  'use strict';
  if (window.__lcSentryLoaded) return;
  window.__lcSentryLoaded = true;
  var sent = 0;
  function scrub(s) {
    return String(s == null ? '' : s)
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
      .replace(/https?:\/\/[^\s'")]+/gi, '[url]')
      .replace(/\b(?:\+?233|0)\d{9}\b/g, '[phone]')
      .replace(/\b\d{7,}\b/g, '[number]')
      .replace(/\b[A-Za-z]{2,}-[A-Za-z0-9-]{4,}\b/g, '[id]')
      .replace(/(password|pin|token|secret|cookie)\s*[:=]\s*\S+/gi, '$1=[redacted]')
      .slice(0, 500);
  }
  function report(name, message, stack) {
    if (sent >= 5 || !navigator.onLine) return;
    sent++;
    try {
      fetch('/api/client-errors', {
        method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: scrub(name || 'Error'),
          message: scrub(message || 'Unknown error'),
          stack: scrub(stack || '').slice(0, 2000),
          page: window.location.pathname
        })
      }).catch(function () {});
    } catch (e) {}
  }
  window.addEventListener('error', function (e) {
    if (e && e.message) report(e.error && e.error.name, e.message, e.error && e.error.stack);
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    report(r && r.name, r && r.message ? r.message : 'Unhandled rejection', r && r.stack);
  });
  window.lcReportClientError = report;
})();
