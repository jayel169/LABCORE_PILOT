// Nice confirm/alert modals + 15-minute inactivity mini login (v8.9.49)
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
        '<div id="lcUiCard" role="dialog" aria-modal="true" aria-labelledby="lcUiTitle" style="background:#fff;border-radius:14px;max-width:420px;width:92%;max-height:calc(100dvh - 32px);overflow-y:auto;box-sizing:border-box;padding:20px;box-shadow:0 12px 40px rgba(0,0,0,.2)">' +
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
    if (window.lcBranding) window.lcBranding.apply();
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
    if (b) {
      b.style.display = 'none';
      b.style.background = 'rgba(20,18,40,.45)';
      b.style.backdropFilter = ''; b.style.webkitBackdropFilter = '';
      b.removeAttribute('data-lc-lock');
    }
  }
  /* Focus trap: while the mini-login (or any lcUi modal) is open,
     Tab cycles inside it — patient data behind it is unreachable
     by keyboard, and Escape never dismisses the session lock. */
  document.addEventListener('keydown', function (ev) {
    var b = document.getElementById('lcUiBackdrop');
    if (!b || b.style.display === 'none') return;
    if (ev.key === 'Escape' && b.getAttribute('data-lc-lock')) {
      ev.preventDefault(); ev.stopPropagation(); return;
    }
    if (ev.key !== 'Tab') return;
    var focusables = Array.prototype.slice.call(b.querySelectorAll(
      'button:not([disabled]),input:not([disabled]),select,textarea,a[href],[tabindex]:not([tabindex="-1"])'
    )).filter(function (el) { return el.offsetParent !== null || el === document.activeElement; });
    if (!focusables.length) return;
    var first = focusables[0], last = focusables[focusables.length - 1];
    if (ev.shiftKey && (document.activeElement === first || !b.contains(document.activeElement))) {
      ev.preventDefault(); last.focus();
    } else if (!ev.shiftKey && (document.activeElement === last || !b.contains(document.activeElement))) {
      ev.preventDefault(); first.focus();
    }
  }, true);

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
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function facilityName() {
    try { return localStorage.getItem('lc_facility_name') || 'LabCore'; } catch (e) { return 'LabCore'; }
  }

  /* v8.9.49 mini login (Jacob): session timeout shows a small login
     card over the current page — facility branding, avatar/name/role,
     email already typed (read-only), password with show/hide, MFA code
     when required, Use another account / Forgot password / Sign out.
     The page and any unsaved form stay underneath; signing in again
     returns to exactly where you were. Password is never stored. */
  function showLock(reason) {
    if (locked) return;
    var user = currentUser();
    if (!user) return;
    locked = true;
    ensureModal();
    var email = user.email || '';
    var name = user.name || 'Staff member';
    var role = user.roleLabel || user.customRoleName || user.role || '';
    var initials = name.split(/\s+/).map(function (w) { return w[0]; }).join('').slice(0, 2).toUpperCase() || 'LC';
    var title = reason === 'expired' ? 'Session expired' : 'Session locked';
    var sub = reason === 'expired'
      ? 'Your session expired. Sign in again to continue where you left off — this page stays open underneath.'
      : 'You were inactive for 15 minutes. Sign in again to continue where you left off — this page stays open underneath.';
    openModal(title, '', []);
    /* Opaque + blurred backdrop: no patient data readable behind
       the lock, on any page. */
    var backdrop = document.getElementById('lcUiBackdrop');
    backdrop.setAttribute('data-lc-lock', '1');
    backdrop.style.background = 'rgba(7,28,24,.94)';
    backdrop.style.backdropFilter = 'blur(16px) saturate(.7)';
    backdrop.style.webkitBackdropFilter = 'blur(16px) saturate(.7)';
    backdrop.style.zIndex = '2147482000';
    backdrop.style.padding = '16px';
    backdrop.style.boxSizing = 'border-box';
    var body = document.getElementById('lcUiBody');
    body.innerHTML =
      '<div style="text-align:center;margin-bottom:14px">' +
        '<div data-facility-logo style="width:52px;height:52px;margin:0 auto 8px;border-radius:12px;background:#0E6B61;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800;overflow:hidden"></div>' +
        '<div style="font-weight:800;font-size:15px;color:#0E6B61">' + esc(facilityName()) + '</div>' +
        '<div style="width:56px;height:56px;border-radius:50%;background:#0E6B61;color:#fff;' +
          'display:flex;align-items:center;justify-content:center;font-weight:800;font-size:20px;margin:12px auto 8px">' +
          esc(initials) + '</div>' +
        '<div style="font-weight:700;font-size:15px;color:#1c2b28">' + esc(name) + '</div>' +
        (role ? '<div style="font-size:12px;color:#667085;text-transform:capitalize">' + esc(String(role).replace(/_/g, ' ')) + '</div>' : '') +
        '<p style="font-size:13px;color:#555;margin:10px 0 0;line-height:1.5">' + esc(sub) + '</p>' +
      '</div>' +
      '<label for="lcLockEmail" style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">Email</label>' +
      '<input id="lcLockEmail" type="email" autocomplete="username" readonly value="' + esc(email) + '" ' +
        'style="width:100%;box-sizing:border-box;height:44px;padding:0 12px;border:1px solid #cfd8d3;border-radius:9px;background:#f4f7f5;font:inherit;margin-bottom:12px">' +
      '<label for="lcLockPass" style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">Password</label>' +
      '<div style="display:flex;gap:8px">' +
        '<input id="lcLockPass" type="password" autocomplete="current-password" placeholder="Enter your password" ' +
          'style="flex:1;min-width:0;box-sizing:border-box;height:44px;padding:0 12px;border:1px solid #bdbacb;border-radius:9px;font:inherit">' +
        '<button type="button" id="lcLockShow" aria-label="Show password" ' +
          'style="height:44px;padding:0 14px;border:1px solid #cfd8d3;background:#fff;border-radius:9px;cursor:pointer;font:600 13px inherit">Show</button>' +
      '</div>' +
      '<div id="lcLockMfa" style="display:none;margin-top:12px">' +
        '<label for="lcLockCode" style="display:block;font-size:13px;font-weight:600;margin-bottom:6px">Authenticator code</label>' +
        '<input id="lcLockCode" inputmode="numeric" autocomplete="one-time-code" placeholder="6-digit code" ' +
          'style="width:100%;box-sizing:border-box;height:44px;padding:0 12px;border:1px solid #bdbacb;border-radius:9px;font:inherit">' +
      '</div>' +
      '<div id="lcLockError" role="alert" style="display:none;margin-top:12px;padding:10px 12px;border-radius:8px;' +
        'background:#fbe9e7;color:#8f1d17;font-size:13px;line-height:1.45"></div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:14px;font-size:13px">' +
        '<button type="button" id="lcLockSwitch" style="border:0;background:none;color:#0E6B61;font-weight:700;cursor:pointer;padding:4px 0">Use another account</button>' +
        '<button type="button" id="lcLockForgot" style="border:0;background:none;color:#0E6B61;font-weight:700;cursor:pointer;padding:4px 0">Forgot password?</button>' +
        '<button type="button" id="lcLockOut" style="border:0;background:none;color:#8f1d17;font-weight:700;cursor:pointer;padding:4px 0">Sign out</button>' +
      '</div>';
    var actions = document.getElementById('lcUiActions');
    actions.innerHTML = '';
    var go = document.createElement('button');
    go.id = 'lcLockGo';
    go.textContent = 'Sign in again';
    go.style.cssText = 'flex:1;height:46px;border:none;border-radius:9px;background:#0E6B61;color:#fff;font:700 15px inherit;cursor:pointer';
    actions.appendChild(go);
    var passEl = document.getElementById('lcLockPass');
    var emailEl = document.getElementById('lcLockEmail');
    var errEl = document.getElementById('lcLockError');
    var mfaWrap = document.getElementById('lcLockMfa');
    var codeEl = document.getElementById('lcLockCode');
    var mfaPending = false;
    function showError(text) { errEl.textContent = text; errEl.style.display = 'block'; }
    function finish() {
      locked = false; last = Date.now(); passEl.value = ''; if (codeEl) codeEl.value = '';
      closeModal();
      if (window.lcToast) window.lcToast('Welcome back, ' + name + ' — you are back where you left off.', 'success');
    }
    function goLoginPage() {
      locked = false; closeModal();
      if (window.lcLogout) window.lcLogout('session-lock-switch');
      else location.href = 'login.html';
    }
    document.getElementById('lcLockShow').onclick = function () {
      var show = passEl.type === 'password';
      passEl.type = show ? 'text' : 'password';
      this.textContent = show ? 'Hide' : 'Show';
      this.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      passEl.focus();
    };
    document.getElementById('lcLockSwitch').onclick = goLoginPage;
    document.getElementById('lcLockOut').onclick = goLoginPage;
    document.getElementById('lcLockForgot').onclick = function () {
      showError('Ask an administrator to reset your password, or use “Use another account” to open the full login page with recovery help. Nothing on this page has been lost yet.');
    };
    async function submit() {
      if (go.disabled) return;
      errEl.style.display = 'none';
      try {
        go.disabled = true; go.textContent = 'Signing in…';
        if (mfaPending) {
          var code = (codeEl.value || '').trim();
          if (!code) { showError('Enter your authenticator code.'); go.disabled = false; go.textContent = 'Verify code'; codeEl.focus(); return; }
          var verified = await window.lcApiFetch('/auth/mfa/verify', {
            method: 'POST', body: JSON.stringify({ code: code })
          });
          if (verified && verified.user && window.lcStoreUserFromLogin) {
            window.lcStoreUserFromLogin(verified.user);
          }
          finish(); return;
        }
        var pass = passEl.value;
        if (!emailEl.value.trim()) { showError('Your email is missing — use “Use another account” for the full login page.'); go.disabled = false; go.textContent = 'Sign in again'; return; }
        if (!pass) { showError('Enter your password to continue.'); go.disabled = false; go.textContent = 'Sign in again'; passEl.focus(); return; }
        var result = await window.lcApiLogin(emailEl.value.trim(), pass);
        passEl.value = '';
        if (result && result.mfaRequired) {
          mfaPending = true;
          mfaWrap.style.display = 'block';
          go.disabled = false; go.textContent = 'Verify code';
          showError('Password accepted. Enter your authenticator code to finish signing in.');
          codeEl.focus(); return;
        }
        if (result && result.setupRequired) {
          locked = false; closeModal(); location.href = 'security-setup.html'; return;
        }
        finish();
      } catch (err) {
        passEl.value = '';
        var code2 = err && err.data && err.data.error;
        showError(code2 === 'invalid_credentials' ? 'That password is incorrect. Check it and try again — this page is still here.'
          : code2 === 'disabled' ? 'This account has been disabled. Contact an administrator.'
          : code2 === 'too_many_requests' ? 'Too many attempts. Wait a few minutes, then try again.'
          : code2 === 'network' ? 'Cannot reach the server. Check the connection and try again.'
          : ((err && err.message) || 'Sign-in failed. Try again.'));
        go.disabled = false; go.textContent = mfaPending ? 'Verify code' : 'Sign in again';
        (mfaPending ? codeEl : passEl).focus();
      }
    }
    go.onclick = submit;
    [passEl, codeEl].forEach(function (el) {
      if (el) el.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') { ev.preventDefault(); submit(); }
      });
    });
    setTimeout(function () { passEl.focus(); }, 50);
  }
  window.lcShowSessionLogin = showLock;
  window.lcSessionLocked = function () { return locked; };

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
