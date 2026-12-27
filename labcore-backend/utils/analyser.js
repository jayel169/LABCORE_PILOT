// utils/analyser.js — pure parsers for analyser result messages (v7 bundle 3).
// HL7 v2 ORU^R01, ASTM E1381/E1394 text records, and CSV exports.
// No DB access here: routes/labpower.js matches + applies what these return.
//
// Every parser returns: [{ specimenId, patientId, code, value, unit, flag, raw }]
// specimenId is the accession/specimen barcode the analyser was given.
'use strict';
const resultValues = require('./result-values');

function clean(v) { return v == null ? '' : String(v).trim(); }

// ---------- HL7 ORU^R01 ----------
// Segments separated by \r (or \n). Field separator from MSH-1 (usually |),
// component separator ^. Specimen/accession: OBR-3 (filler order number),
// falling back to OBR-2 (placer), SPM-2, then PID-3 (patient id).
// Result: OBX-3 code (component 1), OBX-5 value, OBX-6 units, OBX-8 flag.
function parseHL7(text) {
  const src = String(text || '').replace(/\r\n/g, '\r').replace(/\n/g, '\r');
  const segments = src.split('\r').map(s => s.trim()).filter(Boolean);
  if (!segments.length || !/^MSH/.test(segments[0])) {
    throw Object.assign(new Error('Not an HL7 message: MSH segment missing'), { code: 'invalid_hl7' });
  }
  const sep = segments[0].charAt(3) || '|';
  const out = [];
  let specimenId = '';
  let patientId = '';
  let orderCode = '';
  for (const seg of segments) {
    const f = seg.split(sep);
    const type = f[0];
    if (type === 'PID') {
      patientId = clean((f[3] || '').split('^')[0]) || patientId;
    } else if (type === 'SPM') {
      specimenId = clean((f[2] || '').split('^')[0]) || specimenId;
    } else if (type === 'OBR') {
      // OBR-2 placer order no, OBR-3 filler order no (= accession on most analysers)
      specimenId = clean((f[3] || '').split('^')[0]) || clean((f[2] || '').split('^')[0]) || specimenId;
      orderCode = clean((f[4] || '').split('^')[0]) || orderCode;
    } else if (type === 'OBX') {
      const code = clean((f[3] || '').split('^')[0]);
      const value = clean(f[5]);
      if (!code || value === '') continue;
      out.push({
        specimenId: specimenId || '',
        patientId: patientId || '',
        orderCode,
        code,
        value,
        unit: clean((f[6] || '').split('^')[0]),
        flag: clean(f[8]),
        raw: seg
      });
    }
  }
  return out;
}

// ---------- ASTM E1394 ----------
// Records: H header, P patient, O order, R result, L terminator.
// Field separator |, component ^. Specimen: O-2 (fallback O-3), patient P-3.
// Result: R-2 test id (^^^CODE), R-3 value, R-4 units, R-6 flag.
function parseASTM(text) {
  const lines = String(text || '').split(/\r\n|\r|\n/).map(s => s.trim()).filter(Boolean);
  if (!lines.length || !lines.some(l => l.startsWith('R|') || l.startsWith('H|'))) {
    throw Object.assign(new Error('Not an ASTM message: H/R records missing'), { code: 'invalid_astm' });
  }
  const out = [];
  let specimenId = '';
  let patientId = '';
  for (const line of lines) {
    // Strip ASTM frame control chars if a raw capture was pasted.
    const cleanLine = line.replace(/[\x02\x03\x04\x05\x06\x15]/g, '');
    const f = cleanLine.split('|');
    const type = f[0];
    if (type === 'P') {
      patientId = clean((f[3] || '').split('^')[0]) || patientId;
    } else if (type === 'O') {
      specimenId = clean((f[2] || '').split('^')[0]) || clean((f[3] || '').split('^')[0]) || specimenId;
    } else if (type === 'R') {
      const parts = (f[2] || '').split('^').map(clean).filter(Boolean);
      const code = parts.length ? parts[parts.length - 1] : '';
      const value = clean(f[3]);
      if (!code || value === '') continue;
      out.push({
        specimenId: specimenId || '',
        patientId: patientId || '',
        code,
        value,
        unit: clean(f[4]),
        flag: clean(f[6]) || clean(f[7]),
        raw: cleanLine
      });
    }
  }
  return out;
}

