// Result values core (v8.9.14, commas/wording v8.9.41): censored
// numeric results (>30, <0.5, >=30,000, '30,000 and over'),
// neutral coded roles, and structured age groups. One logic, used by
// result entry, dual-mode, print, analyser import and delta checks.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.lcResultValues = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';
  // Thousands commas are part of the number (30,000 parasites/µL):
  // grouping must be valid (30,000 yes; 30,00 no) so a comma can
  // never silently truncate a large result to its first group.
  const NUM = '[+-]?(?:\\d{1,3}(?:,\\d{3})+(?:\\.\\d*)?|\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?';
  const CENSORED_RE = new RegExp('^\\s*(>=|<=|>|<|=|≥|≤)?\\s*(' + NUM + ')\\s*$', 'i');
  // Wording scientists actually write: "30,000 and over" / "or more"
  // / "and above" mean >= ; "over 30,000" means >.
  const AND_OVER_RE = new RegExp('^\\s*(' + NUM + ')\\s+(?:and\\s+over|or\\s+more|and\\s+above|or\\s+above)\\s*$', 'i');
  const OR_UNDER_RE = new RegExp('^\\s*(' + NUM + ')\\s+(?:or\\s+under|or\\s+less|and\\s+under|and\\s+below)\\s*$', 'i');
  const WORD_PREFIX_RE = new RegExp('^\\s*(over|above|under|below|at\\s+least|at\\s+most)\\s+(' + NUM + ')\\s*$', 'i');
  const WORD_OP = { over: '>', above: '>', under: '<', below: '<',
    'at least': '>=', 'at most': '<=' };

  function parseNumericResult(value) {
    if (value == null) return null;
    const raw = String(value).trim();
    if (!raw) return null;
    let op = '', numText = null, wording = false;
    const m = raw.match(CENSORED_RE);
    if (m) { op = m[1] || ''; numText = m[2]; }
    else {
      const a = raw.match(AND_OVER_RE);
      const u = a ? null : raw.match(OR_UNDER_RE);
      const o = (a || u) ? null : raw.match(WORD_PREFIX_RE);
      if (a) { op = '>='; numText = a[1]; wording = true; }
      else if (u) { op = '<='; numText = u[1]; wording = true; }
      else if (o) { op = WORD_OP[o[1].toLowerCase().replace(/\s+/g, ' ')]; numText = o[2]; wording = true; }
      else return null;
    }
    const n = Number(numText.replace(/,/g, ''));
    if (!Number.isFinite(n)) return null;
    if (op === '≥') op = '>=';
    if (op === '≤') op = '<=';
    return { operator: op, value: n, raw, censored: Boolean(op) && op !== '=',
      // Preserve exactly what was entered (commas and wording);
      // only operator spacing is normalised for symbol forms.
      display: wording ? raw : (op ? op + ' ' : '') + numText.replace(/^\+/, '') };
  }
  function isNumericResult(value) { return Boolean(parseNumericResult(value)); }

  // Interval flagging. A censored result is an interval:
  //   >x  -> (x, +inf)    >=x -> [x, +inf)
  //   <x  -> (-inf, x)    <=x -> (-inf, x]
  // Flag only what is DEFINITELY true for the whole interval:
  //   >30 vs max 5  -> H (every possible value is above max)
  //   >30 vs max 40 -> '' indeterminate (could be 35 or 50)
  //   <5  vs min 10 -> L ; <5 vs min 0 -> '' indeterminate
  // Critical bounds win when definitely crossed. A plain number keeps
  // the classic LL/L/N/H/HH behaviour. No bounds -> no flag.
  function flagNumeric(value, range) {
    range = range || {};
    const p = parseNumericResult(value);
    if (!p) return { code: '', cls: 'flag-none', abnormal: false, reason: 'not_numeric' };
    const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
    const min = num(range.min), max = num(range.max);
    const cLow = num(range.criticalLow), cHigh = num(range.criticalHigh);
    if (min == null && max == null && cLow == null && cHigh == null) {
      return { code: '', cls: 'flag-none', abnormal: false, reason: 'no_range' };
    }
    const x = p.value, op = p.operator;
    // Definitely above a threshold t: plain >t; >x with x>=t; >=x with x>t.
    const definitelyAbove = t => t == null ? false
      : op === '' ? x > t
      : op === '>' ? x >= t
      : op === '>=' ? x > t
      : false;
    const definitelyBelow = t => t == null ? false
      : op === '' ? x < t
      : op === '<' ? x <= t
      : op === '<=' ? x < t
      : false;
    if (definitelyBelow(cLow)) return { code: 'LL', cls: 'flag-LL', abnormal: true };
    if (definitelyAbove(cHigh)) return { code: 'HH', cls: 'flag-HH', abnormal: true };
    if (definitelyBelow(min)) return { code: 'L', cls: 'flag-L', abnormal: true };
    if (definitelyAbove(max)) return { code: 'H', cls: 'flag-H', abnormal: true };
    if (!op || op === '=') {
      // Plain number inside (or on) the bounds that exist.
      if ((min == null || x >= min) && (max == null || x <= max) &&
          (cLow == null || x >= cLow) && (cHigh == null || x <= cHigh)) {
        return { code: 'N', cls: 'flag-N', abnormal: false };
      }
      return { code: '', cls: 'flag-none', abnormal: false };
    }
    // Censored but not definitely outside: could still be normal.
    // Never invent H/L, and never claim N either.
    return { code: '', cls: 'flag-none', abnormal: false, indeterminate: true,
      reason: 'censored_indeterminate' };
  }

  function normalizeRole(role) {
    const r = String(role || '').trim().toLowerCase();
    if (r === 'normal') return 'normal';
    if (r === 'abnormal') return 'abnormal';
    // Legacy 'ignore' and every neutral spelling map to neutral.
    return 'neutral';
  }
  function roleLabel(role) {
    const r = normalizeRole(role);
    return r === 'normal' ? 'Normal' : r === 'abnormal' ? 'Abnormal' : 'No flag (neutral)';
  }
  function normalizeOptions(options) {
    return (Array.isArray(options) ? options : [])
      .filter(o => o && String(o.value == null ? '' : o.value).trim() !== '')
      .map(o => ({ value: String(o.value).trim(), role: normalizeRole(o.role) }));
  }
  function normalizeQual(v) {
    return String(v || '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  }
  // Coded/free-text flag. All-neutral configurations (pregnancy
  // Positive/Negative) produce no flag. Free text with no expected
  // normal values produces no flag. Unknown coded value: abnormal
  // only when the configuration actually distinguishes normal from
  // abnormal; if every option is neutral, nothing is abnormal.
  function flagCoded(value, options) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return { code: '', cls: 'flag-none', abnormal: false };
    const opts = normalizeOptions(options);
    if (!opts.length) return { code: '', cls: 'flag-none', abnormal: false };
    const match = opts.find(o => normalizeQual(o.value) === normalizeQual(raw));
    if (!match) {
      if (opts.every(o => o.role === 'neutral')) {
        return { code: '', cls: 'flag-none', abnormal: false };
      }
      return { code: 'A', cls: 'flag-H', abnormal: true, reason: 'value_not_in_allowed_list' };
    }
    if (match.role === 'normal') return { code: 'N', cls: 'flag-N', abnormal: false };
    if (match.role === 'abnormal') return { code: 'A', cls: 'flag-H', abnormal: true };
    return { code: '', cls: 'flag-none', abnormal: false };
  }
  function flagFreeText(value, normalValues) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return { code: '', cls: 'flag-none', abnormal: false };
    const normals = (Array.isArray(normalValues) ? normalValues : [])
      .map(normalizeQual).filter(Boolean);
    if (!normals.length) return { code: '', cls: 'flag-none', abnormal: false };
    return normals.includes(normalizeQual(raw))
      ? { code: 'N', cls: 'flag-N', abnormal: false }
      : { code: 'A', cls: 'flag-H', abnormal: true };
  }
  function codedRefText(options, interpretation) {
    if (interpretation && String(interpretation).trim()) return String(interpretation).trim();
    const normals = normalizeOptions(options).filter(o => o.role === 'normal').map(o => o.value);
    return normals.length ? 'Normal: ' + normals.join(' / ') : '—';
  }

  // ---- Structured age groups ----
  // Meta: { name, ageFrom, ageTo (null = open), ageUnit: days|months|years }
  // Bounds are inclusive. A group "1-18 years" covers from the 1st
  // birthday up to (not including) the 19th birthday in day terms:
  // we convert with 365.25/30.44 and treat ageTo as inclusive of that
  // whole unit, matching the old label behaviour closely enough while
  // boundaries stay predictable (see ageGroupContains).
  const UNIT_DAYS = { days: 1, months: 30.44, years: 365.25 };
  function parseAgeGroupLabel(label) {
    const s = String(label || '').trim().toLowerCase();
    if (!s || s === 'all' || s === 'all ages') return null;
    let m = s.match(/^(\d+(?:\.\d+)?)\s*[-–—]\s*(\d+(?:\.\d+)?)\s*(days?|months?|years?|yrs?)$/);
    if (m) return { ageFrom: Number(m[1]), ageTo: Number(m[2]),
      ageUnit: m[3].startsWith('day') ? 'days' : m[3].startsWith('month') ? 'months' : 'years' };
    m = s.match(/^(\d+(?:\.\d+)?)\s*\+\s*(days?|months?|years?|yrs?)$/);
    if (m) return { ageFrom: Number(m[1]), ageTo: null,
      ageUnit: m[2].startsWith('day') ? 'days' : m[2].startsWith('month') ? 'months' : 'years' };
    m = s.match(/^(?:under|below|<)\s*(\d+(?:\.\d+)?)\s*(days?|months?|years?|yrs?)$/);
    if (m) return { ageFrom: 0, ageTo: Number(m[1]),
      ageUnit: m[2].startsWith('day') ? 'days' : m[2].startsWith('month') ? 'months' : 'years' };
    return null;
  }
  function ageGroupMeta(key, node) {
    if (node && node._meta && typeof node._meta === 'object') {
      const meta = node._meta;
      const unit = UNIT_DAYS[meta.ageUnit] ? meta.ageUnit : 'years';
      const from = meta.ageFrom == null || meta.ageFrom === '' ? null : Number(meta.ageFrom);
      const to = meta.ageTo == null || meta.ageTo === '' ? null : Number(meta.ageTo);
      if (from != null && Number.isFinite(from)) {
        return { name: meta.name || key, ageFrom: from,
          ageTo: to != null && Number.isFinite(to) ? to : null, ageUnit: unit, structured: true };
      }
    }
    const parsed = parseAgeGroupLabel(key);
    if (parsed) return Object.assign({ name: key, structured: true }, parsed);
    return { name: key, ageFrom: null, ageTo: null, ageUnit: 'years', structured: false };
  }
  function ageGroupSpanDays(meta) {
    if (!meta || !meta.structured) return Infinity;
    const f = UNIT_DAYS[meta.ageUnit] || 365.25;
    const from = meta.ageFrom * f;
    const to = meta.ageTo == null ? Infinity : (meta.ageTo + 1) * f;
    return to - from;
  }
  function ageGroupContains(meta, ageDays) {
    if (!meta || !meta.structured || ageDays == null || !Number.isFinite(ageDays)) return false;
    const f = UNIT_DAYS[meta.ageUnit] || 365.25;
    const fromDays = meta.ageFrom * f;
    // Inclusive of the whole final unit: "1-18 years" contains an
    // 18-year-old until the 19th birthday; "0-12 months" contains a
    // 12-month-old until 13 months. Open-ended has no top.
    const toDays = meta.ageTo == null ? Infinity : (meta.ageTo + 1) * f;
    return ageDays >= fromDays && ageDays < toDays;
  }
  function ageGroupLabel(meta) {
    if (!meta || (meta.ageFrom == null && !meta.structured)) return meta && meta.name ? meta.name : 'All Ages';
    const unit = meta.ageUnit;
    if (meta.ageTo == null) return meta.ageFrom + '+ ' + unit;
    return meta.ageFrom + '-' + meta.ageTo + ' ' + unit;
  }
  function ageGroupsOverlap(a, b) {
    if (!a || !b || !a.structured || !b.structured) return false;
    const fa = UNIT_DAYS[a.ageUnit] || 365.25, fb = UNIT_DAYS[b.ageUnit] || 365.25;
    const aFrom = a.ageFrom * fa, aTo = a.ageTo == null ? Infinity : (a.ageTo + 1) * fa;
    const bFrom = b.ageFrom * fb, bTo = b.ageTo == null ? Infinity : (b.ageTo + 1) * fb;
    return aFrom < bTo && bFrom < aTo;
  }
  // Ordered candidate age keys for a patient: narrowest matching
  // structured group first, then wider matches, then all-ages.
  // Unstructured legacy names (Children/Adult) never auto-match.
  function ageGroupCandidates(ageCont, ageDays) {
    const keys = Object.keys(ageCont || {}).filter(k => k !== '_meta');
    const allKey = keys.find(k => /^(all|all ages)$/i.test(String(k).trim())) || null;
    const matches = [];
    if (ageDays != null && Number.isFinite(ageDays) && ageDays >= 0) {
      keys.forEach((key, index) => {
        if (key === allKey) return;
        const meta = ageGroupMeta(key, ageCont[key]);
        if (ageGroupContains(meta, ageDays)) {
          matches.push({ key, span: ageGroupSpanDays(meta), index });
        }
      });
      matches.sort((a, b) => a.span - b.span || a.index - b.index);
    }
    const out = matches.map(m => m.key);
    if (allKey && !out.includes(allKey)) out.push(allKey);
    return out;
  }
  function sexCandidates(sex) {
    const s = String(sex || '').trim().toLowerCase();
    const want = s.startsWith('f') ? 'Female' : s.startsWith('m') ? 'Male' : null;
    return want ? [want, 'all'] : ['all'];
  }
  // Per-analyte fallback: specific age/sex -> age/all sexes ->
  // all ages/sex -> all/all. Returns { range, ageKey, sexKey }.
  function findAnalyteRange(ageCont, analyte, ageDays, sex) {
    if (!ageCont || !analyte) return null;
    const wanted = String(analyte).toLowerCase();
    const ages = ageGroupCandidates(ageCont, ageDays);
    const sexes = sexCandidates(sex);
    // Build ordered (age,sex) pairs honouring the fallback order.
    const pairs = [];
    const allKey = ages.find(k => /^(all|all ages)$/i.test(String(k).trim())) || null;
    const specificAges = ages.filter(k => k !== allKey);
    specificAges.forEach(a => sexes.forEach(s => pairs.push([a, s])));
    if (allKey) sexes.forEach(s => pairs.push([allKey, s]));
    const seen = new Set();
    for (const [ageKey, sexKeyWanted] of pairs) {
      const node = ageCont[ageKey];
      if (!node || typeof node !== 'object') continue;
      const actualSex = Object.keys(node).find(k => k !== '_meta' &&
        String(k).trim().toLowerCase() === sexKeyWanted.toLowerCase());
      if (!actualSex) continue;
      const dedupe = ageKey + '|' + actualSex;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      const sexNode = node[actualSex];
      if (!sexNode || typeof sexNode !== 'object') continue;
      const hitKey = Object.keys(sexNode).find(k => k.toLowerCase() === wanted);
      if (hitKey && sexNode[hitKey] && typeof sexNode[hitKey] === 'object') {
        return { range: sexNode[hitKey], ageKey, sexKey: actualSex, analyteKey: hitKey };
      }
    }
    return null;
  }

  return { parseNumericResult, isNumericResult, flagNumeric,
    normalizeRole, roleLabel, normalizeOptions, flagCoded, flagFreeText,
    codedRefText, parseAgeGroupLabel, ageGroupMeta, ageGroupContains,
    ageGroupSpanDays, ageGroupLabel, ageGroupsOverlap,
    ageGroupCandidates, sexCandidates, findAnalyteRange, UNIT_DAYS };
});
