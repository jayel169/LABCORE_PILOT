// shared/labcore-unsaved.js — v8.9.15 unsaved-changes protection.
// Pages register editor scopes; typing in a scope marks it dirty.
// Leaving the page (link click, browser back/close/reload) or closing
// a guarded modal then asks first. Nothing is stored anywhere — the
// typed values simply stay in the form when the user chooses to stay.
(function () {
  'use strict';
  var scopes = {}; // name -> { dirty: bool, label: string }
  var bypassOnce = false;

  function anyDirty() {
    return Object.keys(scopes).some(function (k) { return scopes[k].dirty; });
  }
  function dirtyLabel() {
    var names = Object.keys(scopes).filter(function (k) { return scopes[k].dirty; });
    return names.length ? scopes[names[0]].label : 'this form';
  }

  function guard(name, label, root) {
    scopes[name] = scopes[name] || { dirty: false, label: label || 'this form' };
    var el = typeof root === 'string' ? document.querySelector(root) : root;
    if (!el || el.dataset.lcUnsavedGuard === name) return;
    el.dataset.lcUnsavedGuard = name;
    el.addEventListener('input', function () { scopes[name].dirty = true; }, true);
    el.addEventListener('change', function () { scopes[name].dirty = true; }, true);
  }

  function markDirty(name) { if (scopes[name]) scopes[name].dirty = true; }
  function clear(name) {
    if (name) { if (scopes[name]) scopes[name].dirty = false; }
    else Object.keys(scopes).forEach(function (k) { scopes[k].dirty = false; });
  }
  function isDirty(name) {
    return name ? Boolean(scopes[name] && scopes[name].dirty) : anyDirty();
  }

  // Ask before discarding. Returns true when it is safe to leave/close.
  function confirmDiscard(name) {
    var dirty = name ? isDirty(name) : anyDirty();
    if (!dirty) return true;
    var label = name && scopes[name] ? scopes[name].label : dirtyLabel();
    var ok = window.confirm(
      'You have unsaved changes in ' + label + '.\n\n' +
      'Choose OK to discard them, or Cancel to stay and keep typing.');
    if (ok) clear(name);
    return ok;
  }

  window.addEventListener('beforeunload', function (e) {
    if (bypassOnce || !anyDirty()) return;
    e.preventDefault();
    e.returnValue = '';
  });

  // Internal navigation links: warn before leaving with unsaved edits.
  document.addEventListener('click', function (e) {
    if (bypassOnce || !anyDirty()) return;
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    if (!href || href.charAt(0) === '#' || /^javascript:/i.test(href)) return;
    if (a.target && a.target !== '_self') return;
    if (!confirmDiscard()) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  window.lcUnsaved = {
    guard: guard,
    markDirty: markDirty,
    clear: clear,
    isDirty: isDirty,
    confirmDiscard: confirmDiscard,
    bypassOnce: function () { bypassOnce = true; setTimeout(function () { bypassOnce = false; }, 0); }
  };
})();
