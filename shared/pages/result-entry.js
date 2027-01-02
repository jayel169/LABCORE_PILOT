/* Extracted verbatim from result-entry.html inline <script> (v2, 2026-12-23).
   Loaded as a classic script at the same position, so execution order
   and global scope are unchanged. */

const RESULT_STAGES = {
  AWAITING: "Awaiting Results",
  DRAFT: "Draft",
  PRELIM: "Preliminary",
  VALIDATION: "Awaiting Validation",
  VALIDATED: "Validated",
  REJECTED: "Rejected"
};
const STRICT_QUAL_FLAGGING = false;

let currentStage = (function () {
  // Dashboard cards deep-link to a stage: result-entry.html?stage=entry
  try {
    const s = new URLSearchParams(window.location.search).get("stage");
    if (["entry", "draft", "prelim", "validation", "final", "rejected", "all"].includes(s)) return s;
  } catch (e) { /* default below */ }
  return "entry";
})();
let worklistView = (function(){ try { return localStorage.getItem("re_view") || "test"; } catch(e){ return "test"; } })();
let mineOnly = false;
let cases = [];
let serverCasesCache = null;
let currentCase = null;
let currentPanelKey = null;
let panelsConfig = [];
let panelConfigReady = Promise.resolve();
let ackedCriticals = {};
let currentPanelAttachments = [];
let currentParamAttachments = {};
let pendingCriticalQueue = [];
/* v8.9.52: critical values typed but not yet SAVED cannot be
   acknowledged server-side (409 critical_value_not_current — only
   the current saved value may be acked). The popup therefore offers
   "Save result first": the ack is deferred, saving is allowed, and
   the popup returns immediately after the save so the now-current
   value can be acknowledged. The overlay must never trap typing. */
let deferredCriticalAcks = [];
let pendingAfterAckTransition = null;
let autoSaveInterval = null;
let autoSaveEnabled = true;
let historyChart = null;
const CURRENT_USER = (window.lcCurrentUserName && window.lcCurrentUserName()) || (window.lcGetUser && window.lcGetUser() && window.lcGetUser().name) || "Lab Scientist";

function canSeeAmendmentHistory() {
  var u = window.lcGetUser && window.lcGetUser();
  if (!u) return false;
  var role = u.role || u.id || '';
  if (role === 'scientist' || role === 'lab_manager' || role === 'admin') return true;
  var perms = u.permissions || [];
  return perms.indexOf('lab.results') !== -1 ||
    perms.indexOf('lab.amendments.review') !== -1;
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj || {}));
}

function diffResults(before, after) {
  var rows = [];
  var keys = new Set(
    Object.keys(before || {}).concat(Object.keys(after || {}))
  );
  keys.forEach(function (param) {
    var b = (before || {})[param] || {};
    var a = (after || {})[param] || {};
    var bv = b.value != null ? String(b.value) : '';
    var av = a.value != null ? String(a.value) : '';
    if (bv !== av || (b.flag || '') !== (a.flag || '')) {
      rows.push({
        param: param,
        before: bv,
        after: av,
        beforeFlag: b.flag || '',
        afterFlag: a.flag || ''
      });
    }
  });
  return rows;
}
const DELTA_THRESHOLD = 25;

let currentDelivery = null;
let currentDeliveryChannel = null;

let referenceRangesStore = {};

function loadPanelsConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem("labcore_panels") || "null");
    panelsConfig = (Array.isArray(saved) && saved.length) ? saved
      : JSON.parse(localStorage.getItem("lc_panels") || "[]");
  } catch (e) { panelsConfig = []; }
  try {
    const rr = JSON.parse(localStorage.getItem("labcore_reference_ranges") || "null");
    if (rr && typeof rr === "object") referenceRangesStore = rr;
  } catch (e) {}
  return panelsConfig;
}
async function syncPanelConfigFromServer() {
  if (!window.lcApiGetPanels || !window.lcApiGetReferenceRanges ||
      !window.lcGetToken || !window.lcGetToken()) return;
  try {
    const [serverPanels, serverRanges] = await Promise.all([
      window.lcApiGetPanels(),
      window.lcApiGetReferenceRanges()
    ]);
    if (Array.isArray(serverPanels)) {
      const byId = new Map();
      serverPanels.forEach(panel => {
        const key = panel && (panel.id || panel.code || panel.name);
        if (key) byId.set(String(key), panel);
      });
      panelsConfig.forEach(panel => {
        const key = panel && (panel.id || panel.code || panel.name);
        if (key && !byId.has(String(key))) byId.set(String(key), panel);
      });
      panelsConfig = Array.from(byId.values());
      try { localStorage.setItem("labcore_panels", JSON.stringify(panelsConfig)); }
      catch (e) { console.warn("[result-entry] panel config cache failed:", e.message); }
    }
    if (serverRanges && typeof serverRanges === "object" && !Array.isArray(serverRanges)) {
      referenceRangesStore = Object.assign({}, referenceRangesStore, serverRanges);
      try { localStorage.setItem("labcore_reference_ranges", JSON.stringify(referenceRangesStore)); }
      catch (e) { console.warn("[result-entry] reference range cache failed:", e.message); }
    }
  } catch (e) {
    console.warn("[result-entry] shared test configuration load failed:", e.message);
  }
}
const DEFAULT_REFERENCE_RANGES = {};
function getRangesRoot() {
  const k = Object.keys(referenceRangesStore || {});
  return k.length ? referenceRangesStore : DEFAULT_REFERENCE_RANGES;
}
function findPanelConfig(name) {
  if (!name) return null;
  const n = name.toLowerCase().trim();
  return panelsConfig.find(p =>
    (p.name || "").toLowerCase() === n ||
    (p.code || "").toLowerCase() === n ||
    (p.id || "").toLowerCase() === n) || null;
}
function findTestConfigAnywhere(testName) {
  if (!testName) return null;
  const n = String(testName).toLowerCase().trim();
  for (const panel of panelsConfig) {
    const found = (panel.tests || []).find(t =>
      (t.name || '').toLowerCase() === n || (t.code || '').toLowerCase() === n);
    if (found) return Object.assign({}, found, { _panelName: panel.name, _panelCode: panel.code });
    if ((panel.name || '').toLowerCase() === n || (panel.code || '').toLowerCase() === n) {
      return { name: panel.name, code: panel.code,
        resultType: panel.resultType || 'quantitative',
        _panelName: panel.name, _isPanelHeader: true };
    }
  }
  try {
    const standalone = JSON.parse(localStorage.getItem('labcore_tests') || '[]');
    const hit = standalone.find(t =>
      (t.name || '').toLowerCase() === n || (t.code || '').toLowerCase() === n);
    if (hit) return Object.assign({}, hit, { _standalone: true });
  } catch (e) {}
  return null;
}
function getParametersForOrder(orderItem) {
  const cfg = findTestConfigAnywhere(orderItem);
  if (cfg && cfg._isPanelHeader) {
    const panel = panelsConfig.find(p =>
      (p.name || '').toLowerCase() === String(orderItem).toLowerCase() ||
      (p.code || '').toLowerCase() === String(orderItem).toLowerCase());
    if (panel && panel.tests && panel.tests.length) {
      const byName = new Map();
      panel.tests.forEach(t => {
        const key = String(t.name || t.code || '').trim().toLowerCase();
        if (!key) return;
        const existing = byName.get(key);
        if (!existing || (!isExplicitNumericTest(existing) && isExplicitNumericTest(t))) {
          byName.set(key, t);
        }
      });
      return Array.from(byName.values()).map(t => ({
        name: t.name, code: t.code || '', unit: t.unit || t.units || '',
        resultType: t.resultType || panel.resultType || 'quantitative',
        resultMode: t.resultMode || null,
        options: t.options || null, flaggingEnabled: t.flaggingEnabled,
        abnormalFlag: t.abnormalFlag || null,
        allowedValues: t.allowedValues || null,
        codedOptions: t.codedOptions || null,
        numericRange: t.numericRange || null,
        primaryMode: t.primaryMode || null,
        possibleValues: t.possibleValues || null, normalValues: t.normalValues || null
      }));
    }
  }
  if (cfg && !cfg._isPanelHeader) {
    return [{ name: cfg.name || orderItem, code: cfg.code || '', unit: cfg.unit || '',
      resultType: cfg.resultType || 'quantitative',
      resultMode: cfg.resultMode || null,
      options: cfg.options || null, flaggingEnabled: cfg.flaggingEnabled,
      abnormalFlag: cfg.abnormalFlag || null,
      allowedValues: cfg.allowedValues || null,
      codedOptions: cfg.codedOptions || null,
      numericRange: cfg.numericRange || null,
      primaryMode: cfg.primaryMode || null,
      possibleValues: cfg.possibleValues || null, normalValues: cfg.normalValues || null }];
  }
  return [{ name: orderItem, code: '', unit: '', resultType: 'quantitative',
    options: null, flaggingEnabled: undefined, abnormalFlag: null,
    possibleValues: null, normalValues: null }];
}
function isQualitativeResult(testConfig, range) {
  return !!((testConfig && (testConfig.resultType === 'qualitative' || testConfig.resultType === 'categorical')) ||
    (range && (range.type === 'qualitative' || range.type === 'categorical')));
}
function isExplicitNumericTest(testConfig) {
  if (!testConfig) return false;
  if (testConfig.resultMode) return testConfig.resultMode === 'numeric';
  return testConfig.resultType === 'quantitative' || testConfig.resultType === 'numeric';
}
function numericBoundsFromLegacyRange(range) {
  range = range || {};
  const numeric = range.numericRange || range;
  let min = numeric.min != null ? numeric.min : null;
  let max = numeric.max != null ? numeric.max : null;
  const values = Array.isArray(range.possibleValues) ? range.possibleValues
    : Array.isArray(range.allowedValues) ? range.allowedValues.map(option => option.value)
    : [];
  if (min == null && max == null && values.length === 1) {
    const match = String(values[0]).match(/^\s*(-?\d+(?:\.\d+)?)\s*[-–—]\s*(-?\d+(?:\.\d+)?)(?:\s*\/?[a-zA-Zµ^0-9]+)?\s*$/);
    if (match) { min = Number(match[1]); max = Number(match[2]); }
  }
  if (min == null && max == null && values.length > 1 &&
      values.every(value => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(String(value).trim()))) {
    const numbers = values.map(Number);
    min = Math.min.apply(null, numbers);
    max = Math.max.apply(null, numbers);
  }
  return {
    min,
    max,
    criticalLow: numeric.criticalLow != null ? numeric.criticalLow : range.criticalLow,
    criticalHigh: numeric.criticalHigh != null ? numeric.criticalHigh : range.criticalHigh
  };
}
function isValidQuantitativeValue(value, testConfig, range) {
  if (range && (range.mode === 'coded' || range.mode === 'freeText')) return true;
  if (isQualitativeResult(testConfig, range) &&
      !(testConfig && testConfig.resultMode === 'numeric')) return true;
  // Plain numbers and censored results: >30, >=30, ≥30, <0.5, <=5, ≤5.
  if (window.lcResultValues) return window.lcResultValues.isNumericResult(value);
  const numeric = String(value).trim();
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(numeric) &&
    Number.isFinite(Number(numeric));
}
function normalizeRoleValue(role) {
  return window.lcResultValues ? window.lcResultValues.normalizeRole(role)
    : (role === 'normal' ? 'normal' : role === 'abnormal' ? 'abnormal' : 'neutral');
}

function parseDob(dob) {
  if (!dob) return null;
  const dateOnly = String(dob).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const year = Number(dateOnly[1]), month = Number(dateOnly[2]), day = Number(dateOnly[3]);
    const localDate = new Date(year, month - 1, day);
    if (localDate.getFullYear() !== year || localDate.getMonth() !== month - 1 ||
        localDate.getDate() !== day) return null;
    return localDate;
  }
  const parsed = new Date(dob);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}
function ageInDays(dob) {
  if (!dob) return null;
  const birth = parseDob(dob);
  return birth ? Math.floor((Date.now() - birth.getTime()) / 86400000) : null;
}
function ageInYears(dob) {
  if (!dob) return null;
  const b = parseDob(dob);
  if (!b) return null;
  const t = new Date();
  let a = t.getFullYear() - b.getFullYear();
  const m = t.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && t.getDate() < b.getDate())) a--;
  return a;
}
function allAgeGroupKey(groups) {
  return (groups || []).find(g => /^(all|all ages)$/i.test(String(g).trim())) || null;
}
function ageFromDob(dob) { return window.lcAgeDisplay ? window.lcAgeDisplay(dob) : '—'; }
function resolveAgeGroupKeys(dob, groups) {
  const G = groups && groups.length ? groups : ["all"];
  const allKey = allAgeGroupKey(G);
  if (!dob) return allKey;
  const birth = parseDob(dob);
  const now = new Date();
  const days = ageInDays(dob);
  const years = ageInYears(dob);
  if (!birth || birth > now || !Number.isFinite(days) || days < 0) {
    return allKey;
  }

  const matches = [];
  G.forEach(function (group, index) {
    const label = String(group).trim().toLowerCase();
    let match = label.match(/^(\d+)\s*-\s*(\d+)\s*(months?|years?)$/);
    if (match) {
      const low = Number(match[1]), high = Number(match[2]);
      const unit = match[3].startsWith('month') ? 'month' : 'year';
      const age = unit === 'month' ? days / 30.44 : years;
      if (low <= high && age >= low && age <= high) {
        matches.push({ key: group, span: high - low, index: index, kind: 'range', low: low });
      }
      return;
    }
    match = label.match(/^(\d+)\s*\+\s*(months?|years?)$/);
    if (match) {
      const low = Number(match[1]);
      const unit = match[2].startsWith('month') ? 'month' : 'year';
      const age = unit === 'month' ? days / 30.44 : years;
      if (age >= low) matches.push({ key: group, low: low, unit: unit, index: index, kind: 'open' });
    }
  });
  if (matches.length) {
    const bounded = matches.filter(m => m.kind === 'range');
    if (bounded.length) {
      bounded.sort((a, b) => a.span - b.span || b.low - a.low || a.index - b.index);
      return bounded[0].key;
    }
    matches.sort((a, b) => b.low - a.low || a.index - b.index);
    return matches[0].key;
  }
  return allKey;
}
function resolveSexKey(sex, sexes) {
  const S = sexes && sexes.length ? sexes : ["all"];
  const s = String(sex || "").trim().toLowerCase();
  const want = s.startsWith("f") ? "female" : s.startsWith("m") ? "male" : "all";
  const match = S.find(x => String(x).trim().toLowerCase() === want);
  if (match) return match;
  return S.find(x => /^(all|all sexes)$/i.test(String(x).trim())) || null;
}
function formatRangeText(min, max, unit) {
  const fmt = v => Number(v).toLocaleString('en-GB', { maximumFractionDigits: 6 });
  if (min == null && max == null) return "—";
  if (min != null && max != null) return fmt(min) + " – " + fmt(max) + (unit ? " " + unit : "");
  if (min != null) return "≥ " + fmt(min) + (unit ? " " + unit : "");
  return "≤ " + fmt(max) + (unit ? " " + unit : "");
}
function buildRangeObject(baseRange, testCfg, panelTest, instrument, meta) {
  meta = meta || {};
  const unit = (panelTest && panelTest.unit) || (testCfg && testCfg.unit) || '';
  const flaggingEnabled = !(baseRange && baseRange.flaggingEnabled === false) &&
    !(testCfg && testCfg.flaggingEnabled === false);
  const common = { flaggingEnabled, instrument: null,
    ageGroup: meta.ageKey || null, sexGroup: meta.sexKey || null,
    interpretation: (baseRange && baseRange.interpretation) || '' };
  const mode = (baseRange && (baseRange.resultMode ||
      (baseRange.type === 'dual' ? 'dual'
       : baseRange.type === 'freeText' ? 'freeText'
       : (baseRange.type === 'qualitative' || baseRange.type === 'categorical') ? 'coded'
       : baseRange.type === 'quantitative' ? 'numeric' : null))) ||
    (testCfg && testCfg.resultMode) || null;

  if (mode === 'dual') {
    const nr = (baseRange && baseRange.numericRange) ||
      (testCfg && testCfg.numericRange) || {};
    const codedRaw = (baseRange && baseRange.codedOptions) ||
      (testCfg && testCfg.codedOptions) || [];
    const coded = codedRaw.map(o => ({ value: o.value, role: normalizeRoleValue(o.role) }));
    const numericRange = {
      min: nr.min != null ? Number(nr.min) : null,
      max: nr.max != null ? Number(nr.max) : null,
      criticalLow: nr.criticalLow != null ? Number(nr.criticalLow) : null,
      criticalHigh: nr.criticalHigh != null ? Number(nr.criticalHigh) : null
    };
    const numText = formatRangeText(numericRange.min, numericRange.max, unit);
    const normals = coded.filter(o => o.role === 'normal').map(o => o.value);
    const codedText = normals.length ? 'or ' + normals.join(' / ') : '';
    return Object.assign(common, {
      mode: 'dual', type: 'dual',
      primaryMode: ((baseRange && baseRange.primaryMode) ||
        (testCfg && testCfg.primaryMode)) === 'coded' ? 'coded' : 'numeric',
      unit, numericRange, codedOptions: coded,
      text: common.interpretation ||
        ([numText !== '—' ? numText : '', codedText].filter(Boolean).join(' · ') || '—'),
      min: numericRange.min, max: numericRange.max,
      criticalLow: numericRange.criticalLow, criticalHigh: numericRange.criticalHigh
    });
  }
  if (mode === 'coded') {
    let options = null;
    const allowed = (baseRange && baseRange.allowedValues) ||
      (testCfg && testCfg.allowedValues);
    if (Array.isArray(allowed) && allowed.length) {
      options = allowed.map(o => ({ value: o.value, role: normalizeRoleValue(o.role) }));
    } else {
      const possible = (baseRange && baseRange.possibleValues) ||
        (testCfg && testCfg.possibleValues) || [];
      const normals = (baseRange && baseRange.normalValues) ||
        (testCfg && testCfg.normalValues) || [];
      options = possible.map(v => ({
        value: v,
        // No normal values configured = neutral test (e.g. pregnancy):
        // nothing is auto-flagged abnormal.
        role: !normals.length ? 'neutral'
          : normals.some(n => normalizeQualValue(n) === normalizeQualValue(v))
            ? 'normal'
            : /invalid|indeterminate/i.test(v) ? 'neutral' : 'abnormal'
      }));
    }
    return Object.assign(common, {
      mode: 'coded', type: 'qualitative', unit: '',
      text: window.lcResultValues
        ? window.lcResultValues.codedRefText(options, common.interpretation)
        : (options.some(o => o.role === 'normal')
            ? 'Normal: ' + options.filter(o => o.role === 'normal').map(o => o.value).join(', ')
            : '—'),
      min: null, max: null, criticalLow: null, criticalHigh: null,
      options, possibleValues: options.map(o => o.value),
      normalValues: options.filter(o => o.role === 'normal').map(o => o.value),
      expectedNormal: null
    });
  }
  if (mode === 'freeText') {
    const normals = ((baseRange && baseRange.normalValues) ||
      (testCfg && testCfg.normalValues) || []).slice();
    return Object.assign(common, {
      mode: 'freeText', type: 'freeText', unit: '',
      text: common.interpretation ||
        (normals.length ? 'Normal: ' + normals.join(', ') : '—'),
      min: null, max: null, criticalLow: null, criticalHigh: null,
      options: null, possibleValues: null, normalValues: normals,
      expectedNormal: null
    });
  }
  // Numeric (explicit or legacy quantitative range)
  const bounds = numericBoundsFromLegacyRange(baseRange || {});
  let effective = Object.assign({}, bounds);
  let overrideApplied = false;
  if (instrument && baseRange && baseRange.instrumentOverrides &&
      baseRange.instrumentOverrides[instrument]) {
    const ov = baseRange.instrumentOverrides[instrument];
    effective = { ...effective,
      min: ov.min != null ? ov.min : effective.min,
      max: ov.max != null ? ov.max : effective.max,
      criticalLow: ov.criticalLow != null ? ov.criticalLow : effective.criticalLow,
      criticalHigh: ov.criticalHigh != null ? ov.criticalHigh : effective.criticalHigh };
    overrideApplied = true;
  }
  const min = effective.min != null ? Number(effective.min) : null;
  const max = effective.max != null ? Number(effective.max) : null;
  return Object.assign(common, {
    mode: 'numeric', type: 'quantitative', unit,
    text: formatRangeText(min, max, unit) + (overrideApplied ? ' [' + instrument + ']' : ''),
    min, max,
    criticalLow: effective.criticalLow != null ? Number(effective.criticalLow) : null,
    criticalHigh: effective.criticalHigh != null ? Number(effective.criticalHigh) : null,
    options: null, possibleValues: null, normalValues: null,
    abnormalFlag: null,
    instrument: overrideApplied ? instrument : null
  });
}

function getReferenceRange(panelName, paramName, dob, sex, instrument) {
  const panel = findPanelConfig(panelName);
  const matchingPanelTests = panel && (panel.tests || []).filter(t =>
    (t.name || '').toLowerCase() === String(paramName).toLowerCase() ||
    (t.code || '').toLowerCase() === String(paramName).toLowerCase());
  const panelTest = matchingPanelTests &&
    (matchingPanelTests.find(isExplicitNumericTest) || matchingPanelTests[0]);
  const testCfg = panelTest || findTestConfigAnywhere(paramName);

  // 1) Age/sex-specific range from Reference Ranges, for EVERY mode
  //    (numeric, coded, free-text, dual), with per-analyte fallback:
  //    specific age/sex -> age/all sexes -> all ages/sex -> all/all.
  const root = getRangesRoot();
  const panelId = panel ? panel.id : null;
  let panelRanges = null;
  if (panelId && root[panelId]) panelRanges = root[panelId];
  if (!panelRanges && panelName && root[panelName]) panelRanges = root[panelName];
  if (panelRanges && window.lcResultValues) {
    const ageCont = panelRanges.ageGroups || panelRanges;
    const found = window.lcResultValues.findAnalyteRange(
      ageCont, paramName, ageInDays(dob), sex);
    if (found) {
      return buildRangeObject(found.range, testCfg, panelTest, instrument, found);
    }
  }

  // 2) Parameter-level configuration (coded/dual/free-text rules, or
  //    dual numeric branch) when no age/sex range exists.
  if (testCfg && (testCfg.resultMode === 'dual' || testCfg.resultMode === 'coded' ||
      testCfg.resultMode === 'freeText' ||
      (Array.isArray(testCfg.allowedValues) && testCfg.allowedValues.length) ||
      (Array.isArray(testCfg.codedOptions) && testCfg.codedOptions.length))) {
    return buildRangeObject(null, testCfg, panelTest, instrument, {});
  }
  if (testCfg && testCfg.resultMode === 'numeric' && testCfg.numericRange) {
    return buildRangeObject({ type: 'quantitative', numericRange: testCfg.numericRange },
      testCfg, panelTest, instrument, {});
  }
  return { text: '—', min: null, max: null, criticalLow: null, criticalHigh: null,
    mode: 'numeric', type: 'quantitative', options: null, possibleValues: null,
    normalValues: null, abnormalFlag: null, flaggingEnabled: true, instrument: null,
    ageGroup: null, sexGroup: null, interpretation: '' };
}

function normalizeQualValue(v) {
  return String(v || "").trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}
const QUAL_NORMAL = new Set(["negative","non reactive","nonreactive","non-reactive","nr",
  "not detected","absent","none","normal","no growth","sterile","clear","not identified"]);
function flagClassForCode(code) {
  if (!code) return "flag-none";
  const c = String(code).replace("*", "");
  if (c === "N") return "flag-N";
  if (c === "A") return "flag-A";
  if (c === "LL") return "flag-LL";
  if (c === "HH") return "flag-HH";
  if (c === "L") return "flag-L";
  if (c === "H") return "flag-H";
  if (c === "Delta") return "flag-delta";
  if (c === "I") return "flag-none";
  return "flag-H";
}
function computeFlag(value, range, testConfig) {
  if (value == null || String(value).trim() === '') return { code: '', cls: 'flag-none' };
  if ((range && range.flaggingEnabled === false) ||
      (testConfig && testConfig.flaggingEnabled === false)) {
    return { code: '', cls: 'flag-none' };
  }
  const rv = window.lcResultValues;
  if (range && range.mode === 'dual') {
    // Caller passes chosen branch via testConfig._dualMode when known;
    // otherwise numeric-looking values use numeric branch, others coded.
    const chosen = (testConfig && testConfig._dualMode) ||
      (rv && rv.isNumericResult(value) ? 'numeric' : 'coded');
    if (chosen === 'numeric') {
      return rv ? rv.flagNumeric(value, range.numericRange || range)
        : { code: '', cls: 'flag-none' };
    }
    return rv ? rv.flagCoded(value, range.codedOptions || [])
      : { code: '', cls: 'flag-none' };
  }
  if (range && range.mode === 'coded') {
    return rv ? rv.flagCoded(value, range.options || [])
      : { code: '', cls: 'flag-none' };
  }
  if (range && range.mode === 'freeText') {
    // No expected normal configured -> no auto flag (neutral).
    return rv ? rv.flagFreeText(value, range.normalValues || [])
      : { code: '', cls: 'flag-none' };
  }
  if (range && (range.type === 'qualitative' || range.type === 'categorical')) {
    if (rv && Array.isArray(range.options) && range.options.length) {
      return rv.flagCoded(value, range.options);
    }
    return rv ? rv.flagFreeText(value, range.normalValues || [])
      : { code: '', cls: 'flag-none' };
  }
  if (!isValidQuantitativeValue(value, testConfig, range)) {
    return { code: '', cls: 'flag-none' };
  }
  if (!range) return { code: '', cls: 'flag-none' };
  if (rv) return rv.flagNumeric(value, range);
  const v = Number(value);
  if (range.criticalLow != null && v < range.criticalLow) return { code: 'LL', cls: 'flag-LL', abnormal: true };
  if (range.criticalHigh != null && v > range.criticalHigh) return { code: 'HH', cls: 'flag-HH', abnormal: true };
  if (range.min != null && v < range.min) return { code: 'L', cls: 'flag-L', abnormal: true };
  if (range.max != null && v > range.max) return { code: 'H', cls: 'flag-H', abnormal: true };
  if (range.min != null || range.max != null) return { code: 'N', cls: 'flag-N' };
  return { code: '', cls: 'flag-none' };
}