// ---------- CSV ----------
// Header row required. Recognised columns (case-insensitive, flexible):
// specimen/accession/sample/barcode, code/test/analyte/parameter,
// value/result, unit/units, patient/patient_id, flag.
function splitCsvLine(line) {
  const cells = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === ';' || ch === '\t') { cells.push(cur); cur = ''; }
    else cur += ch;
  }
  cells.push(cur);
  return cells.map(c => c.trim());
}

const CSV_COLUMNS = {
  specimenId: ['specimen', 'specimen_id', 'specimenid', 'accession', 'accession_number', 'sample', 'sample_id', 'barcode'],
  patientId: ['patient', 'patient_id', 'patientid'],
  code: ['code', 'test', 'test_code', 'analyte', 'parameter', 'param'],
  value: ['value', 'result', 'result_value'],
  unit: ['unit', 'units'],
  flag: ['flag']
};

function parseCSV(text) {
  const lines = String(text || '').split(/\r\n|\r|\n/).filter(l => l.trim() !== '');
  if (lines.length < 2) {
    throw Object.assign(new Error('CSV needs a header row and at least one result row'), { code: 'invalid_csv' });
  }
  const header = splitCsvLine(lines[0]).map(h => h.toLowerCase().replace(/\s+/g, '_'));
  const idx = {};
  for (const [field, names] of Object.entries(CSV_COLUMNS)) {
    idx[field] = header.findIndex(h => names.includes(h));
  }
  if (idx.specimenId < 0 || idx.code < 0 || idx.value < 0) {
    throw Object.assign(
      new Error('CSV header must include specimen/accession, code/test and value/result columns'),
      { code: 'invalid_csv' });
  }
  const out = [];
  for (const line of lines.slice(1)) {
    const cells = splitCsvLine(line);
    const code = clean(cells[idx.code]);
    const value = clean(cells[idx.value]);
    if (!code || value === '') continue;
    out.push({
      specimenId: clean(cells[idx.specimenId]),
      patientId: idx.patientId >= 0 ? clean(cells[idx.patientId]) : '',
      code,
      value,
      unit: idx.unit >= 0 ? clean(cells[idx.unit]) : '',
      flag: idx.flag >= 0 ? clean(cells[idx.flag]) : '',
      raw: line
    });
  }
  return out;
}

function parseAnalyserMessage(protocol, text) {
  const p = String(protocol || '').toLowerCase();
  if (p === 'hl7') return parseHL7(text);
  if (p === 'astm') return parseASTM(text);
  if (p === 'csv') return parseCSV(text);
  throw Object.assign(new Error('Unknown analyser protocol: ' + protocol), { code: 'invalid_protocol' });
}

// ---------- auto-flagging vs a reference range ----------
// range: { min, max, criticalLow, criticalHigh, type, normalValues, possibleValues }
// Mirrors the flag codes result-entry uses: LL/L/N/H/HH, A for qualitative abnormal.
function flagValue(value, range) {
  if (!range) return '';
  const raw = clean(value);
  if (raw === '') return '';
  if (range.flaggingEnabled === false) return '';
  const mode = String(range.resultMode || range.type || '').toLowerCase();
  if (mode === 'dual') {
    const nr = range.numericRange || {};
    if (resultValues.isNumericResult(raw) &&
        (nr.min != null || nr.max != null || nr.criticalLow != null || nr.criticalHigh != null)) {
      return resultValues.flagNumeric(raw, nr).code;
    }
    return resultValues.flagCoded(raw, range.codedOptions || []).code;
  }
  if (mode === 'qualitative' || mode === 'categorical' || mode === 'coded' ||
      Array.isArray(range.allowedValues)) {
    const options = Array.isArray(range.allowedValues) && range.allowedValues.length
      ? range.allowedValues
      : (range.possibleValues || []).map(v => ({
          value: v,
          role: (range.normalValues || []).some(n =>
            String(n).toLowerCase() === String(v).toLowerCase())
            ? 'normal'
            : /invalid|indeterminate/i.test(v) ? 'neutral' : 'abnormal'
        }));
    // All-neutral (e.g. pregnancy Positive/Negative) -> no flag.
    return resultValues.flagCoded(raw, options).code;
  }
  if (mode === 'freetext' || mode === 'free text') {
    return resultValues.flagFreeText(raw, range.normalValues || []).code;
  }
  if (Array.isArray(range.normalValues) && range.min == null && range.max == null &&
      !resultValues.isNumericResult(raw)) {
    return resultValues.flagFreeText(raw, range.normalValues).code;
  }
  const nr = range.numericRange || range;
  return resultValues.flagNumeric(raw, nr).code;
}

