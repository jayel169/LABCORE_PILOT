// Nice confirm/alert modals + 15-minute inactivity lock
(function () {
  if (window.__lcUiLoaded) return;
  window.__lcUiLoaded = true;

  var IDLE_MS = 15 * 60 * 1000;
  var last = Date.now();
  var locked = false;

  function ensureModal() {
    if (document.getElementById('lcUiModal')) return;
    var el = document.createElement('div');
    el.id = 'lcUiModal';
    el.innerHTML =
      '<div id="lcUiBackdrop" style="display:none;position:fixed;inset:0;background:rgba(20,18,40,.45);z-index:2147481000;align-items:center;justify-content:center">' +
        '<div style="background:#fff;border-radius:14px;max-width:420px;width:92%;padding:20px;box-shadow:0 12px 40px rgba(0,0,0,.2)">' +
          '<div id="lcUiTitle" style="font-size:16px;font-weight:700;margin-bottom:8px"></div>' +
          '<div id="lcUiBody" style="font-size:14px;color:#444;margin-bottom:16px"></div>' +
          '<div id="lcUiActions" style="display:flex;gap:8px;justify-content:flex-end"></div>' +
        '</div></div>';
    document.body.appendChild(el);
  }

  function openModal(title, body, buttons) {
    ensureModal();
    document.getElementById('lcUiTitle').textContent = title || '';
    document.getElementById('lcUiBody').textContent = body || '';
    var actions = document.getElementById('lcUiActions');
    actions.innerHTML = '';
    buttons.forEach(function (b) {
      var btn = document.createElement('button');
      btn.textContent = b.label;
      btn.style.cssText = 'padding:8px 14px;border-radius:8px;border:1px solid #ddd;cursor:pointer;background:' + (b.primary ? '#0f6e56' : '#fff') + ';color:' + (b.primary ? '#fff' : '#222');
      btn.onclick = function () { closeModal(); if (b.onClick) b.onClick(); };
      actions.appendChild(btn);
    });
    document.getElementById('lcUiBackdrop').style.display = 'flex';
  }
  function closeModal() {
    var b = document.getElementById('lcUiBackdrop');
    if (b) b.style.display = 'none';
  }

  window.lcConfirm = function (message, onYes, onNo) {
    openModal('Confirm', message, [
      { label: 'Cancel', onClick: onNo },
      { label: 'Yes', primary: true, onClick: onYes }
    ]);
  };
  window.lcAlert = function (message, onOk) {
    openModal('Notice', message, [
      { label: 'OK', primary: true, onClick: onOk }
    ]);
  };
  window.lcPrompt = function (message, onOk, defaultValue) {
    ensureModal();
    openModal('Enter details', message, []);
    var body = document.getElementById('lcUiBody');
    body.innerHTML = '<div style="margin-bottom:8px">' + (message || '') + '</div>' +
      '<input id="lcPromptInput" value="' + (defaultValue || '') + '" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:8px">';
    var actions = document.getElementById('lcUiActions');
    actions.innerHTML = '';
    var cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    cancel.style.cssText = 'padding:8px 14px;border-radius:8px;border:1px solid #ddd;background:#fff;cursor:pointer';
    cancel.onclick = function () { closeModal(); };
    var ok = document.createElement('button');
    ok.textContent = 'OK';
    ok.style.cssText = 'padding:8px 14px;border-radius:8px;border:none;background:#0f6e56;color:#fff;cursor:pointer';
    ok.onclick = function () {
      var val = document.getElementById('lcPromptInput').value;
      closeModal();
      if (onOk) onOk(val);
    };
    actions.appendChild(cancel);
    actions.appendChild(ok);
    setTimeout(function () { var i = document.getElementById('lcPromptInput'); if (i) i.focus(); }, 50);
  };

  function currentUser() {
    try { return JSON.parse(localStorage.getItem('labcore_current_user') || 'null'); } catch (e) { return null; }
  }

  function showLock() {
    if (locked) return;
    var user = currentUser();
    if (!user) return;
    locked = true;
    ensureModal();
    var email = user.email || user.name || '';
    openModal('Session locked', 'You were inactive for 15 minutes. Enter your password to continue.', []);
    var body = document.getElementById('lcUiBody');
    body.innerHTML =
      '<div style="margin-bottom:8px;font-size:13px;color:#666">' + email + '</div>' +
      '<input id="lcLockPass" type="password" placeholder="Password" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:8px">';
    var actions = document.getElementById('lcUiActions');
    actions.innerHTML = '';
    var out = document.createElement('button');
    out.textContent = 'Sign out';
    out.style.cssText = 'padding:8px 14px;border-radius:8px;border:1px solid #ddd;background:#fff;cursor:pointer';
    out.onclick = function () { locked = false; closeModal(); if (window.lcLogout) window.lcLogout(); else location.href = 'login.html'; };
    var go = document.createElement('button');
    go.textContent = 'Unlock';
    go.style.cssText = 'padding:8px 14px;border-radius:8px;border:none;background:#0f6e56;color:#fff;cursor:pointer';
    go.onclick = function () {
      var pass = document.getElementById('lcLockPass').value;
      if (!pass) return;
      if (window.lcApiLogin && email) {
        window.lcApiLogin(email, pass).then(function () {
          locked = false; last = Date.now(); closeModal();
        }).catch(function () {
          document.getElementById('lcLockPass').style.borderColor = '#b3261e';
        });
      } else {
        locked = false; last = Date.now(); closeModal();
      }
    };
    actions.appendChild(out);
    actions.appendChild(go);
    setTimeout(function () { var i = document.getElementById('lcLockPass'); if (i) i.focus(); }, 50);
  }

  ['click','keydown','mousemove','scroll','touchstart'].forEach(function (ev) {
    document.addEventListener(ev, function () { if (!locked) last = Date.now(); }, true);
  });
  setInterval(function () {
    if (locked) return;
    if (!currentUser()) return;
    if (Date.now() - last > IDLE_MS) showLock();
  }, 15000);

  // Replace logout confirm once nav is ready
  document.addEventListener('DOMContentLoaded', function () {
    setTimeout(function () {
      var btn = document.querySelector('.lc-logout, [data-logout], .logout-btn');
      if (!btn) return;
    }, 500);
  });
})();