function checkDelta(patientId, paramName, newValue, currentCase, currentOrderId) {
  if (!patientId || !paramName) return null;
  if (newValue === '' || newValue == null) return null;
  const parsedNew = window.lcResultValues
    ? window.lcResultValues.parseNumericResult(newValue) : null;
  if (!parsedNew || parsedNew.censored) return null; // >30 has no exact value

  var patients = [];
  try { patients = window.lcMemPatients(); }
  catch (e) { return null; }

  var patient = patients.find(function (p) { return p.id === patientId; });
  if (!patient) return null;

  var newNum = parseFloat(newValue);
  if (isNaN(newNum)) return null;

  // Collect prior values for THIS PARAMETER across all encounters,
  // skipping the order currently being edited.
  var prev = [];
  (patient.encounters || []).forEach(function (enc) {
    (enc.orders || []).forEach(function (o) {
      if (o.type !== 'Laboratory') return;
      if (o.id && currentOrderId && o.id === currentOrderId) return;   // skip current order
      var r = (o.results || {})[paramName];
      if (!r) return;
      var v = r.value;
      if (v === '' || v == null) return;
      var parsedPrev = window.lcResultValues
        ? window.lcResultValues.parseNumericResult(v) : null;
      if (!parsedPrev || parsedPrev.censored) return;
      var n = Number(v);
      if (!Number.isFinite(n)) return;
      prev.push({
        value: n,
        date: enc.date || enc.createdAt || new Date().toISOString(),
        param: paramName
      });
    });
  });

  if (!prev.length) return null;

  prev.sort(function (a, b) { return new Date(b.date) - new Date(a.date); });
  var last = prev[0];

  if (last.value === 0) return null;   // avoid division by zero

  var pct = ((newNum - last.value) / last.value) * 100;
  if (Math.abs(pct) < DELTA_THRESHOLD) return null;

  return {
    oldValue: last.value,
    newValue: newNum,
    changePercent: pct,
    direction: pct > 0 ? 'up' : 'down',
    date: last.date
  };
}
function getLastResultForParam(patientId, paramName) {
  var patients = [];
  try { patients = window.lcMemPatients(); } catch (e) {}
  var p = patients.find(function (x) { return x.id === patientId; });
  if (!p) return null;
  var latest = null;
  (p.encounters || []).forEach(function (enc) {
    if (!currentCase || enc.visitId === currentCase.visitId) return;   // skip current visit
    (enc.orders || []).forEach(function (o) {
      if (o.type !== 'Laboratory' || !o.results) return;
      var r = o.results[paramName];
      if (!r || r.value == null || r.value === '') return;
      var dt = new Date(enc.date || enc.createdAt || 0);
      if (!latest || dt > latest.date) {
        latest = { value: r.value, unit: r.unit || '', date: dt };
      }
    });
  });
  return latest;
}
async function loadCasesFromServer() {
  if (!window.lcApiGetLabOrders || !window.lcGetToken || !window.lcGetToken()) {
    return null;
  }

  let orders;
  try {
    orders = await window.lcApiGetLabOrders(500);
  } catch (e) {
    console.warn('[result-entry] server fetch failed:', e.message);
    return null;
  }

   const received = orders.filter(function (o) {
    return o.type === 'Laboratory'
      && o.status !== 'deleted'
      && o.resultStatus !== 'deleted';
  });

  // Group by VISIT (encounter), not by specimen.
  // A visit is one patient, one result-entry session, even if it
  // has multiple specimens (e.g. ESR in EDTA, LIPID in plain tube).
  const byVisit = {};
  received.forEach(function (o) {
    const key = o.encounterId || o.visitId || ('SPEC-' + o.specimenId);
    if (!byVisit[key]) byVisit[key] = [];
    byVisit[key].push(o);
  });

  let patientIndex = {};
  try {
    const allPatients = await window.lcApiGetPatients();
    allPatients.forEach(function (p) { patientIndex[p.id] = p; });
  } catch (e) {
    console.warn('[result-entry] could not load patient index:', e.message);
  }

  const list = [];
  Object.entries(byVisit).forEach(function ([visitId, ords]) {
    const normedOrders = ords.map(function (o) {
      if (!o.resultStatus) {
        if (o.status === 'Validated' || o.status === 'Completed') o.resultStatus = RESULT_STAGES.VALIDATED;
        else if (o.status === 'Draft') o.resultStatus = RESULT_STAGES.DRAFT;
        else if (o.status === 'Preliminary') o.resultStatus = RESULT_STAGES.PRELIM;
        else if (o.status === 'Awaiting Validation') o.resultStatus = RESULT_STAGES.VALIDATION;
        else if (o.status === 'Rejected') o.resultStatus = RESULT_STAGES.REJECTED;
        else o.resultStatus = RESULT_STAGES.AWAITING;
      }
      if (!o.results) o.results = {};
      return o;
    });

    const stages = normedOrders.map(o => o.resultStatus);
    let overall = RESULT_STAGES.AWAITING;
    if (stages.every(s => s === RESULT_STAGES.VALIDATED)) overall = RESULT_STAGES.VALIDATED;
    else if (stages.some(s => s === RESULT_STAGES.VALIDATION)) overall = RESULT_STAGES.VALIDATION;
    else if (stages.some(s => s === RESULT_STAGES.DRAFT)) overall = RESULT_STAGES.DRAFT;
    else if (stages.some(s => s === RESULT_STAGES.PRELIM)) overall = RESULT_STAGES.PRELIM;
    else if (stages.some(s => s === RESULT_STAGES.REJECTED)) overall = RESULT_STAGES.REJECTED;

    const firstOrder = ords[0];
    const patient = patientIndex[firstOrder.patientId] || {};
    const enc = (patient.encounters || []).find(function (e) {
      return e.visitId === firstOrder.encounterId || e.id === firstOrder.encounterId;
    }) || {};
    const billed = (enc.billing || []).reduce(function (s, b) { return s + (Number(b.amount) || 0); }, 0);
    const paid = Number(enc.amountPaid) || 0;
    const paymentStatus = enc.paymentStatus || (billed > 0 && paid + 0.001 >= billed ? 'paid' : 'unpaid');

    // Specimen column: if all orders share one specimen, show it.
    // Otherwise show "Multiple".
    const uniqueSpecimens = [...new Set(ords.map(o => o.specimenId).filter(Boolean))];
    const specimenDisplay = uniqueSpecimens.length === 0
      ? '—'
      : uniqueSpecimens.length === 1
        ? uniqueSpecimens[0]
        : 'Multiple';

    list.push({
      patientId: firstOrder.patientId,
      patientName: patient.fullName || firstOrder.patientName || '—',
      sex: patient.sex || null,
      dob: patient.dob || null,
      visitId: firstOrder.encounterId,
      doctor: firstOrder.requestingDoctor || firstOrder.consultant || enc.referringDoctorName || enc.referringDoctor || enc.consultant || '—',
      specimenId: specimenDisplay,
      receivedAt: firstOrder.orderedAt || firstOrder.encounterDate || '',
      orders: normedOrders,
      overall: overall,
      paymentStatus: paymentStatus,
      amountPaid: paid,
      billed: billed
    });
  });

  list.sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)));
  console.log('[result-entry] loaded ' + list.length + ' cases from server');
  return list;
}
function loadCases() {
  const patients = window.lcMemPatients();
  const list = [];
  patients.forEach(patient => {
    (patient.encounters || []).forEach(enc => {
      if (enc.status === 'Deleted') return;
      const orders = (enc.orders || []).filter(o =>
        o.type === "Laboratory" && o.status !== 'deleted' && o.resultStatus !== 'deleted');
      if (!orders.length) return;
      const bySpec = {};
      orders.forEach(o => {
        const key = o.specimenId || ("VIS-" + enc.visitId);
        if (!bySpec[key]) bySpec[key] = [];
        bySpec[key].push(o);
      });
      Object.entries(bySpec).forEach(([specId, ords]) => {
        ords.forEach(o => {
          if (!o.resultStatus) {
            if (o.status === "Validated" || o.status === "Completed") o.resultStatus = RESULT_STAGES.VALIDATED;
            else if (o.status === "Draft") o.resultStatus = RESULT_STAGES.DRAFT;
            else if (o.status === "Preliminary") o.resultStatus = RESULT_STAGES.PRELIM;
            else if (o.status === "Awaiting Validation") o.resultStatus = RESULT_STAGES.VALIDATION;
            else if (o.status === "Rejected") o.resultStatus = RESULT_STAGES.REJECTED;
            else o.resultStatus = RESULT_STAGES.AWAITING;
          }
        });
        const stages = ords.map(o => o.resultStatus);
        let overall = RESULT_STAGES.AWAITING;
        if (stages.every(s => s === RESULT_STAGES.VALIDATED)) overall = RESULT_STAGES.VALIDATED;
        else if (stages.some(s => s === RESULT_STAGES.VALIDATION)) overall = RESULT_STAGES.VALIDATION;
        else if (stages.some(s => s === RESULT_STAGES.DRAFT)) overall = RESULT_STAGES.DRAFT;
        else if (stages.some(s => s === RESULT_STAGES.PRELIM)) overall = RESULT_STAGES.PRELIM;
        else if (stages.some(s => s === RESULT_STAGES.REJECTED)) overall = RESULT_STAGES.REJECTED;
        list.push({
          patientId: patient.id, patientName: patient.fullName,
          sex: patient.sex, dob: patient.dob,
          visitId: enc.visitId, doctor: enc.referringDoctorName || enc.referringDoctor || enc.requestingDoctor || enc.consultant || "—",
          specimenId: specId.startsWith("VIS-") ? "—" : specId,
          receivedAt: ords[0].specimenReceivedDate || enc.date,
          orders: ords, overall
        });
      });
    });
  });
  list.sort((a, b) => (b.receivedAt || "").localeCompare(a.receivedAt || ""));
  return list;
}
function matchesStage(c) {
  if (currentStage === "all") return true;
  if (currentStage === "entry") return c.orders.some(o => o.resultStatus === RESULT_STAGES.AWAITING || o.resultStatus === RESULT_STAGES.REJECTED);
  if (currentStage === "draft") return c.orders.some(o => o.resultStatus === RESULT_STAGES.DRAFT);
  if (currentStage === "prelim") return c.orders.some(o => o.resultStatus === RESULT_STAGES.PRELIM);
  if (currentStage === "validation") return c.orders.some(o => o.resultStatus === RESULT_STAGES.VALIDATION);
  if (currentStage === "final") return c.orders.some(o => ['Validated','Delivered'].indexOf(o.resultStatus) >= 0);
  return true;
}
function actionLabel(c) {
  if (currentStage === "all" && c) {
    const o = c.overall;
    if (o === RESULT_STAGES.AWAITING || o === RESULT_STAGES.REJECTED) return "Enter Results";
    if (o === RESULT_STAGES.DRAFT) return "Continue Draft";
    if (o === RESULT_STAGES.PRELIM) return "Review Prelims";
    if (o === RESULT_STAGES.VALIDATION) return "Validate";
    if (o === RESULT_STAGES.VALIDATED) return "View";
    return "Open";
  }
  if (currentStage === "entry") return "Enter Results";
  if (currentStage === "draft") return "Continue Draft";
  if (currentStage === "prelim") return "Review Prelims";
  if (currentStage === "validation") return "Validate";
  return "View";
}
function esc(s) {
  return String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
function badge(stage) {
  const map = {
    [RESULT_STAGES.AWAITING]: "badge-await",
    [RESULT_STAGES.DRAFT]: "badge-draft",
    [RESULT_STAGES.PRELIM]: "badge-prelim",
    [RESULT_STAGES.VALIDATION]: "badge-val",
    [RESULT_STAGES.VALIDATED]: "badge-done",
    [RESULT_STAGES.REJECTED]: "badge-reject"
  };
  return '<span class="badge ' + (map[stage] || "badge-await") + '">' + esc(stage) + "</span>";
}

/* ---------- stage model ----------
   Server statuses are unchanged; the UI folds them into the four steps people actually work in:
   Enter    = Awaiting Results + Draft + Rejected-back   (specimen received)
   Review   = Preliminary
   Validate = Awaiting Validation
   Final    = Validated                                    */
function isAwaitingSpecimen(o) {
  return o.status === 'Pending' || o.status === 'Awaiting Specimen' || !o.specimenId;
}
function stageKey(o) {
  const r = o.resultStatus;
  if (r === 'Delivered' || o.status === 'Delivered') return 'delivered';
  if (r === RESULT_STAGES.VALIDATED) return 'final';
  if (r === RESULT_STAGES.VALIDATION) return 'validation';
  if (r === RESULT_STAGES.PRELIM) return 'prelim';
  if (isAwaitingSpecimen(o)) return 'specimen';
  return 'entry';
}
const STAGE_PILL = {
  specimen:   ['badge-pending', 'Awaiting specimen'],
  entry:      ['badge-await',   'Ready to enter'],
  prelim:     ['badge-prelim',  'In review'],
  validation: ['badge-val',     'To validate'],
  final:      ['badge-done',    'Final'],
  delivered:  ['badge-done',    'Delivered']
};
function stageButton(o) {
  const k = stageKey(o);
  if (k === 'specimen') return ['Register specimen', 'btn-sm re-btn-warn'];
  if (o.resultStatus === RESULT_STAGES.REJECTED) return ['See why · fix', 'btn-sm btn-danger'];
  if (o.resultStatus === RESULT_STAGES.DRAFT) return ['Continue typing', 'btn-sm btn-primary'];
  if (k === 'entry') return ['Type results', 'btn-sm btn-primary'];
  if (k === 'prelim') return ['Review & submit', 'btn-sm btn-primary'];
  if (k === 'validation') return ['Validate', 'btn-sm btn-success'];
  return ['View / Amend', 'btn-sm'];
}
function renderWorklist() {
  const q = (document.getElementById("searchInput").value || "").toLowerCase().trim();

  let flatOrders = [];
  cases.forEach((c, caseIndex) => {
    c.orders.forEach(o => {
      flatOrders.push({ ...o, _case: c, _caseIndex: caseIndex, _isAmended: (o.amendments && o.amendments.length > 0) });
    });
  });

  let filtered = flatOrders;
  if (currentStage === "entry") filtered = filtered.filter(o => stageKey(o) === 'entry');
  else if (currentStage === "prelim") filtered = filtered.filter(o => o.resultStatus === RESULT_STAGES.PRELIM);
  else if (currentStage === "validation") filtered = filtered.filter(o => o.resultStatus === RESULT_STAGES.VALIDATION);
  else if (currentStage === "final") filtered = filtered.filter(o => ['Validated','Delivered'].indexOf(o.resultStatus) >= 0);
  else if (currentStage === "rejected") filtered = filtered.filter(o => o.resultStatus === RESULT_STAGES.REJECTED);
  else if (currentStage === "amended") filtered = filtered.filter(o => o._isAmended);
  else if (currentStage === "specimen") filtered = filtered.filter(o => stageKey(o) === 'specimen');

  if (q) {
    filtered = filtered.filter(o =>
      (o._case.patientName || "").toLowerCase().includes(q) ||
      (o._case.patientId || "").toLowerCase().includes(q) ||
      (o.item || "").toLowerCase().includes(q) ||
      (o._case.doctor || "").toLowerCase().includes(q) ||
      (o.specimenId || "").toLowerCase().includes(q)
    );
  }
  if (mineOnly) filtered = filtered.filter(o => o.enteredBy === CURRENT_USER);
  const deptF = (document.getElementById("filterDepartment") || {}).value;
  if (deptF) filtered = filtered.filter(o => (o.department || '') === deptF);
  const prioF = (document.getElementById("filterPriority") || {}).value;
  if (prioF) filtered = filtered.filter(o => String(o.priority || 'Routine') === prioF);

  // STAT first, then urgent, then newest first — so the most pressing test is always on top
  const prioRank = { stat: 0, urgent: 1 };
  filtered.sort((a, b) => {
    const pa = prioRank[String(a.priority || '').toLowerCase()] ?? 2;
    const pb = prioRank[String(b.priority || '').toLowerCase()] ?? 2;
    if (pa !== pb) return pa - pb;
    return String(b.orderedAt || b._case.receivedAt || '').localeCompare(String(a.orderedAt || a._case.receivedAt || ''));
  });

  const body = document.getElementById("worklistBody");
  setWorklistHead(worklistView);
  if (worklistView === 'patient' && filtered.length) { renderPatientRows(body, filtered); updateSummary(cases); updateDashboardStats(cases); return; }
  if (!filtered.length) {
    const empties = {
      entry: ['Nothing waiting to be typed', 'Every received specimen already has results. New tests appear here as soon as the specimen is registered.'],
      prelim: ['Nothing waiting for review', 'Tests move here once their results are typed.'],
      validation: ['Nothing waiting for validation', 'Reviewed tests appear here for approval.'],
      final: ['No validated results yet', 'Validated results are locked and listed here.'],
      rejected: ['No rejected results', 'Results that a validator sends back appear here with the reason.'],
      amended: ['No amended results', 'Validated results that were changed show up here.'],
      specimen: ['No tests waiting for a specimen', 'All ordered tests have a registered specimen.'],
      all: ['No laboratory orders yet', 'Register a patient with a Laboratory order, then register the specimen in Sample Registration.']
    };
    const e = empties[currentStage] || empties.all;
    let extra = '';
    if (!cases || cases.length === 0) {
      extra = '<div style="margin-top:10px;font-size:13px">Register a patient with a Laboratory order, then register the specimen in <a href="lab-reception.html" style="color:#3E3891;font-weight:600">Sample Registration</a>.</div>';
    }
    body.innerHTML = '<tr><td colspan="8" class="empty"><div class="re-empty"><div class="re-empty-ico">&#10003;</div><strong>' + e[0] + '</strong><div>' + e[1] + '</div>' + extra + '</div></td></tr>';
    updateSummary(cases);
    updateDashboardStats(cases);
    return;
  }

  body.innerHTML = filtered.map(o => {
    const c = o._case;
    const k = stageKey(o);
    let pill = STAGE_PILL[k];
    let pillClass = pill[0], pillText = pill[1];
    if (o.resultStatus === RESULT_STAGES.DRAFT) { pillClass = 'badge-draft'; pillText = 'Typing in progress'; }
    if (o.resultStatus === RESULT_STAGES.REJECTED) { pillClass = 'badge-reject'; pillText = 'Rejected · fix'; }
    if (o._isAmended && k === 'final') { pillClass = 'badge-amended'; pillText = 'Amended'; }

    const btn = stageButton(o);
    let act = 'open';
    if (k === 'specimen') act = 'register';
    else if (o.resultStatus === RESULT_STAGES.REJECTED) act = 'rejection';
    const actionBtn = '<button type="button" class="btn ' + btn[1] + '" data-act="' + act + '">' + btn[0] + '</button>';

    const prRaw = String(o.priority || 'Routine').toLowerCase();
    let prBadge = '';
    if (prRaw === 'stat') prBadge = '<span class="re-pri re-pri-stat">STAT</span>';
    else if (prRaw === 'urgent') prBadge = '<span class="re-pri re-pri-urgent">Urgent</span>';

    const tatStart = o.orderedAt || o.specimenReceivedDate || c.receivedAt;
    const tatEnd = o.validatedAt;
    let tatHrs = null;
    if (tatStart) {
      const t0 = new Date(tatStart).getTime();
      const t1 = tatEnd ? new Date(tatEnd).getTime() : Date.now();
      if (!isNaN(t0) && !isNaN(t1)) tatHrs = (t1 - t0) / 3600000;
    }
    const tatStr = tatHrs == null ? "—" : (tatHrs < 1 ? Math.max(0, Math.round(tatHrs * 60)) + "m" : tatHrs.toFixed(1) + "h");
    const tatCls = (tatHrs == null || k === 'final') ? 'tat-na' : tatHrs >= 6 ? 'tat-late' : tatHrs >= 2 ? 'tat-warn' : 'tat-ok';

    return '<tr class="wl-row' + (prRaw === 'stat' ? ' wl-stat' : '') + '" data-ci="' + o._caseIndex + '" data-item="' + esc(o.item) + '">' +
      '<td data-label="Test"><div class="wl-test">' + esc(o.item) + ' ' + prBadge + '</div>' +
        '<div class="wl-sub">' + esc(o.department || 'Laboratory') + (o._isAmended ? ' · amended' : '') + '</div></td>' +
      '<td data-label="Accession"><strong class="wl-acc">' + esc(o.specimenId || "—") + '</strong><div class="wl-sub">' + esc(c.visitId) + '</div></td>' +
      '<td data-label="Patient ID"><span class="lc-pid">' + esc(c.patientId) + '</span></td>' +
      '<td data-label="Patient"><div><div class="wl-pt">' + esc(c.patientName) + '</div><div class="wl-sub">' +
        [c.sex ? esc(c.sex) : '', c.dob ? ageFromDob(c.dob) : ''].filter(Boolean).join(' · ') + '</div></div></td>' +
      '<td data-label="Requesting doctor">' + esc(c.doctor || '—') + '</td>' +
      '<td data-label="Status"><span class="badge ' + pillClass + '">' + pillText + '</span></td>' +
      '<td data-label="TAT"><span class="tat ' + tatCls + '">' + tatStr + '</span></td>' +
      '<td style="text-align:right">' + actionBtn + '</td>' +
    '</tr>';
  }).join("");

  updateSummary(cases);
  updateDashboardStats(cases);
}
function setWorklistHead(mode) {
  const tr = document.getElementById('worklistHead'); if (!tr) return;
  tr.innerHTML = mode === 'patient'
    ? '<th>Patient ID</th><th>Patient</th><th>Visit</th><th>Requesting doctor</th><th>Tests (all of this visit)</th><th>Progress</th><th>Longest wait</th><th style="text-align:right">Next step</th>'
    : '<th>Test</th><th>Accession no.</th><th>Patient ID</th><th>Patient</th><th>Requesting doctor</th><th>Status</th><th>TAT</th><th style="text-align:right">Next step</th>';
}
function setWorklistView(v) {
  worklistView = v; try { localStorage.setItem('re_view', v); } catch (e) {}
  const a = document.getElementById('viewTest'), b = document.getElementById('viewPatient');
  if (a) a.classList.toggle('active', v === 'test'); if (b) b.classList.toggle('active', v === 'patient');
  renderWorklist();
}
function toggleMine() {
  mineOnly = !mineOnly;
  const b = document.getElementById('mineBtn'); if (b) b.classList.toggle('btn-primary', mineOnly);
  renderWorklist();
}
function hoursSince(o) {
  const t = o.orderedAt || o.specimenReceivedDate; if (!t) return null;
  const h = (Date.now() - new Date(t).getTime()) / 3600000; return isNaN(h) ? null : h;
}
function renderPatientRows(body, filtered) {
  const groups = new Map();
  filtered.forEach(o => { if (!groups.has(o._caseIndex)) groups.set(o._caseIndex, []); groups.get(o._caseIndex).push(o); });
  const rows = [];
  groups.forEach((list, ci) => {
    const c = cases[ci]; const all = c.orders || [];
    const done = all.filter(o => ['final','delivered'].indexOf(stageKey(o)) >= 0).length;
    const seg = ['delivered', 'final', 'validation', 'prelim', 'entry', 'specimen'].map(k => {
      const n = all.filter(o => stageKey(o) === k).length;
      return n ? '<i class="seg ' + k + '" style="flex:' + n + '" title="' + n + ' ' + k + '"></i>' : '';
    }).join('');
    let wait = null; list.forEach(o => { if (['final','delivered'].indexOf(stageKey(o)) < 0) { const h = hoursSince(o); if (h != null && (wait == null || h > wait)) wait = h; } });
    const waitStr = wait == null ? '—' : (wait < 1 ? Math.round(wait * 60) + 'm' : wait.toFixed(1) + 'h');
    const waitCls = wait == null ? 'tat-na' : wait >= 6 ? 'tat-late' : wait >= 2 ? 'tat-warn' : 'tat-ok';
    const stat = list.some(o => String(o.priority || '').toLowerCase() === 'stat');
    // first test that needs work in the current queue
    const first = list[0];
    const chips = all.map(o => {
      const k = stageKey(o); const inQ = list.some(x => x.item === o.item);
      return '<span class="re-chip mini ' + (inQ ? 'relevant' : 'dim') + '"><i class="dot ' + k + '"></i>' + esc(o.item) + '</span>';
    }).join('');
    rows.push('<tr class="wl-row' + (stat ? ' wl-stat' : '') + '" data-ci="' + ci + '" data-item="' + esc(first.item) + '">' +
      '<td data-label="Patient ID"><span class="lc-pid">' + esc(c.patientId) + '</span></td>' +
      '<td data-label="Patient"><div><div class="wl-pt">' + esc(c.patientName) + (stat ? ' <span class="re-pri re-pri-stat">STAT</span>' : '') + '</div>' +
        '<div class="wl-sub">' + [c.sex ? esc(c.sex) : '', c.dob ? ageFromDob(c.dob) : ''].filter(Boolean).join(' · ') + '</div></div></td>' +
      '<td data-label="Visit"><strong class="wl-acc">' + esc(c.visitId) + '</strong></td>' +
      '<td data-label="Requesting doctor">' + esc(c.doctor || '—') + '</td>' +
      '<td data-label="Tests"><div class="re-chips">' + chips + '</div></td>' +
      '<td data-label="Progress"><div class="re-prog"><div class="re-bar">' + seg + '</div><small>' + done + ' of ' + all.length + ' final</small></div></td>' +
      '<td data-label="Waiting"><span class="tat ' + waitCls + '">' + waitStr + '</span></td>' +
      '<td style="text-align:right"><button type="button" class="btn btn-sm btn-primary" data-act="open">Open patient (' + list.length + ')</button></td></tr>');
  });
  body.innerHTML = rows.join('');
}
(function wireWorklistClicks() {
  const body = document.getElementById('worklistBody');
  if (!body || body.dataset.wired) return;
  body.dataset.wired = '1';
  body.addEventListener('click', function (e) {
    const tr = e.target.closest('tr[data-ci]');
    if (!tr) return;
    const ci = Number(tr.dataset.ci);
    const item = tr.dataset.item;
    const btn = e.target.closest('[data-act]');
    const act = btn ? btn.dataset.act : 'open';
    if (act === 'register') { window.location.href = 'lab-reception.html'; return; }
    if (act === 'rejection') { viewRejection(ci, item); return; }
    openResult(ci, item);
  });
})();
/* One click from the worklist straight into the test (no intermediate panel list) */
async function openResult(caseIndex, item) {
  const c = cases[caseIndex];
  if (!c) return;
  try { await panelConfigReady; } catch (e) {}
  currentCase = c;
  openPanelEntry(item);
}
async function refreshCritBanner() {
  const el = document.getElementById('critBanner'); if (!el || !window.lcApiGetCriticalAlertSummary) return;
  try {
    const sm = await window.lcApiGetCriticalAlertSummary();
    const n = sm && sm.unacknowledged || 0;
    if (!n) { el.style.display = 'none'; return; }
    el.style.display = 'flex';
    el.innerHTML = '<strong>' + n + ' critical result' + (n === 1 ? '' : 's') + ' not yet acknowledged</strong><span>The doctor must be told and the call recorded. Open critical follow-up &rarr;</span>';
  } catch (e) { el.style.display = 'none'; }
}
setTimeout(refreshCritBanner, 1500); setInterval(refreshCritBanner, 60000);
function setText(id, v) { const el = document.getElementById(id); if (el) el.textContent = v; }
function updateSummary(all) {
  const n = { entry: 0, prelim: 0, validation: 0, final: 0, specimen: 0, rejected: 0, amended: 0, total: 0, stat: 0 };
  all.forEach(c => (c.orders || []).forEach(o => {
    n.total++;
    const k = stageKey(o);
    n[k]++;
    if (o.resultStatus === RESULT_STAGES.REJECTED) n.rejected++;
    if (o.amendments && o.amendments.length) n.amended++;
    if (String(o.priority || '').toLowerCase() === 'stat' && ['final','delivered'].indexOf(k) < 0) n.stat++;
  }));
  setText('plEntry', n.entry); setText('plPrelim', n.prelim); setText('plValidation', n.validation); setText('plFinal', n.final);
  setText('plSpecimen', n.specimen); setText('plRejected', n.rejected); setText('plAmended', n.amended); setText('plAll', n.total);
  setText('plStat', n.stat);
  const pe = document.getElementById('plEntry'); if (pe) pe.closest('.pl-step').classList.toggle('has-work', n.entry > 0);
  const pv = document.getElementById('plValidation'); if (pv) pv.closest('.pl-step').classList.toggle('has-work', n.validation > 0);
  const pp = document.getElementById('plPrelim'); if (pp) pp.closest('.pl-step').classList.toggle('has-work', n.prelim > 0);
}
function updateDashboardStats(all) {
  let critical = 0, delta = 0;
  all.forEach(c => (c.orders || []).forEach(o => {
    if (o.results) Object.values(o.results).forEach(r => {
      if (r.flag === 'LL' || r.flag === 'HH') critical++;
      if (r.flag === 'Delta') delta++;
    });
  }));
  setText('plCrit', critical); setText('plDelta', delta);
  const cc = document.querySelector('.lane-crit'); if (cc) cc.classList.toggle('on', critical > 0);
}
function setStage(stage) {
  currentStage = stage;
  document.querySelectorAll(".stage-tab").forEach(t => {
    if (t.dataset.stage) t.classList.toggle("active", t.dataset.stage === stage);
  });
  const titles = {
    all: ["All tests", "Every test with a registered or pending specimen · status shown per row"],
    entry: ["1 · Enter results", "Specimen received · click a test and type its results"],
    prelim: ["2 · Review", "Typed results waiting for a second look · approve to send on to validation"],
    validation: ["3 · Validate", "Approve to lock the result, or reject it back to Enter with a reason"],
    amended: ["Amended results", "Validated results that were changed afterwards"],
    rejected: ["Rejected results", "Sent back by a validator · open to see why and fix"],
    specimen: ["Awaiting specimen", "Ordered but no specimen registered yet"],
    final: ["Final · validated", "Locked · open a test to print, deliver or amend it"]
  };
  const t = titles[stage] || titles.all;
  document.getElementById("worklistTitle").textContent = t[0];
  document.getElementById("worklistSub").textContent = t[1];
  renderWorklist();
}
function openResultShortcut(stage) {
  setStage(stage);
  const worklist = document.getElementById('worklistTitle');
  if (worklist) worklist.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function openRangeShortcut() {
  window.location.href = 'test-configuration.html?tab=ranges';
}
function openSecureDeliveryShortcut() {
  if (serverCasesCache) cases = serverCasesCache;
  const caseWithValidatedResults = cases.find(function (item) {
    return item.orders.some(function (order) {
      return order.resultStatus === RESULT_STAGES.VALIDATED ||
        order.status === 'Validated' || order.status === 'Completed';
    });
  });
  if (!caseWithValidatedResults) {
    setStage('final');
    const worklist = document.getElementById('worklistTitle');
    if (worklist) worklist.scrollIntoView({ behavior: 'smooth', block: 'start' });
    window.lcToast('No validated results are available for delivery yet.', 'info');
    return;
  }
  currentCase = caseWithValidatedResults;
  openDeliveryModal();
}

let autoSaveFailed = false;
function setAutoSaveStatus(text, kind) {
  const indicator = document.getElementById('autoSaveIndicator');
  if (!indicator) return;
  indicator.style.display = 'block';
  indicator.textContent = text;
  indicator.style.opacity = '1';
  indicator.style.color = kind === 'error' ? '#8C1C16' : kind === 'waiting' ? '#9A6200' : '';
  indicator.style.borderColor = kind === 'error' ? '#e5a49e' : kind === 'waiting' ? '#e0b566' : '';
  indicator.setAttribute('role', kind === 'error' ? 'alert' : 'status');
}
function startAutoSave() {
  stopAutoSave();
  autoSaveFailed = false;
  setAutoSaveStatus('Auto-save on', 'info');
  autoSaveInterval = setInterval(function() {
    if (!autoSaveEnabled) return;
    const modal = document.getElementById('entryModal');
    if (modal && modal.classList.contains('active') && currentCase && currentPanelKey) {
      const order = currentCase.orders.find(o => o.item === currentPanelKey);
      if (order && order.resultStatus !== RESULT_STAGES.VALIDATED) {
        const results = collectResultsFromForm({ quiet: true });
        if (results && Object.keys(results).some(k => results[k].value)) {
          persistOrderUpdate(o => {
            o.results = results;
            o.panelComment = (document.getElementById('panelComment')?.value || "").trim();
            o.autoSavedAt = new Date().toISOString();
            o.autoSavedBy = "Auto-Save";
          }, null, null, { quiet: true }).then(function (saved) {
            const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            if (saved === true) {
              autoSaveFailed = false;
              // Quiet inline status only — no autosave toast spam.
              setAutoSaveStatus('Saved · ' + time, 'ok');
            } else if (saved === 'waiting') {
              setAutoSaveStatus('Waiting to sync · ' + time + ' — not on the server yet', 'waiting');
            } else if (!autoSaveFailed) {
              // One notice; the inline warning then stays until a save works.
              autoSaveFailed = true;
              setAutoSaveStatus('Auto-save failed · ' + time + ' — keep this page open and check the connection', 'error');
              window.lcToast('Your typed results are still on this screen but auto-save failed. Check the connection — do not close this page yet.',
                'error', { title: 'Auto-save failed', dedupeKey: 'autosave-failed' });
            }
          });
        }
      }
    }
  }, 60000);
}
function stopAutoSave() {
  if (autoSaveInterval) { clearInterval(autoSaveInterval); autoSaveInterval = null; }
  const i = document.getElementById('autoSaveIndicator');
  if (i) i.style.display = 'none';
}
document.addEventListener('keydown', function(e) {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    const modal = document.getElementById('entryModal');
    if (modal && modal.classList.contains('active')) {
      e.preventDefault();
      const saveBtn = document.querySelector('#entryFooter .btn-success, #entryFooter .btn-primary');
      if (saveBtn) saveBtn.click();
    }
  }
  if (e.key === 'Escape') {
    const modal = document.getElementById('entryModal');
    if (modal && modal.classList.contains('active')) closeEntryKeepPanel();
  }
});
function insertComment(text) {
  const box = document.getElementById('panelComment');
  if (box) { box.value = text; box.focus(); }
}
function getCurrentInstrument() {
  if (!currentCase || !currentPanelKey) return null;
  const input = document.getElementById("resultInstrument");
  if (input) return input.value.trim() || null;
  const order = currentCase.orders.find(o => o.item === currentPanelKey);
  return order ? (order.instrument || order.analyser || null) : null;
}

/* =========================================================
   getPreviousResultsForPanel / copyPreviousValues
   (promoted to top level — were previously nested inside
    openPanelEntry, which caused the paste corruption)
   ========================================================= */
function getPreviousResultsForPanel(patientId, panelName) {
  var patients = [];
  try { patients = window.lcMemPatients(); } catch (e) {}
  var p = patients.find(function (x) { return x.id === patientId; });
  if (!p) return null;
  var latest = null;
  (p.encounters || []).forEach(function (enc) {
    if (!currentCase || enc.visitId === currentCase.visitId) return;
    (enc.orders || []).forEach(function (o) {
      if (o.type !== 'Laboratory' || o.item !== panelName) return;
      if (!o.results || !Object.keys(o.results).length) return;
      var dt = new Date(enc.date || enc.createdAt || 0);
      if (!latest || dt > latest.date) latest = { results: o.results, date: dt };
    });
  });
  return latest ? latest.results : null;
}

function copyPreviousValues() {
  if (!currentCase || !currentPanelKey) return;
  var prev = getPreviousResultsForPanel(currentCase.patientId, currentPanelKey);
  if (!prev) { window.lcToast('No previous results for this panel', 'info'); return; }
  var params = getParametersForOrder(currentPanelKey);
  var copied = 0;
  params.forEach(function (p, i) {
    var el = document.getElementById('res-' + i);
    if (!el || el.value) return;
    var r = prev[p.name];
    if (r && r.value != null) {
      el.value = r.value;
      updateFlagDisplay(i);
      copied++;
    }
  });
  window.lcToast('Copied ' + copied + ' previous value(s) — review before saving', 'info');
}

async function openPanelList(index) {
  const selectedCase = cases[index];
  if (!selectedCase) return;
  await panelConfigReady;
 const refreshedCase = selectedCase.visitId && cases.find(c =>
  c.patientId === selectedCase.patientId &&
  c.visitId === selectedCase.visitId &&
  c.specimenId === selectedCase.specimenId);
  currentCase = refreshedCase || selectedCase;
  const container = document.getElementById('panelList');
  if (container) {
    const overlay = document.createElement('div');
    overlay.className = 'lc-loading-overlay';
    overlay.id = 'panelListLoading';
    overlay.innerHTML = `<div class="lc-loading-spinner"></div><div class="lc-loading-text">Loading panels...</div>`;
    container.style.position = 'relative';
    container.appendChild(overlay);
  }
  setTimeout(() => {
    try {
      document.getElementById("panelModalSub").textContent =
        currentCase.patientName + " · " + currentCase.patientId + " · " + currentCase.visitId;
      document.getElementById("panelInfo").innerHTML =
        "<div><div class=\"info-label\">Patient</div><div class=\"info-value\">" + esc(currentCase.patientName) + "</div></div>" +
        "<div><div class=\"info-label\">Patient ID</div><div class=\"info-value\">" + esc(currentCase.patientId) + "</div></div>" +
        "<div><div class=\"info-label\">Encounter</div><div class=\"info-value\">" + esc(currentCase.visitId) + "</div></div>" +
        "<div><div class=\"info-label\">Specimen</div><div class=\"info-value\">" + esc(currentCase.specimenId) + "</div></div>";
      const items = [...new Map(currentCase.orders.map(o => [o.item, o])).values()];
      document.getElementById("panelList").innerHTML = items.map(o => {
        const cfg = findPanelConfig(o.item);
        const dept = (cfg && (cfg.category || cfg.department)) || "Laboratory";
        const st = o.resultStatus || RESULT_STAGES.AWAITING;
        const btn = st === RESULT_STAGES.VALIDATED ? "View" :
                    st === RESULT_STAGES.DRAFT ? "Continue Draft" :
                    currentStage === "validation" ? "Validate" :
                    currentStage === "draft" ? "Continue Draft" :
                    currentStage === "prelim" ? "Review" : "Enter";
        const safeName = String(o.item).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
        const inst = o.instrument || o.analyser;
        return '<div class="panel-row"><div>' +
          '<div class="panel-name">' + esc(o.item) +
          (inst ? ' <span class="inst-hint">🔬 ' + esc(inst) + '</span>' : '') +
          "</div>" +
          '<div class="panel-dept">' + esc(dept) + "</div>" +
          '<div class="panel-status">' + badge(st) + "</div></div>" +
          '<button class="btn btn-primary btn-sm" onclick="openPanelEntry(\'' + safeName + "')\">" + btn + "</button></div>";
      }).join("");
      document.getElementById("panelModal").classList.add("active");
    } catch (e) {
      console.error('Error loading panels:', e);
      window.lcToast('Error loading panels', 'error');
    } finally {
      const l = document.getElementById('panelListLoading');
      if (l) l.remove();
    }
  }, 150);
}

function openPanelEntry(panelName) {
  currentPanelKey = panelName;
  if (!currentCase) return;
  const order = currentCase.orders.find(o => o.item === panelName);
  if (!order) return;

  const canEditThisOrder = ![
    RESULT_STAGES.VALIDATED,
    RESULT_STAGES.VALIDATION
  ].includes(order.resultStatus);
  if (canEditThisOrder && order.id && window.lcApiGetOrderLock) {
    window.lcApiGetOrderLock(currentCase.visitId, order.id).then(function (lock) {
      if (lock && lock.lockedBy && lock.lockedBy !== CURRENT_USER) {
        var ageMin = Math.floor((Date.now() - new Date(lock.lockedAt).getTime()) / 60000);
        if (ageMin < 10) {
          if (!confirm(lock.lockedBy + ' is entering this result (started ' + ageMin +
                       ' min ago). Open anyway? Your changes may collide.')) {
            document.getElementById('entryModal').classList.remove('active');
            return;
          }
        }
      }
      if (window.lcApiClaimOrderLock) {
        window.lcApiClaimOrderLock(currentCase.visitId, order.id).catch(function () {});
      }
    });
  }
  // Stop BEFORE anyone types: first entry on a visit that may not start work yet.
  var alreadyEntered = order.results && Object.keys(order.results).length;
  if (!alreadyEntered && currentCase.visitId && window.lcApiFetch) {
    window.lcApiFetch('/billing/visits/payment-status', {
      method: 'POST', body: JSON.stringify({ visitIds: [currentCase.visitId] })
    }).then(function (r) {
      var st = r && r[currentCase.visitId];
      if (st && st.ok === false) {
        document.getElementById('entryModal').classList.remove('active');
        window.lcToast((st.balance > 0
          ? 'Bill not fully paid (balance ' + Number(st.balance).toFixed(2) + ').'
          : 'No bill has been raised for this visit.') +
          ' Results cannot be entered until reception raises and collects the bill, or an administrator allows work.', 'warning');
      }
    }).catch(function () { /* the server checks again on save */ });
  }
  const instrument = order.instrument || order.analyser || null;
  startAutoSave();
  ackedCriticals = {};
  Object.entries(order.criticalAcks || {}).forEach(([k, v]) => { ackedCriticals[k] = v; });
  const released = order.resultStatus === RESULT_STAGES.VALIDATED || order.resultStatus === 'Delivered' || order.status === 'Delivered';
  const locked = released || order.resultStatus === RESULT_STAGES.VALIDATION;
  document.getElementById("lockBanner").style.display = locked ? "block" : "none";
  if (locked) document.getElementById("lockBanner").textContent = released
    ? (function(){ var hrs = hoursSinceValidation(order); var within = hrs == null || hrs <= amendmentWindowHours(); return within ? "Validated results are locked. Lab staff may amend within 72 hours of validation; after that, submit an amendment request for another Lab Scientist, the Lab Manager or an administrator to decide." : "This result was validated over 72 hours ago. Use Request amendment… — another Lab Scientist, the Lab Manager or an administrator approves, rejects or responds. The result does not change until approved and revalidated."; })()
    : "Submitted results are locked while awaiting validation.";
  document.getElementById("rejectArea").style.display =
    (order.resultStatus === RESULT_STAGES.VALIDATION && !released && reCan('canValidate')) ? "block" : "none";
  const anBar = document.getElementById("analyserBar");
  if (anBar) anBar.style.display = locked ? "none" : "flex";
  document.getElementById("entryTitle").textContent = panelName;
  document.getElementById("entrySub").textContent =
    currentCase.patientName + " · Age: " + ageFromDob(currentCase.dob) + " · " + (currentCase.sex || "—") +
    (instrument ? " · 🔬 " + instrument : "");
  document.getElementById("entryInfo").innerHTML =
    "<div><div class=\"info-label\">Patient</div><div class=\"info-value\">" + esc(currentCase.patientName) +
    ' <button class="btn btn-sm" type="button" onclick="openPatientProfile(\'' + esc(currentCase.patientId) + '\')">Profile</button>' +
       ' <button class="btn btn-sm" type="button" onclick="promptHistoryGraph(\'' + esc(currentCase.patientId) + '\', \'' + esc(panelName) + '\')">📈 History</button></div></div>' +
    "<div><div class=\"info-label\">DOB / Sex</div><div class=\"info-value\">" + esc(currentCase.dob || "—") + " · " + esc(currentCase.sex || "—") + "</div></div>" +
    "<div><div class=\"info-label\">Panel</div><div class=\"info-value\">" + esc(panelName) + "</div></div>" +
    "<div><div class=\"info-label\">Instrument / analyser</div><div class=\"info-value\"><input id=\"resultInstrument\" type=\"text\" maxlength=\"160\" value=\"" + esc(instrument || "") + "\" placeholder=\"Enter instrument for QC\" style=\"width:100%;padding:6px 8px;border:1px solid #DAD8E3;border-radius:4px\" " + (locked ? "disabled" : "") + "></div></div>";
  const instrumentInput = document.getElementById("resultInstrument");
  if (instrumentInput && !locked) {
    instrumentInput.addEventListener("change", function () {
      const entered = {};
      document.querySelectorAll("#resultRows [data-param]").forEach(function (field) {
        entered[field.dataset.param] = field.value;
      });
      order.instrument = instrumentInput.value.trim() || null;
      Object.keys(entered).forEach(function (name) {
        order.results[name] = Object.assign({}, order.results[name] || {}, { value: entered[name] });
      });
      // If the person is already clicking Save / Send, don't rebuild the form under their cursor
      // (the rebuild used to swallow that first click).
      if (Date.now() - (window.__reFooterDown || 0) < 1500) return;
      openPanelEntry(panelName);
    });
  }
  const cmt = document.getElementById("panelComment");
  if (cmt) {
    const savedComment = String(order.panelComment || "").trim();
    const panelCfg = findPanelConfig(panelName);
    cmt.value = (savedComment && savedComment !== "-") ? savedComment
      : (locked ? "" : ((panelCfg && panelCfg.defaultComment) || ""));
    cmt.disabled = locked;
  }
  currentPanelAttachments = Array.isArray(order.attachments) ? order.attachments.slice() : [];
  currentParamAttachments = order.paramAttachments ? JSON.parse(JSON.stringify(order.paramAttachments)) : {};
  renderPanelAttachments(locked);

  const params = getParametersForOrder(panelName);
  order.results = order.results || {};

  document.getElementById("resultRows").innerHTML = params.map((p, i) => {
    const saved = order.results[p.name] || {};
    const range = getReferenceRange(panelName, p.name, currentCase.dob, currentCase.sex, instrument);
    const flag = saved.flag
      ? { code: saved.flag, cls: flagClassForCode(saved.flag) }
      : computeFlag(saved.value, range, p);

    // ---- declared FIRST so nothing below hits the temporal dead zone ----
    const mode = range.mode || (isQualitativeResult(p, range) ? 'coded' : 'numeric');
    const flaggingOff = range.flaggingEnabled === false;
    const isQual = (mode === 'coded' || mode === 'freeText');
    const qualHint = '';            // no longer rendered in the parameter cell

    // ---- delta is a NUMERIC-only concept ----
    let deltaHtml = '';
    if (mode === 'numeric' && saved.value && window.lcResultValues &&
        window.lcResultValues.parseNumericResult(saved.value) &&
        !window.lcResultValues.parseNumericResult(saved.value).censored) {
      const dr = checkDelta(currentCase.patientId, p.name, saved.value, currentCase, order.id);
      const last = getLastResultForParam(currentCase.patientId, p.name);
      if (last) {
        const dt = new Date(last.date);
        const daysAgo = Math.floor((Date.now() - dt.getTime()) / 86400000);
        const ago = daysAgo < 1 ? 'today' : daysAgo === 1 ? 'yesterday' : daysAgo + 'd ago';
        if (dr) {
          const dir = dr.direction === 'up' ? '↑' : '↓';
          deltaHtml =
            '<span class="badge badge-delta" style="font-size:9px;">' +
              dir + ' ' + Math.round(Math.abs(dr.changePercent)) + '%' +
            '</span>' +
            '<div style="font-size:9px;color:#8a96a0;margin-top:2px">was ' +
              esc(last.value) + ' · ' + ago +
            '</div>';
        } else {
          deltaHtml =
            '<div style="font-size:9px;color:#8a96a0">was ' +
              esc(last.value) + ' · ' + ago +
            '</div>';
        }
      }
    }

    let inputHtml = '';

    // ---------- Coded mode: <select> dropdown ----------
    if (mode === 'coded') {
      const options = range.options || [];
      const currentValue = String(saved.value || '');
      let selectedRole = 'neutral';
      if (currentValue) {
        const m = options.find(o => normalizeQualValue(o.value) === normalizeQualValue(currentValue));
        if (m) selectedRole = m.role;
      }
      const noFlagSelected = !currentValue;
      const selStyle = selectedRole === 'normal' ? 'color:#2B7A4B;font-weight:700;'
                     : selectedRole === 'abnormal' && currentValue ? 'color:#B3261E;font-weight:700;'
                     : currentValue ? 'font-weight:700;' : '';
      inputHtml =
        '<select class="result-input" id="res-' + i + '" data-param="' + esc(p.name) + '" ' +
        (locked ? 'disabled' : '') +
        ' style="' + selStyle + '" ' +
        'onchange="onResultChange(' + i + ')">' +
        '<option value=""' + (noFlagSelected ? ' selected' : '') + '>— select —</option>' +
        options.map(o => {
          var val = esc(o.value);
          var sel = (normalizeQualValue(o.value) === normalizeQualValue(currentValue)) ? ' selected' : '';
          return '<option value="' + val + '"' + sel + '>' + val + '</option>';
        }).join('') +
        '</select>';
    }
    // ---------- Free-text mode: text input with normal-comparison ----------
    else if (mode === 'freeText') {
      const currentValue = String(saved.value || '');
      const normals = (range.normalValues || []).map(normalizeQualValue);
      const isNormal = currentValue && normals.includes(normalizeQualValue(currentValue));
      const isAbnormal = currentValue && normals.length > 0 && !isNormal;
      const txtStyle = isNormal ? 'color:#2B7A4B;font-weight:700;'
                     : isAbnormal ? 'color:#B3261E;font-weight:700;'
                     : '';
      const hint = (range.normalValues || []).length
        ? ' placeholder="Enter finding (normal: ' + esc(range.normalValues.join(', ')) + ')"'
        : ' placeholder="Enter finding"';
      inputHtml = '<input class="result-input" id="res-' + i + '" data-param="' + esc(p.name) + '" ' +
        (locked ? 'disabled' : '') +
        ' value="' + esc(currentValue) + '"' + hint +
        ' style="' + txtStyle + '" ' +
        'oninput="updateFlagDisplay(' + i + ')" ' +
        'onchange="onResultChange(' + i + ')">';
    }
    // ---------- Dual mode: explicit Numeric / Coded toggle ----------
    else if (mode === 'dual' && window.lcDualUi) {
      window.__lcDualParams = window.__lcDualParams || {};
      window.__lcDualParams[p.name] = {
        resultMode: 'dual', primaryMode: range.primaryMode, unit: range.unit || p.unit || '',
        min: range.numericRange && range.numericRange.min,
        max: range.numericRange && range.numericRange.max,
        criticalLow: range.numericRange && range.numericRange.criticalLow,
        criticalHigh: range.numericRange && range.numericRange.criticalHigh,
        codedOptions: range.codedOptions || [],
        interpretation: range.interpretation || ''
      };
      window.lcDualUiResolveParam = function (name) {
        return (window.__lcDualParams || {})[name] || null;
      };
      const savedMode = saved.mode === 'numeric' || saved.mode === 'coded'
        ? saved.mode : (range.primaryMode || 'numeric');
      inputHtml = window.lcDualUi.render({
        name: p.name, param: window.__lcDualParams[p.name],
        currentMode: savedMode, currentValue: saved.value || '',
        disabled: locked, index: i
      });
    }
    // ---------- Numeric mode: text input so >30 / <0.5 can be typed ----------
    else {
      const numericResultInvalid = saved.value != null && String(saved.value).trim() !== '' &&
        !isValidQuantitativeValue(saved.value, p, range);
      const currentFlag = saved.flag
        ? { code: saved.flag, cls: flagClassForCode(saved.flag) }
        : computeFlag(saved.value, range, p);
      const valueAbnormal = !!(currentFlag && currentFlag.abnormal);
      const inputStyleExtra = valueAbnormal ? 'border-color:#B3261E;font-weight:700;color:#B3261E;' : '';
      inputHtml = '<input class="result-input" id="res-' + i + '" data-param="' + esc(p.name) + '" value="' +
        esc(saved.value || '') + '" ' + (locked ? 'disabled' : '') +
        ' style="' + inputStyleExtra + '" ' + (numericResultInvalid ? 'aria-invalid="true" title="Saved result is not numeric"' : '') + ' ' +
        ' oninput="updateFlagDisplay(' + i + '); validateResultInput(this)" ' +
        ' onchange="onResultChange(' + i + ')" ' +
        ' type="text" inputmode="text" autocomplete="off" ' +
        ' placeholder="e.g. 12.5 or 30,000">';
    }

    const paramAtt = (order.paramAttachments && order.paramAttachments[p.name]) || [];
    const attBtn =
      '<div class="row-attach">' + (locked ? "" :
      '<button type="button" class="btn btn-sm" onclick="attachToParam(\'' +
      String(p.name).replace(/\\/g,"\\\\").replace(/'/g,"\\'") + '\')">📎 Attach</button> ') +
      paramAtt.map((a, ai) =>
        '<span style="display:inline-flex;gap:4px;align-items:center;margin:2px 4px 2px 0">' +
        '<span style="font-size:11px">' + esc(a.name) + '</span>' +
        '<button type="button" class="btn btn-sm" onclick="printParamAttachment(\'' +
        String(p.name).replace(/\\/g,"\\\\").replace(/'/g,"\\'") + '\',' + ai + ')">' +
        esc(window.lcAttachmentPrintLabel ? window.lcAttachmentPrintLabel(a.name, a.type) : 'Print') +
        '</button></span>').join("") + "</div>";

    const displayFlag = (isQual && flaggingOff) ? { code: '', cls: 'flag-none' } : flag;
    var manualCriticalBadge = saved.manualCritical
      ? '<span style="display:inline-block;margin-left:6px;padding:2px 8px;' +
        'background:#B3261E;color:#fff;border-radius:10px;font-size:9px;font-weight:800;" ' +
        'title="Manually flagged as critical by ' + esc(saved.manualCriticalBy || '') +
        ' at ' + (saved.manualCriticalAt ? new Date(saved.manualCriticalAt).toLocaleString() : '') +
        (saved.manualCriticalReason ? '\nReason: ' + esc(saved.manualCriticalReason) : '') + '">' +
        '🚨 MANUAL</span>'
      : '';
    var manualCriticalBtn = locked
      ? ''
      : '<button type="button" class="btn btn-sm" ' +
        'style="margin-left:6px;padding:2px 8px;font-size:9px;' +
        (saved.manualCritical ? 'background:#FBE9E7;color:#8C1C16;border-color:#f0c0c0;' : '') + '" ' +
        'title="' + (saved.manualCritical ? 'Remove manual critical flag' : 'Manually flag this result as critical') + '" ' +
        'onclick="toggleManualCritical(' + i + ')">' +
        (saved.manualCritical ? '✓ Critical' : '🚨') + '</button>';

    return "<tr><td><strong>" + esc(p.name) + "</strong>" + qualHint + attBtn + manualCriticalBadge + manualCriticalBtn + "</td><td>" + inputHtml +
      "</td><td class=\"unit-cell\">" + esc(p.unit || "—") +
      "</td><td class=\"ref-cell\">" + esc(saved.value != null && saved.refText ? saved.refText : range.text) +
      (range.ageGroup && range.ageGroup !== 'all'
        ? '<div style="font-size:9px;color:#8a96a0">' + esc(range.ageGroup) +
          (range.sexGroup && range.sexGroup !== 'all' ? ' · ' + esc(range.sexGroup) : '') + '</div>'
        : '') +
      "</td><td><span class=\"flag " + displayFlag.cls + "\" id=\"flag-" + i + "\">" + esc(displayFlag.code || "—") +
      "</span></td><td>" + deltaHtml + "</td></tr>";
  }).join("");

  // v7 bundle 3: server-side delta flags (previous VALIDATED result,
  // configurable thresholds) shown in entry + validation. The local
  // per-row delta hint above stays as the instant preview.
  (function showServerDeltaFlags() {
    var oldBanner = document.getElementById('serverDeltaBanner');
    if (oldBanner) oldBanner.remove();
    if (!order.id || !window.lcApiFetch) return;
    var orderId = order.id;
    window.lcApiFetch('/labpower/orders/' + encodeURIComponent(orderId) + '/delta')
      .then(function (payload) {
        if (!currentCase || !currentCase.orders.some(function (o) { return o.id === orderId; })) return;
        var flags = (payload && payload.flags) || [];
        if (!flags.length) return;
        var rowsTable = document.getElementById('resultRows');
        if (!rowsTable || !rowsTable.parentNode) return;
        var banner = document.createElement('div');
        banner.id = 'serverDeltaBanner';
        banner.style.cssText = 'margin:0 0 12px;padding:10px 12px;background:#FBF0DA;' +
          'border:1px solid #e0b566;border-radius:8px;font-size:12px;color:#6b5a1e';
        banner.innerHTML = '<strong>⚠ Delta check:</strong> ' + flags.map(function (f) {
          return esc(f.analyte) + ' ' + (f.direction === 'up' ? '↑' : '↓') + ' ' +
            esc(f.previousValue) + ' → ' + esc(f.newValue) + ' ' + esc(f.unit || '') +
            (f.percentChange != null ? ' (' + (f.percentChange > 0 ? '+' : '') + f.percentChange + '%)' : '') +
            ' vs previous validated result';
        }).join(' · ');
        rowsTable.parentNode.insertBefore(banner, rowsTable);
      }).catch(function () { /* delta banner is advisory */ });
  }());

  var existingHistory = document.getElementById('amendmentHistoryBox');
  if (existingHistory) existingHistory.remove();

  if (canSeeAmendmentHistory() && Array.isArray(order.amendments) && order.amendments.length) {
    var historyHtml = '';
    historyHtml += '<div id="amendmentHistoryBox" style="margin-top:16px;background:#FBF0DA;border:1px solid #e0b566;border-radius:8px;overflow:hidden;">';
    historyHtml += '<div style="padding:10px 14px;background:#fff8e1;border-bottom:1px solid #e0b566;font-weight:700;font-size:12px;color:#6b5a1e;cursor:pointer;" onclick="toggleAmendmentBox()">';
    historyHtml += '🔄 Amendment History (' + order.amendments.length + ') ';
    historyHtml += '<span id="amendmentBoxArrow" style="float:right;font-size:14px;">▼</span>';
    historyHtml += '</div>';
    historyHtml += '<div id="amendmentHistoryList" style="display:block;padding:10px 14px;background:#fff;">';

    order.amendments.slice().reverse().forEach(function (amend, idx) {
      var actualIndex = order.amendments.length - idx;
      historyHtml += '<div style="margin-bottom:14px;padding-bottom:12px;' + (idx < order.amendments.length - 1 ? 'border-bottom:1px dashed #DAD8E3;' : '') + '">';
      historyHtml += '<div style="font-size:11px;font-weight:700;color:#3A3577;margin-bottom:4px;">Amendment #' + actualIndex + '</div>';
      historyHtml += '<div style="font-size:11px;color:#5F5B75;margin-bottom:6px;">' + new Date(amend.amendedAt || amend.at).toLocaleString() + ' · ' + esc(amend.amendedBy || amend.by || '—') + '</div>';
      if (amend.before && (amend.before.validatedBy || amend.before.validatedAt)) { historyHtml += '<div style="font-size:11px;color:#5F5B75;margin-bottom:6px;">Original validated by ' + esc(amend.before.validatedByDisplay || amend.before.validatedBy || '—') + (amend.before.validatedAt ? ' · ' + new Date(amend.before.validatedAt).toLocaleString() : '') + '</div>'; }
      historyHtml += '<div style="font-size:12px;margin-bottom:8px;padding:6px 10px;background:#f8fafc;border-left:3px solid #3A3577;border-radius:3px;"><strong>Reason:</strong> ' + esc(amend.reason) + '</div>';

      if (amend.before && amend.after) {
        var diffs = diffResults(amend.before.results, amend.after.results);
        if (diffs.length) {
          historyHtml += '<table style="width:100%;border-collapse:collapse;font-size:11px;border:1px solid #DAD8E3;border-radius:4px;overflow:hidden;">';
          historyHtml += '<thead><tr style="background:#F8F7FB;">';
          historyHtml += '<th style="padding:6px 10px;text-align:left;font-size:10px;color:#5F5B75;border-bottom:1px solid #DAD8E3;">Parameter</th>';
          historyHtml += '<th style="padding:6px 10px;text-align:left;font-size:10px;color:#5F5B75;border-bottom:1px solid #DAD8E3;">Before</th>';
          historyHtml += '<th style="padding:6px 10px;text-align:left;font-size:10px;color:#5F5B75;border-bottom:1px solid #DAD8E3;">After</th>';
          historyHtml += '</tr></thead><tbody>';
          diffs.forEach(function (d) {
            var flagChange = (d.beforeFlag !== d.afterFlag && (d.beforeFlag || d.afterFlag))
              ? ' <span style="font-size:10px;color:#9A6200;">(' + esc(d.beforeFlag || '—') + ' → ' + esc(d.afterFlag || '—') + ')</span>'
              : '';
            historyHtml += '<tr>';
            historyHtml += '<td style="padding:5px 10px;border-bottom:1px solid #EFEDF4;"><strong>' + esc(d.param) + '</strong></td>';
            historyHtml += '<td style="padding:5px 10px;border-bottom:1px solid #EFEDF4;color:#B3261E;font-weight:600;">' + esc(d.before || '—') + '</td>';
            historyHtml += '<td style="padding:5px 10px;border-bottom:1px solid #EFEDF4;color:#2B7A4B;font-weight:600;">' + esc(d.after || '—') + flagChange + '</td>';
            historyHtml += '</tr>';
          });
          historyHtml += '</tbody></table>';
        } else {
          historyHtml += '<div style="font-size:11px;color:#5F5B75;font-style:italic;padding:6px 0;">Values unchanged — comment or metadata only.</div>';
        }
        if (amend.after.validatedAt) {
          historyHtml += '<div style="font-size:10px;color:#5F5B75;margin-top:6px;">Re-validated by ' + esc(amend.after.validatedByDisplay || amend.after.validatedBy || '—') + ' · ' + new Date(amend.after.validatedAt).toLocaleString() + '</div>';
        }
      } else {
        historyHtml += '<div style="font-size:11px;color:#9A6200;font-style:italic;padding:6px 0;">Amendment in progress — awaiting re-validation.</div>';
      }
      historyHtml += '</div>';
    });

    historyHtml += '</div></div>';

    var rowsTable = document.getElementById('resultRows');
    if (rowsTable && rowsTable.parentElement) {
      var wrapper = document.createElement('div');
      wrapper.innerHTML = historyHtml;
      rowsTable.parentElement.parentElement.insertBefore(wrapper.firstChild, rowsTable.parentElement.nextSibling);
    }
  }

  const foot = document.getElementById("entryFooter");
  foot.removeAttribute('style');
  foot.classList.add('re-entry-footer');

  const stKey = stageKey(order);
  const safeName = String(panelName).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  let moreItems =
    '<button type="button" onclick="showAuditTrail(\'' + safeName + '\')">📋 Audit trail</button>' +
    '<button type="button" onclick="exportResultsToExcel(event)">📊 Export</button>' +
    '<button type="button" onclick="openShareModal()">📤 Share with a doctor</button>';
  if (!locked) {
    moreItems += '<button type="button" onclick="openBatchEntry()">📋 Type every pending test in one grid</button>';
    const prev = getPreviousResultsForPanel(currentCase.patientId, currentPanelKey);
    if (prev && Object.keys(prev).length) {
      moreItems += '<button type="button" onclick="copyPreviousValues()">📋 Copy previous values (' + Object.keys(prev).length + ')</button>';
    }
  }
  const moreMenu = '<details class="re-more"><summary class="btn re-footer-btn">⋯ More</summary><div class="re-more-menu">' + moreItems + '</div></details>';
  const _m = reAfter();
  const autoBox = '<label class="re-auto">After saving: <select id="reAfter" onchange="reAfterSet(this.value)">' +
    '<option value="same"' + (_m === 'same' ? ' selected' : '') + '>carry on to this test\'s next step</option>' +
    '<option value="next"' + (_m === 'next' ? ' selected' : '') + '>go to the patient\'s next test</option>' +
    '<option value="close"' + (_m === 'close' ? ' selected' : '') + '>close</option></select></label>';
  const closeBtn = '<button class="btn re-footer-btn" onclick="closeEntryKeepPanel()">Close</button>';

  if (released) {
    /* v8.9.35 (Jacob screenshot): the old one-row footer squeezed
       Print/Save buttons into vertical letters beside an oversized
       report selector. Two deliberate rows instead: report output
       first (type + Print primary + PDF/Word/secure QR), then
       More on the left and Close/Amend on the right. CSS grids
       these on tablet/phone; buttons never shrink below readable. */
    const printPicker = '<div class="re-report-actions" role="group" aria-label="Report output">' +
      '<label class="re-report-type"><span>Report</span>' +
      '<select id="printTemplateSelect" aria-label="Report type">' +
      (window.lcPrintTemplates ? lcPrintTemplates()
        .filter(t => t.id !== 'cumulative')
        .map(t => '<option value="' + t.id + '">' + esc(t.label) + '</option>').join('') : '') +
      '</select></label>' +
      '<button class="btn btn-primary re-footer-btn re-print-btn" onclick="printFromPicker()">🖨️ Print</button>' +
      '<button class="btn re-footer-btn" onclick="saveFromPicker(\'pdf\')">Save as PDF</button>' +
      '<button class="btn re-footer-btn" onclick="saveFromPicker(\'word\')">Save as Word</button>' +
      '<button class="btn re-footer-btn re-qr-btn" onclick="openPrintedQrModal()">🔒 Print with secure QR</button>' +
      '</div>';
    foot.innerHTML = printPicker +
      '<div class="re-footer-secondary"><div class="re-footer-left">' + moreMenu + '</div>' +
      '<div class="re-footer-end">' + closeBtn +
      (canAmendResults(order)
        ? '<button class="btn btn-warning re-footer-btn" onclick="startAmendment(\'' + safeName + '\')">Amend…</button>'
        : canRequestAmendment(order)
          ? '<button class="btn btn-warning re-footer-btn" onclick="openAmendmentRequest(\'' + safeName + '\')">Request amendment…</button>'
          : '') +
      '</div></div>';
  } else if (order.resultStatus === RESULT_STAGES.VALIDATION) {
    const canVal = reCan('canValidate');
    foot.innerHTML = '<div class="re-footer-secondary re-footer-work">' +
      '<div class="re-footer-left">' + autoBox + moreMenu + '</div>' +
      '<div class="re-footer-end">' + closeBtn +
      (canVal
        ? '<button class="btn btn-danger re-footer-btn" onclick="rejectResults()">Reject…</button>' +
          (fourEyesOn() && order.enteredBy === CURRENT_USER
            ? '<button class="btn btn-success re-footer-btn" disabled title="Four-eyes rule: a different person must validate">✓ Validate &amp; lock</button>'
            : '<button class="btn btn-success re-footer-btn" onclick="approveValidation()">✓ Validate &amp; lock</button>')
        : '<span class="re-wait">Waiting for a validator</span>') +
      '</div></div>';
  } else if (order.resultStatus === RESULT_STAGES.PRELIM) {
    foot.innerHTML = '<div class="re-footer-secondary re-footer-work">' +
      '<div class="re-footer-left">' + autoBox + moreMenu + '</div>' +
      '<div class="re-footer-end">' + closeBtn +
      `<button class="btn re-footer-btn" onclick="saveResults('${RESULT_STAGES.PRELIM}')">Save edits</button>` +
      `<button class="btn btn-primary re-footer-btn" onclick="saveResults('${RESULT_STAGES.VALIDATION}')">Submit for validation ▸</button>` +
      '</div></div>';
  } else {
    foot.innerHTML = '<div class="re-footer-secondary re-footer-work">' +
      '<div class="re-footer-left">' + autoBox + moreMenu + '</div>' +
      '<div class="re-footer-end">' + closeBtn +
      `<button class="btn re-footer-btn" onclick="saveResults('${RESULT_STAGES.DRAFT}')">Save draft</button>` +
      `<button class="btn btn-primary re-footer-btn" onclick="saveResults('${RESULT_STAGES.PRELIM}')">Submit for review ▸</button>` +
      '</div></div>';
  }
  renderEntryChrome(order, panelName, stKey);

  document.querySelectorAll('#resultRows [data-param]').forEach(function (el) {
    el.addEventListener('input', scheduleDraftSave);
  });
  if (cmt) cmt.addEventListener('input', scheduleDraftSave);
  restoreDraftIfAny();
  if (window.lcUnsaved) {
    window.lcUnsaved.clear('result-entry');
    window.lcUnsaved.guard('result-entry', 'Result Entry', '#entryModal');
  }
  document.getElementById("entryModal").classList.add("active");
}

/* =========================================================
   RESULT FLOW HELPERS — stepper, test rail, auto-continue
   ========================================================= */
function reAfter() { try { return localStorage.getItem('re_after2') || 'same'; } catch (e) { return 'same'; } }
function reAfterSet(v) { try { localStorage.setItem('re_after2', v); } catch (e) {} }
function fourEyesOn() { try { return !(window.lcSettings && window.lcSettings.get().fourEyes === false); } catch (e) { return true; } }
/* v8.9.32 (Jacob): one Tab press moves straight to the NEXT
   result input — never through Attach / critical / dual-toggle
   buttons in between. Shift+Tab goes to the previous result
   input. After the last result, Tab lands in the panel comment;
   from the comment, Tab goes to the main footer action.
   Enter also moves to the next result and never submits.
   Works for numeric (incl. censored >30), coded selects,
   free-text, dual-mode and batch entry. Tab elsewhere in the
   app is untouched. */
function reResultFields(scope) {
  const root = scope === 'batch'
    ? document.getElementById('batchEntryContent')
    : document.getElementById('resultRows');
  if (!root) return [];
  const fields = Array.from(root.querySelectorAll('.result-input')).filter(function (x) {
    return !x.disabled && x.offsetParent !== null;
  });
  if (scope !== 'batch') {
    const comment = document.getElementById('panelComment');
    if (comment && !comment.disabled && comment.offsetParent !== null) fields.push(comment);
  }
  return fields;
}
function reFocusField(field) {
  if (!field) return;
  field.focus();
  if (field.tagName === 'INPUT' && field.select) {
    try { field.select(); } catch (e) {}
  }
  if (field.scrollIntoView) {
    field.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}
document.addEventListener('keydown', function (e) {
  const entryModal = document.getElementById('entryModal');
  const batchModal = document.getElementById('batchEntryModal');
  const inEntry = entryModal && entryModal.classList.contains('active');
  const inBatch = batchModal && batchModal.classList.contains('active');
  if (!inEntry && !inBatch) return;
  const target = e.target;
  if (!target || !target.matches) return;
  const scope = inBatch && target.closest && target.closest('#batchEntryContent')
    ? 'batch' : 'entry';
  const isResultField = scope === 'batch'
    ? target.matches('#batchEntryContent .result-input')
    : target.matches('#resultRows .result-input, #panelComment');

  if (isResultField && (e.key === 'Tab' || e.key === 'Enter')) {
    /* Enter inside the comment textarea keeps its newline. */
    if (e.key === 'Enter' && target.id === 'panelComment') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const fields = reResultFields(scope);
    const i = fields.indexOf(target);
    if (i < 0) return;
    const backwards = e.key === 'Tab' && e.shiftKey;
    const next = fields[backwards ? i - 1 : i + 1];
    if (next) {
      e.preventDefault();
      reFocusField(next);
      return;
    }
    if (!backwards) {
      /* Last field: Tab/Enter goes to the main action, not to a
         random control. */
      e.preventDefault();
      const action = scope === 'batch'
        ? document.querySelector('#batchEntryModal .btn-success')
        : document.querySelector('#entryFooter .btn-primary, #entryFooter .btn-success');
      if (action) action.focus();
    }
    /* Shift+Tab on the first field: let the browser move
       naturally (modal close / previous control). */
    return;
  }
  if (inEntry && e.altKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    const chips = Array.from(document.querySelectorAll('#entryRail .re-chip'));
    const i = chips.findIndex(c => c.classList.contains('current'));
    const j = e.key === 'ArrowRight' ? i + 1 : i - 1;
    if (i >= 0 && chips[j]) { e.preventDefault(); chips[j].click(); }
  }
});
function reCan(p) { return typeof window.lcCan === 'function' ? !!window.lcCan(p) : true; }

function renderEntryChrome(order, panelName, k) {
  // --- stepper
  const steps = [['entry', 'Enter'], ['prelim', 'Review'], ['validation', 'Validate'], ['final', 'Final']];
  const idx = { specimen: 0, entry: 0, prelim: 1, validation: 2, final: 3 }[k] || 0;
  const el = document.getElementById('entrySteps');
  if (el) {
    el.innerHTML = steps.map(function (st, i) {
      const cls = k === 'final' ? 'done' : (i < idx ? 'done' : i === idx ? 'now' : '');
      return '<span class="re-step ' + cls + '"><i>' + (cls === 'done' ? '✓' : (i + 1)) + '</i>' + st[1] + '</span>';
    }).join('<span class="re-step-sep"></span>');
  }

  // --- notices
  const notes = [];
  if (order.resultStatus === RESULT_STAGES.REJECTED && order.rejectReason) {
    notes.push('<div class="re-notice bad"><strong>Rejected' + (order.rejectedBy ? ' by ' + esc(order.rejectedBy) : '') + ':</strong> ' +
      esc(order.rejectReason) + '<div class="re-notice-sub">Fix the values, then submit for review again.</div></div>');
  }
  if (order.resultStatus === RESULT_STAGES.PRELIM && order.amendmentReason && order.amended) {
    notes.push('<div class="re-notice warn"><strong>Amendment in progress.</strong> Reason: ' + esc(order.amendmentReason) +
      '<div class="re-notice-sub">Correct the values, review, then send back to Validate.</div></div>');
  }
  if (order.resultStatus === RESULT_STAGES.VALIDATION && order.enteredBy && typeof CURRENT_USER !== 'undefined' && order.enteredBy === CURRENT_USER) {
    notes.push(fourEyesOn()
      ? '<div class="re-notice bad"><strong>Four-eyes rule is on.</strong> You typed these results, so someone else must validate them.</div>'
      : '<div class="re-notice info">You typed these results. A second person validating is safer (turn on the four-eyes rule in Settings to enforce it).</div>');
  }
  const n = document.getElementById('entryNotice');
  if (n) n.innerHTML = notes.join('');

  // --- test rail: every test of this visit is visible, the ones for this step stand out
  const rail = document.getElementById('entryRail');
  if (rail && currentCase) {
    const orders = currentCase.orders || [];
    if (orders.length < 2) { rail.style.display = 'none'; rail.innerHTML = ''; }
    else {
      const short = { specimen: 'no specimen', entry: 'to enter', prelim: 'review', validation: 'validate', final: 'final' };
      rail.style.display = 'flex';
      rail.innerHTML = orders.map(function (o) {
        const ok = stageKey(o);
        const cls = 're-chip ' + (o.item === order.item ? 'current ' : '') + (ok === k ? 'relevant' : 'dim');
        return '<button type="button" class="' + cls + '" data-item="' + esc(o.item) + '"><i class="dot ' + ok + '"></i>' +
          esc(o.item) + '<small>' + short[ok] + '</small></button>';
      }).join('');
      rail.onclick = function (e) {
        const b = e.target.closest('.re-chip');
        if (!b || b.classList.contains('current')) return;
        flushLocalDraft();
        openPanelEntry(b.dataset.item);
      };
    }
  }
}
function flushLocalDraft() {
  try {
    if (!currentCase || !currentPanelKey) return;
    const results = collectResultsFromForm();
    if (!results) return;
    localStorage.setItem(draftKey(currentCase.patientId, currentCase.visitId, currentPanelKey), JSON.stringify({
      patientId: currentCase.patientId, visitId: currentCase.visitId, panelName: currentPanelKey,
      results: results, panelComment: (document.getElementById('panelComment') || {}).value || '', savedAt: new Date().toISOString()
    }));
  } catch (e) {}
}
/* After any step: either carry straight on (if the box is ticked) or close. */
function afterTransition(next) {
  const theCase = currentCase, name = currentPanelKey, mode = reAfter();
  renderWorklist();
  if (next === RESULT_STAGES.DRAFT || mode === 'close' || !theCase) { closeAllModals(); return; }
  const canVal = reCan('canValidate');
  if (mode === 'same') {
    if (next === RESULT_STAGES.PRELIM) { openPanelEntry(name); return; }
    if (next === RESULT_STAGES.VALIDATION && canVal && !(fourEyesOn())) { openPanelEntry(name); return; }
    if (next === RESULT_STAGES.VALIDATION && canVal && fourEyesOn()) window.lcToast('Four-eyes rule: a different person must validate this one.', 'info');
  }
  // "next test": the next test of this visit that needs the same kind of work
  const doneStage = next === RESULT_STAGES.PRELIM ? 'entry'
    : next === RESULT_STAGES.VALIDATION ? 'prelim' : 'validation';
  const nextOrder = (theCase.orders || []).find(o => o.item !== name && stageKey(o) === doneStage &&
    (doneStage !== 'validation' || canVal));
  if (nextOrder) { window.lcToast('Next: ' + nextOrder.item, 'info'); openPanelEntry(nextOrder.item); return; }
  const left = (theCase.orders || []).filter(o => stageKey(o) !== 'final').length;
  window.lcToast(left ? 'That was the last one at this step for this patient.' : 'All of this patient\'s tests are final.', 'success');
  closeAllModals();
}
function askReason(title, label, okText) {
  return new Promise(function (resolve) {
    const old = document.getElementById('reAskModal'); if (old) old.remove();
    const m = document.createElement('div');
    m.id = 'reAskModal'; m.className = 'modal-overlay active'; m.style.zIndex = 3000;
    m.innerHTML = '<div class="modal modal-ask"><div class="modal-header"><div><h2></h2><p></p></div></div>' +
      '<div class="modal-body"><textarea id="reAskText" rows="3" style="width:100%" placeholder="Type the reason…"></textarea></div>' +
      '<div class="modal-footer"><button type="button" class="btn" id="reAskCancel">Cancel</button>' +
      '<button type="button" class="btn btn-warning" id="reAskOk"></button></div></div>';
    m.querySelector('h2').textContent = title;
    m.querySelector('p').textContent = label;
    m.querySelector('#reAskOk').textContent = okText || 'Continue';
    document.body.appendChild(m);
    const ta = m.querySelector('#reAskText');
    ta.focus();
    function done(v) { m.remove(); resolve(v); }
    m.querySelector('#reAskCancel').onclick = function () { done(null); };
    m.querySelector('#reAskOk').onclick = function () {
      const v = ta.value.trim();
      if (!v) { ta.classList.add('re-shake'); setTimeout(function () { ta.classList.remove('re-shake'); }, 400); ta.focus(); return; }
      done(v);
    };
    ta.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.stopPropagation(); e.preventDefault(); m.querySelector('#reAskOk').click(); }
    });
  });
}

/* =========================================================
   DRAFT AUTOSAVE — survives crash / accidental close
   ========================================================= */
var _draftTimer = null;

/* v8.9.52: the key includes the VISIT. Keyed by patient+panel only,
   an unsaved draft from one visit was offered (and injected) into
   the same panel on a later visit. Legacy patient+panel drafts are
   simply never read again. */
function draftKey(patientId, visitId, panelName) {
  return 'labcore_draft:' + patientId + ':' + visitId + ':' + panelName;
}

function scheduleDraftSave() {
  clearTimeout(_draftTimer);
  _draftTimer = setTimeout(function () {
    if (!currentCase || !currentPanelKey) return;
    var results = collectResultsFromForm();
    if (!results) return;
    var draft = {
      patientId: currentCase.patientId,
      visitId: currentCase.visitId,
      panelName: currentPanelKey,
      results: results,
      panelComment: (document.getElementById('panelComment') || {}).value || '',
      savedAt: new Date().toISOString()
    };
    try {
      localStorage.setItem(draftKey(draft.patientId, draft.visitId, draft.panelName), JSON.stringify(draft));
    } catch (e) {
      console.warn('[draft] could not save:', e.message);
    }
  }, 4000);
}

function clearDraft(patientId, visitId, panelName) {
  try { localStorage.removeItem(draftKey(patientId, visitId, panelName)); } catch (e) {}
}

function restoreDraftIfAny() {
  if (!currentCase || !currentPanelKey) return;
  var raw = null;
  try {
    raw = localStorage.getItem(draftKey(currentCase.patientId, currentCase.visitId, currentPanelKey));
  } catch (e) { return; }
  if (!raw) return;
  var d;
  try { d = JSON.parse(raw); } catch (e) { return; }
  // Belt and braces: never restore a draft belonging to another
  // patient, visit or panel, whatever the key says.
  if (!d || d.patientId !== currentCase.patientId ||
      d.visitId !== currentCase.visitId || d.panelName !== currentPanelKey) {
    clearDraft(currentCase.patientId, currentCase.visitId, currentPanelKey);
    return;
  }
  var age = Date.now() - new Date(d.savedAt).getTime();
  if (age > 24 * 3600 * 1000) { clearDraft(currentCase.patientId, currentCase.visitId, currentPanelKey); return; }

  setTimeout(function () {
    if (!confirm('Unsaved draft found from ' + new Date(d.savedAt).toLocaleString() +
                 '. Restore it into the form?')) {
      clearDraft(currentCase.patientId, currentCase.visitId, currentPanelKey);
      return;
    }
    var params = getParametersForOrder(currentPanelKey);
    Object.keys(d.results || {}).forEach(function (param) {
      var idx = params.findIndex(function (p) { return p.name === param; });
      if (idx < 0) return;
      var el = document.getElementById('res-' + idx);
      if (el && !el.value) {
        el.value = d.results[param].value || '';
        updateFlagDisplay(idx);
      }
    });
    var cmt = document.getElementById('panelComment');
    if (cmt && d.panelComment && (!cmt.value || cmt.value === '-')) {
      cmt.value = d.panelComment;
    }
    window.lcToast('Draft restored', 'success');
  }, 200);
}
function toggleAmendmentBox() {
  var list = document.getElementById('amendmentHistoryList');
  var arrow = document.getElementById('amendmentBoxArrow');
  if (!list) return;
  if (list.style.display === 'none') {
    list.style.display = 'block';
    if (arrow) arrow.textContent = '▼';
  } else {
    list.style.display = 'none';
    if (arrow) arrow.textContent = '▶';
  }
}

function onQualInput(i) {
  updateFlagDisplay(i);
  const el = document.getElementById('res-' + i);
  if (el) validateResultInput(el);
}

/* v8.9.31: printing a validated result must not depend on the
   browser-local patient copy (in-memory only, easily stale/empty).
   Fetch the patient + visits fresh from the server, fall back to
   the local copy, and finally to the case already on screen — a
   validated result on screen must always print. */
function printVisitIdOf(enc) {
  return enc ? String(enc.visitId || enc.encounterId || enc.id || '') : '';
}
async function fetchPatientForPrint() {
  let patient = null;
  try {
    if (window.lcApiGetPatient && window.lcGetToken && window.lcGetToken()) {
      patient = await window.lcApiGetPatient(currentCase.patientId);
      if (patient && window.lcApiGetEncounters) {
        const encounters = await window.lcApiGetEncounters(currentCase.patientId);
        if (Array.isArray(encounters) && encounters.length) patient.encounters = encounters;
      }
    }
  } catch (e) { /* fall through to local/case copies */ }
  if (!patient) {
    try {
      const patients = window.lcMemPatients();
      patient = patients.find(x => x.id === currentCase.patientId) || null;
    } catch (e) {}
  }
  if (!patient) {
    patient = {
      id: currentCase.patientId, fullName: currentCase.patientName || '',
      sex: currentCase.sex || '', dob: currentCase.dob || '', encounters: []
    };
  }
  patient.encounters = [].concat(patient.encounters || [], patient.visits || []);
  // Guarantee the current visit (with its on-screen orders) is present.
  const visitId = String(currentCase.visitId || '');
  let enc = patient.encounters.find(e => printVisitIdOf(e) === visitId);
  if (!enc) {
    enc = { visitId, date: (currentCase.receivedAt || '').slice(0, 10),
      consultant: currentCase.doctor && currentCase.doctor !== '—' ? currentCase.doctor : '',
      orders: currentCase.orders || [] };
    patient.encounters.push(enc);
  } else if (!(enc.orders || []).length && (currentCase.orders || []).length) {
    enc = Object.assign({}, enc, { visitId, orders: currentCase.orders });
    patient.encounters[patient.encounters.indexOf(
      patient.encounters.find(e => printVisitIdOf(e) === visitId))] = enc;
  } else if (!enc.visitId) {
    enc.visitId = visitId;
  }
  return { patient, encounter: enc };
}
/* Delivered only after the print window actually opened; the
   server stamps who/when/channel and audits it. */
function markPrintedDelivered(visitId, orders, channel) {
  if (!visitId || !window.lcApiFetch) return;
  (orders || []).forEach(o => {
    if (!o || !o.id) return;
    const validated = ['Validated', 'Delivered'].indexOf(o.resultStatus) >= 0 ||
      ['Validated', 'Delivered', 'Completed'].indexOf(o.status) >= 0;
    if (!validated) return;
    window.lcApiFetch('/encounters/' + encodeURIComponent(visitId) +
      '/orders/' + encodeURIComponent(o.id) + '/delivered',
      { method: 'POST', body: JSON.stringify({ channel: channel || 'print' }) })
      .then(() => { o.status = 'Delivered'; o.resultStatus = 'Delivered'; })
      .catch(() => {});
  });
}

async function printFromPicker() {
  if (!currentCase || !currentPanelKey) return;
  const sel = document.getElementById('printTemplateSelect');
  const tmpl = sel ? sel.value : 'standard';
  const order = currentCase.orders.find(o => o.item === currentPanelKey);
  const { patient: p, encounter: enc } = await fetchPatientForPrint();
  if (!p || !enc) { window.lcToast('Patient data missing', 'error'); return; }

  let printed = true;
  if (tmpl === 'criticalAlert') {
    let critParam = null;
    if (order.results) {
      for (const [k, v] of Object.entries(order.results)) {
        if (v.flag === 'LL' || v.flag === 'HH') { critParam = k; break; }
      }
    }
    if (!critParam) { window.lcToast('No critical value on this panel', 'warning'); return; }
    printed = lcPrintOpen('criticalAlert', { patient: p, encounter: enc, order, param: critParam });
  } else if (tmpl === 'cumulative') {
    printed = lcPrintOpen('cumulative', { patient: p });
  } else if (tmpl === 'rejection') {
    if (!order.rejectReason) { window.lcToast('Not a rejected order', 'warning'); return; }
    printed = lcPrintOpen('rejection', { patient: p, encounter: enc, order, reason: order.rejectReason });
  } else if (tmpl === 'referral') {
    printed = lcPrintOpen('referral', { patient: p, encounter: enc, order, referralLab: 'External Laboratory' });
  } else {
    showPrintPicker(p, 'direct');
    return;
  }
  if (printed && tmpl === 'cumulative') {
    (p.encounters || []).forEach(e =>
      markPrintedDelivered(printVisitIdOf(e), e.orders || [], 'print'));
  }
  if (printed && window.auditLog) {
    auditLog('report.printed', {
      entity: 'encounter', entityId: enc.visitId,
      patientId: p.id, visitId: enc.visitId,
      note: 'Template: ' + tmpl
    });
  }
}
/* v8.9.32: Save as PDF / Word from the result footer. Same
   one-patient report as Print; saving never marks Delivered. */
async function saveFromPicker(kind) {
  if (!currentCase || !currentPanelKey) return;
  const sel = document.getElementById('printTemplateSelect');
  const tmpl = sel ? sel.value : 'standard';
  const order = currentCase.orders.find(o => o.item === currentPanelKey);
  const { patient: p, encounter: enc } = await fetchPatientForPrint();
  if (!p || !enc) { window.lcToast('Patient data missing', 'error'); return; }
  const save = kind === 'word' ? window.lcPrintSaveWord : window.lcPrintSavePdf;
  if (typeof save !== 'function') { window.lcToast('Save is not available yet. Refresh and try again.', 'error'); return; }
  let ctx = null;
  if (tmpl === 'criticalAlert') {
    let critParam = null;
    if (order.results) {
      for (const [k, v] of Object.entries(order.results)) {
        if (v.flag === 'LL' || v.flag === 'HH') { critParam = k; break; }
      }
    }
    if (!critParam) { window.lcToast('No critical value on this panel', 'warning'); return; }
    ctx = { patient: p, encounter: enc, order, param: critParam };
  } else if (tmpl === 'rejection') {
    if (!order.rejectReason) { window.lcToast('Not a rejected order', 'warning'); return; }
    ctx = { patient: p, encounter: enc, order, reason: order.rejectReason };
  } else if (tmpl === 'referral') {
    ctx = { patient: p, encounter: enc, order, referralLab: 'External Laboratory' };
  } else {
    ctx = { patient: p, encounter: enc, orders: [order] };
  }
  const ok = await save(tmpl === 'cumulative' ? 'standard' : tmpl, ctx);
  if (ok && window.auditLog) {
    auditLog(kind === 'word' ? 'report.saved_word' : 'report.saved_pdf', {
      entity: 'encounter', entityId: enc.visitId,
      patientId: p.id, visitId: enc.visitId,
      note: 'Template: ' + tmpl + ' (saved from result entry)'
    });
  }
}
function isCumulativeOrderValidated(order) {
  return order && order.type === 'Laboratory' &&
    (['Validated','Delivered'].indexOf(order.resultStatus) >= 0 || ['Validated','Delivered','Completed'].indexOf(order.status) >= 0) &&
    order.results && Object.values(order.results).some(result =>
      result && result.value != null && String(result.value).trim() !== '');
}

async function printCumulativeFromProfile() {
  if (!currentCase) {
    window.lcToast('Select a patient first.', 'warning');
    return;
  }
  let patient = null;
  try {
    if (window.lcApiGetPatient && window.lcGetToken && window.lcGetToken()) {
      patient = await window.lcApiGetPatient(currentCase.patientId);
      if (patient && window.lcApiGetEncounters) {
        const encounters = await window.lcApiGetEncounters(currentCase.patientId);
        if (Array.isArray(encounters)) patient.encounters = encounters;
      }
    }
  } catch (error) {
    console.warn('[result-entry] could not refresh cumulative report data:', error);
  }
  if (!patient) {
    try {
      const patients = window.lcMemPatients();
      patient = patients.find(item => item.id === currentCase.patientId) || null;
    } catch (error) {
      console.error('[result-entry] could not read local patient data for cumulative report:', error);
    }
  }
  if (!patient) {
    window.lcToast('Patient data is unavailable. Reopen the patient profile and try again.', 'error');
    return;
  }
  const encounters = patient.encounters || [];
  const options = [];
  encounters.forEach((encounter, encounterIndex) => {
    (encounter.orders || []).forEach((order, orderIndex) => {
      if (!isCumulativeOrderValidated(order)) return;
      Object.entries(order.results).forEach(([parameter, result]) => {
        if (!result || result.value == null || String(result.value).trim() === '') return;
        options.push({ encounterIndex, orderIndex, encounter, order, parameter, result });
      });
    });
  });
  if (!options.length) {
    window.lcToast('This patient has no validated laboratory results to print yet.', 'info');
    return;
  }
  showPrintPicker(patient, 'cumulative');
}

function showCumulativeResultSelector(patient, options) {
  let overlay = document.getElementById('cumulativeResultSelector');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'cumulativeResultSelector';
    overlay.className = 'modal-overlay';
    overlay.innerHTML = '<div class="modal modal-lg"><div class="modal-header">' +
      '<div><h2>Select cumulative report results</h2><p>Choose the validated results to include.</p></div>' +
      '<button type="button" class="modal-close" aria-label="Close">×</button></div>' +
      '<div class="modal-body"><div id="cumulativeResultChoices"></div></div>' +
      '<div class="modal-footer"><button type="button" class="btn" data-action="cancel">Cancel</button>' +
      '<button type="button" class="btn btn-primary" data-action="print">Preview selected results</button></div></div>';
    document.body.appendChild(overlay);
    overlay.querySelector('.modal-close').addEventListener('click', closeCumulativeResultSelector);
    overlay.querySelector('[data-action="cancel"]').addEventListener('click', closeCumulativeResultSelector);
    overlay.addEventListener('click', event => {
      if (event.target === overlay) closeCumulativeResultSelector();
    });
    overlay.querySelector('[data-action="print"]').addEventListener('click', () => {
      const selected = Array.from(overlay.querySelectorAll('[data-result-option]:checked'));
      if (!selected.length) {
        window.lcToast('Select at least one result to include.', 'warning');
        return;
      }
      const selectedByOrder = new Map();
      selected.forEach(input => {
        const encounterIndex = Number(input.dataset.encounterIndex);
        const orderIndex = Number(input.dataset.orderIndex);
        const key = encounterIndex + ':' + orderIndex;
        if (!selectedByOrder.has(key)) selectedByOrder.set(key, { encounterIndex, orderIndex, parameters: [] });
        selectedByOrder.get(key).parameters.push(input.dataset.parameter);
      });
      const selectedEncounters = patient.encounters.map((encounter, encounterIndex) => {
        const orders = (encounter.orders || []).map((order, orderIndex) => {
          const selection = selectedByOrder.get(encounterIndex + ':' + orderIndex);
          if (!selection) return null;
          const results = {};
          selection.parameters.forEach(parameter => { results[parameter] = order.results[parameter]; });
          return Object.assign({}, order, { results });
        }).filter(Boolean);
        return orders.length ? Object.assign({}, encounter, { orders }) : null;
      }).filter(Boolean);
      const reportPatient = Object.assign({}, patient, { encounters: selectedEncounters });
      closeCumulativeResultSelector();
      const markCumulativeDelivered = () => selectedEncounters.forEach(e =>
        markPrintedDelivered(printVisitIdOf(e), e.orders || [], 'print'));
      const opened = window.lcPrintPreviewOpen
        ? window.lcPrintPreviewOpen('cumulative',
            { patient: reportPatient, onPrint: markCumulativeDelivered })
        : window.lcPrintOpen('cumulative', { patient: reportPatient });
      if (opened && !window.lcPrintPreviewOpen) markCumulativeDelivered();
      if (!opened) {
        window.lcToast('Could not open print preview. Allow popups for LabCore and try again.', 'error');
        return;
      }
      if (window.auditLog) {
        auditLog('report.printed', {
          entity: 'patient', entityId: patient.id, patientId: patient.id,
          note: 'Cumulative report; selected ' + selected.length + ' result(s)'
        });
      }
    });
  }

  const choices = overlay.querySelector('#cumulativeResultChoices');
  let html = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">' +
    '<strong>' + esc(options.length) + ' validated result(s)</strong>' +
    '<span><button type="button" class="btn btn-sm" data-action="select-all">Select all</button> ' +
    '<button type="button" class="btn btn-sm" data-action="clear">Clear</button></span></div>';
  let previousEncounter = null;
  let previousOrder = null;
  options.forEach(option => {
    const encounterKey = option.encounterIndex;
    const orderKey = encounterKey + ':' + option.orderIndex;
    if (previousEncounter !== encounterKey) {
      html += '<div style="font-weight:700;padding:9px 4px;border-bottom:1px solid var(--lc-border)">' +
        esc(option.encounter.date || option.encounter.visitId || 'Encounter') + ' · ' +
        esc(option.encounter.visitId || '') + '</div>';
      previousEncounter = encounterKey;
      previousOrder = null;
    }
    if (previousOrder !== orderKey) {
      html += '<div style="font-weight:600;background:var(--lc-bg);padding:7px 10px;margin-top:5px">' +
        esc(option.order.item || 'Laboratory test') + '</div>';
      previousOrder = orderKey;
    }
    html += '<label style="display:flex;gap:8px;align-items:center;padding:6px 12px;border-bottom:1px solid #eee">' +
      '<input type="checkbox" data-result-option data-encounter-index="' + option.encounterIndex +
      '" data-order-index="' + option.orderIndex + '" data-parameter="' + esc(option.parameter) + '" checked>' +
      '<span>' + esc(option.parameter) + ': <strong>' + esc(option.result.value) + '</strong>' +
      (option.result.unit ? ' ' + esc(option.result.unit) : '') +
      (option.result.flag ? ' <span class="badge">' + esc(option.result.flag) + '</span>' : '') +
      '</span></label>';
  });
  choices.innerHTML = html;
  choices.querySelector('[data-action="select-all"]').addEventListener('click', () => {
    choices.querySelectorAll('[data-result-option]').forEach(input => { input.checked = true; });
  });
  choices.querySelector('[data-action="clear"]').addEventListener('click', () => {
    choices.querySelectorAll('[data-result-option]').forEach(input => { input.checked = false; });
  });
  overlay.classList.add('active');
}

function closeCumulativeResultSelector() {
  const overlay = document.getElementById('cumulativeResultSelector');
  if (overlay) overlay.classList.remove('active');
}

function showAdvancedSearch() { document.getElementById('advancedSearchModal').classList.add('active'); }
function applyAdvancedSearch() {
  const dateFrom = document.getElementById('searchDateFrom').value;
  const dateTo = document.getElementById('searchDateTo').value;
  const department = document.getElementById('searchDepartment').value;
  const priority = document.getElementById('searchPriority').value;
  const status = document.getElementById('searchStatus').value;
  const flag = document.getElementById('searchFlag').value;
  let filtered = cases.filter(matchesStage);
  if (dateFrom) filtered = filtered.filter(c => c.receivedAt >= dateFrom);
  if (dateTo) filtered = filtered.filter(c => c.receivedAt <= dateTo);
  if (department) filtered = filtered.filter(c => c.orders.some(o => o.department === department));
  if (priority) filtered = filtered.filter(c => c.orders.some(o => o.priority === priority));
  if (status) filtered = filtered.filter(c => c.orders.some(o => o.resultStatus === status));
  if (flag) filtered = filtered.filter(c => c.orders.some(o => {
    if (!o.results) return false;
    return Object.values(o.results).some(r => r.flag === flag);
  }));
  const body = document.getElementById("worklistBody");
  if (!filtered.length) {
    body.innerHTML = '<tr><td colspan="8" class="empty">No cases match the filters.</td></tr>';
    return;
  }
  renderFilteredWorklist(filtered);
  document.getElementById('advancedSearchModal').classList.remove('active');
  window.lcToast('Applied ' + filtered.length + ' results', 'info');
}
function clearAdvancedSearch() {
  ['searchDateFrom','searchDateTo','searchDepartment','searchPriority','searchStatus','searchFlag']
    .forEach(id => document.getElementById(id).value = '');
  renderWorklist();
  document.getElementById('advancedSearchModal').classList.remove('active');
}
function renderFilteredWorklist(data) {
  const body = document.getElementById("worklistBody");
  body.innerHTML = data.map(c => {
    const realIdx = cases.findIndex(x =>
      x.patientId === c.patientId && x.visitId === c.visitId && x.specimenId === c.specimenId);
    const showAmendments = canSeeAmendmentHistory();
const tags = [...new Set(c.orders.map(o => o.item))].map(function (name) {
  const matchingOrders = c.orders.filter(o => o.item === name);
  const amendmentCount = matchingOrders.reduce(function (sum, o) {
    return sum + (Array.isArray(o.amendments) ? o.amendments.length : 0);
  }, 0);
  let tag = '<span class="tag">' + esc(name) + '</span>';
  if (showAmendments && amendmentCount > 0) {
    tag += ' <span class="tag" style="background:#FBF0DA;color:#9a5b00;border-color:#e0b566;font-weight:700;" title="' +
      amendmentCount + ' amendment(s) recorded">🔄 ' + amendmentCount + '</span>';
  }
  return tag;
}).join("");
    return "<tr>" +
      "<td><strong>" + esc(c.specimenId) + "</strong></td>" +
      "<td><div style=\"font-weight:700\">" + esc(c.patientName) + "</div>" +
      "<div style=\"font-size:10px;color:#8a96a0\">" + esc(c.patientId) + " · " + esc(c.sex || "") + "</div></td>" +
      "<td>" + esc(c.visitId) + "</td>" +
      "<td><div class=\"tags\">" + tags + "</div></td>" +
      "<td>" + esc(c.receivedAt) + "</td>" +
      "<td>" + badge(c.overall) + "</td>" +
      "<td><button class=\"btn btn-sm\" onclick=\"openPatientProfile('" + String(c.patientId).replace(/'/g, "\\'") + "')\">Profile</button> " +
      "<button class=\"btn btn-primary btn-sm\" onclick=\"openPanelList(" + realIdx + ")\">" + actionLabel(c) + "</button>" +
      (c.overall === RESULT_STAGES.VALIDATED ?
        ' <button class="btn btn-success btn-sm" onclick="openFinalReport(' + realIdx + ')">Final Report</button>' : "") +
      "</td></tr>";
  }).join("");
}

function openBatchEntry() {
  if (!currentCase) { window.lcToast('No case selected', 'warning'); return; }
  const content = document.getElementById('batchEntryContent');
  const pending = currentCase.orders.filter(o =>
    o.resultStatus === RESULT_STAGES.AWAITING || o.resultStatus === RESULT_STAGES.REJECTED);
  if (!pending.length) { window.lcToast('No pending results to enter', 'warning'); return; }
  let html = '<div style="overflow-x:auto;"><table class="result-table"><thead><tr><th>Panel</th><th>Parameter</th><th>Result</th><th>Unit</th><th>Reference</th></tr></thead><tbody>';
  pending.forEach(o => {
    const instrument = o.instrument || o.analyser || null;
    const params = getParametersForOrder(o.item);
    params.forEach(p => {
      const range = getReferenceRange(o.item, p.name, currentCase.dob, currentCase.sex, instrument);
      const saved = (o.results || {})[p.name] || {};
      let options = range.options || null;
      if (!options && (p.possibleValues || range.possibleValues)) {
        const poss = p.possibleValues || range.possibleValues;
        const normals = (p.normalValues || range.normalValues || []).map(x => String(x).toLowerCase());
        options = (Array.isArray(poss) ? poss : String(poss).split(","))
          .map(v => String(v).trim()).filter(Boolean)
          .map(v => ({ value: v, role: normals.includes(String(v).toLowerCase()) ? 'normal'
            : (/invalid|indeterminate/i.test(v) ? 'neutral' : 'abnormal') }));
      }
      const isQual = isQualitativeResult(p, range);
      let cell;
      const orderIdAttr = 'data-order-id="' + esc(o.id || '') + '"';
      if (isQual && options && options.length) {
        const safeId = 'batch-qual-' + String(o.id || o.item).replace(/\W+/g,'_') + '-' + p.name.replace(/\W+/g,'_');
        cell = '<input type="text" class="result-input" list="' + safeId + '" style="width:120px;" data-panel="' + esc(o.item) + '" ' + orderIdAttr + ' data-param="' + esc(p.name) + '" value="' + esc(saved.value || '') + '" placeholder="Type or pick…">' +
          '<datalist id="' + safeId + '">' +
          options.map(op => '<option value="' + esc(op.value) + '">' +
            (range.flaggingEnabled === false ? '' : (op.role === 'normal' ? '✓ normal' : op.role === 'abnormal' ? (op.flag || 'abnormal') : 'no flag')) +
            '</option>').join('') +
          '</datalist>';
      } else {
        cell = '<input type="text" class="result-input" style="width:120px;" data-panel="' + esc(o.item) + '" ' + orderIdAttr + ' data-param="' + esc(p.name) + '" value="' + esc(saved.value || '') + '" placeholder="Enter result">';
      }
      html += `<tr><td>${esc(o.item)}${instrument ? ' <span class="inst-hint">🔬 ' + esc(instrument) + '</span>' : ''}</td>
        <td><strong>${esc(p.name)}</strong></td>
        <td>${cell}</td>
        <td>${esc(p.unit || '—')}</td>
        <td>${esc(range.text)}</td></tr>`;
    });
  });
  html += '</tbody></table></div><div style="margin-top:10px;font-size:11px;color:var(--lc-muted);">Enter all results, then click "Save All" to save them at once.</div>';
  content.innerHTML = html;
  document.getElementById('batchEntryModal').classList.add('active');
}
async function saveBatchResults() {
  const inputs = document.querySelectorAll('#batchEntryContent .result-input');
  let saved = 0;
  let invalidInput = null;
  const pendingOrders = new Map();
  inputs.forEach(input => {
    input.classList.remove('lc-input-error');
    input.removeAttribute('aria-invalid');
    input.removeAttribute('title');
    const panel = input.dataset.panel;
    const param = input.dataset.param;
    const value = input.value.trim();
    if (!value) return;
    const sourceOrder = currentCase.orders.find(o =>
      input.dataset.orderId ? o.id === input.dataset.orderId : o.item === panel);
    if (!sourceOrder || ![
      RESULT_STAGES.AWAITING, RESULT_STAGES.DRAFT, RESULT_STAGES.PRELIM, RESULT_STAGES.REJECTED
    ].includes(sourceOrder.resultStatus)) return;
    const instrument = sourceOrder.instrument || sourceOrder.analyser || null;
    const range = getReferenceRange(panel, param, currentCase.dob, currentCase.sex, instrument);
    const params = getParametersForOrder(panel);
    const pCfg = params.find(p => p.name === param) || {};
    if (!isValidQuantitativeValue(value, pCfg, range)) {
      invalidInput = input;
      return;
    }
    const orderKey = sourceOrder.id || panel;
    let order = pendingOrders.get(orderKey);
    if (!order) {
      order = JSON.parse(JSON.stringify(sourceOrder));
      pendingOrders.set(orderKey, order);
    }
    if (!order.results) order.results = {};
    const batchMode = range.mode === 'dual'
      ? (window.lcResultValues && window.lcResultValues.isNumericResult(value) ? 'numeric' : 'coded')
      : (range.mode || 'numeric');
    const flag = computeFlag(value, range, Object.assign({}, pCfg, { _dualMode: batchMode }));
    order.results[param] = { value, unit: batchMode === 'coded' ? '' : ((order.results[param] && order.results[param].unit) || pCfg.unit || ''), flag: flag.code || '', refText: range.text, mode: batchMode };
    if (sourceOrder.resultStatus === RESULT_STAGES.AWAITING || sourceOrder.resultStatus === RESULT_STAGES.REJECTED) {
      order.resultStatus = RESULT_STAGES.DRAFT;
      order.status = RESULT_STAGES.DRAFT;
    }
    saved++;
  });
  if (invalidInput) {
    invalidInput.classList.add('lc-input-error');
    invalidInput.focus();
    window.lcToast('Enter a valid numeric result for ' + invalidInput.dataset.param + ' (a number like 30,000, or >=30,000 / <0.5 style)', 'error');
    return;
  }
  if (!saved) { window.lcToast('No results to save', 'warning'); return; }
  for (const [key, updatedOrder] of pendingOrders) {
    const sourceOrder = currentCase.orders.find(o => (o.id || o.item) === key);
    const res = await persistOrderUpdate(() => {}, sourceOrder, updatedOrder);
    if (res === 'waiting') { waitingSyncToast('These batch results'); return; }
    if (!res) return;
  }
  document.getElementById('batchEntryModal').classList.remove('active');
  window.lcToast(saved + ' result(s) saved on the server.', 'success', { title: 'Results saved' });
  renderWorklist();
}

function openQRModal(patientId, patientName) {
  const container = document.getElementById('qrCodeContainer');
  container.innerHTML = '';
  const qrData = JSON.stringify({ patientId, name: patientName, timestamp: new Date().toISOString() });
  try {
    new QRCode(container, { text: qrData, width: 150, height: 150, colorDark: "#1a1a2e", colorLight: "#ffffff", correctLevel: QRCode.CorrectLevel.H });
  } catch(e) { container.innerHTML = '<div style="font-size:11px;color:var(--lc-muted);">QR failed</div>'; }
  document.getElementById('qrVerificationResult').innerHTML = '';
  document.getElementById('qrScanInput').value = '';
  document.getElementById('qrModal').classList.add('active');
}
function verifyQRCode() {
  const input = document.getElementById('qrScanInput').value.trim();
  const result = document.getElementById('qrVerificationResult');
  if (!input) { result.innerHTML = '<div style="color:var(--lc-red);font-weight:700;">Please enter data</div>'; return; }
  try {
    const data = JSON.parse(input);
    if (data.patientId && data.name) {
      result.innerHTML = '<div style="color:var(--lc-green);font-weight:700;">✅ Verified: ' + esc(data.name) + '</div>';
      openPatientProfile(data.patientId);
      document.getElementById('qrModal').classList.remove('active');
    } else {
      result.innerHTML = '<div style="color:var(--lc-red);font-weight:700;">❌ Invalid QR data</div>';
    }
  } catch(e) {
    const patients = window.lcMemPatients();
    const p = patients.find(x => x.id === input || (x.fullName || '').toLowerCase().includes(input.toLowerCase()));
    if (p) {
      result.innerHTML = '<div style="color:var(--lc-green);font-weight:700;">✅ Verified: ' + esc(p.fullName) + '</div>';
      openPatientProfile(p.id);
      document.getElementById('qrModal').classList.remove('active');
    } else {
      result.innerHTML = '<div style="color:var(--lc-red);font-weight:700;">❌ No patient found</div>';
    }
  }
}
function openShareModal() {
  if (!currentCase) { window.lcToast('No case selected', 'warning'); return; }
  document.getElementById('shareMessage').value = '';
  document.getElementById('shareModal').classList.add('active');
}
function sendShareRequest() {
  const doctor = document.getElementById('shareDoctor').value;
  const message = document.getElementById('shareMessage').value.trim();
  if (!doctor) { window.lcToast('Select a doctor', 'warning'); return; }
  const rec = { doctor, message: message || 'No message provided', sharedAt: new Date().toISOString(),
    sharedBy: CURRENT_USER, patientId: currentCase.patientId, patientName: currentCase.patientName, visitId: currentCase.visitId };
  const shares = JSON.parse(localStorage.getItem('labcore_shares') || '[]');
  shares.push(rec);
  localStorage.setItem('labcore_shares', JSON.stringify(shares));
  document.getElementById('shareModal').classList.remove('active');
  window.lcToast('Results shared with ' + doctor, 'success');
}
function promptHistoryGraph(patientId, panelName) {
  const params = getParametersForOrder(panelName);
  if (!params.length) {
    window.lcToast('No parameters configured for this panel', 'warning');
    return;
  }
  if (params.length === 1) {
    showHistoryGraph(patientId, params[0].name, panelName);
    return;
  }
  var msg = "Which analyte do you want to see the trend for?\n\n";
  params.forEach((p, i) => { msg += (i + 1) + ". " + p.name + "\n"; });
  msg += "\nEnter the number (e.g. 1):";
  var choice = prompt(msg);
  if (!choice) return;
  var idx = parseInt(choice, 10) - 1;
  if (isNaN(idx) || idx < 0 || idx >= params.length) {
    window.lcToast('Invalid selection', 'error');
    return;
  }
  showHistoryGraph(patientId, params[idx].name, panelName);
}

function showHistoryGraph(patientId, testName) {
  const patients = window.lcMemPatients();
  const patient = patients.find(p => p.id === patientId);
  if (!patient) { window.lcToast('Patient not found', 'error'); return; }
  let results = [];
  (patient.encounters || []).forEach(enc => {
    (enc.orders || []).forEach(o => {
      if (o.type === "Laboratory" && o.item === testName && o.results) {
        Object.entries(o.results).forEach(([param, r]) => {
          var parsedHist = window.lcResultValues
            ? window.lcResultValues.parseNumericResult(r.value) : null;
          if (parsedHist && !parsedHist.censored) {
            results.push({ value: parsedHist.value, date: enc.date || enc.createdAt || new Date().toISOString(), flag: r.flag || '', unit: r.unit || '' });
          }
        });
      }
    });
  });
  results.sort((a, b) => new Date(a.date) - new Date(b.date));
  if (results.length < 2) { window.lcToast('Need at least 2 results for a trend', 'warning'); return; }
  document.getElementById('historyGraphSub').textContent = patient.fullName + ' · ' + testName + ' · ' + results.length + ' results';
  window.__lcHistoryExport = { patientName: patient.fullName, patientId: patientId, testName: testName, results: results };
  setTimeout(() => {
    const ctx = document.getElementById('historyChart').getContext('2d');
    if (historyChart) historyChart.destroy();
    historyChart = new Chart(ctx, {
      type: 'line',
      data: {
        labels: results.map(r => new Date(r.date).toLocaleDateString()),
        datasets: [{ label: testName, data: results.map(r => r.value),
          borderColor: '#0E6B61', backgroundColor: 'rgba(14,107,97,0.1)', borderWidth: 2,
          pointBackgroundColor: results.map(r => {
            if (r.flag === 'LL' || r.flag === 'HH') return '#c0392b';
            if (r.flag === 'L' || r.flag === 'H') return '#9A6200';
            return '#2ecc71';
          }), pointRadius: 5, tension: 0.3 }]
      },
      options: { responsive: true, maintainAspectRatio: false }
    });
    const values = results.map(r => r.value);
    const mean = values.reduce((a,b) => a+b, 0) / values.length;
    const sorted = [...values].sort((a,b) => a-b);
    const median = sorted[Math.floor(sorted.length/2)];
    document.getElementById('historyStats').innerHTML =
      `<div class="dashboard-card"><div class="label">Mean</div><div class="number" style="font-size:20px;">${mean.toFixed(2)}</div></div>
       <div class="dashboard-card"><div class="label">Median</div><div class="number" style="font-size:20px;">${median.toFixed(2)}</div></div>
       <div class="dashboard-card"><div class="label">Min</div><div class="number" style="font-size:20px;">${Math.min(...values).toFixed(2)}</div></div>
       <div class="dashboard-card"><div class="label">Max</div><div class="number" style="font-size:20px;">${Math.max(...values).toFixed(2)}</div></div>`;
  }, 100);
  ['entryModal','panelModal','patientFinderModal','patientProfileModal',
   'auditModal','reportModal','analyserModal','batchEntryModal','qrModal',
   'shareModal','deliveryModal','manageDeliveriesModal','qcModal','statsModal',
   'advancedSearchModal'].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.classList.remove('active');
  });
  document.getElementById('historyGraphModal').classList.add('active');
}
function validateResultInput(input) {
  const value = input.value.trim();
  const param = input.dataset.param;
  if (!value) {
    input.classList.remove('lc-input-success', 'lc-input-error', 'lc-input-warning');
    input.removeAttribute('aria-invalid');
    input.removeAttribute('title');
    return;
  }
  const instrument = getCurrentInstrument();
  const range = getReferenceRange(currentPanelKey, param, currentCase.dob, currentCase.sex, instrument);
  const params = getParametersForOrder(currentPanelKey);
  const pCfg = params.find(p => p.name === param) || {};
  if (!isValidQuantitativeValue(value, pCfg, range)) {
    input.classList.remove('lc-input-success', 'lc-input-warning');
    input.classList.add('lc-input-error');
    input.setAttribute('aria-invalid', 'true');
    input.title = 'Enter a number (commas allowed, e.g. 30,000), or >=30,000 / <0.5 style';
    return;
  }
  input.removeAttribute('aria-invalid');
  input.removeAttribute('title');
  const flag = computeFlag(value, range, pCfg);
  input.classList.remove('lc-input-success', 'lc-input-error', 'lc-input-warning');
   if (flag.code === 'N') input.classList.add('lc-input-success');
  else if (flag.abnormal) input.classList.add('lc-input-error');
  else if (flag.code === 'L' || flag.code === 'H') input.classList.add('lc-input-warning');
  else if (flag.code === 'LL' || flag.code === 'HH') input.classList.add('lc-input-error');
}
function currentOrderIdForPanel() {
  if (!currentCase || !currentPanelKey) return null;
  var order = currentCase.orders.find(function (o) { return o.item === currentPanelKey; });
  return order ? order.id : null;
}
function onResultChange(i) {
  const input = document.getElementById("res-" + i);
  if (input) validateResultInput(input);
  updateFlagDisplay(i);
  checkCriticalForRow(i);
  if (input && input.value.trim() && window.lcResultValues &&
      window.lcResultValues.parseNumericResult(input.value) &&
      !window.lcResultValues.parseNumericResult(input.value).censored) {
    const param = input.dataset.param;
    const dr = checkDelta(currentCase.patientId, param, input.value, currentCase, currentOrderIdForPanel());
    const deltaCell = input.closest('tr').querySelector('td:last-child');
    if (deltaCell) {
      if (dr) {
        const dir = dr.direction === 'up' ? '↑' : '↓';
        deltaCell.innerHTML = `<span class="badge badge-delta" style="font-size:9px;">${dir} ${Math.round(Math.abs(dr.changePercent))}%</span>`;
      } else deltaCell.innerHTML = '';
    }
  }
}


