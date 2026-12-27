// shared/labcore-dual-mode.js
// ISO 15189:2022 §7.4.1.5 — automated interpretation criteria
// The flag precedence below is the approved criterion.
// Any change to this file invalidates prior validation and requires re-verification.
(function () {
  'use strict';

  // ---- The ONE function that decides which mode applies ----
  // Precedence (documented, ISO-defensible):
  //   1. If resultMode === 'numeric'  → numeric rules only
  //   2. If resultMode === 'coded'    → coded rules only
  //   3. If resultMode === 'freeText' → freeText rules only
  //   4. If resultMode === 'dual'     → the analyst's EXPLICIT toggle
  //                                     choice decides. We never guess.
  //
  // This function returns a normalized descriptor the caller uses
  // to render, flag, and print. It does NOT sniff strings.
  //
  // param: { resultMode, primaryMode, unit, min, max,
  //          criticalLow, criticalHigh,
  //          codedOptions: [{value, role}],
  //          normalValues: [string] }
  // selectedMode: 'numeric' | 'coded' | 'freeText' | null
  //               (required when param.resultMode === 'dual')
  function describe(param, selectedMode) {
    if (!param) return null;
    const mode = String(param.resultMode || '').toLowerCase();

    if (mode === 'dual') {
      const chosen = String(selectedMode || '').toLowerCase();
      if (chosen !== 'numeric' && chosen !== 'coded') {
        // No explicit choice → renderer must ask the analyst.
        return { kind: 'dual', needsChoice: true };
      }
      return chosen === 'numeric'
        ? describeNumeric(param)
        : describeCoded(param);
    }

    if (mode === 'numeric')   return describeNumeric(param);
    if (mode === 'coded')     return describeCoded(param);
    if (mode === 'freetext')  return describeFreeText(param);
    return { kind: 'unknown', mode };
  }

  function describeNumeric(param) {
    return {
      kind: 'numeric',
      unit: param.unit || '',
      min: param.min != null ? Number(param.min) : null,
      max: param.max != null ? Number(param.max) : null,
      criticalLow: param.criticalLow != null ? Number(param.criticalLow) : null,
      criticalHigh: param.criticalHigh != null ? Number(param.criticalHigh) : null,
      refText: formatNumericRef(param)
    };
  }

  function describeCoded(param) {
    const options = Array.isArray(param.codedOptions) ? param.codedOptions : [];
    const normals = options.filter(o => o.role === 'normal').map(o => o.value);
    return {
      kind: 'coded',
      unit: '',                       // ISO: coded values carry no unit
      options: options,
      normalValues: normals,
      refText: window.lcResultValues
        ? window.lcResultValues.codedRefText(options, param.interpretation)
        : (normals.length ? 'Normal: ' + normals.join(' / ') : '—')
    };
  }

  function describeFreeText(param) {
    const normals = Array.isArray(param.normalValues) ? param.normalValues : [];
    return {
      kind: 'freeText',
      unit: '',
      normalValues: normals,
      refText: normals.length
        ? 'Normal: ' + normals.join(' / ')
        : '—'
    };
  }

  function formatNumericRef(param) {
    const u = param.unit ? ' ' + param.unit : '';
    const min = param.min != null ? Number(param.min) : null;
    const max = param.max != null ? Number(param.max) : null;
    if (min != null && max != null) return min + ' – ' + max + u;
    if (min != null) return '≥ ' + min + u;
    if (max != null) return '≤ ' + max + u;
    return '—';
  }

  // ---- The ONE flag function ----
  // Returns { code, cls, abnormal }.
  // code: 'N' | 'L' | 'H' | 'LL' | 'HH' | 'A' | ''
  // Used identically by result-entry (screen) and labcore-print (paper).
  function flag(param, selectedMode, rawValue) {
    const d = describe(param, selectedMode);
    if (!d) return { code: '', cls: 'flag-none', abnormal: false };
    const raw = rawValue == null ? '' : String(rawValue).trim();
    if (!raw) return { code: '', cls: 'flag-none', abnormal: false };

    if (d.kind === 'dual' && d.needsChoice) {
      return { code: '', cls: 'flag-none', abnormal: false, reason: 'mode_not_chosen' };
    }

    if (window.lcResultValues) {
      if (d.kind === 'numeric') return window.lcResultValues.flagNumeric(raw, d);
      if (d.kind === 'coded') return window.lcResultValues.flagCoded(raw, d.options);
      if (d.kind === 'freeText') return window.lcResultValues.flagFreeText(raw, d.normalValues);
    }
    if (d.kind === 'numeric') {
      const n = Number(raw);
      if (!Number.isFinite(n)) return { code: '', cls: 'flag-none', abnormal: false, reason: 'not_numeric' };
      if (d.criticalLow != null && n < d.criticalLow) return { code: 'LL', cls: 'flag-LL', abnormal: true };
      if (d.criticalHigh != null && n > d.criticalHigh) return { code: 'HH', cls: 'flag-HH', abnormal: true };
      if (d.min != null && n < d.min) return { code: 'L', cls: 'flag-L', abnormal: true };
      if (d.max != null && n > d.max) return { code: 'H', cls: 'flag-H', abnormal: true };
      return { code: 'N', cls: 'flag-N', abnormal: false };
    }
    if (d.kind === 'coded') {
      const norm = normalize(raw);
      const match = d.options.find(o => normalize(o.value) === norm);
      if (!match) return { code: 'A', cls: 'flag-H', abnormal: true, reason: 'value_not_in_allowed_list' };
      if (match.role === 'normal') return { code: 'N', cls: 'flag-N', abnormal: false };
      if (match.role === 'ignore' || match.role === 'neutral') return { code: '', cls: 'flag-none', abnormal: false };
      return { code: 'A', cls: 'flag-H', abnormal: true };
    }
    if (d.kind === 'freeText') {
      if (!d.normalValues.length) return { code: '', cls: 'flag-none', abnormal: false };
      const norm = normalize(raw);
      return d.normalValues.some(v => normalize(v) === norm)
        ? { code: 'N', cls: 'flag-N', abnormal: false }
        : { code: 'A', cls: 'flag-H', abnormal: true };
    }
    return { code: '', cls: 'flag-none', abnormal: false };
  }

  function normalize(s) {
    return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  // ---- Reference text for BOTH branches, for the dual-mode row ----
  // ISO 15189:2022 §7.4.1.6(h): reference interval must be shown.
  // When the analyst has chosen numeric, show only the numeric range.
  // When coded, show only the coded normals.
  // When no choice yet, show BOTH so the analyst can decide with full
  // information. This is the only place both are shown together.
  function referenceText(param, selectedMode) {
    if (!param) return '—';
    const mode = String(param.resultMode || '').toLowerCase();
    if (mode !== 'dual') {
      const d = describe(param, selectedMode);
      return d && d.refText ? d.refText : '—';
    }
    const chosen = String(selectedMode || '').toLowerCase();
    if (chosen === 'numeric') {
      return formatNumericRef(param);
    }
    if (chosen === 'coded') {
      const opts = Array.isArray(param.codedOptions) ? param.codedOptions : [];
      const normals = opts.filter(o => o.role === 'normal').map(o => o.value);
      return window.lcResultValues ? window.lcResultValues.codedRefText(opts, param.interpretation) : (normals.length ? 'Normal: ' + normals.join(' / ') : '—');
    }
    // Not chosen yet — show both.
    const num = formatNumericRef(param);
    const opts = Array.isArray(param.codedOptions) ? param.codedOptions : [];
    const normals = opts.filter(o => o.role === 'normal').map(o => o.value);
    const coded = normals.length ? 'or ' + normals.join(' / ') : '';
    return [num, coded].filter(s => s && s !== '—').join(' · ') || '—';
  }

  // ---- Public API ----
  window.lcDualMode = {
    describe: describe,
    flag: flag,
    referenceText: referenceText,
    // Exposed for the validation table / auditors
    version: '1.1.0',
    criteria: [
      'resultMode=numeric  → criticalLow/criticalHigh first, then min/max',
      'resultMode=coded    → exact match against codedOptions (case-insensitive, whitespace-normalized); role decides flag',
      'resultMode=freeText → exact match against normalValues',
      'resultMode=dual     → analyst explicit choice decides; no string-sniffing; mode must be recorded on the result',
      'unknown value in coded → flagged A (abnormal) with reason "value_not_in_allowed_list"',
      'non-numeric value in numeric → no flag, reason "not_numeric"; the save handler must block this'
    ]
  };

  console.log('🔀 LabCore dual-mode engine v1.0.0 loaded (ISO 15189:2022 §7.4.1.5 criteria)');
})();