// Find the range for one analyte inside a reference_ranges blob.
// Blob shapes in the wild: { "all": { "all": { Analyte: {...} } } },
// { "0-12 months": { "all": {...} } }, or flat { Analyte: {...} }.
// Age/sex selection stays with result-entry; for analyser auto-flag we take
// "all/all" first, then any group containing the analyte (documented).
function findRange(blob, analyte) {
  if (!blob || typeof blob !== 'object' || !analyte) return null;
  const wanted = String(analyte).toLowerCase();
  function lookup(obj) {
    if (!obj || typeof obj !== 'object') return null;
    for (const key of Object.keys(obj)) {
      if (key === '_meta') continue;
      if (key.toLowerCase() === wanted && obj[key] && typeof obj[key] === 'object' &&
          (obj[key].min != null || obj[key].max != null || obj[key].type ||
           obj[key].normalValues || obj[key].criticalLow != null || obj[key].criticalHigh != null)) {
        return obj[key];
      }
    }
    return null;
  }
  const direct = lookup(blob);
  if (direct) return direct;
  const ageKeys = Object.keys(blob).sort((a, b) =>
    (a.toLowerCase() === 'all' ? 0 : 1) - (b.toLowerCase() === 'all' ? 0 : 1));
  for (const ageKey of ageKeys) {
    const bySex = blob[ageKey];
    if (!bySex || typeof bySex !== 'object') continue;
    const sexKeys = Object.keys(bySex).sort((a, b) =>
      (a.toLowerCase() === 'all' ? 0 : 1) - (b.toLowerCase() === 'all' ? 0 : 1));
    for (const sexKey of sexKeys) {
      const hit = lookup(bySex[sexKey]);
      if (hit) return hit;
    }
    const hit = lookup(bySex);
    if (hit) return hit;
  }
  return null;
}

// ---------- simulator messages (fictional demo data) ----------
function hl7Date(d) {
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function generateHL7({ specimenId, patientId, patientName, results, analyserName }) {
  const now = hl7Date(new Date());
  const lines = [
    'MSH|^~\\&|' + (analyserName || 'DEMO-ANALYSER') + '|LABCORE|LABCORE|LAB|' + now + '||ORU^R01|DEMO-' + Date.now() + '|P|2.3.1',
    'PID|1||' + (patientId || '') + '||' + String(patientName || 'Demo Patient').replace(/\s+/g, '^'),
    'OBR|1||' + specimenId + '|LAB^Laboratory panel'
  ];
  (results || []).forEach((r, i) => {
    lines.push(['OBX', i + 1, 'NM', r.code + '^' + (r.analyte || r.code), '',
      r.value, r.unit || '', '', r.flag || '', '', '', 'F'].join('|'));
  });
  return lines.join('\r');
}

function generateCSV({ specimenId, patientId, results }) {
  const rows = ['specimen,patient,code,value,unit'];
  (results || []).forEach(r => {
    rows.push([specimenId, patientId || '', r.code, r.value, r.unit || ''].join(','));
  });
  return rows.join('\n');
}

function generateASTM({ specimenId, patientId, results, analyserName }) {
  const lines = [
    'H|\\^&||| ' + (analyserName || 'DEMO-ANALYSER') + '|||||LABCORE||P|1',
    'P|1||' + (patientId || ''),
    'O|1|' + specimenId + '||^^^LAB'
  ];
  (results || []).forEach((r, i) => {
    lines.push(['R', i + 1, '^^^' + r.code, r.value, r.unit || '', '', r.flag || '', '', 'F'].join('|'));
  });
  lines.push('L|1|N');
  return lines.join('\r');
}

module.exports = {
  parseHL7, parseASTM, parseCSV, parseAnalyserMessage,
  flagValue, findRange, generateHL7, generateCSV, generateASTM
};