function updateFlagDisplay(i) {
  const input = document.getElementById("res-" + i);
  if (!input || !currentCase || !currentPanelKey) return;
  const param = input.dataset.param;
  const instrument = getCurrentInstrument();
  const range = getReferenceRange(currentPanelKey, param, currentCase.dob, currentCase.sex, instrument);
  const params = getParametersForOrder(currentPanelKey);
  const pCfg = params.find(p => p.name === param) || {};
  const mode = range.mode || (isQualitativeResult(pCfg, range) ? 'coded' : 'numeric');

  // --- DUAL: delegate to the engine with the analyst's explicit mode ---
  if (mode === 'dual') {
    const chosen = input.dataset.mode === 'coded' || input.dataset.mode === 'numeric'
      ? input.dataset.mode : null;
    const el = document.getElementById("flag-" + i);
    if (!chosen) {
      if (el) { el.textContent = "—"; el.className = "flag flag-none"; }
      return;
    }
    const paramShape = {
      resultMode: 'dual',
      primaryMode: range.primaryMode,
      unit: range.unit,
      min: range.numericRange && range.numericRange.min,
      max: range.numericRange && range.numericRange.max,
      criticalLow: range.numericRange && range.numericRange.criticalLow,
      criticalHigh: range.numericRange && range.numericRange.criticalHigh,
      codedOptions: range.codedOptions
    };
    const f = window.lcDualMode.flag(paramShape, chosen, input.value);
    if (el) { el.textContent = f.code || "—"; el.className = "flag " + f.cls; }
    if (chosen === 'numeric') {
      if (f.abnormal) {
        input.style.color = '#B3261E';
        input.style.fontWeight = '700';
        input.style.borderColor = '#B3261E';
      } else {
        input.style.color = '';
        input.style.fontWeight = '';
        input.style.borderColor = '';
      }
    } else {
      input.style.color = f.code === 'N' ? '#2B7A4B' : f.code === 'A' ? '#B3261E' : '';
      input.style.fontWeight = f.code ? '700' : '';
      input.style.borderColor = '';
    }
    return;
  }

  // Non-dual: unchanged behaviour
  const flag = computeFlag(input.value, range, pCfg);
  const el = document.getElementById("flag-" + i);
  if (el) { el.textContent = flag.code || "—"; el.className = "flag " + flag.cls; }

  if (mode === 'coded' || mode === 'freeText') {
    input.style.color = flag.code === 'N' ? '#2B7A4B'
                      : flag.code === 'A' ? '#B3261E'
                      : '';
    input.style.fontWeight = flag.code ? '700' : '';
    input.style.borderColor = '';
  } else {
    if (flag.abnormal) {
      input.style.color = '#B3261E';
      input.style.fontWeight = '700';
      input.style.borderColor = '#B3261E';
    } else {
      input.style.color = '';
      input.style.fontWeight = '';
      if (!input.placeholder || input.placeholder.indexOf('No options') < 0) {
        input.style.borderColor = '';
      }
    }
  }
}
/* =========================================================
   MANUAL CRITICAL FLAG
   Lets the analyst flag any value as critical, regardless of
   whether it crosses the configured criticalLow/criticalHigh
   thresholds. Fires the same alert modal as auto-detected
   criticals, and records the reason in the audit trail.

   The doctor alert (critical_alerts row) is created by the
   backend whenever the order is saved with a manualCritical
   flag set — for BOTH the doctor-requested and walk-in paths.
   Walk-ins (no requesting doctor) land as 'unassigned' for
   lab routing. See utils/critical-alerts.js on the backend.
   ========================================================= */
