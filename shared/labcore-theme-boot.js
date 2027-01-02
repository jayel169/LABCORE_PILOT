/* v8.8 theme boot — runs synchronously in <head> on EVERY page so the
   saved sidebar/theme is applied before first paint (no flash of the
   old theme, including login and print/report screens). Only harmless
   UI prefs are read from localStorage. */
(function(){try{
  var st=localStorage.getItem('lc_sidebar_style');
  var valid=['glassy-light','glassy-dark','emerald','workspace','midnight','teal-glass','sunset','mono','royal','ocean','forest','dark','glass','solid','light','custom'];
  if(valid.indexOf(st)<0) st=null;
  if(!st){try{var s=JSON.parse(localStorage.getItem('labcore_settings_v1')||'null');if(s&&valid.indexOf(s.sidebarStyle)>=0)st=s.sidebarStyle;}catch(e){}}
  document.documentElement.setAttribute('data-sidebar',st||'dark');
  var t=localStorage.getItem('labcore_theme'); if(t) document.documentElement.setAttribute('data-theme',t);
}catch(e){document.documentElement.setAttribute('data-sidebar','dark');}})();

/* v8.9.51 facility logo as website logo (Jacob): the uploaded facility
   logo is the browser-tab favicon, PWA/install icon, login + mini-login
   mark and sidebar mark. Public branding endpoint returns name/short/
   logo only. No logo -> facility initials, never LabCore/LC. */
(function () {
  var state = { name: '', short: '', logo: '', version: '' };
  function initials() {
    var s = (state.short || '').trim();
    if (s) return s.slice(0, 3).toUpperCase();
    var words = (state.name || 'Diagnostic Centre').trim().split(/\s+/);
    return words.map(function (w) { return w[0] || ''; }).join('').slice(0, 2).toUpperCase() || 'DC';
  }
  function setLink(rel, href, type) {
    var l = document.querySelector('link[rel="' + rel + '"]');
    if (!l) { l = document.createElement('link'); l.rel = rel; document.head.appendChild(l); }
    if (type) l.type = type;
    if (l.getAttribute('href') !== href) l.setAttribute('href', href);
  }
  function fallbackIcon() {
    var svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 192 192'><rect fill='#0E6B61' width='192' height='192' rx='36'/><text x='96' y='118' font-size='72' font-weight='700' text-anchor='middle' fill='#fff' font-family='sans-serif'>" + initials() + "</text></svg>";
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
  }
  function applyMarks() {
    var marks = document.querySelectorAll('.brand-mark,.lc-brand-mark,[data-facility-logo]');
    marks.forEach(function (mark) {
      if (state.logo) {
        var img = mark.querySelector('img[data-facility-logo-img]');
        if (!img) {
          mark.textContent = '';
          img = document.createElement('img');
          img.setAttribute('data-facility-logo-img', '1');
          img.alt = (state.name || 'Facility') + ' logo';
          img.style.cssText = 'width:100%;height:100%;object-fit:contain;background:#fff;border-radius:inherit;padding:2px;box-sizing:border-box';
          mark.appendChild(img);
        }
        if (img.getAttribute('src') !== state.logo) img.setAttribute('src', state.logo);
        mark.classList.add('has-logo');
      } else {
        mark.classList.remove('has-logo');
        if (!mark.querySelector('svg') || mark.querySelector('img[data-facility-logo-img]')) mark.textContent = initials();
        else if (!mark.textContent.trim()) mark.textContent = initials();
      }
    });
  }
  function apply() {
    var icon = state.logo || fallbackIcon();
    var type = state.logo ? (state.logo.slice(5, state.logo.indexOf(';')) || 'image/png') : 'image/svg+xml';
    setLink('icon', icon, type);
    setLink('apple-touch-icon', icon, type);
    setLink('manifest', '/api/settings/manifest.webmanifest' + (state.version ? '?v=' + state.version : ''));
    applyMarks();
  }
  function refresh() {
    return fetch('/api/settings/branding', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (b) {
        if (!b) return;
        state = { name: b.facilityName || '', short: b.facilityShort || '', logo: b.logoDataUrl || '', version: b.logoVersion || '' };
        try {
          if (state.name) localStorage.setItem('lc_facility_name', state.name);
          if (state.short) localStorage.setItem('lc_facility_short', state.short);
        } catch (e) {}
        apply();
        if (window.lcNavRefreshBrand) window.lcNavRefreshBrand();
      }).catch(function () { apply(); });
  }
  try {
    state.name = localStorage.getItem('lc_facility_name') || '';
    state.short = localStorage.getItem('lc_facility_short') || '';
  } catch (e) {}
  window.lcBranding = { refresh: refresh, apply: apply, state: function () { return state; } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { apply(); refresh(); });
  else { apply(); refresh(); }
  /* Sidebar/mini-login marks are built after boot; re-apply when they appear. */
  var mo = new MutationObserver(function () { applyMarks(); });
  document.addEventListener('DOMContentLoaded', function () {
    mo.observe(document.body, { childList: true, subtree: true });
    setTimeout(function () { mo.disconnect(); }, 15000);
  });
  window.addEventListener('lc-settings-updated', refresh);
  window.addEventListener('focus', refresh);
})();
