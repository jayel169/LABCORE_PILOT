// shared/labcore-dual-mode-ui.js
// Renders the explicit Numeric ⇄ Coded toggle for dual-mode parameters.
// ISO 15189:2022 §7.4.1.1(a) — the result must be unambiguous.
// The analyst's toggle choice is stored on the result as `mode`.
(function () {
  'use strict';

  // Renders the toggle + the mode-appropriate input field.
  //
  // options = {
  //   name:        parameter name (for the input's data-param)
  //   param:       the range object (has resultMode, codedOptions, etc.)
  //   currentMode: 'numeric' | 'coded' | null  (from saved result, if any)
  //   currentValue: string (from saved result, if any)
  //   disabled:    boolean
  //   index:       numeric row index (for updateFlagDisplay)
  // }
  //
  // Returns an HTML string. The caller wires the input events.
  function render(options) {
    const { name, param, currentMode, currentValue, disabled, index } = options;
    const mode = String(param.resultMode || '').toLowerCase();

    if (mode !== 'dual') {
      // Should not happen — caller should only use this for dual.
      return '<em style="color:#B3261E">render() called on non-dual parameter</em>';
    }

    const chosen = currentMode === 'numeric' || currentMode === 'coded'
      ? currentMode
      : null;

    const safeName = escapeAttr(name);
    const toggleId = 'mode-toggle-' + index;

    // The toggle
    const numericActive = chosen === 'numeric' ? ' active' : '';
    const codedActive   = chosen === 'coded'   ? ' active' : '';
    const toggleHtml =
      '<div class="lc-dual-toggle" role="group" aria-label="Result mode for ' + escapeAttr(name) + '" id="' + toggleId + '">' +
        '<button type="button" class="lc-dual-btn' + numericActive + '" ' +
                'data-mode="numeric" data-param="' + safeName + '" data-index="' + index + '" ' +
                (disabled ? 'disabled' : '') +
                ' onclick="lcDualUiChoose(this)">Numeric</button>' +
        '<button type="button" class="lc-dual-btn' + codedActive + '" ' +
                'data-mode="coded" data-param="' + safeName + '" data-index="' + index + '" ' +
                (disabled ? 'disabled' : '') +
                ' onclick="lcDualUiChoose(this)">Coded</button>' +
      '</div>';

    // The input — rendered according to chosen mode
    let inputHtml = '';
    if (chosen === 'numeric') {
      const safeVal = escapeAttr(currentValue || '');
      const unitHint = param.unit ? ' placeholder="Enter number (' + escapeAttr(param.unit) + ')"' : ' placeholder="Enter number"';
      inputHtml =
        '<input class="result-input" id="res-' + index + '" data-param="' + safeName + '" ' +
               'data-mode="numeric" ' +
               (disabled ? 'disabled' : '') +
               ' value="' + safeVal + '"' + unitHint + ' ' +
               'type="number" step="any" ' +
               'oninput="updateFlagDisplay(' + index + '); validateResultInput(this)" ' +
               'onchange="onResultChange(' + index + ')">';
    } else if (chosen === 'coded') {
      const opts = Array.isArray(param.codedOptions) ? param.codedOptions : [];
      const selectedVal = currentValue || '';
      const optionHtml = '<option value="">— select —</option>' + opts.map(o => {
        const sel = normalize(o.value) === normalize(selectedVal) ? ' selected' : '';
        return '<option value="' + escapeAttr(o.value) + '"' + sel + '>' + escapeHtml(o.value) + '</option>';
      }).join('');
      inputHtml =
        '<select class="result-input" id="res-' + index + '" data-param="' + safeName + '" ' +
                'data-mode="coded" ' +
                (disabled ? 'disabled' : '') +
                ' onchange="onResultChange(' + index + ')">' +
                optionHtml +
        '</select>';
    } else {
      // Not chosen yet — show a disabled placeholder that says "choose mode"
      inputHtml =
        '<input class="result-input" id="res-' + index + '" data-param="' + safeName + '" ' +
               'data-mode="" disabled ' +
               'placeholder="Choose Numeric or Coded first" ' +
               'value="">';
    }

    return '<div class="lc-dual-wrap">' + toggleHtml + inputHtml + '</div>';
  }

  // Called when the analyst clicks Numeric or Coded.
  // Replaces the input with the correct one WITHOUT losing the row's other state.
  window.lcDualUiChoose = function (btn) {
    if (!btn || btn.disabled) return;
    const index = Number(btn.dataset.index);
    const name = btn.dataset.param;
    const newMode = btn.dataset.mode;
    if (isNaN(index) || !name || !newMode) return;

    // The row's parameter definition — pulled from the current entry context.
    // result-entry.html exposes this via window.lcDualUiResolveParam(name).
    if (typeof window.lcDualUiResolveParam !== 'function') {
      console.warn('lcDualUiChoose: window.lcDualUiResolveParam is not set');
      return;
    }
    const param = window.lcDualUiResolveParam(name);
    if (!param) return;

    // Read whatever the analyst already typed, so switching modes doesn't
    // silently discard it. If it's incompatible with the new mode, discard.
    const oldInput = document.getElementById('res-' + index);
    let carriedValue = oldInput ? String(oldInput.value || '') : '';
    const oldMode = oldInput ? String(oldInput.dataset.mode || '') : '';
    if (oldMode === 'numeric' && newMode === 'coded') {
      // Carrying "4" into a coded dropdown is meaningless unless it matches
      // an option. Try a normalized match; if none, discard.
      const opts = Array.isArray(param.codedOptions) ? param.codedOptions : [];
      const hit = opts.find(o => normalize(o.value) === normalize(carriedValue));
      carriedValue = hit ? hit.value : '';
    } else if (oldMode === 'coded' && newMode === 'numeric') {
      // Carrying "Occasional" into a number input is meaningless.
      if (!Number.isFinite(Number(carriedValue))) carriedValue = '';
    }

    // Replace the wrap with a fresh render
    const wrap = btn.closest('.lc-dual-wrap');
    if (!wrap) return;
    wrap.outerHTML = render({
      name: name,
      param: param,
      currentMode: newMode,
      currentValue: carriedValue,
      disabled: false,
      index: index
    });

    // Update the flag for the new input
    if (typeof window.updateFlagDisplay === 'function') {
      window.updateFlagDisplay(index);
    }
  };

  // Small helpers (duplicated on purpose — this file must not depend on labcore-utils.js ordering)
  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function escapeAttr(s) { return escapeHtml(s); }
  function normalize(s) {
    return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  window.lcDualUi = { render: render };
  console.log('🔀 LabCore dual-mode UI v1.0.0 loaded');
})();