function toggleManualCritical(i) {
  if (!currentCase || !currentPanelKey) return;
  var params = getParametersForOrder(currentPanelKey);
  var p = params[i];
  if (!p) return;
  var order = currentCase.orders.find(function (o) { return o.item === currentPanelKey; });
  if (!order) return;

  var el = document.getElementById('res-' + i);
  if (!el || !el.value.trim()) {
    window.lcToast('Enter a value before flagging it as critical', 'warning');
    return;
  }

  order.results = order.results || {};
  var entry = order.results[p.name] || {};
  var wasCritical = !!entry.manualCritical;

  if (wasCritical) {
    // ---------- Remove manual critical flag ----------
    delete entry.manualCritical;
    delete entry.manualCriticalBy;
    delete entry.manualCriticalAt;
    delete entry.manualCriticalReason;
    var range = getReferenceRange(
      currentPanelKey, p.name, currentCase.dob, currentCase.sex, getCurrentInstrument()
    );
    var autoFlag = computeFlag(el.value, range, p);
    entry.flag = autoFlag.code || '';
    order.results[p.name] = entry;

    if (window.auditLog) {
      auditLog('critical.manual_unflagged', {
        entity: 'order',
        entityId: order.item + '@' + currentCase.visitId,
        patientId: currentCase.patientId,
        visitId: currentCase.visitId,
        panel: currentPanelKey,
        test: p.name,
        note: 'Manual critical flag removed by ' + CURRENT_USER
      });
    }
    window.lcToast('Manual critical flag removed from ' + p.name, 'info');
    openPanelEntry(currentPanelKey);
    return;
  }

  // ---------- Apply manual critical flag ----------
  var reason = prompt(
    'Flag ' + p.name + ' = ' + el.value + ' as CRITICAL?\n\n' +
    'Reason (optional, but recommended — e.g. "patient symptomatic", "known CKD"):',
    ''
  );
  if (reason === null) return;

  entry.manualCritical = true;
  entry.manualCriticalBy = CURRENT_USER;
  entry.manualCriticalAt = new Date().toISOString();
  entry.manualCriticalReason = (reason || '').trim();
  entry.flag = 'HH';
  entry.value = el.value.trim();
  entry.unit = p.unit || '';
  entry.refText = (order.results[p.name] && order.results[p.name].refText) || '';
  order.results[p.name] = entry;

  showCriticalAlert(
    p.name,
    el.value.trim(),
    { code: 'HH', cls: 'flag-HH' },
    { text: 'Manually flagged as critical by ' + CURRENT_USER +
            (entry.manualCriticalReason ? ' — ' + entry.manualCriticalReason : '') }
  );

  if (window.auditLog) {
    auditLog('critical.manually_flagged', {
      entity: 'order',
      entityId: order.item + '@' + currentCase.visitId,
      patientId: currentCase.patientId,
      visitId: currentCase.visitId,
      panel: currentPanelKey,
      test: p.name,
      after: { value: el.value.trim(), flag: 'HH', reason: entry.manualCriticalReason },
      note: 'Manual critical flag applied by ' + CURRENT_USER
    });
  }
  window.lcToast(p.name + ' = ' + el.value.trim() + ' is flagged critical. Save the result so the clinician follow-up alert is created.', 'critical', { title: 'Critical result flagged', persistent: false, duration: 9000 });
  openPanelEntry(currentPanelKey);
}

