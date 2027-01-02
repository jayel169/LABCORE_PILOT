// shared/labcore-ids.js
// ID pattern engine — used by Settings (preview), frontend pages, and the backend.
// Pure function, no DOM, no localStorage. Same behaviour everywhere.
(function (root) {
  'use strict';

  var DEFAULT_FORMATS = {
    patient:  { pattern: '{facilityShort}-{YYYY}{MM}{DD}-{seq:4}', reset: 'daily',  nextSeq: 1 },
    visit:    { pattern: '{facilityShort}-{YYYY}{MM}{DD}-{seq:4}', reset: 'daily',  nextSeq: 1 },
    specimen: { pattern: 'SP-{YYYY}{MM}{DD}-{seq:4}',              reset: 'daily',  nextSeq: 1 },
    employee: { pattern: '{seq:1}',                               reset: 'never',  nextSeq: 1 }, // v8.9.52 plain 1, 2, 3...
    receipt:  { pattern: 'RCPT-{YYYY}{MM}{DD}-{seq:6}',            reset: 'daily',  nextSeq: 1 },
    accession:{ pattern: 'IMG-{YYYY}{MM}{DD}-{seq:4}',             reset: 'daily',  nextSeq: 1 }
  };

  var VALID_TOKENS = ['facilityShort', 'YYYY', 'YY', 'MM', 'DD', 'seq'];

  // Returns the reset period key for a date — e.g. "2026-10-26" for daily,
  // "2026-10" for monthly, "2026" for yearly, "" for never.
  function periodKey(reset, date) {
    var d = date || new Date();
    if (reset === 'never') return '';
    var yyyy = String(d.getFullYear());
    var mm = String(d.getMonth() + 1).padStart(2, '0');
    var dd = String(d.getDate()).padStart(2, '0');
    if (reset === 'daily')   return yyyy + '-' + mm + '-' + dd;
    if (reset === 'monthly') return yyyy + '-' + mm;
    if (reset === 'yearly')  return yyyy;
    return '';
  }

  // Extract every {token} reference in the pattern.
  function extractTokens(pattern) {
    var tokens = [];
    var re = /\{([a-zA-Z]+)(?::(\d+))?\}/g;
    var m;
    while ((m = re.exec(String(pattern || ''))) !== null) {
      tokens.push({ name: m[1], width: m[2] ? Number(m[2]) : null, raw: m[0] });
    }
    return tokens;
  }

  // Validate a pattern. Returns { ok: true } or { ok: false, error: '...' }.
  function validatePattern(pattern, opts) {
    if (!pattern || typeof pattern !== 'string') {
      return { ok: false, error: 'Pattern must be a non-empty string.' };
    }
    if (pattern.length > 120) {
      return { ok: false, error: 'Pattern is too long (max 120 characters).' };
    }
    var tokens = extractTokens(pattern);
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (VALID_TOKENS.indexOf(t.name) === -1) {
        return { ok: false, error: 'Unknown token {' + t.name + '}.' };
      }
      if (t.name === 'seq') {
        var w = t.width || 4;
        if (w < 1 || w > 10) {
          return { ok: false, error: '{seq:N} width must be between 1 and 10.' };
        }
      } else if (t.width != null) {
        return { ok: false, error: '{' + t.name + '} does not take a width.' };
      }
    }
    var seqCount = tokens.filter(function (t) { return t.name === 'seq'; }).length;
    if (seqCount !== 1) {
      return { ok: false, error: 'Pattern must contain exactly one {seq} or {seq:N}.' };
    }
    // Duplicates like {YYYY}{YYYY} are fine; only {seq} is restricted.
    return { ok: true, tokens: tokens };
  }

  // Render an ID from a pattern + a concrete sequence number.
  function render(pattern, seq, opts) {
    opts = opts || {};
    var now = opts.date || new Date();
    // v8.9 white-label: new IDs carry the facility short code; neutral
    // DC fallback, never the software name. Existing IDs are unchanged.
    var facilityShort = String(opts.facilityShort || '')
      .toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'DC';

    var yyyy = String(now.getFullYear());
    var yy = yyyy.slice(-2);
    var mm = String(now.getMonth() + 1).padStart(2, '0');
    var dd = String(now.getDate()).padStart(2, '0');

    return String(pattern).replace(/\{([a-zA-Z]+)(?::(\d+))?\}/g, function (m, name, widthStr) {
      switch (name) {
        case 'facilityShort': return facilityShort;
        case 'YYYY':          return yyyy;
        case 'YY':            return yy;
        case 'MM':            return mm;
        case 'DD':            return dd;
        case 'seq': {
          var width = widthStr ? Number(widthStr) : 4;
          return String(seq).padStart(width, '0');
        }
        default: return m; // should not happen after validation
      }
    });
  }

  // Full generate call — increments a counter, handles resets, returns
  // both the new ID and the new counter state. Caller stores the state.
  function generate(config, facilityShort, date) {
    var d = date || new Date();
    var reset = config.reset || 'daily';
    var period = periodKey(reset, d);
    var state = config.__state || {};
    // The counter is stored as { period, value }. If the period changed since
    // the last call, the counter resets to 1.
    var currentPeriod = state.period;
    var currentSeq = Number(state.value) || 0;
    if (currentPeriod !== period) { currentSeq = 0; }
    var nextSeq = currentSeq + 1;
    var id = render(config.pattern, nextSeq, { date: d, facilityShort: facilityShort });
    return {
      id: id,
      nextState: { period: period, value: nextSeq }
    };
  }

  var api = {
    DEFAULT_FORMATS: DEFAULT_FORMATS,
    VALID_TOKENS: VALID_TOKENS,
    periodKey: periodKey,
    extractTokens: extractTokens,
    validatePattern: validatePattern,
    render: render,
    generate: generate
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;               // Node / backend
  } else {
    root.lcIds = api;                   // Browser
  }
})(typeof window !== 'undefined' ? window : this);