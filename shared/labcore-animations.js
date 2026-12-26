/* v8.8 login + searching animations. Purely visual: never delays the
   underlying login/search; reduced-motion handled in CSS. */
(function () {
  'use strict';
  if (window.__lcAnimationsLoaded) return;
  window.__lcAnimationsLoaded = true;
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---- Login button progress / success / error shake ---- */
  var loginBtn = document.getElementById('loginBtn');
  if (loginBtn) {
    var card = document.querySelector('.login-card');
    var original = loginBtn.textContent;
    var observer = new MutationObserver(function () {
      var txt = loginBtn.textContent || '';
      if (/signing in|verifying/i.test(txt)) {
        loginBtn.classList.add('lc-signing'); loginBtn.classList.remove('lc-success');
      } else if (!loginBtn.disabled && /sign in|verify/i.test(txt)) {
        loginBtn.classList.remove('lc-signing');
      }
    });
    observer.observe(loginBtn, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    var errorBox = document.getElementById('errorBox');
    if (errorBox && card) {
      new MutationObserver(function () {
        if (errorBox.classList.contains('show') && errorBox.textContent.trim()) {
          card.classList.remove('lc-login-error'); void card.offsetWidth;
          card.classList.add('lc-login-error');
          loginBtn.classList.remove('lc-signing');
        }
      }).observe(errorBox, { attributes: true, attributeFilter: ['class'], childList: true });
    }
    window.lcLoginSuccess = function () {
      loginBtn.classList.remove('lc-signing'); loginBtn.classList.add('lc-success');
      loginBtn.textContent = '✓ Signed in';
      if (card) card.classList.add('lc-login-success');
    };
  }

  /* ---- Searching: focus glow, typing dots, results stagger ---- */
  function isSearchInput(el) {
    if (!el || el.tagName !== 'INPUT') return false;
    var type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'search') return true;
    var hint = ((el.placeholder || '') + ' ' + (el.id || '') + ' ' + (el.className || '')).toLowerCase();
    return /search/.test(hint);
  }
  function resultsContainer(input) {
    var scope = input.closest('.card,.section,.main,section,div') || document;
    return scope.querySelector('tbody') || scope.querySelector('[id*="Results"],[id*="results"],[id*="List"],[id*="list"]');
  }
  function stagger(container) {
    if (!container || reduced) return;
    var rows = container.querySelectorAll(':scope > tr, :scope > div, :scope > li');
    rows.forEach(function (row, i) {
      if (i > 14) return;
      row.classList.remove('lc-row-in'); void row.offsetWidth;
      row.style.animationDelay = (i * 28) + 'ms';
      row.classList.add('lc-row-in');
    });
    var text = (container.textContent || '').trim();
    if (/^(no|none|nothing)\b.*(found|results|matches|records|patients|visits)/i.test(text) && rows.length <= 1) {
      container.classList.add('lc-no-results');
    } else {
      container.classList.remove('lc-no-results');
    }
  }
  function enhance(input) {
    if (input.dataset.lcSearchAnim) return;
    input.dataset.lcSearchAnim = '1';
    input.classList.add('lc-search-anim');
    var parent = input.parentElement;
    var wrap = null;
    if (parent && parent.children.length === 1 && getComputedStyle(parent).display !== 'contents') {
      parent.classList.add('lc-search-wrap'); wrap = parent;
    } else if (parent) {
      wrap = document.createElement('span');
      wrap.className = 'lc-search-wrap';
      wrap.style.display = 'inline-block'; wrap.style.position = 'relative';
      parent.insertBefore(wrap, input); wrap.appendChild(input);
    }
    if (wrap && !wrap.querySelector('.lc-search-dots')) {
      var dots = document.createElement('span');
      dots.className = 'lc-search-dots'; dots.setAttribute('aria-hidden', 'true');
      dots.innerHTML = '<i></i><i></i><i></i>';
      wrap.appendChild(dots);
    }
    var timer = null;
    input.addEventListener('input', function () {
      if (wrap) wrap.classList.add('lc-searching');
      clearTimeout(timer);
      timer = setTimeout(function () {
        if (wrap) wrap.classList.remove('lc-searching');
        stagger(resultsContainer(input));
      }, 420);
    });
    input.addEventListener('blur', function () {
      if (wrap) wrap.classList.remove('lc-searching');
    });
  }
  function scan() { document.querySelectorAll('input').forEach(function (el) { if (isSearchInput(el)) enhance(el); }); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan);
  else scan();
  // Dynamically added search boxes (modals, rendered sections)
  new MutationObserver(function (mutations) {
    for (var m of mutations) for (var n of m.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (isSearchInput(n)) enhance(n);
      if (n.querySelectorAll) n.querySelectorAll('input').forEach(function (el) { if (isSearchInput(el)) enhance(el); });
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
  window.lcSearchStagger = stagger;
})();