/* =========================================================
   VIEW REJECTION — modal showing the pre-rejection snapshot
   ========================================================= */
function viewRejection(caseIndex, orderKey) {
  var c = cases[Number(caseIndex)];
  if (!c) { window.lcToast('Case not found', 'error'); return; }
  var order = c.orders.find(function (o) {
    return (o.id && o.id === orderKey) || o.item === orderKey;
  });
  if (!order) { window.lcToast('Order not found', 'error'); return; }

  var snap = order.rejectedSnapshot || null;
  var snapResults = snap ? (snap.results || {}) : (order.results || {});
  var snapKeys = Object.keys(snapResults);
  var rowsHtml = snapKeys.length
    ? snapKeys.map(function (param) {
        var r = snapResults[param] || {};
        var flag = r.flag ? ' <span class="badge badge-reject">' + esc(r.flag) + '</span>' : '';
        return '<tr><td><strong>' + esc(param) + '</strong></td>' +
               '<td>' + esc(r.value != null ? r.value : '—') + flag + '</td>' +
               '<td>' + esc(r.unit || '—') + '</td>' +
               '<td>' + esc(r.refText || '—') + '</td></tr>';
      }).join('')
    : '<tr><td colspan="4" style="text-align:center;color:#8A869C;padding:14px">No values were entered before rejection.</td></tr>';

  var modal = document.getElementById('rejectionModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'rejectionModal';
    modal.className = 'modal-overlay';
    modal.innerHTML =
      '<div class="modal modal-sm">' +
        '<div class="modal-header">' +
          '<div><h2 id="rejModalTitle">Rejected Result</h2><p id="rejModalSub"></p></div>' +
          '<button class="modal-close" onclick="document.getElementById(\'rejectionModal\').classList.remove(\'active\')">×</button>' +
        '</div>' +
        '<div class="modal-body" id="rejModalBody"></div>' +
        '<div class="modal-footer">' +
          '<button class="btn btn-primary" id="rejModalReenter">Re-enter Results</button>' +
          '<button class="btn" onclick="document.getElementById(\'rejectionModal\').classList.remove(\'active\')">Close</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modal);
  }

  var reenterButton = document.getElementById('rejModalReenter');
  if (reenterButton) {
    reenterButton.onclick = function () { resumeRejectedOrder(caseIndex, order.id || order.item); };
  }
  document.getElementById('rejModalTitle').textContent = 'Rejected — ' + order.item;
  document.getElementById('rejModalSub').textContent = c.patientName + ' · ' + c.patientId + ' · ' + c.visitId;

  var body = '';
  body += '<div style="background:#FBE9E7;border:1px solid #f0c0c0;color:#8C1C16;padding:10px 14px;border-radius:6px;font-size:12px;margin-bottom:14px">' +
            '<strong>Rejection reason:</strong> ' + esc((snap && snap.rejectReason) || order.rejectReason || '—') +
            '<br><strong>Rejected by:</strong> ' + esc((snap && snap.rejectedBy) || order.rejectedBy || '—') +
            ' · ' + (((snap && snap.rejectedAt) || order.rejectedAt) ? new Date((snap && snap.rejectedAt) || order.rejectedAt).toLocaleString() : '—') +
          '</div>';
  if (snap) {
    body += '<div style="font-size:11px;color:#5F5B75;margin-bottom:6px">Values at the moment of rejection:</div>';
  } else {
    body += '<div style="font-size:11px;color:#9A6200;margin-bottom:6px">No snapshot stored (order was rejected before the snapshot feature was added). Showing current values.</div>';
  }
  body += '<table class="order-table" style="width:100%;border-collapse:collapse;font-size:12px">' +
          '<thead><tr><th style="text-align:left;padding:8px 10px;background:#f5f7f9;font-size:10px;color:#66737e;border-bottom:1px solid var(--lc-border)">Parameter</th>' +
          '<th style="text-align:left;padding:8px 10px;background:#f5f7f9;font-size:10px;color:#66737e;border-bottom:1px solid var(--lc-border)">Value</th>' +
          '<th style="text-align:left;padding:8px 10px;background:#f5f7f9;font-size:10px;color:#66737e;border-bottom:1px solid var(--lc-border)">Unit</th>' +
          '<th style="text-align:left;padding:8px 10px;background:#f5f7f9;font-size:10px;color:#66737e;border-bottom:1px solid var(--lc-border)">Reference</th></tr></thead>' +
          '<tbody>' + rowsHtml + '</tbody></table>';
  if (snap && snap.panelComment) {
    body += '<div style="margin-top:12px;background:#F8F7FB;border-left:3px solid var(--lc-blue);padding:8px 12px;border-radius:4px;font-size:12px"><strong>Panel comment at rejection:</strong> ' + esc(snap.panelComment) + '</div>';
  }

  document.getElementById('rejModalBody').innerHTML = body;
  modal.classList.add('active');
}

function resumeRejectedOrder(caseIndex, orderKey) {
  const c = cases[Number(caseIndex)];
  if (!c) { window.lcToast('Case not found', 'error'); return; }
  const order = c.orders.find(item => item.id === orderKey || item.item === orderKey);
  if (!order || order.resultStatus !== RESULT_STAGES.REJECTED) {
    window.lcToast('Rejected order not found', 'error');
    return;
  }
  currentCase = c;
  document.getElementById('rejectionModal').classList.remove('active');
  setStage('entry');
  openPanelEntry(order.item);
}

function checkCriticalForRow(i) {
  const input = document.getElementById("res-" + i);
  if (!input || !currentCase || !currentPanelKey) return;
  const param = input.dataset.param;
  const instrument = getCurrentInstrument();
  const range = getReferenceRange(currentPanelKey, param, currentCase.dob, currentCase.sex, instrument);
  const params = getParametersForOrder(currentPanelKey);
  const pCfg = params.find(p => p.name === param) || {};

  // DUAL: only fire critical for the numeric branch with LL/HH
  if (range.mode === 'dual') {
    const chosen = input.dataset.mode;
    if (chosen !== 'numeric') return;
    const paramShape = {
      resultMode: 'dual',
      primaryMode: range.primaryMode,
      unit: range.unit,
      min: range.numericRange && range.numericRange.min,
      max: range.numericRange && range.numericRange.max,
      criticalLow: range.numericRange && range.numericRange.criticalLow,
      criticalHigh: range.numericRange && range.numericRange.criticalHigh,
      codedOptions: range.codedOptions
    };
    const f = window.lcDualMode.flag(paramShape, chosen, input.value);
    if ((f.code === 'LL' || f.code === 'HH') && input.value !== '') {
      const already = ackedCriticals[param];
      if (!already || already.value !== input.value) {
        // Build a minimal range descriptor the existing showCriticalAlert
        // accepts — it only needs .text, so pass the dual reference text.
        showCriticalAlert(
          param, input.value, f,
          { text: window.lcDualMode.referenceText(paramShape, chosen) }
        );
      }
    }
    return;
  }

  // Non-dual: unchanged
  const flag = computeFlag(input.value, range, pCfg);
  if ((flag.code === "LL" || flag.code === "HH") && input.value !== "") {
    const already = ackedCriticals[param];
    if (!already || already.value !== input.value) showCriticalAlert(param, input.value, flag, range);
  }
}
function showCriticalAlert(param, value, flag, range) {
  const entry = { param, value, flag, range };
  // B2: never drop a second critical. Queue every distinct one and
  // show them one at a time until each is acknowledged.
  const dup = pendingCriticalQueue.some(e => e.param === param && String(e.value) === String(value));
  if (!dup) pendingCriticalQueue.push(entry);
  if (!document.getElementById("criticalOverlay").classList.contains("active")) {
    displayCritical(pendingCriticalQueue[0]);
  }
}

function displayCritical(entry) {
  document.getElementById("critParam").textContent = entry.param;
  document.getElementById("critValue").textContent = entry.value;
  document.getElementById("critRange").textContent = entry.range.text || "—";
  document.getElementById("critFlag").innerHTML =
    '<span class="flag ' + entry.flag.cls + '">' + entry.flag.code + "</span>";
  if (!pendingCriticalQueue.length) pendingCriticalQueue.push(entry);
  const more = pendingCriticalQueue.length - 1;
  if (more > 0) {
    document.getElementById("critParam").textContent =
      entry.param + '  (' + more + ' more critical result' + (more === 1 ? '' : 's') + ' waiting)';
  }
  document.getElementById("criticalOverlay").classList.add("active");
}
function nextCriticalOrClose() {
  if (pendingCriticalQueue.length) { displayCritical(pendingCriticalQueue[0]); // next critical, not dropped
    return; }
  document.getElementById("criticalOverlay").classList.remove("active");
  if (pendingAfterAckTransition) {
    var next = pendingAfterAckTransition;
    pendingAfterAckTransition = null;
    afterTransition(next);
  }
}
/* "Save result first" — defer the acknowledgement until the typed
   value is saved, then saveResults re-prompts. Also the escape hatch
   for any acknowledgement failure: never trap the analyst. */
