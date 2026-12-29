// utils/panel-import.js — Test Panel import (v8.9.14).
// One row per parameter per age/sex group. Preview validates every
// row with plain errors before anything is written. No price is ever
// imported or invented: new panels arrive as needs-pricing.
'use strict';
const resultValues = require('./result-values');

const COLUMNS = [
  'panel_name','panel_code','department','parameter_name','parameter_code',
  'result_mode','unit','min','max','critical_low','critical_high',
  'age_group','age_from','age_to','age_unit','sex',
  'allowed_values','normal_values','interpretation',
  'tat_value','tat_unit','specimen_type','container','description','default_comment'
];
const TEMPLATE_ROWS = [
  { panel_name:'Urinalysis', panel_code:'URIN', department:'Urinalysis',
    parameter_name:'Pus Cells', parameter_code:'PUS', result_mode:'numeric',
    unit:'/HPF', min:0, max:5, critical_low:'', critical_high:'',
    age_group:'all', age_from:'', age_to:'', age_unit:'', sex:'all',
    allowed_values:'', normal_values:'', interpretation:'',
    tat_value:'', tat_unit:'', specimen_type:'Urine', container:'Universal container',
    description:'Example row — replace with your own panels', default_comment:'' },
  { panel_name:'Pregnancy Test', panel_code:'UPT', department:'Immunology & Serology',
    parameter_name:'Pregnancy', parameter_code:'PREG', result_mode:'coded',
    unit:'', min:'', max:'', critical_low:'', critical_high:'',
    age_group:'all', age_from:'', age_to:'', age_unit:'', sex:'all',
    allowed_values:'Positive:neutral; Negative:neutral; Invalid:neutral',
    normal_values:'', interpretation:'Positive or Negative — neither is flagged normal/abnormal',
    tat_value:'', tat_unit:'', specimen_type:'Urine', container:'Universal container',
    description:'All-neutral coded example', default_comment:'' },
  { panel_name:'Full Blood Count', panel_code:'FBC', department:'Hematology',
    parameter_name:'Haemoglobin', parameter_code:'HB', result_mode:'numeric',
    unit:'g/dL', min:11, max:15, critical_low:'', critical_high:'',
    age_group:'1-18 years', age_from:1, age_to:18, age_unit:'years', sex:'all',
    allowed_values:'', normal_values:'', interpretation:'',
    tat_value:2, tat_unit:'hours', specimen_type:'Blood', container:'EDTA',
    description:'Age-specific range example — enter your facility ranges', default_comment:'' }
];

function normKey(k) {
  return String(k || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}
function get(row, names) {
  for (const n of names) {
    if (row[n] != null && String(row[n]).trim() !== '') return row[n];
  }
  return '';
}
function normalizeRow(raw, index) {
  const row = {};
  Object.entries(raw || {}).forEach(([k, v]) => { row[normKey(k)] = v; });
  return {
    rowNumber: index + 2, // header is row 1 in the spreadsheet
    panelName: String(get(row, ['panel_name','panel','test_panel'])).trim(),
    panelCode: String(get(row, ['panel_code','code'])).trim().toUpperCase(),
    department: String(get(row, ['department','category','category_name'])).trim(),
    parameterName: String(get(row, ['parameter_name','parameter','analyte','test_name','test'])).trim(),
    parameterCode: String(get(row, ['parameter_code','analyte_code'])).trim().toUpperCase(),
    resultMode: String(get(row, ['result_mode','mode','result_type','type'])).trim(),
    unit: String(get(row, ['unit','units'])).trim(),
    min: get(row, ['min','minimum','range_min']),
    max: get(row, ['max','maximum','range_max']),
    criticalLow: get(row, ['critical_low','crit_low']),
    criticalHigh: get(row, ['critical_high','crit_high']),
    ageGroup: String(get(row, ['age_group','agegroup'])).trim(),
    ageFrom: get(row, ['age_from','from_age']),
    ageTo: get(row, ['age_to','to_age']),
    ageUnit: String(get(row, ['age_unit'])).trim().toLowerCase(),
    sex: String(get(row, ['sex','gender'])).trim(),
    allowedValues: String(get(row, ['allowed_values','possible_values','coded_values','options'])).trim(),
    normalValues: String(get(row, ['normal_values','expected_normal','normal'])).trim(),
    interpretation: String(get(row, ['interpretation','notes','reference_text'])).trim(),
    tatValue: get(row, ['tat_value','tat']),
    tatUnit: String(get(row, ['tat_unit'])).trim().toLowerCase(),
    specimenType: String(get(row, ['specimen_type','specimen'])).trim(),
    container: String(get(row, ['container'])).trim(),
    description: String(get(row, ['description'])).trim(),
    defaultComment: String(get(row, ['default_comment','defaultcomment','comment'])).trim().slice(0,1000)
  };
}
function parseMode(raw) {
  const m = String(raw || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (!m || m === 'numeric' || m === 'quantitative' || m === 'number') return 'numeric';
  if (m === 'coded' || m === 'qualitative' || m === 'categorical') return 'coded';
  if (m === 'freetext' || m === 'text') return 'freeText';
  if (m === 'dual') return 'dual';
  return null;
}
function parseNumberOrNull(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).trim());
  return Number.isFinite(n) ? n : NaN;
}
function parseAllowed(text) {
  return String(text || '').split(';').map(part => part.trim()).filter(Boolean).map(part => {
    const idx = part.lastIndexOf(':');
    if (idx > 0) {
      const roleRaw = part.slice(idx + 1).trim().toLowerCase();
      if (['normal','abnormal','neutral','ignore','no flag','noflag'].includes(roleRaw)) {
        return { value: part.slice(0, idx).trim(), role: resultValues.normalizeRole(roleRaw) };
      }
    }
    return { value: part, role: 'neutral' };
  }).filter(o => o.value);
}
function parseList(text) {
  return String(text || '').split(/[;,]/).map(v => v.trim()).filter(Boolean);
}
function parseSex(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'all' || s === 'all sexes' || s === 'both') return 'all';
  if (s.startsWith('f')) return 'Female';
  if (s.startsWith('m')) return 'Male';
  return null;
}

