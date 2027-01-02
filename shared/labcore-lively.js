// LabCore lively header — greeting + live clock for every page
(function () {
  if (document.getElementById('lcLiveBar')) return;
  var style = document.createElement('style');
  style.textContent = `
    .lc-live-bar {
      background: linear-gradient(135deg, #1d5a80 0%, #3A3577 100%);
      color: #fff; border-radius: 10px; padding: 10px 16px;
      margin: 0 0 14px 0; display: flex; justify-content: space-between;
      align-items: center; flex-wrap: wrap; gap: 8px;
      box-shadow: 0 2px 10px rgba(29,90,128,.2); font-size: 13px;
    }
    .lc-live-bar .g { font-weight: 700; font-size: 15px; }
    .lc-live-bar .c { font-variant-numeric: tabular-nums; font-weight: 700; font-size: 16px; }
  `;
  document.head.appendChild(style);

  function inject() {
    /* v8.9.49: prefer the real main shell so the greeting sits
       inside it (below the breadcrumb), not as a stray .app child
       pushing Sonographer/Pharmacy content down. */
    var main = document.querySelector('main.main, .main') ||
      document.querySelector('main.content') ||
      document.querySelector('main:not(.workspace):not([hidden])') ||
      document.querySelector('.app') || document.body;
    if (!main || document.getElementById('lcLiveBar')) return;
    var bar = document.createElement('div');
    bar.id = 'lcLiveBar';
    bar.className = 'lc-live-bar';
    bar.innerHTML = '<div class="g" id="lcLiveGreet">Welcome</div><div class="c" id="lcLiveClock">--:--</div>';
    if (main.firstChild) main.insertBefore(bar, main.firstChild);
    else main.appendChild(bar);
    tick();
  }
  function tick() {
    var now = new Date();
    var h = now.getHours();
    var greet = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
    var u = (window.lcGetUser && window.lcGetUser()) || {};
    var name = u.name || u.fullName || '';
    var g = document.getElementById('lcLiveGreet');
    if (g) g.textContent = greet + (name ? ', ' + name : '');
    var c = document.getElementById('lcLiveClock');
    if (c) c.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', inject);
  } else {
    inject();
  }
  setInterval(tick, 30000);
})();