function deferCriticalAck() {
  const item = pendingCriticalQueue.shift();
  if (item) {
    deferredCriticalAcks = deferredCriticalAcks.filter(function (d) {
      return !(d.param === item.param && d.visitId === (currentCase && currentCase.visitId) &&
        d.panelKey === currentPanelKey);
    });
    deferredCriticalAcks.push(Object.assign({}, item, {
      visitId: currentCase ? currentCase.visitId : null, panelKey: currentPanelKey
    }));
    // Lets the save proceed; filtered out of the order payload so it
    // is never recorded as a real acknowledgement.
    ackedCriticals[item.param] = { value: item.value, deferred: true };
    window.lcToast('Save the result first (Save draft or Submit) — you will be asked to acknowledge the critical ' +
      item.param + ' value straight after saving.', 'warning');
  }
  nextCriticalOrClose();
}
async function acknowledgeCritical() {
  const item = pendingCriticalQueue[0];
  if (item) {
    // Persist server-side first: the popup must not return after refresh,
    // navigation or re-login. Only the exact value is acknowledged; a
    // changed value re-alerts. If saving fails, keep the popup open.
    const order = currentCase && currentPanelKey
      ? currentCase.orders.find(o => o.item === currentPanelKey) : null;
    if (order && order.id && window.lcApiFetch) {
      try {
        const saved = await window.lcApiFetch(
          '/encounters/' + encodeURIComponent(currentCase.visitId) +
          '/orders/' + encodeURIComponent(order.id) + '/critical-ack',
          { method: 'POST', body: JSON.stringify({ param: item.param, value: item.value }) });
        if (saved && saved.waitingToSync) {
          // Queued offline is not acknowledged on the server yet:
          // keep the alert open and do not mark it seen.
          window.lcToast('The acknowledgement is queued on this device and has not reached the server. Reconnect, then tap Seen again.',
            'warning', { title: 'Waiting to sync', dedupeKey: 'waiting-to-sync' });
          return;
        }
        if (saved && saved.criticalAcks) order.criticalAcks = saved.criticalAcks;
      } catch (e) {
        if (e && (e.status === 409 ||
            (e.data && e.data.error === 'critical_value_not_current'))) {
          // Freshly typed, not yet saved: defer instead of looping.
          deferCriticalAck();
          return;
        }
        window.lcToast('Could not save the acknowledgement. Check the connection and try again, or choose "Save result first".', 'error');
        return;
      }
    }
    pendingCriticalQueue.shift();
    ackedCriticals[item.param] = { value: item.value, by: CURRENT_USER, at: new Date().toISOString() };
    if (order) {
      order.criticalAcks = Object.assign({}, order.criticalAcks || {}, {
        [item.param]: ackedCriticals[item.param]
      });
    }

    if (window.auditLog) {
      auditLog('critical.acked', {
        entity: 'order',
        entityId: currentPanelKey + '@' + (currentCase ? currentCase.visitId : ''),
        patientId: currentCase ? currentCase.patientId : null,
        visitId: currentCase ? currentCase.visitId : null,
        note: 'Seen by laboratory staff: ' + item.param + ' = ' + item.value + '. Critical follow-up marked acknowledged.'
      });
    }
  }
  if (typeof refreshCritBanner === 'function') refreshCritBanner();
  nextCriticalOrClose();
}
function collectResultsFromForm(opts) {
  const commentEl = document.getElementById("panelComment");
  let panelComment = commentEl ? String(commentEl.value || "").trim() : "";
  if (panelComment === "-") panelComment = "";
  const instrument = getCurrentInstrument();
  const params = getParametersForOrder(currentPanelKey);
  const results = {};
  let invalidInput = null;
  params.forEach((p, i) => {
    const el = document.getElementById("res-" + i);
    if (!el) return;
    const range = getReferenceRange(currentPanelKey, p.name, currentCase.dob, currentCase.sex, instrument);
    const mode = range.mode || (isQualitativeResult(p, range) ? 'coded' : 'numeric');
    const rawValue = String(el.value || '').trim();
    const chosenMode = mode === 'dual'
      ? (el.dataset.mode === 'coded' || el.dataset.mode === 'numeric'
          ? el.dataset.mode : (range.primaryMode || 'numeric'))
      : mode;
    if ((mode === 'numeric' || (mode === 'dual' && chosenMode === 'numeric')) &&
        rawValue && !isValidQuantitativeValue(rawValue, p, range)) {
      invalidInput = el;
      return;
    }
    const flag = computeFlag(rawValue, range,
      Object.assign({}, p, { _dualMode: chosenMode }));
    results[p.name] = {
      value: rawValue,
      unit: chosenMode === 'coded' ? '' : (p.unit || range.unit || ''),
      flag: flag.code || "",
      refText: mode === 'dual' && window.lcDualMode
        ? window.lcDualMode.referenceText({
            resultMode: 'dual', unit: range.unit || p.unit || '',
            min: range.numericRange && range.numericRange.min,
            max: range.numericRange && range.numericRange.max,
            codedOptions: range.codedOptions || [],
            interpretation: range.interpretation || ''
          }, chosenMode)
        : range.text,
      mode: chosenMode,
      ageGroup: range.ageGroup || null,
      sexGroup: range.sexGroup || null
    };
  });
  if (invalidInput) {
    if (!(opts && opts.quiet)) {
      validateResultInput(invalidInput);
      window.lcToast('Enter a valid numeric result for ' + invalidInput.dataset.param + ' (a number like 30,000, or >=30,000 / <0.5 style)', 'error');
      invalidInput.focus();
    }
    return null;
  }
  return results;
}
async function showAmendmentBlockedModal(info) {
  /* v8.9.32: the server refused a direct post-72-hour amendment;
     open the amendment request form with proposed values. */
  if (!currentCase || !currentPanelKey) return;
  openAmendmentRequest(currentPanelKey);
}

async function persistOrderUpdate(mutator, targetOrder, replacement, opts) {
  if (!currentCase) { window.lcToast("No active case", "error"); return false; }
  const order = targetOrder || currentCase.orders.find(o => o.type === "Laboratory" && o.item === currentPanelKey);
  if (!order || !order.id) { window.lcToast("Order is missing its server ID", "error"); return false; }
  const updated = replacement ? JSON.parse(JSON.stringify(replacement)) : JSON.parse(JSON.stringify(order));
  try {
    if (mutator) mutator(updated);
    const savedOrder = await window.lcApiUpdateOrder(currentCase.visitId, order.id, updated);
    if (savedOrder && savedOrder.waitingToSync) {
      // B1: queued offline ≠ saved. Do not merge the queue receipt
      // into the order, do not clear drafts/locks, do not advance.
      return 'waiting';
    }
    Object.assign(order, savedOrder);
    try {
      const patients = window.lcMemPatients();
      const patient = patients.find(p => p.id === currentCase.patientId);
      const encounter = patient && (patient.encounters || []).find(e => e.visitId === currentCase.visitId);
      const cachedOrder = encounter && (encounter.orders || []).find(o => o.id === order.id);
      if (cachedOrder) Object.assign(cachedOrder, savedOrder);
      if (patient) window.lcMemSetPatients(patients);
    } catch (cacheError) {}
    return true;
  } catch (error) {
    const holdLabels = { instrument_missing: "instrument is required", qc_not_run_today: "QC has not passed today", latest_qc_failed: "the latest QC run failed", control_expired: "QC control is expired" };
    const holds = error.data && Array.isArray(error.data.holds) ? error.data.holds : [];
    const holdDetails = holds.map(item => item.test + (item.level ? " (" + item.level + ")" : "") + ": " + (holdLabels[item.reason] || item.reason)).join("; ");

    if (error.data && error.data.error === 'amendment_window_expired') {
      showAmendmentBlockedModal(error.data);
      return false;
    }

    if (!(opts && opts.quiet)) {
      window.lcToast("Result was not saved: " + (error.message || "backend request failed") + (holdDetails ? " " + holdDetails : ""), "error", { title: 'Result not saved' });
    }
    return false;
  }
}

function waitingSyncToast(what) {
  window.lcToast(what + ' is queued on this device and has not reached the server. ' +
    'Your draft and this screen stay as they are — it will sync when the connection returns. ' +
    'Do not treat it as done until it syncs.',
    'warning', { title: 'Waiting to sync', dedupeKey: 'waiting-to-sync', duration: 10000 });
  setAutoSaveStatus('Waiting to sync — not on the server yet', 'waiting');
}
function pushAudit(order, event, note, before, after) {
  order.auditTrail = order.auditTrail || [];
  order.auditTrail.push({ event, by: CURRENT_USER, at: new Date().toISOString(), note: note || "", before: before || undefined, after: after || undefined });
}
function blockedByUnacknowledgedCritical() {
  const un = findUnacknowledgedCritical();
  if (un) { window.lcToast("Acknowledge the critical result for " + un.param + " before continuing", "error"); showCriticalAlert(un.param, un.value, un.flag, un.range); return true; }
  return false;
}
function findUnacknowledgedCritical() {
  const params = getParametersForOrder(currentPanelKey);
  const instrument = getCurrentInstrument();
  for (let i = 0; i < params.length; i++) {
    const el = document.getElementById("res-" + i);
    if (!el || el.value === "") continue;
    const range = getReferenceRange(currentPanelKey, params[i].name, currentCase.dob, currentCase.sex, instrument);
    const flag = computeFlag(el.value, range, params[i]);
    if (flag.code === "LL" || flag.code === "HH") {
      const a = ackedCriticals[params[i].name];
      if (!a || a.value !== el.value) return { param: params[i].name, value: el.value, flag, range };
    }
  }
  return null;
}
async function saveResults(nextStatus) {
  if (blockedByUnacknowledgedCritical()) return;
  // Payment is enforced by the server (Settings -> Payment rules); it refuses the save with a clear message.
  const results = collectResultsFromForm();
  if (!results) return;
  if (nextStatus !== RESULT_STAGES.DRAFT) {
    const blank = Object.keys(results).filter(k => !String(results[k].value || '').trim());
    if (blank.length && blank.length === Object.keys(results).length) {
      window.lcToast('Type at least one result before submitting. Use Save draft to keep it for later.', 'error');
      const first = document.querySelector('#resultRows [data-param]'); if (first) first.focus();
      return;
    }
    if (blank.length && !window.confirm(blank.length + ' result(s) are still empty (' + blank.slice(0, 4).join(', ') + (blank.length > 4 ? '…' : '') + '). Submit anyway?')) return;
  }
  const panelComment = (document.getElementById("panelComment")?.value || "").trim();
  const ok = await persistOrderUpdate(order => {
    const oldResults = order.results || {};
    Object.keys(results).forEach(param => {
      const old = oldResults[param] || {};
      if (old.manualCritical) {
        results[param].manualCritical = true;
        results[param].manualCriticalBy = old.manualCriticalBy;
        results[param].manualCriticalAt = old.manualCriticalAt;
        results[param].manualCriticalReason = old.manualCriticalReason || '';
        if (!results[param].flag || results[param].flag === '' || results[param].flag === 'N') results[param].flag = 'HH';
      }
    });
    order.results = results;
    order.instrument = getCurrentInstrument();
    order.panelComment = panelComment;
    order.attachments = Array.isArray(currentPanelAttachments) ? currentPanelAttachments.slice() : (order.attachments || []);
    if (typeof currentParamAttachments === "object" && currentParamAttachments) order.paramAttachments = Object.assign({}, order.paramAttachments || {}, currentParamAttachments);
    order.resultStatus = nextStatus;
    order.status = nextStatus;
    order.enteredAt = order.enteredAt || new Date().toISOString();
    order.enteredBy = order.enteredBy || CURRENT_USER;
    order.updatedAt = new Date().toISOString();
    order.criticalAcks = Object.assign({}, order.criticalAcks,
      Object.fromEntries(Object.entries(ackedCriticals).filter(function (kv) {
        return !(kv[1] && kv[1].deferred);
      })));
    const auditEvent = nextStatus === RESULT_STAGES.DRAFT
      ? "Result saved as Draft"
      : nextStatus === RESULT_STAGES.PRELIM
        ? "Result entered (Preliminary)"
        : "Submitted for Validation";
    pushAudit(order, auditEvent, panelComment ? ("Comment: " + panelComment.slice(0, 80)) : "");
  });
  if (ok === 'waiting') { waitingSyncToast('This result'); return; }
  if (!ok) return;
  if (window.lcUnsaved) window.lcUnsaved.clear('result-entry');
  if (window.lcApiReleaseOrderLock && currentCase) {
    const _order = currentCase.orders.find(o => o.item === currentPanelKey);
    if (_order && _order.id) window.lcApiReleaseOrderLock(currentCase.visitId, _order.id).catch(() => {});
  }
  clearDraft(currentCase.patientId, currentCase.visitId, currentPanelKey);
  if (window.auditLog) auditLog(nextStatus === RESULT_STAGES.DRAFT ? 'result.draft' : nextStatus === RESULT_STAGES.PRELIM ? 'result.prelim' : 'result.submitted', { entity: 'order', entityId: currentPanelKey + '@' + currentCase.visitId, patientId: currentCase.patientId, visitId: currentCase.visitId, after: { status: nextStatus }, note: panelComment ? panelComment.slice(0, 120) : '' });
  window.lcToast(
    (currentPanelKey || 'Result') + (nextStatus === RESULT_STAGES.DRAFT
      ? ' is saved as a draft on the server.'
      : nextStatus === RESULT_STAGES.PRELIM
        ? ' is submitted for review.'
        : ' is submitted and waiting for validation.'),
    "success",
    { title: nextStatus === RESULT_STAGES.DRAFT ? 'Draft saved'
      : nextStatus === RESULT_STAGES.PRELIM ? 'Submitted for review' : 'Submitted for validation' });
  // Deferred critical acknowledgements are due now the value is the
  // current saved value. Prompt before moving on; acknowledgeCritical
  // runs the pending transition once the queue is clear. Stale
  // deferrals (value changed since) are dropped, never re-acked.
  var dueAcks = deferredCriticalAcks.filter(function (d) {
    return d.visitId === currentCase.visitId && d.panelKey === currentPanelKey &&
      results[d.param] && String(results[d.param].value) === String(d.value) &&
      (results[d.param].flag === 'LL' || results[d.param].flag === 'HH');
  });
  deferredCriticalAcks = deferredCriticalAcks.filter(function (d) {
    return !(d.visitId === currentCase.visitId && d.panelKey === currentPanelKey);
  });
  if (dueAcks.length) {
    dueAcks.forEach(function (d) { delete ackedCriticals[d.param]; });
    pendingAfterAckTransition = nextStatus;
    dueAcks.forEach(function (d) { showCriticalAlert(d.param, d.value, d.flag, d.range); });
    return;
  }
  afterTransition(nextStatus);
}
async function approveValidation() {
  const ok = await persistOrderUpdate(order => {
    order.resultStatus = RESULT_STAGES.VALIDATED;
    order.status = "Validated";
  });
  if (ok === 'waiting') { waitingSyncToast('This validation'); return; }
  if (!ok) return;
  if (window.lcApiReleaseOrderLock && currentCase) {
    const _order = currentCase.orders.find(o => o.item === currentPanelKey);
    if (_order && _order.id) window.lcApiReleaseOrderLock(currentCase.visitId, _order.id).catch(() => {});
  }
  clearDraft(currentCase.patientId, currentCase.visitId, currentPanelKey);
  if (window.auditLog) auditLog('result.validated', { entity: 'order', entityId: currentPanelKey + '@' + currentCase.visitId, patientId: currentCase.patientId, visitId: currentCase.visitId, after: { status: 'Validated', validatedBy: CURRENT_USER }, note: 'Approved → Validated' });
  window.lcToast((currentPanelKey || 'Result') + ' is validated and now locked.', "success", { title: 'Validated' });
  afterTransition(RESULT_STAGES.VALIDATED);
}
async function rejectResults() {
  const reason = (document.getElementById("rejectReason")?.value || "").trim();
  if (!reason) { window.lcToast("Enter a rejection reason", "warning"); return; }
  const orderBefore = currentCase && currentCase.orders.find(o => o.item === currentPanelKey);
  if (!orderBefore) { window.lcToast("Current order not found", "error"); return; }
  const ok = await persistOrderUpdate(function (order) {
    order.rejectedSnapshot = { results: deepClone(order.results || {}), panelComment: order.panelComment || '', attachments: Array.isArray(order.attachments) ? deepClone(order.attachments) : [], paramAttachments: order.paramAttachments ? deepClone(order.paramAttachments) : {}, rejectedAt: new Date().toISOString(), rejectedBy: CURRENT_USER, rejectReason: reason };
    order.resultStatus = RESULT_STAGES.REJECTED;
    order.status = "Rejected";
    order.rejectReason = reason;
    order.rejectedAt = order.rejectedSnapshot.rejectedAt;
    order.rejectedBy = order.rejectedSnapshot.rejectedBy;
    pushAudit(order, "Rejected", reason);
  });
  if (ok === 'waiting') { waitingSyncToast('This rejection'); return; }
  if (!ok) return;
  if (window.lcApiReleaseOrderLock && currentCase) {
    const _order = currentCase.orders.find(o => o.item === currentPanelKey);
    if (_order && _order.id) window.lcApiReleaseOrderLock(currentCase.visitId, _order.id).catch(() => {});
  }
  if (window.auditLog) auditLog('result.rejected', { entity: 'order', entityId: currentPanelKey + '@' + currentCase.visitId, patientId: currentCase.patientId, visitId: currentCase.visitId, note: reason });
  window.lcToast((currentPanelKey || 'Result') + ' was sent back to Enter with your reason.', "info", { title: 'Rejected for correction' });
  afterTransition(RESULT_STAGES.REJECTED);
}

function openAnalyserModal() {
  if (!currentCase || !currentPanelKey) return;
  const order = currentCase.orders.find(o => o.item === currentPanelKey);
  if (order && [RESULT_STAGES.VALIDATED, RESULT_STAGES.VALIDATION].includes(order.resultStatus)) {
    window.lcToast("Submitted or validated results are locked", "warning");
    return;
  }
  document.getElementById("analyserSampleId").value = currentCase.specimenId && currentCase.specimenId !== "—" ? currentCase.specimenId : "";
  document.getElementById("analyserResults").style.display = "none";
  document.getElementById("analyserDiff").style.display = "none";
  analyserBuffer = [];
  document.getElementById("analyserModal").classList.add("active");
}
function closeAnalyserModal() { document.getElementById("analyserModal").classList.remove("active"); }
function demoAnalyserValue(paramName, resultType) {
  const n = (paramName || "").toLowerCase();
  if (resultType === "qualitative" || resultType === "categorical") {
    if (n.includes("malaria") && n.includes("rdt")) return "Negative";
    if (n.includes("hbsag") || n.includes("hiv") || n.includes("hcv")) return "Non-Reactive";
    if (n.includes("species")) return "Not identified";
    return "Negative";
  }
  if (/hb|hemoglobin/.test(n)) return "13.2";
  if (/wbc|white/.test(n)) return "7.8";
  if (/plt|platelet/.test(n)) return "245";
  if (/rbc|red cell/.test(n)) return "4.85";
  if (/glucose|rbs|fbs/.test(n)) return "5.4";
  return String((Math.random() * 15 + 5).toFixed(1));
}
function searchAnalyser() {
  const sampleId = (document.getElementById("analyserSampleId").value || "").trim();
  const analyser = document.getElementById("analyserSelect").value;
  if (!sampleId) { window.lcToast("Enter sample ID", "warning"); return; }
  const params = getParametersForOrder(currentPanelKey);
  analyserBuffer = params.map(p => ({ name: p.name, value: demoAnalyserValue(p.name, p.resultType), unit: p.unit || "", resultType: p.resultType || "quantitative" }));
  const box = document.getElementById("analyserResults");
  box.style.display = "block";
  box.innerHTML = analyserBuffer.map((r, i) => '<div class="row"><input type="checkbox" id="an-chk-' + i + '" checked><div>' + esc(r.name) + "</div><div><strong>" + esc(r.value) + "</strong></div><div>" + esc(r.unit || "—") + "</div></div>").join("");
  window.lcToast("Results found on " + analyser + " for " + sampleId, "info");
}
function importAnalyserResults() {
  if (!analyserBuffer.length) { window.lcToast("Search analyser first", "warning"); return; }
  const params = getParametersForOrder(currentPanelKey);
  let n = 0;
  analyserBuffer.forEach((r, i) => {
    const cb = document.getElementById("an-chk-" + i);
    if (!cb || !cb.checked) return;
    const idx = params.findIndex(p => p.name === r.name);
    if (idx < 0) return;
    const el = document.getElementById("res-" + idx);
    if (!el || el.disabled) return;
    el.value = r.value;
    onResultChange(idx);
    n++;
  });
  window.lcToast("Imported " + n + " result(s)", "success");
  closeAnalyserModal();
}

function renderPanelAttachments(locked) {
  const list = document.getElementById("panelAttachList");
  const input = document.getElementById("panelFileInput");
  if (!list) return;
  if (input) input.disabled = !!locked;
  if (!currentPanelAttachments.length) { list.innerHTML = '<span style="font-size:11px;color:#8A869C">No attachments yet</span>'; return; }
  list.innerHTML = currentPanelAttachments.map((a, i) => {
    const safeUrl = /^data:(image\/(png|jpeg|webp)|application\/pdf);base64,[A-Za-z0-9+/=]+$/.test(a.dataUrl || '') ? a.dataUrl : '#';
    const thumb = a.type && a.type.startsWith("image/") && safeUrl !== '#' ? '<img src="' + esc(safeUrl) + '" alt="">' : '<span>📄</span>';
    const rm = locked ? "" : '<button type="button" aria-label="Remove attachment" onclick="removePanelAttachment(' + i + ')">×</button>';
    const label = window.lcAttachmentPrintLabel ? window.lcAttachmentPrintLabel(a.name, a.type) : 'Print';
    const size = a.size ? ' <span style="color:#8A869C;font-size:11px">(' + Math.max(1, Math.round(a.size / 1024)) + ' KB)</span>' : '';
    return '<div class="attach-item">' + thumb + '<span>' + esc(a.name) + size + '</span>' +
      '<button type="button" class="btn btn-sm" onclick="printPanelAttachment(' + i + ')">' + esc(label) + '</button>' +
      '<button type="button" class="btn btn-sm" onclick="downloadPanelAttachment(' + i + ')">Download</button>' + rm + '</div>';
  }).join("");
}
function onPanelFilesSelected(ev) {
  Array.from(ev.target.files || []).forEach(file => {
    if (file.size > 2.5 * 1024 * 1024) { window.lcToast(file.name + " too large", "warning"); return; }
    const reader = new FileReader();
    reader.onload = () => {
      currentPanelAttachments.push({ name: file.name, type: file.type, size: file.size, dataUrl: reader.result, addedAt: new Date().toISOString(), addedBy: CURRENT_USER });
      renderPanelAttachments(false);
    };
    reader.readAsDataURL(file);
  });
  ev.target.value = "";
}
function removePanelAttachment(i) { currentPanelAttachments.splice(i, 1); renderPanelAttachments(false); }
function printPanelAttachment(i) {
  const a = currentPanelAttachments[i]; if (!a) return;
  if (window.lcPrintAttachment) window.lcPrintAttachment({ name: a.name, type: a.type, dataUrl: a.dataUrl });
}
function downloadPanelAttachment(i) {
  const a = currentPanelAttachments[i]; if (!a || !a.dataUrl) return;
  const link = document.createElement('a');
  link.href = a.dataUrl; link.download = a.name || 'attachment';
  document.body.appendChild(link); link.click(); link.remove();
}
function printParamAttachment(paramName, i) {
  const list = (currentParamAttachments && currentParamAttachments[paramName]) || [];
  const a = list[i]; if (!a) return;
  if (window.lcPrintAttachment) window.lcPrintAttachment({ name: a.name, type: a.type, dataUrl: a.dataUrl });
}
function attachToParam(paramName) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*,.pdf,.doc,.docx,.txt";
  input.onchange = () => {
    const file = input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      currentParamAttachments = currentParamAttachments || {};
      if (!currentParamAttachments[paramName]) currentParamAttachments[paramName] = [];
      currentParamAttachments[paramName].push({ name: file.name, type: file.type, size: file.size, dataUrl: reader.result, addedAt: new Date().toISOString(), addedBy: CURRENT_USER });
      window.lcToast("Attached to " + paramName, "success");
      openPanelEntry(currentPanelKey);
    };
    reader.readAsDataURL(file);
  };
  input.click();
}

function renderAuditEntries(entries) {
  if (!entries || !entries.length) return '<p style="font-size:12px;color:#7d8a95;padding:10px 0">No audit events yet.</p>';
  return entries.slice().sort((a, b) => (a.at || "").localeCompare(b.at || "")).map(e => {
    const when = e.at ? new Date(e.at).toLocaleString() : "—";
    return '<div class="audit-row"><div class="audit-time">' + esc(when) + '</div><div><div class="audit-event">' + esc(e.event) + " — " + esc(e.by || "—") + "</div>" + (e.note ? '<div class="audit-note">' + esc(e.note) + "</div>" : "") + "</div></div>";
  }).join("");
}
function showAuditTrailForCase() {
  if (!currentCase) { window.lcToast('Open a case first', 'warning'); return; }
  const entries = [];
  (currentCase.orders || []).forEach(o => {
    (o.auditTrail || []).forEach(e => entries.push(Object.assign({}, e, {
      event: (o.item ? o.item + ': ' : '') + (e.event || 'Event')
    })));
  });
  document.getElementById("auditModalSub").textContent =
    (currentCase.patientName || 'Patient') + (currentCase.visitId ? ' · ' + currentCase.visitId : '');
  document.getElementById("auditList").innerHTML = renderAuditEntries(entries);
  document.getElementById("auditModal").classList.add("active");
}
function showAuditTrail(panelName) {
  const order = currentCase && currentCase.orders.find(o => o.item === panelName);
  document.getElementById("auditModalSub").textContent = panelName + (currentCase ? " · " + currentCase.patientName : "");
  document.getElementById("auditList").innerHTML = renderAuditEntries(order && order.auditTrail);
  document.getElementById("auditModal").classList.add("active");
}

function openFinalReport(index) {
  const c = cases[index];
  if (!c) return;
  currentCase = c;
  const validated = c.orders.filter(o =>
    o.resultStatus === RESULT_STAGES.VALIDATED || o.resultStatus === 'Delivered' ||
    o.status === 'Completed' || o.status === 'Delivered');
  if (!validated.length) { window.lcToast("No validated results yet", "warning"); return; }
  printFullReportDirect();
}
async function printFullReportDirect() {
  if (!currentCase) { window.lcToast('No case selected', 'warning'); return; }
  const { patient } = await fetchPatientForPrint();
  if (!patient) { window.lcToast('Patient not found', 'error'); return; }
  showPrintPicker(patient, 'direct');
}

function gatherPrintable(patient) {
  var days = {};
  [].concat(patient.encounters || [], patient.visits || []).forEach(function (enc) {
    if (!enc || enc.deletedAt || /^(deleted|cancelled)$/i.test(String(enc.status || ''))) return;
    var day = (enc.date || (enc.createdAt || '').slice(0, 10) || 'Unknown');
    (enc.orders || []).forEach(function (o) {
      if (o.type && o.type !== 'Laboratory') return;
      if (o.deletedAt || /^(deleted|cancelled)$/i.test(String(o.status || ''))) return;
      var validated = ['Validated','Delivered'].indexOf(o.resultStatus) >= 0 || ['Validated','Delivered','Completed'].indexOf(o.status) >= 0;
      if (!validated) return;
      if (!days[day]) days[day] = [];
      days[day].push({
        visitId: printVisitIdOf(enc) || o.encounterId || o.visitId || '',
        item: o.item || 'Test', order: o
      });
    });
  });
  return days;
}

function showPrintPicker(patient, mode) {
  var days = gatherPrintable(patient);
  var dayKeys = Object.keys(days).sort().reverse();
  if (!dayKeys.length) { window.lcToast('No validated results to print yet', 'info'); return; }

  var overlay = document.getElementById('printPickerModal');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'printPickerModal';
    overlay.className = 'modal-overlay';
    overlay.innerHTML = '<div class="modal" style="width:min(560px,100%)"><div class="modal-header"><strong>Print / save reports</strong><button class="btn btn-sm" onclick="closePrintPicker()">✕</button></div><div class="modal-body" id="printPickerBody"></div><div class="modal-footer re-picker-footer"><button class="btn re-footer-btn" onclick="closePrintPicker()">Cancel</button><button class="btn re-footer-btn" onclick="saveSelectedReports(\'pdf\')">Save as PDF</button><button class="btn re-footer-btn" onclick="saveSelectedReports(\'word\')">Save as Word</button><button class="btn btn-primary re-footer-btn" onclick="printSelectedReports()">Print selected</button></div></div>';
    document.body.appendChild(overlay);
  }
  window._printPickerPatient = patient;
  window._printPickerDays = days;
  var html = '<label>Visit day</label><select id="printDay" onchange="renderPrintDayTests()" style="width:100%;margin:6px 0 12px;padding:8px">';
  dayKeys.forEach(function (d) { html += '<option value="' + d + '">' + d + ' (' + days[d].length + ' tests)</option>'; });
  html += '</select><div id="printDayTests"></div>';
  document.getElementById('printPickerBody').innerHTML = html;
  renderPrintDayTests();
  overlay.classList.add('show');
  overlay.style.display = 'flex';
}
function renderPrintDayTests() {
  var day = document.getElementById('printDay').value;
  var tests = (window._printPickerDays || {})[day] || [];
  var html = '<div style="margin-bottom:8px"><button type="button" class="btn btn-sm" onclick="togglePrintChecks(true)">Select all</button> <button type="button" class="btn btn-sm" onclick="togglePrintChecks(false)">Clear</button></div>';
  tests.forEach(function (t, i) {
    html += '<label style="display:flex;gap:8px;padding:6px 0;border-bottom:1px solid #eee"><input type="checkbox" class="print-test-check" data-idx="' + i + '" checked> ' + t.item + ' <span style="color:#888">' + t.visitId + '</span></label>';
  });
  document.getElementById('printDayTests').innerHTML = html;
}
function togglePrintChecks(on) {
  document.querySelectorAll('.print-test-check').forEach(function (c) { c.checked = on; });
}
function closePrintPicker() {
  var overlay = document.getElementById('printPickerModal');
  if (overlay) { overlay.classList.remove('show'); overlay.style.display = 'none'; }
}
function printSelectedReports() {
  var day = document.getElementById('printDay').value;
  var tests = (window._printPickerDays || {})[day] || [];
  var selected = [];
  document.querySelectorAll('.print-test-check').forEach(function (c) {
    if (c.checked) selected.push(tests[Number(c.dataset.idx)]);
  });
  if (!selected.length) { window.lcToast('Select at least one test', 'warning'); return; }
  var patient = window._printPickerPatient;
  // One visit per standard report sheet.
  var visitId = selected[0].visitId;
  var otherVisits = selected.filter(function (s) { return s.visitId !== visitId; });
  selected = selected.filter(function (s) { return s.visitId === visitId; });
  try { if (window.lcSetPrintTitle) window.lcSetPrintTitle(patient, visitId); } catch (e) {}
  if (window.lcPrintOpen) {
    var printEncounter = [].concat(patient.encounters || [], patient.visits || [])
      .filter(function (e) { return printVisitIdOf(e) === String(visitId || ''); })[0] ||
      { visitId: visitId };
    var printed = window.lcPrintOpen('standard', {
      patient: patient, encounter: printEncounter, visitId: visitId,
      orders: selected.map(function (s) { return s.order; })
    });
    if (printed) {
      markPrintedDelivered(visitId, selected.map(function (s) { return s.order; }), 'print');
      if (otherVisits.length && window.lcToast) {
        window.lcToast('Printed visit ' + visitId + '. Print the other visit(s) separately.', 'info');
      }
    } else if (window.lcToast) {
      window.lcToast('Allow popups to print. Nothing was marked delivered.', 'warning');
    }
  } else if (window.lcToast) {
    window.lcToast('Print module not loaded', 'error');
  }
  closePrintPicker();
}

/* v8.9.32: save the ticked tests as one PDF/Word report. */
async function saveSelectedReports(kind) {
  var day = document.getElementById('printDay').value;
  var tests = (window._printPickerDays || {})[day] || [];
  var selected = [];
  document.querySelectorAll('.print-test-check').forEach(function (c) {
    if (c.checked) selected.push(tests[Number(c.dataset.idx)]);
  });
  if (!selected.length) { window.lcToast('Select at least one test', 'warning'); return; }
  var patient = window._printPickerPatient;
  var visitId = selected[0].visitId;
  var otherVisits = selected.filter(function (s) { return s.visitId !== visitId; });
  selected = selected.filter(function (s) { return s.visitId === visitId; });
  var save = kind === 'word' ? window.lcPrintSaveWord : window.lcPrintSavePdf;
  if (typeof save !== 'function') { window.lcToast('Save is not available yet. Refresh and try again.', 'error'); return; }
  var printEncounter = [].concat(patient.encounters || [], patient.visits || [])
    .filter(function (e) { return printVisitIdOf(e) === String(visitId || ''); })[0] ||
    { visitId: visitId };
  var ok = await save('standard', {
    patient: patient, encounter: printEncounter, visitId: visitId,
    orders: selected.map(function (s) { return s.order; })
  });
  if (ok) {
    if (window.auditLog) {
      auditLog(kind === 'word' ? 'report.saved_word' : 'report.saved_pdf', {
        entity: 'encounter', entityId: visitId, patientId: patient.id,
        visitId: visitId, note: 'Saved selected tests from print picker'
      });
    }
    if (otherVisits.length && window.lcToast) {
      window.lcToast('Saved visit ' + visitId + '. Save the other visit(s) separately.', 'info');
    }
    closePrintPicker();
  }
}