// Validate + group rows into panels. categories: [{id,name}]
// existingPanels: [{id,name,code}] ; mode: create|update|skip
function planImport(rawRows, categories, existingPanels, mode) {
  const errors = [];
  const warnings = [];
  const rows = (Array.isArray(rawRows) ? rawRows : []).map(normalizeRow)
    .filter(r => r.panelName || r.panelCode || r.parameterName);
  if (!rows.length) {
    errors.push({ row: 0, message: 'No data rows found. Use the template: one row per parameter.' });
  }
  if (rows.length > 2000) {
    errors.push({ row: 0, message: 'Too many rows (' + rows.length + '). Import at most 2000 rows at a time.' });
  }
  const catByName = new Map();
  (categories || []).forEach(c => {
    catByName.set(String(c.name).toLowerCase(), c);
    catByName.set(String(c.id).toLowerCase(), c);
  });
  const existingByCode = new Map();
  const existingByName = new Map();
  (existingPanels || []).forEach(p => {
    if (p.code) existingByCode.set(String(p.code).toUpperCase(), p);
    if (p.name) existingByName.set(String(p.name).toLowerCase(), p);
  });

  const panels = new Map(); // key code|name
  const seenRowKeys = new Set();
  const errorRows = new Set();
  const fail = (row, message) => { errors.push({ row: row.rowNumber, message }); errorRows.add(row.rowNumber); };

  rows.forEach(row => {
    if (!row.panelName) fail(row, 'Panel name is required.');
    if (!row.panelCode) fail(row, 'Panel code is required.');
    if (!row.parameterName) fail(row, 'Parameter name is required.');
    if (!row.parameterCode) fail(row, 'Parameter code is required.');
    const category = row.department ? catByName.get(row.department.toLowerCase()) : null;
    if (!row.department) fail(row, 'Department is required.');
    else if (!category) {
      fail(row, 'Unknown department "' + row.department + '". Use one of: ' +
        (categories || []).map(c => c.name).join(', ') + '.');
    }
    const resultMode = parseMode(row.resultMode);
    if (!resultMode) {
      fail(row, 'Result mode "' + row.resultMode + '" is not recognised. Use numeric, coded, freeText or dual.');
    }
    const min = parseNumberOrNull(row.min), max = parseNumberOrNull(row.max);
    const cLow = parseNumberOrNull(row.criticalLow), cHigh = parseNumberOrNull(row.criticalHigh);
    [['Minimum', min], ['Maximum', max], ['Critical low', cLow], ['Critical high', cHigh]]
      .forEach(([label, v]) => { if (Number.isNaN(v)) fail(row, label + ' must be a number.'); });
    if (min != null && max != null && !Number.isNaN(min) && !Number.isNaN(max) && min > max) {
      fail(row, 'Minimum (' + min + ') is greater than maximum (' + max + ').');
    }
    if (cLow != null && min != null && !Number.isNaN(cLow) && !Number.isNaN(min) && cLow > min) {
      fail(row, 'Critical low (' + cLow + ') should be at or below the minimum (' + min + ').');
    }
    if (cHigh != null && max != null && !Number.isNaN(cHigh) && !Number.isNaN(max) && cHigh < max) {
      fail(row, 'Critical high (' + cHigh + ') should be at or above the maximum (' + max + ').');
    }
    if (cLow != null && cHigh != null && !Number.isNaN(cLow) && !Number.isNaN(cHigh) && cLow > cHigh) {
      fail(row, 'Critical low is greater than critical high.');
    }
    const sex = parseSex(row.sex);
    if (!sex) fail(row, 'Sex "' + row.sex + '" is not recognised. Use all, Male or Female.');

    // Age group: structured from/to/unit wins; label is parsed;
    // a free-text name with no numbers is kept but warned (it will
    // not auto-match patients until given ages).
    let ageKey = 'all';
    let ageMeta = null;
    const ageFrom = parseNumberOrNull(row.ageFrom);
    const ageTo = parseNumberOrNull(row.ageTo);
    if (Number.isNaN(ageFrom) || Number.isNaN(ageTo)) {
      fail(row, 'Age from / age to must be numbers.');
    } else if (ageFrom != null) {
      const unit = ['days','months','years'].includes(row.ageUnit) ? row.ageUnit
        : row.ageUnit.startsWith('day') ? 'days'
        : row.ageUnit.startsWith('month') ? 'months' : 'years';
      if (ageTo != null && ageTo < ageFrom) fail(row, 'Age to is less than age from.');
      ageMeta = { name: row.ageGroup || '', ageFrom, ageTo, ageUnit: unit, structured: true };
      ageKey = resultValues.ageGroupLabel(ageMeta);
      if (!ageMeta.name) ageMeta.name = ageKey;
    } else if (row.ageGroup && !/^(all|all ages)$/i.test(row.ageGroup)) {
      ageKey = row.ageGroup;
      const parsed = resultValues.parseAgeGroupLabel(row.ageGroup);
      if (parsed) ageMeta = Object.assign({ name: row.ageGroup, structured: true }, parsed);
      else warnings.push({ row: row.rowNumber,
        message: 'Age group "' + row.ageGroup + '" has no ages, so it will not auto-match patients. Add age_from/age_to/age_unit to make it effective.' });
    }

    const allowed = parseAllowed(row.allowedValues);
    const normals = parseList(row.normalValues);
    if ((resultMode === 'coded' || resultMode === 'dual') && !allowed.length && !normals.length) {
      fail(row, 'Coded/dual parameter needs allowed_values, e.g. "Positive:neutral; Negative:neutral".');
    }
    // NOTE: no normal value is required. All-neutral is valid.
    const tatValue = parseNumberOrNull(row.tatValue);
    if (Number.isNaN(tatValue) || (tatValue != null && tatValue <= 0)) {
      fail(row, 'TAT value must be a number greater than 0, or blank.');
    }

    const rowKey = [row.panelCode, row.parameterCode, ageKey, sex].join('|').toLowerCase();
    if (seenRowKeys.has(rowKey)) {
      fail(row, 'Duplicate row for this panel + parameter + age group + sex.');
    }
    seenRowKeys.add(rowKey);
    if (errorRows.has(row.rowNumber)) return;

    const panelKey = row.panelCode.toUpperCase();
    if (!panels.has(panelKey)) {
      const existing = existingByCode.get(panelKey) ||
        existingByName.get(row.panelName.toLowerCase()) || null;
      if (existing && String(existing.code || '').toUpperCase() !== panelKey) {
        errors.push({ row: row.rowNumber,
          message: 'Panel name "' + row.panelName + '" already exists with code "' +
            existing.code + '". Use that code, or rename the panel.' });
        errorRows.add(row.rowNumber);
        return;
      }
      panels.set(panelKey, {
        panelName: row.panelName, panelCode: panelKey,
        categoryId: category.id, department: category.name,
        description: row.description || '', defaultComment: row.defaultComment || '',
        specimenType: row.specimenType || '', container: row.container || '',
        tatValue: tatValue != null ? tatValue : null,
        tatUnit: row.tatUnit === 'minutes' ? 'minutes' : 'hours',
        existingId: existing ? existing.id : null,
        parameters: new Map(), ranges: {}, rowNumbers: []
      });
    }
    const panel = panels.get(panelKey);
    panel.rowNumbers.push(row.rowNumber);
    if (row.description && !panel.description) panel.description = row.description;
    if (row.defaultComment && !panel.defaultComment) panel.defaultComment = row.defaultComment;
    if (row.specimenType && !panel.specimenType) panel.specimenType = row.specimenType;
    if (row.container && !panel.container) panel.container = row.container;
    if (tatValue != null && panel.tatValue == null) {
      panel.tatValue = tatValue;
      panel.tatUnit = row.tatUnit === 'minutes' ? 'minutes' : 'hours';
    }

    const paramKey = row.parameterCode.toUpperCase();
    if (!panel.parameters.has(paramKey)) {
      const test = {
        name: row.parameterName, code: paramKey, unit: row.unit || '',
        resultMode, resultType: resultMode === 'numeric' ? 'quantitative' : 'qualitative',
        required: true, flaggingEnabled: true
      };
      if (resultMode === 'coded') {
        test.allowedValues = allowed.length ? allowed
          : normals.map(v => ({ value: v, role: 'normal' }));
        test.possibleValues = test.allowedValues.map(o => o.value);
        test.normalValues = test.allowedValues.filter(o => o.role === 'normal').map(o => o.value);
      } else if (resultMode === 'freeText') {
        test.normalValues = normals; // may be empty: no auto flag
      } else if (resultMode === 'dual') {
        test.primaryMode = 'numeric';
        test.numericRange = { min, max, criticalLow: cLow, criticalHigh: cHigh };
        test.codedOptions = allowed;
      }
      panel.parameters.set(paramKey, test);
    } else {
      const existingTest = panel.parameters.get(paramKey);
      if (existingTest.name.toLowerCase() !== row.parameterName.toLowerCase()) {
        fail(row, 'Parameter code "' + paramKey + '" is used for both "' +
          existingTest.name + '" and "' + row.parameterName + '" in this panel.');
        return;
      }
    }

    // Range for this age/sex (only when the row carries range data).
    const hasRange = min != null || max != null || cLow != null || cHigh != null ||
      allowed.length || normals.length || row.interpretation;
    if (hasRange) {
      if (!panel.ranges[ageKey]) panel.ranges[ageKey] = {};
      if (ageMeta) panel.ranges[ageKey]._meta = ageMeta;
      if (!panel.ranges[ageKey][sex]) panel.ranges[ageKey][sex] = {};
      let range;
      if (resultMode === 'numeric') {
        range = { type: 'quantitative', resultMode: 'numeric',
          min, max, criticalLow: cLow, criticalHigh: cHigh };
      } else if (resultMode === 'coded') {
        const opts = allowed.length ? allowed : normals.map(v => ({ value: v, role: 'normal' }));
        range = { type: 'qualitative', resultMode: 'coded',
          allowedValues: opts, possibleValues: opts.map(o => o.value),
          normalValues: opts.filter(o => o.role === 'normal').map(o => o.value) };
      } else if (resultMode === 'freeText') {
        range = { type: 'freeText', resultMode: 'freeText', normalValues: normals };
      } else {
        range = { type: 'dual', resultMode: 'dual', primaryMode: 'numeric',
          numericRange: { min, max, criticalLow: cLow, criticalHigh: cHigh },
          codedOptions: allowed };
      }
      if (row.interpretation) range.interpretation = row.interpretation;
      panel.ranges[ageKey][sex][row.parameterName] = range;
    }
  });

  const planned = Array.from(panels.values()).map(panel => {
    let action = 'create';
    if (panel.existingId) action = mode === 'update' ? 'update' : 'skip';
    return {
      action,
      panelName: panel.panelName, panelCode: panel.panelCode,
      department: panel.department, categoryId: panel.categoryId,
      description: panel.description, defaultComment: panel.defaultComment || '', specimenType: panel.specimenType,
      container: panel.container, tatValue: panel.tatValue, tatUnit: panel.tatUnit,
      existingId: panel.existingId,
      tests: Array.from(panel.parameters.values()),
      ranges: panel.ranges,
      parameterCount: panel.parameters.size,
      rowNumbers: panel.rowNumbers
    };
  });
  return {
    errors, warnings,
    errorRows: Array.from(errorRows),
    panels: planned,
    summary: {
      rows: rows.length,
      validRows: rows.length - errorRows.size,
      errorRows: errorRows.size,
      panels: planned.length,
      create: planned.filter(p => p.action === 'create').length,
      update: planned.filter(p => p.action === 'update').length,
      skip: planned.filter(p => p.action === 'skip').length,
      parameters: planned.reduce((n, p) => n + p.parameterCount, 0)
    }
  };
}

module.exports = { COLUMNS, TEMPLATE_ROWS, planImport, parseAllowed, parseMode };