function openPatientFinder() {
  document.getElementById("patientFinderInput").value = "";
  document.getElementById("patientFinderResults").innerHTML = '<div class="empty" style="padding:20px">Type a name, Patient ID, phone or national ID</div>';
  document.getElementById("patientFinderModal").classList.add("active");
  setTimeout(() => document.getElementById("patientFinderInput").focus(), 50);
}
function closePatientFinder() { document.getElementById("patientFinderModal").classList.remove("active"); }
let patientProfileRequestId = 0;
let currentProfileChart = null;
let currentProfilePatientId = null;
function closePatientProfile() {
  patientProfileRequestId++;
  document.getElementById("patientProfileModal").classList.remove("active");
}
function runPatientSearch() {
  const q = (document.getElementById("patientFinderInput").value || "").toLowerCase().trim();
  const box = document.getElementById("patientFinderResults");
  if (!q || q.length < 2) { box.innerHTML = '<div class="empty" style="padding:20px">Type at least 2 characters</div>'; return; }
  const patients = window.lcMemPatients();
  const hits = patients.filter(p => (p.fullName || "").toLowerCase().includes(q) || (p.id || "").toLowerCase().includes(q) || (p.mobile || "").toLowerCase().includes(q) || (p.nationalId || "").toLowerCase().includes(q)).slice(0, 30);
  if (!hits.length) { box.innerHTML = '<div class="empty" style="padding:20px">No patients found</div>'; return; }
  box.innerHTML = hits.map(p => '<div class="patient-hit" onclick="openPatientProfile(\'' + String(p.id).replace(/'/g, "\\'") + '\')" style="padding:10px;border-bottom:1px solid #eee;cursor:pointer"><strong>' + esc(p.fullName) + '</strong><br><span style="font-size:11px;color:#8A869C">' + esc(p.id) + ' · ' + esc(p.sex || "—") + ' · ' + (p.encounters || []).length + ' encounter(s)</span></div>').join("");
}

async function openPatientProfile(patientId) {
  if (!patientId) { if (window.lcToast) window.lcToast('No patient ID supplied', 'error'); return; }
  const requestId = ++patientProfileRequestId;
  const modal = document.getElementById('patientProfileModal');
  document.getElementById("profTitle").textContent = 'Loading patient chart…';
  document.getElementById("profSub").textContent = patientId + ' · Refreshing from server';
  document.getElementById("profBody").innerHTML = '<div class="empty" style="padding:32px">Loading patient and encounter records…</div>';
  closePatientFinder();
  modal.classList.add('active');

  let cachedPatient = null;
  try {
    const patients = window.lcMemPatients();
    cachedPatient = patients.find(x => x.id === patientId) || null;
  } catch (cacheError) {
    console.warn('Could not read the cached patient chart:', cacheError);
  }

  let p = null;
  let refreshWarning = '';
  if (window.lcApiGetPatient && window.lcGetToken && window.lcGetToken()) {
    try {
      p = await window.lcApiGetPatient(patientId);
      if (!p) throw new Error('Patient was not found on the server');
      if (window.lcApiGetEncounters) {
        try {
          const encounters = await window.lcApiGetEncounters(patientId);
          p.encounters = Array.isArray(encounters) ? encounters : [];
        } catch (encounterError) {
          if (cachedPatient && Array.isArray(cachedPatient.encounters)) p.encounters = cachedPatient.encounters;
          refreshWarning = 'Encounter records could not be refreshed (' + encounterError.message + '). Showing the patient record and any available encounter details.';
        }
      }
    } catch (serverError) {
      p = cachedPatient;
      refreshWarning = 'Showing the saved browser copy because the server chart could not be refreshed (' + serverError.message + ').';
    }
  } else {
    p = cachedPatient;
    refreshWarning = 'Showing the saved browser copy; sign in with a server connection to refresh the latest chart.';
  }
  if (requestId !== patientProfileRequestId) return;
  if (!p) {
    document.getElementById("profTitle").textContent = 'Patient chart unavailable';
    document.getElementById("profSub").textContent = patientId;
    document.getElementById("profBody").innerHTML = '<div class="empty" style="padding:24px;color:#B3261E">No server chart or saved browser copy was found for this patient.</div>';
    return;
  }
  if (!Array.isArray(p.encounters)) p.encounters = [];
  if (p.admission) {
    ['vitals','medications','fluidBalance','nursingNotes','carePlans','handovers','encounters'].forEach(k => { if (!Array.isArray(p.admission[k])) p.admission[k] = []; });
  }
  if (!Array.isArray(p.handovers)) p.handovers = [];
  currentProfileChart = p;
  try {
    const patients = window.lcMemPatients();
    const index = patients.findIndex(patient => patient.id === p.id);
    if (index >= 0) patients[index] = p;
    else patients.push(p);
    window.lcMemSetPatients(patients);
  } catch (cacheError) {
    console.warn('Could not cache the refreshed patient chart:', cacheError);
  }
  let html;
  try { html = buildFullChartHtml(p); }
  catch (buildErr) {
    html = '<div style="padding:24px;color:#B3261E;font-size:13px">Could not render this patient chart: ' + esc(buildErr && buildErr.message) + '</div>';
  }
  if (refreshWarning) html = '<div style="background:#FFF4D6;border:1px solid #E8C766;color:#684D00;padding:10px 12px;border-radius:6px;margin-bottom:12px;font-size:12px">' + esc(refreshWarning) + '</div>' + html;
  document.getElementById("profTitle").textContent = p.fullName || 'Patient';
  document.getElementById("profSub").textContent = (p.id || '') + (refreshWarning ? " · saved copy / partial refresh" : " · current server chart");
  document.getElementById("profBody").innerHTML = html;
  currentProfilePatientId = p.id;
  if (window.lcRenderPatientTimeline) {
    try { window.lcRenderPatientTimeline('profTimelineHost', p, {}); } catch (timelineError) { console.warn('Could not render patient timeline:', timelineError); }
  }
  wireFullChartTabs();
}

function buildFullChartHtml(p) {
  const esc2 = window.lcEsc || (s => String(s || ''));
  const age = window.lcAgeDisplay ? window.lcAgeDisplay(p) : ageFromDob(p.dob);
  let html = '<div class="info-grid">' +
    '<div><div class="info-label">Patient ID</div><div class="info-value">' + esc2(p.id) + '</div></div>' +
    '<div><div class="info-label">Sex / DOB</div><div class="info-value">' + esc2(p.sex || '—') + ' · ' + esc2(p.dob || '—') + ' (' + esc2(age) + ')</div></div>' +
    '<div><div class="info-label">Phone</div><div class="info-value">' + esc2(p.mobile || '—') + '</div></div>' +
    '<div><div class="info-label">Blood group</div><div class="info-value">' + esc2(p.bloodGroup || '—') + '</div></div>' +
    '<div><div class="info-label">Payment</div><div class="info-value">' + esc2(p.paymentType || '—') + (p.insName ? ' · ' + esc2(p.insName) : '') + '</div></div>' +
    '<div><div class="info-label">Allergies</div><div class="info-value" style="color:' + (p.allergies && p.allergies !== 'NKA' ? '#B3261E' : 'inherit') + '">' + esc2(p.allergies || '—') + '</div></div>' +
    '<div><div class="info-label">Chronic conditions</div><div class="info-value">' + esc2(p.chronic || '—') + '</div></div>' +
    '<div><div class="info-label">National ID</div><div class="info-value">' + esc2(p.nationalId || '—') + '</div></div>' +
  '</div>';
  if (p.admission && p.admission.status === 'Admitted') {
    html += '<div style="background:#E5F1EA;border:1px solid #9bc4a8;color:#1a4a2a;padding:8px 14px;border-radius:6px;margin-bottom:14px;font-size:12px;font-weight:600">🏥 Currently admitted — ' + esc2(p.admission.ward || 'Ward') + ' · Bed ' + esc2(p.admission.bed || '—') + ' · Admitted ' + new Date(p.admission.admittedAt).toLocaleString() + (p.admission.attendingDoctor ? ' · ' + esc2(p.admission.attendingDoctor) : '') + '</div>';
  }
  html += '<div class="tabs" id="profTabs"><div class="tab active" data-tab="clinical">Doctor Notes</div><div class="tab" data-tab="labs">Labs</div><div class="tab" data-tab="imaging">Imaging</div><div class="tab" data-tab="pharmacy">Pharmacy</div><div class="tab" data-tab="nursing">Nursing</div><div class="tab" data-tab="billing">Billing</div><div class="tab" data-tab="timeline">Timeline</div></div>';
  html += '<div class="tab-content active" id="profTab-clinical">';
  let encounters = Array.isArray(p.encounters) ? p.encounters.slice().reverse() : [];
  if (p.admission && Array.isArray(p.admission.encounters)) encounters = encounters.concat(p.admission.encounters.slice().reverse());
  if (!encounters.length) html += '<div class="empty" style="padding:24px">No clinical encounters on record.</div>';
  else {
    encounters.forEach(e => {
      const cn = e.clinicalNotes;
      let noteBlock = '';
      if (cn && typeof cn === 'object') {
        if (cn.subjective || cn.objective || cn.assessment || cn.plan) {
          noteBlock = (cn.subjective ? '<div class="soap-line"><span class="soap-tag">S</span>' + esc2(cn.subjective) + '</div>' : '') + (cn.objective ? '<div class="soap-line"><span class="soap-tag">O</span>' + esc2(cn.objective) + '</div>' : '') + (cn.assessment ? '<div class="soap-line"><span class="soap-tag">A</span>' + esc2(cn.assessment) + '</div>' : '') + (cn.plan ? '<div class="soap-line"><span class="soap-tag">P</span>' + esc2(cn.plan) + '</div>' : '');
        }
      } else if (typeof cn === 'string' && cn) noteBlock = '<div class="soap-line">' + esc2(cn) + '</div>';
      if (!noteBlock && e.chiefComplaint) noteBlock = '<div class="soap-line"><strong>Complaint:</strong> ' + esc2(e.chiefComplaint) + '</div>';
      if (!noteBlock) noteBlock = '<div style="font-size:12px;color:#5F5B75;font-style:italic">No clinical note recorded.</div>';
      html += '<div style="border:1px solid #DAD8E3;border-radius:8px;padding:12px 14px;margin-bottom:10px"><div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:6px"><div><div style="font-weight:700;font-size:13px">' + esc2(e.service || e.type || 'Encounter') + (e.consultant ? ' · ' + esc2(e.consultant) : '') + '</div><div style="font-size:11px;color:#5F5B75;margin-top:2px">' + esc2(e.visitId || '') + ' · ' + esc2(e.date || '') + (e.closedAt ? ' · closed ' + new Date(e.closedAt).toLocaleString() : '') + '</div></div><span class="badge ' + statusClassFor(e.status) + '">' + esc2(e.status || '—') + '</span></div>' + noteBlock + '</div>';
    });
  }
  html += '</div>';
  html += '<div class="tab-content" id="profTab-labs">';
  let anyLab = false;
  (p.encounters || []).slice().reverse().forEach(e => {
    const labs = (e.orders || []).filter(o => o.type === 'Laboratory');
    if (!labs.length) return;
    anyLab = true;
    html += '<div style="font-size:11px;color:#5F5B75;margin:10px 0 6px;padding:6px 10px;background:#eef7fd;border-radius:4px">' + esc2(e.visitId) + ' · ' + esc2(e.date) + ' · ' + esc2(e.service || '') + '</div>';
    labs.forEach(o => {
      const st = o.resultStatus || o.status || 'Pending';
      const hasResults = o.results && Object.keys(o.results).length;
      html += '<div style="border:1px solid #DAD8E3;border-radius:6px;margin-bottom:8px;overflow:hidden"><div style="display:flex;justify-content:space-between;padding:8px 12px;background:#f7f9fa;font-size:12px"><div><strong>' + esc2(o.item) + '</strong>' + (o.specimenId ? '<span style="font-size:10px;color:#5F5B75;margin-left:8px">' + esc2(o.specimenId) + '</span>' : '') + (o.priority ? ' <span style="font-size:10px;color:#5F5B75">(' + esc2(o.priority) + ')</span>' : '') + '</div><span class="badge ' + statusClassFor(st) + '">' + esc2(st) + '</span></div>';
      if (hasResults) {
        html += '<table style="width:100%;border-collapse:collapse;font-size:11px">';
        Object.keys(o.results).forEach(param => {
          const r = o.results[param] || {};
          let flagColor = '';
          const f = String(r.flag || '').toUpperCase();
          if (f === 'LL' || f === 'HH') flagColor = 'color:#B3261E;font-weight:700';
          else if (f === 'L' || f === 'H' || f === 'H*') flagColor = 'color:#9A6200;font-weight:600';
          html += '<tr><td style="padding:5px 12px;border-bottom:1px solid #EFEDF4">' + esc2(param) + '</td><td style="padding:5px 12px;border-bottom:1px solid #EFEDF4;' + flagColor + '">' + esc2(r.value != null ? r.value : '—') + (r.flag ? ' <span style="font-size:9px">' + esc2(r.flag) + '</span>' : '') + '</td><td style="padding:5px 12px;border-bottom:1px solid #EFEDF4;color:#5F5B75">' + esc2(r.unit || '') + '</td><td style="padding:5px 12px;border-bottom:1px solid #EFEDF4;color:#5F5B75;font-size:10px">' + esc2(r.refText || '') + '</td></tr>';
        });
        html += '</table>';
        if (o.panelComment) html += '<div style="padding:6px 12px;background:#F8F7FB;font-size:11px;color:#3a4a5a"><strong>Comment:</strong> ' + esc2(o.panelComment) + '</div>';
        if (o.validatedByDisplay || o.validatedBy) html += '<div style="padding:4px 12px;font-size:10px;color:#5F5B75;text-align:right">Validated ' + (o.validatedAt ? new Date(o.validatedAt).toLocaleString() : '—') + ' by ' + esc2(o.validatedByDisplay || o.validatedBy) + '</div>';
      } else html += '<div style="padding:8px 12px;font-size:11px;color:#5F5B75;font-style:italic">No values yet.</div>';
      html += '</div>';
    });
  });
  if (!anyLab) html += '<div class="empty" style="padding:24px">No lab orders on record.</div>';
  html += '</div>';
  html += '<div class="tab-content" id="profTab-imaging">';
  let anyImg = false;
  (p.encounters || []).slice().reverse().forEach(e => {
    const imgs = (e.orders || []).filter(o => o.type === 'Radiology' || o.type === 'Imaging' || o.type === 'Sonography');
    if (!imgs.length) return;
    anyImg = true;
    html += '<div style="font-size:11px;color:#5F5B75;margin:10px 0 6px;padding:6px 10px;background:#FBF0DA;border-radius:4px">' + esc2(e.visitId) + ' · ' + esc2(e.date) + '</div>';
    imgs.forEach(o => {
      html += '<div style="border:1px solid #DAD8E3;border-radius:6px;padding:10px 12px;margin-bottom:8px;font-size:12px"><div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px"><div><strong>' + esc2(o.item) + '</strong></div><span class="badge ' + statusClassFor(o.status) + '">' + esc2(o.status || 'Pending') + '</span></div>' + (o.note ? '<div style="margin-top:4px;font-size:11px;color:#5F5B75"><strong>Indication:</strong> ' + esc2(o.note) + '</div>' : '') + (o.result ? '<div style="margin-top:6px;font-size:12px;background:#F8F7FB;padding:6px 10px;border-radius:4px"><strong>Report:</strong> ' + esc2(o.result) + '</div>' : '') + '</div>';
    });
  });
  if (!anyImg) html += '<div class="empty" style="padding:24px">No imaging requests on record.</div>';
  html += '</div>';
  html += '<div class="tab-content" id="profTab-pharmacy">';
  let anyRx = false;
  (p.encounters || []).slice().reverse().forEach(e => {
    const rx = (e.orders || []).filter(o => o.type === 'Pharmacy');
    if (!rx.length) return;
    anyRx = true;
    html += '<div style="font-size:11px;color:#5F5B75;margin:10px 0 6px;padding:6px 10px;background:#e8f5e9;border-radius:4px">' + esc2(e.visitId) + ' · ' + esc2(e.date) + '</div>';
    rx.forEach(o => {
      html += '<div style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;border:1px solid #DAD8E3;border-radius:6px;margin-bottom:6px;font-size:12px"><div><strong>' + esc2(o.item) + '</strong>' + (o.dose ? ' · ' + esc2(o.dose) : '') + (o.qty ? ' · qty ' + esc2(o.qty) : '') + (o.route ? ' · ' + esc2(o.route) : '') + '</div><span class="badge ' + statusClassFor(o.status) + '">' + esc2(o.status || 'Pending') + '</span></div>';
    });
  });
  if (!anyRx) html += '<div class="empty" style="padding:24px">No prescriptions on record.</div>';
  html += '</div>';
  html += '<div class="tab-content" id="profTab-nursing">';
  const nursingData = { vitals: [], medications: [], fluidBalance: [], nursingNotes: [], carePlans: [], handovers: [] };
  const addNursingRecords = (source, visitLabel) => {
    Object.keys(nursingData).forEach(field => {
      (Array.isArray(source && source[field]) ? source[field] : []).forEach(record => {
        nursingData[field].push({ record: record, visit: visitLabel });
      });
    });
  };
  (p.encounters || []).forEach(e => addNursingRecords(e, e.visitId || e.date || 'Encounter'));
  if (p.admission) {
    addNursingRecords(p.admission, p.admission.admissionId || p.admission.ward || 'Admission');
  }
  if (!(p.admission && Array.isArray(p.admission.handovers) && p.admission.handovers.length)) {
    addNursingRecords({ handovers: p.handovers || [] }, 'Patient handover');
  }
  const vitals = nursingData.vitals;
  const meds = nursingData.medications;
  const fluids = nursingData.fluidBalance;
  const notes = nursingData.nursingNotes;
  const plans = nursingData.carePlans;
  const sbars = nursingData.handovers;
  if (!vitals.length && !meds.length && !fluids.length && !notes.length && !plans.length && !sbars.length) html += '<div class="empty" style="padding:24px">No nursing data recorded.</div>';
  else {
    if (vitals.length) {
      html += '<div class="section-title">Vitals (' + vitals.length + ')</div>';
      html += '<table style="width:100%;border-collapse:collapse;font-size:11px;margin-bottom:14px"><thead><tr><th style="background:#F8F7FB;padding:6px 10px;text-align:left;font-size:9px;text-transform:uppercase;color:#5F5B75;border-bottom:1px solid #DAD8E3">When</th><th style="background:#F8F7FB;padding:6px 10px;text-align:left;font-size:9px;text-transform:uppercase;color:#5F5B75;border-bottom:1px solid #DAD8E3">BP</th><th style="background:#F8F7FB;padding:6px 10px;text-align:left;font-size:9px;text-transform:uppercase;color:#5F5B75;border-bottom:1px solid #DAD8E3">HR</th><th style="background:#F8F7FB;padding:6px 10px;text-align:left;font-size:9px;text-transform:uppercase;color:#5F5B75;border-bottom:1px solid #DAD8E3">Temp</th><th style="background:#F8F7FB;padding:6px 10px;text-align:left;font-size:9px;text-transform:uppercase;color:#5F5B75;border-bottom:1px solid #DAD8E3">SpO₂</th></tr></thead><tbody>';
      vitals.slice().reverse().slice(0, 12).forEach(v => {
        const record = v.record || {};
        html += '<tr><td style="padding:5px 10px;border-bottom:1px solid #EFEDF4">' + esc2(record.at ? new Date(record.at).toLocaleString() : '—') + '<div style="font-size:9px;color:#5F5B75">' + esc2(v.visit) + '</div></td><td style="padding:5px 10px;border-bottom:1px solid #EFEDF4">' + esc2((record.bpSys || '—') + '/' + (record.bpDia || '—')) + '</td><td style="padding:5px 10px;border-bottom:1px solid #EFEDF4">' + esc2(record.hr || '—') + '</td><td style="padding:5px 10px;border-bottom:1px solid #EFEDF4">' + esc2(record.temp ? record.temp + '°' : '—') + '</td><td style="padding:5px 10px;border-bottom:1px solid #EFEDF4">' + esc2(record.spo2 ? record.spo2 + '%' : '—') + '</td></tr>';
      });
      html += '</tbody></table>';
    }
    if (meds.length) {
      html += '<div class="section-title">Medication administration (' + meds.length + ')</div>';
      meds.forEach(m => {
        const record = m.record || {};
        html += '<div style="display:flex;justify-content:space-between;gap:12px;padding:8px 12px;border:1px solid #DAD8E3;border-radius:6px;margin-bottom:6px;font-size:12px"><div><strong>' + esc2(record.drug || record.name || 'Medication') + '</strong><div style="font-size:10px;color:#5F5B75">' + esc2(m.visit) + '</div></div><div style="font-size:11px;color:#5F5B75">' + esc2((record.administered || []).length + ' dose(s) · ' + (record.status || '')) + '</div></div>';
      });
    }
    if (fluids.length) {
      html += '<div class="section-title">Fluid balance (' + fluids.length + ')</div>';
      fluids.slice().reverse().forEach(f => {
        const record = f.record || {};
        html += '<div style="padding:7px 10px;border:1px solid #DAD8E3;border-radius:6px;margin-bottom:5px;font-size:11px">' + esc2(record.type || 'Record') + ' · ' + esc2(record.amount != null ? record.amount + ' mL' : '—') + ' · ' + esc2(record.description || '') + '<div style="color:#5F5B75">' + esc2(m.visit) + ' · ' + esc2(record.at ? new Date(record.at).toLocaleString() : '—') + '</div></div>';
      });
    }
    if (plans.length) {
      html += '<div class="section-title">Care plans (' + plans.length + ')</div>';
      plans.forEach(plan => {
        const record = plan.record || {};
        html += '<div style="padding:8px 12px;border:1px solid #DAD8E3;border-radius:6px;margin-bottom:6px;font-size:12px"><strong>' + esc2(record.diagnosis || record.title || 'Care plan') + '</strong><div>' + esc2(record.plan || record.intervention || '') + '</div><div style="font-size:10px;color:#5F5B75">' + esc2(m.visit) + '</div></div>';
      });
    }
    if (notes.length) {
      html += '<div class="section-title">Nursing notes (' + notes.length + ')</div>';
      notes.slice().reverse().forEach(n => {
        const record = n.record || {};
        html += '<div style="border-left:3px solid #3A3577;padding:7px 10px;margin-bottom:6px;background:#F8F7FB;font-size:12px"><div style="font-size:10px;color:#3A3577;font-weight:700">' + esc2(record.category || 'General') + ' · ' + esc2(n.visit) + '</div><div>' + esc2(record.text || '') + '</div><div style="font-size:10px;color:#5F5B75;margin-top:2px">' + esc2(record.at ? new Date(record.at).toLocaleString() : '—') + ' · ' + esc2(record.by || '') + '</div></div>';
      });
    }
    if (sbars.length) {
      html += '<div class="section-title">Nursing handovers (' + sbars.length + ')</div>';
      sbars.forEach(item => {
        const record = item.record || {};
        html += '<div style="padding:8px 12px;border:1px solid #DAD8E3;border-radius:6px;margin-bottom:6px;font-size:12px"><strong>' + esc2(record.title || record.type || 'Handover') + '</strong><div>' + esc2(record.situation || record.note || record.text || '') + '</div><div style="font-size:10px;color:#5F5B75">' + esc2(item.visit) + ' · ' + esc2(record.at ? new Date(record.at).toLocaleString() : '—') + '</div></div>';
      });
    }
  }
  html += '</div>';
  html += '<div class="tab-content" id="profTab-billing">';
  let totalBilled = 0, totalPaid = 0;
  (p.encounters || []).forEach(e => { (e.billing || []).forEach(b => { totalBilled += Number(b.amount) || 0; }); totalPaid += Number(e.amountPaid) || 0; });
  html += '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:14px"><div style="background:#F8F7FB;border:1px solid #DAD8E3;border-radius:6px;padding:10px 12px"><div style="font-size:10px;color:#5F5B75;text-transform:uppercase">Total charged</div><div style="font-size:18px;font-weight:700">GHS ' + totalBilled.toFixed(2) + '</div></div><div style="background:#E5F1EA;border:1px solid #9bc4a8;border-radius:6px;padding:10px 12px"><div style="font-size:10px;color:#5F5B75;text-transform:uppercase">Paid</div><div style="font-size:18px;font-weight:700;color:#2B7A4B">GHS ' + totalPaid.toFixed(2) + '</div></div><div style="background:#fde8e8;border:1px solid #f0c0c0;border-radius:6px;padding:10px 12px"><div style="font-size:10px;color:#5F5B75;text-transform:uppercase">Balance</div><div style="font-size:18px;font-weight:700;color:#B3261E">GHS ' + Math.max(0, totalBilled - totalPaid).toFixed(2) + '</div></div></div>';
  html += '</div>';
  html += '<div class="tab-content" id="profTab-timeline"><div id="profTimelineHost"></div></div>';
  return html;
}
function statusClassFor(status) {
  const s = String(status || '').toLowerCase();
  if (s.indexOf('complet') >= 0 || s.indexOf('validat') >= 0 || s.indexOf('paid') >= 0) return 'badge-done';
  if (s.indexOf('progress') >= 0 || s.indexOf('prelim') >= 0 || s.indexOf('received') >= 0) return 'badge-progress';
  if (s.indexOf('reject') >= 0 || s.indexOf('cancel') >= 0) return 'badge-reject';
  return 'badge-await';
}
function wireFullChartTabs() {
  document.querySelectorAll('#profTabs .tab').forEach(tab => {
    tab.addEventListener('click', function () {
      const which = tab.dataset.tab;
      document.querySelectorAll('#profTabs .tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('[id^="profTab-"]').forEach(c => c.classList.remove('active'));
      tab.classList.add('active');
      const pane = document.getElementById('profTab-' + which);
      if (pane) pane.classList.add('active');
      if (which === 'timeline' && window.lcRenderPatientTimeline) {
        const p = currentProfileChart;
        if (p) setTimeout(() => window.lcRenderPatientTimeline('profTimelineHost', p, {}), 30);
      }
    });
  });
}
(function patchOpenProfileId() {
  const _open = window.openPatientProfile;
  if (typeof _open === 'function') {
    window.openPatientProfile = function (id) { currentProfilePatientId = id; return _open.apply(this, arguments); };
  }
})();

function amendmentWindowHours() { return 72; }

function hoursSinceValidation(order) {
  if (!order || !order.validatedAt) return null;
  var t = new Date(order.validatedAt).getTime();
  if (isNaN(t)) return null;
  return (Date.now() - t) / 3600000;
}

function canAmendResults(order) {
  var roleOk = typeof window.lcCan === 'function' ? window.lcCan('canAmend') : true;
  if (!roleOk) {
    var u0 = window.lcGetUser && window.lcGetUser();
    roleOk = !!(u0 && (u0.permissions || []).indexOf('lab.results') !== -1);
  }
  if (!roleOk) return false;
  if (!order) return roleOk;
  var hours = hoursSinceValidation(order);
  if (hours == null) return false;
  /* v8.9.32: direct amendment only within 72 hours of validation
     (exactly 72h is inside). After that, everyone — admin
     included — goes through the amendment request queue. */
  return hours <= amendmentWindowHours();
}

function canRequestAmendment(order) {
  if (!order) return false;
  var stage = order.resultStatus || order.status;
  if (stage !== 'Validated' && stage !== 'Delivered' && stage !== 'Completed') return false;
  var hours = hoursSinceValidation(order);
  if (hours == null || hours <= amendmentWindowHours()) return false;
  var u = window.lcGetUser && window.lcGetUser();
  if (!u) return false;
  var role = u.role || u.id || '';
  if (role === 'scientist' || role === 'lab_manager' || role === 'admin') return true;
  return (u.permissions || []).indexOf('lab.results') !== -1;
}

/* v8.9.32 propose-mode modal: reason + exact proposed values.
   Another Lab Scientist, the Lab Manager or an administrator sees current vs proposed and approves, rejects
   or responds; nothing changes until approval + revalidation. */
function openAmendmentRequest(panelName) {
  if (!currentCase || !panelName) return;
  const order = currentCase.orders.find(o => o.item === panelName);
  if (!order) return;
  let overlay = document.getElementById('amendmentRequestModal');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'amendmentRequestModal';
    overlay.className = 'modal-overlay';
    document.body.appendChild(overlay);
  }
  const results = order.results || {};
  const rows = Object.keys(results).map(function (param) {
    const r = results[param] || {};
    return '<div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px;align-items:center;padding:7px 0;border-bottom:1px solid #eee">' +
      '<div style="min-width:0"><strong>' + esc(param) + '</strong>' +
      '<div style="font-size:11px;color:#6B6890">Validated: ' + esc(r.value == null ? '—' : r.value) +
      (r.unit ? ' ' + esc(r.unit) : '') + (r.flag ? ' · ' + esc(r.flag) : '') + '</div></div>' +
      '<input type="text" class="amend-proposed" data-param="' + esc(param) + '" value="' +
      esc(r.value == null ? '' : r.value) + '" aria-label="Proposed value for ' + esc(param) +
      '" style="width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #D9D8EA;border-radius:8px;font:inherit">' +
      '</div>';
  }).join('');
  overlay.innerHTML =
    '<div class="modal" style="width:min(640px,100%)" role="dialog" aria-modal="true" aria-label="Request amendment">' +
    '<div class="modal-header"><div><h2>Request amendment — ' + esc(panelName) + '</h2>' +
    '<p>Validated over 72 hours ago. Another Lab Scientist, the Lab Manager or an administrator will approve, reject or respond — you cannot decide your own request. ' +
    'The validated result stays unchanged until approval and revalidation. After approval, either you or the scientist/Lab Manager/admin who approved it may revalidate.</p></div>' +
    '<button type="button" class="modal-close" aria-label="Close">×</button></div>' +
    '<div class="modal-body">' +
    '<label style="font-weight:700;font-size:12px">Reason for the correction (required)</label>' +
    '<textarea id="amendReason" rows="2" style="width:100%;box-sizing:border-box;margin:6px 0 12px;padding:8px 10px;border:1px solid #D9D8EA;border-radius:8px;font:inherit" placeholder="e.g. Transcription error — analyser printout shows 12.5"></textarea>' +
    '<div style="font-weight:700;font-size:12px;margin-bottom:4px">Proposed corrected values</div>' +
    (rows || '<p>No stored values on this result.</p>') +
    '<label style="font-weight:700;font-size:12px;display:block;margin-top:12px">Panel comment</label>' +
    '<textarea id="amendComment" rows="2" style="width:100%;box-sizing:border-box;margin-top:6px;padding:8px 10px;border:1px solid #D9D8EA;border-radius:8px;font:inherit">' +
    esc(order.panelComment || '') + '</textarea>' +
    '<div id="amendError" style="color:#B3261E;font-weight:700;font-size:12px;margin-top:8px"></div>' +
    '</div>' +
    '<div class="modal-footer" style="flex-wrap:wrap">' +
    '<button type="button" class="btn" data-amend-cancel>Cancel</button>' +
    '<button type="button" class="btn btn-primary" data-amend-submit>Send amendment request</button>' +
    '</div></div>';
  overlay.classList.add('active');
  const close = function () { overlay.classList.remove('active'); };
  overlay.querySelector('.modal-close').addEventListener('click', close);
  overlay.querySelector('[data-amend-cancel]').addEventListener('click', close);
  overlay.querySelector('[data-amend-submit]').addEventListener('click', async function (e) {
    const btn = e.currentTarget;
    const reason = document.getElementById('amendReason').value.trim();
    const errBox = document.getElementById('amendError');
    if (!reason) { errBox.textContent = 'Give the reason for the correction.'; return; }
    const proposedResults = {};
    overlay.querySelectorAll('.amend-proposed').forEach(function (input) {
      proposedResults[input.dataset.param] = { value: input.value.trim() };
    });
    btn.disabled = true;
    try {
      const amendRes = await window.lcApiFetch('/lab-amendment-requests', {
        method: 'POST',
        body: JSON.stringify({
          orderId: order.id,
          reason: reason,
          validatedAt: order.validatedAt,
          proposed: {
            results: proposedResults,
            panelComment: document.getElementById('amendComment').value.trim()
          }
        })
      });
      if (amendRes && amendRes.waitingToSync) {
        btn.disabled = false;
        errBox.textContent = 'Waiting to sync — the request is queued on this device and has not reached the server yet. Keep this open or retry when back online; the validated result is unchanged.';
        waitingSyncToast('This amendment request');
        return;
      }
      close();
      window.lcToast('Sent for another Lab Scientist, the Lab Manager or an administrator to decide. The validated result is unchanged until approved and revalidated.', 'success', { title: 'Amendment request sent' });
    } catch (err) {
      btn.disabled = false;
      errBox.textContent = (err.data && err.data.message) || err.message ||
        'Could not send the request. Try again.';
    }
  });
  const first = document.getElementById('amendReason');
  if (first) first.focus();
}

async function startAmendment(panelName) {
  if (!currentCase || !panelName) return;
  const order = currentCase.orders.find(o => o.item === panelName);
  if (!order || (order.resultStatus !== RESULT_STAGES.VALIDATED &&
      order.resultStatus !== 'Delivered' && order.status !== 'Delivered')) {
    window.lcToast('Only validated results can be amended', 'warning');
    return;
  }
  if (!canAmendResults(order)) {
    if (canRequestAmendment(order)) { openAmendmentRequest(panelName); return; }
    window.lcToast('Your role cannot amend results', 'warning');
    return;
  }

  const reason = await askReason('Amend validated result', 'Why is this result being amended? It is kept in the audit trail, and the test goes back through Review and Validate.', 'Start amendment');
  if (!reason || !reason.trim()) {
    window.lcToast('Amendment cancelled', 'info');
    return;
  }

  const beforeSnapshot = {
    results: deepClone(order.results),
    panelComment: order.panelComment || '',
    validatedAt: order.validatedAt || null,
    validatedBy: order.validatedBy || null,
      validatedById: order.validatedById || null,
      validatedByTitle: order.validatedByTitle === undefined ? null : order.validatedByTitle,
      validatedByDisplay: order.validatedByDisplay || null
  };

  const saved = await persistOrderUpdate(function (updated) {
    updated.amendments = Array.isArray(updated.amendments) ? updated.amendments : [];
    updated.amendments.push({
      at: new Date().toISOString(),
      by: (window.lcGetUser && window.lcGetUser() || {}).name || 'User',
      reason: reason.trim(),
      before: beforeSnapshot,
      after: null
    });
    updated.resultStatus = RESULT_STAGES.PRELIM;
    updated.status = 'Preliminary';
    updated.amended = true;
    updated.amendmentReason = reason.trim();
    updated.amendedAt = new Date().toISOString();
    updated.amendedBy = (window.lcGetUser && window.lcGetUser() || {}).name || 'User';
    updated.previousValidation = beforeSnapshot;
    updated.validatedAt = null;
    updated.validatedBy = null;
    updated.validatedById = null;
    updated.validatedByTitle = null;
    updated.validatedByDisplay = null;
    updated.auditTrail = updated.auditTrail || [];
    updated.auditTrail.push({
      event: 'Amendment started',
      by: updated.amendedBy,
      at: updated.amendedAt,
      note: reason.trim()
    });
  }, order);

  if (saved === 'waiting') { waitingSyncToast('This amendment'); return; }
  if (!saved) return;

  if (window.auditLog) {
    auditLog('result.amended', {
      entity: 'order',
      entityId: order.item + '@' + currentCase.visitId,
      patientId: currentCase.patientId,
      visitId: currentCase.visitId,
      before: beforeSnapshot.results,
      after: null,
      note: reason.trim()
    });
  }

  window.lcToast(panelName + ' is open for amendment and must go through Review and Validate again.', 'success', { title: 'Amendment started' });
  openPanelEntry(panelName);
}
(function patchOpenPanelEntryForAmend() {
  const orig = window.openPanelEntry;
  if (typeof orig !== 'function') return;
  window.openPanelEntry = function(panelName) {
    orig(panelName);
    setTimeout(function() {
      const banner = document.getElementById('lockBanner');
      if (!banner) return;
      const order = currentCase && currentCase.orders.find(o => o.item === panelName);
      const locked = order && (order.resultStatus === RESULT_STAGES.VALIDATED || order.resultStatus === 'Delivered');
      if (locked && (canAmendResults(order) || canRequestAmendment(order))) {
        var hrs = hoursSinceValidation(order);
        var within = hrs == null || hrs <= amendmentWindowHours();
        banner.style.display = 'block';
        banner.textContent = within
          ? 'Validated results are locked. Lab Scientists may amend within 72 hours of validation (reason required; test returns to Review → Validate).'
          : 'Validated over 72 hours ago. Use Request amendment… — another Lab Scientist, the Lab Manager or an administrator decides.';
      }
    }, 50);
  };
})();

function openDeliveryModal() {
  if (!currentCase) { window.lcToast('Open a case first', 'warning'); return; }
  const validated = currentCase.orders.filter(o => o.resultStatus === RESULT_STAGES.VALIDATED || o.status === 'Validated' || o.status === 'Completed');
  if (!validated.length) { window.lcToast('No validated results yet — nothing to deliver', 'warning'); return; }
  currentDelivery = null; currentDeliveryChannel = null;
  document.getElementById('deliveryStep1').style.display = 'block';
  document.getElementById('deliveryStep2').style.display = 'none';
  document.getElementById('btnCreateDelivery').style.display = 'inline-flex';
  document.getElementById('btnSendDelivery').style.display = 'none';
  document.getElementById('btnPrintQrReport').style.display = 'none';
  document.getElementById('deliveryLinkLabel').textContent = '🔗 PIN-protected Viewer Link';
  document.getElementById('deliveryRecipient').value = '';
  document.getElementById('deliveryRecipientGroup').style.display = 'block';
  document.getElementById('deliveryRecipientNameGroup').style.display = 'block';
  document.getElementById('deliveryTTL').disabled = false;
  document.getElementById('deliveryRecipientName').value = currentCase.doctor && currentCase.doctor !== '—' ? currentCase.doctor : '';
  document.getElementById('deliveryNote').value = '';
  document.getElementById('deliveryTTL').value = '24';
  document.querySelectorAll('#deliveryChannelGrid .channel-card').forEach(c => c.classList.remove('selected'));
  document.getElementById('deliveryInfo').innerHTML = '<div><div class="info-label">Patient</div><div class="info-value">' + esc(currentCase.patientName) + '</div></div><div><div class="info-label">Patient ID</div><div class="info-value">' + esc(currentCase.patientId) + '</div></div><div><div class="info-label">Encounter</div><div class="info-value">' + esc(currentCase.visitId) + '</div></div><div><div class="info-label">Panels</div><div class="info-value">' + validated.length + ' panel(s)</div></div>';
  document.getElementById('deliverySendStatus').innerHTML = '';
  document.getElementById('deliveryModal').classList.add('active');
}
function closeDeliveryModal() { document.getElementById('deliveryModal').classList.remove('active'); currentDelivery = null; currentDeliveryChannel = null; }
function selectDeliveryChannel(channel, el) {
  currentDeliveryChannel = channel;
  document.querySelectorAll('#deliveryChannelGrid .channel-card').forEach(c => c.classList.remove('selected'));
  if (el) el.classList.add('selected');
  const printedQr = channel === 'print';
  document.getElementById('deliveryRecipientGroup').style.display = printedQr ? 'none' : 'block';
  document.getElementById('deliveryRecipientNameGroup').style.display = printedQr ? 'none' : 'block';
  document.getElementById('deliveryTTL').value = printedQr ? '168' : '24';
  document.getElementById('deliveryTTL').disabled = printedQr;
  const localHost = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(window.location.hostname);
  document.getElementById('deliveryModalSub').textContent = printedQr
    ? 'Create a PIN-protected QR link · repeat access for 7 days' +
      (localHost
        ? ' · use a network-reachable HTTPS address for patient access'
        : '')
    : 'Create a secure link, review the message before sending, and relay the PIN separately' +
      (localHost ? ' · localhost links are not reachable by patients' : '');
  const recip = document.getElementById('deliveryRecipient');
  if (channel === 'email') recip.placeholder = 'patient@example.com';
  else if (channel === 'whatsapp') recip.placeholder = '+233244123456';
  else if (channel === 'telegram') recip.placeholder = 'Recipient label (choose the chat in Telegram)';
}
async function createDeliveryRecord() {
  if (!currentDeliveryChannel) { window.lcToast('Choose a delivery channel', 'warning'); return; }
  const recipient = currentDeliveryChannel === 'print'
    ? 'Printed report QR'
    : (document.getElementById('deliveryRecipient').value || '').trim();
  if (!recipient) { window.lcToast('Enter recipient address / number', 'warning'); return; }
  const recipientName = (document.getElementById('deliveryRecipientName').value || '').trim();
  const ttlHours = currentDeliveryChannel === 'print' ? 168 : (Number(document.getElementById('deliveryTTL').value) || 24);
  const note = (document.getElementById('deliveryNote').value || '').trim();
  const reportRef = 'LAB-' + currentCase.visitId + '-' + new Date().toISOString().slice(0,10);
  try {
    const rec = await window.lcCreateDelivery({ reportRef, patientId: currentCase.patientId, visitId: currentCase.visitId, channel: currentDeliveryChannel, recipient, recipientName, ttlHours, note });
    currentDelivery = rec;
    document.getElementById('deliveryStep1').style.display = 'none';
    document.getElementById('deliveryStep2').style.display = 'block';
    document.getElementById('btnCreateDelivery').style.display = 'none';
    document.getElementById('btnSendDelivery').style.display = currentDeliveryChannel === 'print' ? 'none' : 'inline-flex';
    document.getElementById('btnPrintQrReport').style.display = currentDeliveryChannel === 'print' ? 'inline-flex' : 'none';
    document.getElementById('deliveryPinDisplay').textContent = rec.pin;
    document.getElementById('deliveryLinkText').textContent = window.lcDeliveryViewerURL(rec.id);
    document.getElementById('deliveryLinkLabel').textContent = currentDeliveryChannel === 'print'
      ? '🔗 Printed QR Viewer Link · Repeat access for 7 days'
      : '🔗 Single-use Viewer Link';
    document.getElementById('deliverySendStatus').innerHTML = currentDeliveryChannel === 'print'
      ? '<div style="background:#E5F1EA;border:1px solid #9bc4a8;border-radius:6px;padding:12px 14px;font-size:12px;color:#1a4a2a;">✅ QR link created. Print the report, then relay the PIN separately by phone or SMS. The link allows repeat access until it expires in 7 days.</div>'
      : '<div style="background:#E5F1EA;border:1px solid #9bc4a8;border-radius:6px;padding:12px 14px;font-size:12px;color:#1a4a2a;">✅ Secure link created. Click <strong>Open Channel Composer</strong>, confirm the recipient and press Send in the opened app, then relay the PIN separately. LabCore prepares the message but does not send it automatically.</div>';
    window.lcToast('Secure link created · PIN displayed once', 'success');
  } catch (err) { window.lcToast(err.message || 'Could not create delivery', 'error'); }
}
function openPrintedQrModal() {
  openDeliveryModal();
  const card = document.querySelector('#deliveryChannelGrid .channel-card[data-channel="print"]');
  selectDeliveryChannel('print', card);
}
async function printReportWithCurrentDelivery() {
  if (!currentCase || !currentDelivery || currentDeliveryChannel !== 'print') {
    window.lcToast('Create a printed QR link first', 'error');
    return;
  }
  const printWindow = window.open('', '_blank', 'width=900,height=800');
  if (!printWindow) {
    window.lcToast('Allow popups to prepare the secure print preview.', 'warning');
    return;
  }
  printWindow.document.write('<!doctype html><title>Preparing secure report</title><p>Preparing secure QR code…</p>');
  try {
    if (window.lcSettings && window.lcSettings.ready) {
      const settingsSync = await window.lcSettings.ready;
      if (settingsSync.source !== 'server') {
        throw new Error('Facility settings could not be loaded from the server. Reload before printing.');
      }
    }
  } catch (error) {
    printWindow.close();
    window.lcToast(error.message || 'Facility settings could not be loaded.', 'error');
    return;
  }
  const { patient, encounter } = await fetchPatientForPrint();
  if (!patient || !encounter) {
    printWindow.close();
    window.lcToast('Patient or encounter data is unavailable for printing', 'error');
    return;
  }
  const orders = (currentCase.orders || []).filter(order =>
    order.type === 'Laboratory' &&
    (['Validated','Delivered'].indexOf(order.resultStatus) >= 0 || ['Validated','Delivered','Completed'].indexOf(order.status) >= 0));
  if (!orders.length) {
    printWindow.close();
    window.lcToast('No validated results to print', 'warning');
    return;
  }
  const opened = await window.lcPrintOpen('standard', {
    patient,
    encounter,
    orders,
    reportUrl: window.lcDeliveryViewerURL(currentDelivery.id),
    printWindow
  });
  if (!opened) return;
  markPrintedDelivered(encounter.visitId, orders, 'print-qr');
  if (window.auditLog) {
    auditLog('report.printed', {
      entity: 'encounter',
      entityId: encounter.visitId,
      patientId: patient.id,
      visitId: encounter.visitId,
      note: 'Standard report printed with PIN-protected QR'
    });
  }
  window.lcToast('Report printed with secure QR. Relay the displayed PIN separately.', 'success');
}
function copyDeliveryPin() { if (!currentDelivery) return; copyToClipboard(currentDelivery.pin, 'PIN copied'); }
function copyDeliveryLink() { if (!currentDelivery) return; copyToClipboard(window.lcDeliveryViewerURL(currentDelivery.id), 'Link copied'); }
function copyDeliveryWhatsAppMessage() {
  if (!currentDelivery) return;
  // Link only — the PIN is deliberately NOT in this message.
  copyToClipboard(window.lcDeliveryMessageText(currentDelivery), 'WhatsApp message copied (link only — send PIN separately)');
}
function copyToClipboard(text, toast) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => window.lcToast(toast, 'success'), () => fallbackCopy(text, toast));
  } else fallbackCopy(text, toast);
}
function fallbackCopy(text, toast) {
  const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); window.lcToast(toast, 'success'); } catch (e) { window.lcToast('Copy failed', 'error'); }
  document.body.removeChild(ta);
}
function openDeliveryLinkPreview() { if (!currentDelivery) return; window.open(window.lcDeliveryViewerURL(currentDelivery.id), '_blank'); }
function sendViaChannel() {
  if (!currentDelivery) return;
  const statusBox = document.getElementById('deliverySendStatus');
  const finalize = (okMsg) => { statusBox.innerHTML = '<div style="background:#E5F1EA;border:1px solid #9bc4a8;border-radius:6px;padding:12px 14px;font-size:12px;color:#1a4a2a;">✅ ' + esc(okMsg) + '</div>'; window.lcToast(okMsg, 'success'); };
  if (currentDeliveryChannel === 'email') {
    if (typeof window.lcSendEmailDelivery !== 'function') { window.lcToast('Email composer is unavailable', 'error'); return; }
    if (window.lcSendEmailDelivery(currentDelivery)) finalize('Gmail draft opened. Review it and press Send; then share the PIN separately.');
    else { statusBox.innerHTML = '<div style="background:#FFF4E5;border:1px solid #E3B341;border-radius:6px;padding:12px 14px;font-size:12px;color:#6B4E00;">⚠️ Gmail was blocked by the browser. Your PIN above is still valid — copy the link/message and send it yourself, then send the PIN separately.</div>'; window.lcToast('Gmail blocked — PIN still shown above', 'warning'); }
    return;
  }
  if (currentDeliveryChannel === 'whatsapp') {
    try { if (window.lcSendWhatsAppDelivery(currentDelivery)) finalize('WhatsApp opened. Confirm the recipient and press Send; then share the PIN separately.'); else { statusBox.innerHTML = '<div style="background:#FFF4E5;border:1px solid #E3B341;border-radius:6px;padding:12px 14px;font-size:12px;color:#6B4E00;">⚠️ WhatsApp was blocked by the browser. Your PIN above is still valid — use <strong>Copy WhatsApp message</strong> and paste it into WhatsApp yourself, then send the PIN separately. Or allow pop-ups and click Open Channel Composer again.</div>'; window.lcToast('WhatsApp blocked — PIN still shown above', 'warning'); } } catch (err) { window.lcToast(err.message || 'WhatsApp failed', 'error'); }
    return;
  }
  if (currentDeliveryChannel === 'telegram') {
    try {
      const res = window.lcSendTelegramDelivery(currentDelivery);
      if (res) finalize('Telegram share opened. Choose the correct recipient and press Send; then share the PIN separately.');
      else window.lcToast('Telegram window blocked', 'warning');
    } catch (err) { window.lcToast(err.message || 'Telegram failed', 'error'); }
    return;
  }
}
function openManageDeliveries() {
  if (!currentCase) { window.lcToast('Open a case first', 'warning'); return; }
  document.getElementById('manageDeliveriesSub').textContent = currentCase.patientName + ' · ' + currentCase.visitId;
  renderDeliveryList();
  document.getElementById('manageDeliveriesModal').classList.add('active');
}
function closeManageDeliveries() { document.getElementById('manageDeliveriesModal').classList.remove('active'); }
async function renderDeliveryList() {
  const box = document.getElementById('deliveryListBody');
  if (!currentCase) { box.innerHTML = '<div class="empty">No case</div>'; return; }
  box.innerHTML = '<div class="empty">Loading secure links…</div>';
  let all;
  try {
    if (!window.lcApiListPatientDeliveries) throw new Error('Delivery history API is unavailable.');
    all = (await window.lcApiListPatientDeliveries(currentCase.patientId))
      .filter(delivery => delivery.visitId === currentCase.visitId);
  } catch (error) {
    box.innerHTML = '<div class="empty">Could not load delivery history: ' + esc(error.message) + '</div>';
    return;
  }
  if (!all.length) { box.innerHTML = '<div class="empty">No secure links issued for this encounter yet.</div>'; return; }
  box.innerHTML = all.map(d => {
    const status = window.lcRenderDeliveryStatus(d);
    const channelIcon = d.channel === 'print' ? '🔳' : d.channel === 'email' ? '📧' : d.channel === 'whatsapp' ? '💬' : '✈️';
    const masked = d.channel === 'print' ? 'PIN-protected report' : window.lcMaskRecipient(d.recipient, d.channel);
    const usage = Number(d.downloadLimit) === 0 ? d.downloads + ' · repeat access' : d.downloads + '/' + d.downloadLimit;
    return '<div class="delivery-item"><div class="top-row"><div class="channel-name">' + channelIcon + ' ' + esc(d.channel === 'print' ? 'Printed QR' : d.channel.charAt(0).toUpperCase() + d.channel.slice(1)) + ' · ' + esc(masked) + '</div><span class="status-pill status-' + status.cls.replace('badge-','') + '">' + esc(status.label) + '</span></div><div class="meta-line">Created: ' + new Date(d.createdAt).toLocaleString() + ' · by ' + esc(d.createdBy) + '</div><div class="meta-line">Expires: ' + new Date(d.expiresAt).toLocaleString() + ' · Opens: ' + usage + ' · PIN shown once (reissue if lost)</div><div class="actions">' + '<button class="btn btn-sm btn-primary" onclick="reissueDelivery(\'' + esc(d.id) + '\')">🔁 Reissue PIN/link</button> ' + (d.revoked ? '<span style="font-size:11px;color:#888;">Old link revoked</span>' : '<button class="btn btn-sm" onclick="previewDelivery(\'' + esc(d.id) + '\')">🔍 Preview</button> <button class="btn btn-sm btn-danger" onclick="revokeDelivery(\'' + esc(d.id) + '\')">🚫 Revoke</button>') + '</div></div>';
  }).join("");
}
async function reissueDelivery(id) {
  const reason = prompt('Reason for reissuing this PIN/link (required, at least 10 characters).\nThe old link and PIN will stop working immediately:', 'Patient lost the PIN');
  if (reason === null) return;
  if (String(reason).trim().length < 10) { window.lcToast('Give a reason of at least 10 characters, e.g. "Patient lost the PIN".', 'warning'); return; }
  try {
    const rec = await window.lcApiReissueDelivery(id, String(reason).trim());
    currentDelivery = rec; currentDeliveryChannel = rec.channel;
    closeManageDeliveries();
    document.getElementById('deliveryStep1').style.display = 'none';
    document.getElementById('deliveryStep2').style.display = 'block';
    document.getElementById('btnCreateDelivery').style.display = 'none';
    document.getElementById('btnSendDelivery').style.display = rec.channel === 'print' ? 'none' : 'inline-flex';
    document.getElementById('btnPrintQrReport').style.display = rec.channel === 'print' ? 'inline-flex' : 'none';
    document.getElementById('deliveryPinDisplay').textContent = rec.pin;
    document.getElementById('deliveryLinkText').textContent = window.lcDeliveryViewerURL(rec.id);
    document.getElementById('deliverySendStatus').innerHTML = '<div style="background:#E5F1EA;border:1px solid #9bc4a8;border-radius:6px;padding:12px 14px;font-size:12px;color:#1a4a2a;">✅ New PIN/link issued — the old one is revoked. Copy the PIN now (shown once), send the link, then send the PIN separately.</div>';
    document.getElementById('deliveryModal').classList.add('active');
    window.lcToast('Reissued · new PIN displayed once', 'success');
  } catch (error) { window.lcToast('Could not reissue: ' + error.message, 'error'); }
}
function previewDelivery(id) { window.open(window.lcDeliveryViewerURL(id), '_blank'); }
async function revokeDelivery(id) {
  const reason = prompt('Reason for revoking this link:') || '';
  if (!confirm('Revoke this secure link?')) return;
  try {
    await window.lcRevokeDelivery(id, reason);
    window.lcToast('Link revoked', 'success');
    await renderDeliveryList();
  } catch (error) {
    window.lcToast('Could not revoke link: ' + error.message, 'error');
  }
}

document.getElementById("panelModal").addEventListener("click", e => { if (e.target.id === "panelModal") closeAllModals(); });
document.getElementById("entryModal").addEventListener("click", e => { if (e.target.id === "entryModal") closeEntryKeepPanel(); });
document.getElementById("entryFooter").addEventListener("mousedown", function () { window.__reFooterDown = Date.now(); }, true);
document.getElementById("auditModal").addEventListener("click", e => { if (e.target.id === "auditModal") document.getElementById("auditModal").classList.remove("active"); });
document.getElementById("reportModal") && document.getElementById("reportModal").addEventListener("click", e => { if (e.target.id === "reportModal") document.getElementById("reportModal").classList.remove("active"); });
document.getElementById("analyserModal").addEventListener("click", e => { if (e.target.id === "analyserModal") closeAnalyserModal(); });
document.getElementById("deliveryModal").addEventListener("click", e => { if (e.target.id === "deliveryModal") closeDeliveryModal(); });
document.getElementById("manageDeliveriesModal").addEventListener("click", e => { if (e.target.id === "manageDeliveriesModal") closeManageDeliveries(); });

function closeEntryKeepPanel() {
  if (window.lcUnsaved && !window.lcUnsaved.confirmDiscard('result-entry')) return;
  stopAutoSave();
  document.getElementById("entryModal").classList.remove("active");
  try {
    const o = currentCase && currentCase.orders.find(x => x.item === currentPanelKey);
    if (o && o.id && window.lcApiReleaseOrderLock) window.lcApiReleaseOrderLock(currentCase.visitId, o.id).catch(() => {});
  } catch (e) {}
  currentPanelKey = null;
  renderWorklist();
}
function closeAllModals() {
  if (window.lcUnsaved && !window.lcUnsaved.confirmDiscard('result-entry')) return;
  stopAutoSave();
  ["panelModal","entryModal","auditModal","reportModal","criticalOverlay","advancedSearchModal","batchEntryModal","shareModal","qrModal","statsModal","historyGraphModal","qcModal","analyserModal","patientFinderModal","patientProfileModal","deliveryModal","manageDeliveriesModal"].forEach(id => { const el = document.getElementById(id); if (el) el.classList.remove("active"); });
  currentCase = null; currentPanelKey = null; ackedCriticals = {}; deferredCriticalAcks = []; pendingCriticalQueue = []; pendingAfterAckTransition = null;
}

function exportResultsToExcel(event) {
  if (!currentCase) { window.lcToast('No case selected', 'warning'); return; }
  const data = [];
  currentCase.orders.filter(o => o.resultStatus === RESULT_STAGES.VALIDATED).forEach(o => {
    const params = getParametersForOrder(o.item);
    params.forEach(p => {
      const r = (o.results || {})[p.name] || {};
      data.push({ 'Panel': o.item, 'Parameter': p.name, 'Result': r.value || '', 'Unit': r.unit || p.unit || '', 'Reference Range': r.refText || '—', 'Flag': r.flag || '—', 'Instrument': o.instrument || o.analyser || '—', 'Patient': currentCase.patientName, 'Patient ID': currentCase.patientId, 'Visit ID': currentCase.visitId });
    });
  });
  if (!data.length) { window.lcToast('No validated results to export', 'warning'); return; }
  window.lcExportMenu(event, function () {
    return { title: 'Validated Results', sheetName: 'Results',
      filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') + `_LabResults_${currentCase.patientId}_${new Date().toISOString().slice(0,10)}`,
      subtitle: 'Patient: ' + currentCase.patientName + ' (' + currentCase.patientId + ') · Visit ' + currentCase.visitId,
      rows: data };
  });
}
function exportWorklistToExcel(event) {
  const data = cases.filter(matchesStage).map(c => ({ 'Specimen ID': c.specimenId || '—', 'Patient': c.patientName, 'Patient ID': c.patientId, 'Visit ID': c.visitId, 'Doctor': c.doctor || '—', 'Received': c.receivedAt || '—', 'Status': c.overall || '—', 'Panels': (c.orders || []).map(o => o.item).join(', ') }));
  if (!data.length) { window.lcToast('No data', 'warning'); return; }
  window.lcExportMenu(event, function () {
    return { title: 'Results Worklist', sheetName: 'Worklist',
      filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') + `_Worklist_${new Date().toISOString().slice(0,10)}`,
      subtitle: 'Cases matching the current worklist stage filter',
      rows: data };
  });
}
function showStatistics() { window.lcToast('Statistics (stub)', 'info'); }
function lcExportModalTables(event, containerId, title) {
  var box = document.getElementById(containerId);
  var data = window.lcExportTablesData(box, { title: title,
    filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') + '_' +
      title.replace(/[^A-Za-z0-9]+/g, '-') + '_' + new Date().toISOString().slice(0, 10) });
  if (!data.sheets.length || !data.sheets.some(function (s) { return s.rows.length; })) {
    window.lcToast('No ' + title.toLowerCase() + ' data on screen to export', 'warning');
    return;
  }
  window.lcExportMenu(event, function () { return data; });
}
function exportStatistics(event) { lcExportModalTables(event, 'statsContent', 'Result Statistics'); }
function exportQCData(event) { lcExportModalTables(event, 'qcContent', 'Quality Control'); }
function exportHistoryData(event) {
  var h = window.__lcHistoryExport;
  if (!h || !h.results || !h.results.length) {
    window.lcToast('Open a result history first, then export it', 'warning');
    return;
  }
  window.lcExportMenu(event, function () {
    return { title: 'Result History — ' + h.testName, sheetName: 'History',
      filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') +
        '_History_' + h.patientId + '_' + new Date().toISOString().slice(0, 10),
      subtitle: 'Patient: ' + h.patientName + ' (' + h.patientId + ') · ' + h.testName,
      columns: ['Date', 'Value', 'Unit', 'Flag'],
      rows: h.results.map(function (r) { return [String(r.date || '').slice(0, 10), r.value, r.unit || '', r.flag || '']; }) };
  });
}

function openScanMode() {
  if (typeof window.lcScanStart !== 'function') { window.lcToast('Scan module not loaded', 'error'); return; }
  window.lcScanStart({ title: 'Scan specimen label', hint: 'Case will open automatically for the matched specimen.', onScan: function (code) { handleScannedSpecimen(code); } });
}
function handleScannedSpecimen(code) {
  const clean = String(code || '').trim();
  if (!clean) return;
  const idx = cases.findIndex(c => c.specimenId === clean || c.visitId === clean || c.patientId === clean);
  if (idx < 0) { window.lcToast('No case matches "' + clean + '"', 'warning'); return; }
  const c = cases[idx];
  if (c.overall === RESULT_STAGES.VALIDATED) openFinalReport(idx);
  else openPanelList(idx);
  window.lcToast('Case loaded: ' + c.patientName + ' · ' + c.specimenId, 'success');
}
window.openScanMode = openScanMode;

function showAdvancedSearch() { document.getElementById('advancedSearchModal').classList.add('active'); }
function applyAdvancedSearch() {
  const dateFrom = document.getElementById('searchDateFrom').value;
  const dateTo = document.getElementById('searchDateTo').value;
  const department = document.getElementById('searchDepartment').value;
  const priority = document.getElementById('searchPriority').value;
  const status = document.getElementById('searchStatus').value;
  const flag = document.getElementById('searchFlag').value;
  let filtered = cases.filter(matchesStage);
  if (dateFrom) filtered = filtered.filter(c => c.receivedAt >= dateFrom);
  if (dateTo) filtered = filtered.filter(c => c.receivedAt <= dateTo);
  if (department) filtered = filtered.filter(c => c.orders.some(o => o.department === department));
  if (priority) filtered = filtered.filter(c => c.orders.some(o => o.priority === priority));
  if (status) filtered = filtered.filter(c => c.orders.some(o => o.resultStatus === status));
  if (flag) filtered = filtered.filter(c => c.orders.some(o => o.results && Object.values(o.results).some(r => r.flag === flag)));
  if (!filtered.length) { document.getElementById("worklistBody").innerHTML = '<tr><td colspan="8" class="empty">No cases match the filters.</td></tr>'; return; }
  renderFilteredWorklist(filtered);
  document.getElementById('advancedSearchModal').classList.remove('active');
  window.lcToast('Applied ' + filtered.length + ' results', 'info');
}
function clearAdvancedSearch() {
  ['searchDateFrom','searchDateTo','searchDepartment','searchPriority','searchStatus','searchFlag'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  renderWorklist();
  document.getElementById('advancedSearchModal').classList.remove('active');
}

loadPanelsConfig();
panelConfigReady = syncPanelConfigFromServer();
renderWorklist();
setInterval(renderWorklist, 30000);

(async function initServerBackedWorklist() {
  try {
    const serverCases = await loadCasesFromServer();
    let localCases = loadCases();
    if ((!localCases || !localCases.length) && window.lcApiGetPatients) {
      try {
        const remote = await window.lcApiGetPatients();
        if (Array.isArray(remote) && remote.length) {
          window.lcMemSetPatients(remote);
          localCases = loadCases();
        }
      } catch (e) {}
    }
    const chosen = (serverCases && serverCases.length) ? serverCases : localCases;
    if (chosen && chosen.length) {
      serverCasesCache = chosen;
      cases = chosen;
      if (typeof updateSummary === 'function') updateSummary(cases);
      if (typeof updateDashboardStats === 'function') updateDashboardStats(cases);
      if (typeof renderWorklist === 'function') renderWorklist();
      console.log('[result-entry] worklist replaced with ' + cases.length + ' server cases');
    } else {
      console.log('[result-entry] no cases from server or local patients');
    }
  } catch (e) {
    console.warn('[result-entry] server-backed worklist failed:', e.message);
  }
  try {
    const params = new URLSearchParams(window.location.search);
    const pParam = params.get('patient');
    const vParam = params.get('visit');
    if (pParam && vParam) {
      setTimeout(function () {
        const idx = cases.findIndex(c => String(c.patientId) === String(pParam) && String(c.visitId) === String(vParam));
        if (idx >= 0) {
          window.lcToast('Opening case from Sample Registration…', 'info');
          openPanelList(idx);
          window.history.replaceState({}, '', window.location.pathname);
        } else {
          window.lcToast('Case not found for patient ' + pParam + ' / visit ' + vParam + '. Showing the worklist instead.', 'warning');
        }
      }, 500);
    }
  } catch (e) {
    console.warn('[result-entry] could not honor URL params:', e.message);
  }
})();

console.log('🧪 LabCore Result Entry loaded — deletion request wired');
