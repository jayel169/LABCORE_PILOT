// v7-labpower.test.js — bundle 3: analyser HL7/ASTM/CSV import, delta,
// critical escalation, rejection+recollection, custody, DICOM synthetic
// round-trip + unsupported syntax, assignment, TAT maths.
// Fictional/synthetic demo data only, isolated temp DB + imaging storage.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v7-labpower-'));
process.env.DATABASE_URL = '';
process.env.DB_PATH = path.join(tempDir, 'v7-labpower.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');

const db = require('../db');
const analyserUtil = require('../utils/analyser');
const dicomUtil = require('../utils/dicom');
const lab = require('../utils/labpower');

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: req.get('x-test-user') || 'test-' + role,
        name: req.get('x-test-name') || 'Test ' + role, role };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next() : res.status(403).json({ error: 'Forbidden' });
    }
  }
};

const app = express();
app.use(express.json({ limit: '25mb' }));
app.use('/api/labpower', require('../routes/labpower'));
app.use('/api/dicom', require('../routes/dicom'));
app.use('/api/critical-alerts', require('../routes/critical-alerts'));
app.use('/api/specimens', require('../routes/specimens'));

let server; let baseUrl;
async function request(method, route, { role = 'admin', user, name, body, form } = {}) {
  const headers = { 'x-test-role': role, 'x-test-user': user || 'test-' + role };
  if (name) headers['x-test-name'] = name;
  let payload;
  if (form) payload = form;
  else if (body != null) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const response = await fetch(baseUrl + route, { method, headers, body: payload });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) {}
  return { status: response.status, body: parsed };
}

const PATIENT = 'PAT-V7-1';
const VISIT = 'VIS-V7-1';
const SPEC = 'SPEC-V7-1';
const ORDER = 'ORD-V7-FBC';
const PREV_ORDER = 'ORD-V7-FBC-PREV';
const DOCTOR_ID = 'staff-doc-1';
const RAD1 = 'staff-rad-1';
const RAD2 = 'staff-rad-2';

async function seed() {
  const now = new Date().toISOString();
  const twoDaysAgo = new Date(Date.now() - 48 * 3600000).toISOString();
  await db.prepare(`INSERT INTO settings (key, value) VALUES ('facility', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify({
      facilityName: 'Demo Diagnostic Centre', payEnforce: false, fourEyes: true,
      critEscalationMinutes: 15,
      deltaThresholds: { defaultPercent: 25, analytes: { Hemoglobin: { percent: 20, absolute: 2 } } },
      criticalEscalation: { minutes: [15, 30, 60],
        contacts: [{ name: 'Dr Demo', role: 'doctor', phone: '0244000000' },
                   { name: 'Sci Demo', role: 'scientist' },
                   { name: 'Admin Demo', role: 'admin' }] }
    }));
  for (const [id, name, role] of [
    [DOCTOR_ID, 'Dr Demo', 'doctor'], [RAD1, 'Rad One', 'radiologist'],
    [RAD2, 'Rad Two', 'radiologist'], ['staff-sci-1', 'Sci Demo', 'scientist'],
    ['staff-admin-1', 'Admin Demo', 'admin']
  ]) {
    await db.prepare(`INSERT INTO staff (id, name, role, phone, pin_hash, status, created_at)
      VALUES (?, ?, ?, '0244000000', 'x', 'active', ?)`).run(id, name, role, now);
  }
  await db.prepare(`INSERT INTO patients (id, full_name, dob, sex, mobile, created_at, updated_at, data_json)
    VALUES (?, 'Ama Serwaa (Demo)', '1992-01-15', 'Female', '0244000001', ?, ?, '{}')`)
    .run(PATIENT, now, now);
  await db.prepare(`INSERT INTO encounters (visit_id, patient_id, service, department, status, date, created_at, data_json)
    VALUES (?, ?, 'Laboratory', 'Laboratory', 'In Progress', ?, ?, ?)`)
    .run(VISIT, PATIENT, now.slice(0, 10), now,
      JSON.stringify({ visitId: VISIT, referringDoctorName: 'Dr Demo · 0244000000', orders: [] }));
  // Previous validated FBC: Hemoglobin 10.0 (delta baseline)
  await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status,
      result_status, requested_by_staff_id, specimen_id, ordered_at, entered_at, entered_by,
      validated_at, validated_by, data_json)
    VALUES (?, ?, ?, 'Laboratory', 'Full Blood Count (FBC)', 'Routine', 'Validated', 'Validated',
      ?, 'SPEC-V7-OLD', ?, ?, 'Sci Demo', ?, 'Admin Demo', ?)`)
    .run(PREV_ORDER, VISIT, PATIENT, DOCTOR_ID, twoDaysAgo, twoDaysAgo, twoDaysAgo,
      JSON.stringify({ results: { Hemoglobin: { value: '10.0', unit: 'g/dL', flag: 'L' } } }));
  // Current order awaiting analyser results
  await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status,
      requested_by_staff_id, specimen_id, ordered_at, data_json)
    VALUES (?, ?, ?, 'Laboratory', 'Full Blood Count (FBC)', 'Routine', 'Specimen Received',
      ?, ?, ?, '{}')`).run(ORDER, VISIT, PATIENT, DOCTOR_ID, SPEC, now);
  await db.prepare(`INSERT INTO specimens (specimen_id, patient_id, patient_name, visit_id, tests,
      container, specimen_type, priority, received_at, received_by, label_printed)
    VALUES (?, ?, 'Ama Serwaa (Demo)', ?, ?, 'EDTA', 'Blood', 'Routine', ?, 'Sci Demo', 0)`)
    .run(SPEC, PATIENT, VISIT, JSON.stringify(['Full Blood Count (FBC)']), now);
  await db.prepare(`INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note, location)
    VALUES ('ev-1', ?, 'received', ?, 'Sci Demo', 'Received', 'Lab reception')`).run(SPEC, now);
  // Panel + reference ranges (seeded catalogue shape)
  await db.prepare(`INSERT INTO panels (id, name, code, data_json) VALUES ('pan-1', 'Full Blood Count (FBC)', 'FBC', ?)`)
    .run(JSON.stringify({ id: 'pan-1', name: 'Full Blood Count (FBC)', code: 'FBC',
      tests: [{ name: 'Hemoglobin', code: 'HB', unit: 'g/dL' }, { name: 'WBC', code: 'WBC', unit: '10^9/L' }] }));
  await db.prepare(`INSERT INTO reference_ranges (panel_id, data_json) VALUES ('pan-1', ?)`)
    .run(JSON.stringify({ all: { all: {
      Hemoglobin: { type: 'quantitative', min: 11, max: 16.5, criticalLow: 7, criticalHigh: 20 },
      WBC: { type: 'quantitative', min: 4, max: 11, criticalLow: 2, criticalHigh: 30 }
    } } }));
  await db.prepare(`INSERT INTO tat_targets (panel, target_hours, updated_at, updated_by)
    VALUES ('Full Blood Count (FBC)', 4, ?, 'Admin Demo')`).run(now);
  // Imaging studies for assignment (STAT oldest first expected)
  for (const [id, priority, ageH] of [['ST-V7-1', 'Routine', 1], ['ST-V7-2', 'STAT', 3], ['ST-V7-3', 'Urgent', 2]]) {
    const created = new Date(Date.now() - ageH * 3600000).toISOString();
    await db.prepare(`INSERT INTO imaging_studies (id, patient_id, visit_id, modality,
        study_description, priority, status, created_at, updated_at)
      VALUES (?, ?, ?, 'CT', 'CT Head (Demo)', ?, 'With Radiologist', ?, ?)`)
      .run(id, PATIENT, VISIT, priority, created, created);
  }
}

test.before(async () => {
  await db.ready;
  await seed();
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

// ---------- pure parsers ----------
test('HL7/ASTM/CSV parsers extract specimen, code, value, unit', () => {
  const hl7 = analyserUtil.generateHL7({ specimenId: SPEC, patientId: PATIENT,
    results: [{ code: 'HB', value: '13.2', unit: 'g/dL' }] });
  const parsedHl7 = analyserUtil.parseHL7(hl7);
  assert.equal(parsedHl7.length, 1);
  assert.equal(parsedHl7[0].specimenId, SPEC);
  assert.equal(parsedHl7[0].code, 'HB');
  assert.equal(parsedHl7[0].value, '13.2');

  const astm = analyserUtil.generateASTM({ specimenId: SPEC, patientId: PATIENT,
    results: [{ code: 'WBC', value: '6.1', unit: '10^9/L' }] });
  const parsedAstm = analyserUtil.parseASTM(astm);
  assert.equal(parsedAstm[0].specimenId, SPEC);
  assert.equal(parsedAstm[0].code, 'WBC');
  assert.equal(parsedAstm[0].value, '6.1');

  const csv = 'specimen,code,value,unit\n' + SPEC + ',HB,13.2,g/dL\n' + SPEC + ',WBC,6.1,10^9/L';
  assert.equal(analyserUtil.parseCSV(csv).length, 2);
  assert.throws(() => analyserUtil.parseHL7('not hl7'), /MSH/);
  assert.throws(() => analyserUtil.parseCSV('a,b\n1,2'), /header/);
});

test('flagValue + findRange mirror result-entry codes', () => {
  const blob = { all: { all: { Hemoglobin: { min: 11, max: 16.5, criticalLow: 7, criticalHigh: 20 } } } };
  const range = analyserUtil.findRange(blob, 'hemoglobin');
  assert.equal(analyserUtil.flagValue('6.5', range), 'LL');
  assert.equal(analyserUtil.flagValue('10', range), 'L');
  assert.equal(analyserUtil.flagValue('13', range), 'N');
  assert.equal(analyserUtil.flagValue('21', range), 'HH');
});

test('delta computation: percent + absolute thresholds', () => {
  const cfg = { defaultPercent: 25, analytes: { Hemoglobin: { percent: 20, absolute: 2 } } };
  const hit = lab.computeDelta('Hemoglobin', 13.2, 10, cfg);
  assert.ok(hit && hit.direction === 'up' && hit.percentChange === 32);
  assert.equal(lab.computeDelta('Hemoglobin', 10.5, 10, cfg), null);
  const absOnly = lab.computeDelta('Hemoglobin', 12.1, 10,
    { defaultPercent: 25, analytes: { Hemoglobin: { percent: 50, absolute: 2 } } });
  assert.equal(absOnly.triggeredBy, 'absolute');
});

// ---------- analyser registry + import flow ----------
let analyserId;
test('analyser registry + mappings CRUD (role-gated)', async () => {
  let r = await request('POST', '/labpower/analysers', { role: 'receptionist',
    body: { name: 'Nope', protocol: 'hl7' } });
  assert.equal(r.status, 403);
  r = await request('POST', '/labpower/analysers', { role: 'scientist',
    body: { name: 'Demo Haematology Analyser', protocol: 'hl7', department: 'Haematology' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  analyserId = r.body.id;
  for (const m of [
    { analyserCode: 'HB', panel: 'Full Blood Count (FBC)', analyte: 'Hemoglobin', unit: 'g/dL' },
    { analyserCode: 'WBC', panel: 'Full Blood Count (FBC)', analyte: 'WBC', unit: '10^9/L' }
  ]) {
    r = await request('POST', '/labpower/analysers/' + analyserId + '/mappings',
      { role: 'scientist', body: m });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  r = await request('GET', '/labpower/analysers', { role: 'scientist' });
  assert.equal(r.body[0].mappings.length, 2);
});

test('HL7 import matches specimen, flags, Preliminary only, delta stored', async () => {
  const text = analyserUtil.generateHL7({ specimenId: SPEC, patientId: PATIENT,
    analyserName: 'Demo Haematology Analyser',
    results: [
      { code: 'HB', analyte: 'Hemoglobin', value: '13.2', unit: 'g/dL' },
      { code: 'WBC', analyte: 'WBC', value: '35', unit: '10^9/L' },
      { code: 'PLT', analyte: 'Platelets', value: '250', unit: '10^9/L' }
    ] });
  const r = await request('POST', '/labpower/import', { role: 'scientist',
    user: 'staff-sci-1', name: 'Sci Demo', body: { analyserId, protocol: 'hl7', text } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.matched, 2);
  assert.equal(r.body.unmatched, 1, 'PLT unmapped goes to queue');

  const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(ORDER);
  assert.equal(order.result_status, 'Preliminary', 'never auto-validated');
  const data = JSON.parse(order.data_json);
  assert.equal(data.results.Hemoglobin.value, '13.2');
  assert.equal(data.results.Hemoglobin.flag, 'N');
  assert.equal(data.results.WBC.flag, 'HH', 'auto-flagged vs reference range');
  assert.equal(data.results.Hemoglobin.source, 'analyser');
  assert.equal(data.instrument, 'Demo Haematology Analyser', 'QC gate instrument set');
  const delta = JSON.parse(order.delta_flag_json);
  assert.equal(delta.flags.length, 1);
  assert.equal(delta.flags[0].analyte, 'Hemoglobin');
  assert.equal(delta.flags[0].previousValue, 10);

  // Duplicate re-import is idempotent
  const again = await request('POST', '/labpower/import', { role: 'scientist',
    body: { analyserId, protocol: 'hl7', text } });
  assert.equal(again.body.duplicates, 2);
  assert.equal(again.body.matched, 0);
});

test('unmatched resolve by mapping + ignore; ASTM + CSV imports', async () => {
  let r = await request('GET', '/labpower/unmatched', { role: 'scientist' });
  const plt = r.body.find(u => u.code === 'PLT');
  assert.ok(plt, 'PLT queued');
  r = await request('POST', '/labpower/unmatched/' + plt.id + '/resolve', { role: 'scientist',
    body: { panel: 'Full Blood Count (FBC)', analyte: 'Platelets', unit: '10^9/L', saveMapping: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const order = await db.prepare('SELECT data_json FROM orders WHERE id = ?').get(ORDER);
  assert.equal(JSON.parse(order.data_json).results.Platelets.value, '250');

  // ASTM with unknown specimen -> unmatched, then ignore it
  const astm = analyserUtil.generateASTM({ specimenId: 'SPEC-UNKNOWN', patientId: PATIENT,
    results: [{ code: 'HB', value: '9.9', unit: 'g/dL' }] });
  r = await request('POST', '/labpower/import', { role: 'scientist',
    body: { analyserId, protocol: 'astm', text: astm } });
  assert.equal(r.body.unmatched, 1);
  assert.equal(r.body.details[0].reason, 'specimen_not_found');
  const queue = await request('GET', '/labpower/unmatched', { role: 'scientist' });
  const unknown = queue.body.find(u => u.specimenId === 'SPEC-UNKNOWN');
  r = await request('POST', '/labpower/unmatched/' + unknown.id + '/ignore',
    { role: 'scientist', body: { note: 'demo ignore' } });
  assert.equal(r.status, 200);

  // CSV file upload (multipart) — same values again = duplicates
  const form = new FormData();
  form.append('analyserId', analyserId);
  form.append('protocol', 'csv');
  form.append('file', new Blob(['specimen,code,value,unit\n' + SPEC + ',HB,13.2,g/dL'],
    { type: 'text/csv' }), 'demo.csv');
  r = await request('POST', '/labpower/import/file', { role: 'scientist', form });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.duplicates, 1);
});

test('simulator generates + imports demo message', async () => {
  const r = await request('POST', '/labpower/simulate', { role: 'scientist',
    body: { analyserId, specimenId: SPEC, protocol: 'csv' } });
  assert.equal(r.status, 200);
  assert.match(r.body.text, /specimen,patient,code,value,unit/);
});

test('manual delta check endpoint', async () => {
  const r = await request('POST', '/labpower/delta/check', { role: 'scientist',
    body: { orderId: ORDER, results: { Hemoglobin: { value: '7.5', unit: 'g/dL' } } } });
  assert.equal(r.status, 200);
  assert.equal(r.body.flags[0].direction, 'down');
});

// ---------- critical escalation ----------
test('critical escalation sweep: levels, contacts, ack stops', async () => {
  const created = new Date(Date.now() - 20 * 60000).toISOString(); // 20 min old
  await db.prepare(`INSERT INTO critical_alerts (id, order_id, patient_id, patient_name,
      visit_id, specimen_id, panel, test, result_value, result_unit, result_flag,
      requesting_staff_id, requesting_name, created_at, status, is_active, escalation_level)
    VALUES ('CRIT-V7-1', ?, ?, 'Ama Serwaa (Demo)', ?, ?, 'Full Blood Count (FBC)', 'WBC',
      '35', '10^9/L', 'HH', ?, 'Dr Demo', ?, 'pending', 1, 0)`)
    .run(ORDER, PATIENT, VISIT, SPEC, DOCTOR_ID, created);

  let sweep = await lab.runEscalationSweep(new Date());
  assert.equal(sweep.escalated.length, 1);
  assert.equal(sweep.escalated[0].level, 1);
  assert.match(sweep.escalated[0].escalatedTo, /Dr Demo/);
  let alert = await db.prepare('SELECT * FROM critical_alerts WHERE id = ?').get('CRIT-V7-1');
  assert.equal(alert.escalation_level, 1);
  assert.ok(alert.next_escalation_at);

  // Same instant again: no double escalation
  sweep = await lab.runEscalationSweep(new Date());
  assert.equal(sweep.escalated.length, 0);

  // 35 min old -> level 2
  sweep = await lab.runEscalationSweep(new Date(Date.now() + 15 * 60000));
  assert.equal(sweep.escalated[0].level, 2);
  assert.match(sweep.escalated[0].escalatedTo, /Sci Demo/);

  // Acknowledge via API (requesting doctor) then sweep does nothing
  const r = await request('POST', '/critical-alerts/CRIT-V7-1/acknowledge',
    { role: 'doctor', user: DOCTOR_ID, name: 'Dr Demo',
      body: { note: 'Seen, treating (demo)' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  sweep = await lab.runEscalationSweep(new Date(Date.now() + 120 * 60000));
  assert.equal(sweep.escalated.length, 0);
  alert = await db.prepare('SELECT * FROM critical_alerts WHERE id = ?').get('CRIT-V7-1');
  assert.equal(alert.next_escalation_at, null);

  const list = await request('GET', '/critical-alerts', { role: 'scientist' });
  const dto = list.body.find(a => a.id === 'CRIT-V7-1');
  assert.equal(dto.escalationLevel, 2);
  assert.match(dto.escalatedTo, /Sci Demo/);
});

// ---------- rejection + recollection + custody ----------
test('rejection creates linked recollection; custody timeline', async () => {
  // Custody transfer first
  let r = await request('POST', '/labpower/specimens/' + SPEC + '/custody',
    { role: 'scientist', name: 'Sci Demo',
      body: { location: 'Haematology bench', note: 'Handed to bench (demo)' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.fromLocation, 'Lab reception');
  assert.equal(r.body.location, 'Haematology bench');

  r = await request('POST', '/labpower/specimens/' + SPEC + '/reject',
    { role: 'scientist', user: 'staff-sci-1', name: 'Sci Demo',
      body: { reason: 'Haemolysed', detail: 'Pink plasma (demo)' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.ok(r.body.recollectionSpecimenId.startsWith(SPEC + '-R'));
  assert.ok(r.body.recollectionOrderId);
  assert.equal(r.body.notified, 1, 'requesting doctor notified');

  const original = await db.prepare('SELECT * FROM orders WHERE id = ?').get(ORDER);
  assert.equal(original.rejection_id, r.body.rejectionId);
  const recollection = await db.prepare('SELECT * FROM orders WHERE id = ?')
    .get(r.body.recollectionOrderId);
  assert.equal(recollection.specimen_id, r.body.recollectionSpecimenId);
  assert.equal(JSON.parse(recollection.data_json).recollectionOf.orderId, ORDER);

  const custody = await request('GET', '/labpower/specimens/' + SPEC + '/custody',
    { role: 'scientist' });
  const statuses = custody.body.events.map(e => e.status);
  // received -> processing (analyser import sync) -> custody move -> rejected
  assert.deepEqual(statuses, ['received', 'processing', 'processing', 'rejected']);
  assert.equal(custody.body.events[2].location, 'Haematology bench');
  assert.equal(custody.body.events[2].fromLocation, 'Lab reception');

  const report = await request('GET', '/labpower/rejections', { role: 'scientist' });
  assert.equal(report.body.byReason[0].reason, 'Haemolysed');

  // Double rejection refused
  r = await request('POST', '/labpower/specimens/' + SPEC + '/reject',
    { role: 'scientist', body: { reason: 'Clotted' } });
  assert.equal(r.status, 409);
});

// ---------- DICOM ----------
test('DICOM synthetic generate -> parse -> metadata/pixels; compressed syntax', async () => {
  const buf = dicomUtil.buildSyntheticDicom({ patientId: PATIENT, rows: 32, columns: 32 });
  const parsed = dicomUtil.parseDicom(buf);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.supported, true);
  assert.equal(parsed.meta.rows, 32);
  assert.equal(parsed.meta.modality, 'CT');
  assert.deepEqual(parsed.meta.pixelSpacing, [0.5, 0.5]);
  const pixels = dicomUtil.extractPixels(buf, parsed);
  assert.equal(pixels.length, 1024);
  assert.ok(Math.max(...pixels) > 0);

  const jpeg = dicomUtil.buildSyntheticDicom({
    patientId: PATIENT, transferSyntax: '1.2.840.10008.1.2.4.50' }); // JPEG baseline
  // v8.9.1: JPEG syntax is decodable; this fixture's native (non-encapsulated)
  // pixel data is not a real JPEG bitstream, so decode fails honestly.
  const parsedJpeg = dicomUtil.parseDicom(jpeg);
  assert.equal(parsedJpeg.ok, true);
  assert.equal(parsedJpeg.supported, true);
  assert.equal(parsedJpeg.transferSyntaxName, 'JPEG Baseline (Process 1)');
  await assert.rejects(() => dicomUtil.decodePixels(jpeg, parsedJpeg));

  assert.equal(dicomUtil.parseDicom(Buffer.from('hello')).ok, false);
});

let dicomInstanceId;
test('DICOM demo upload, pixels endpoint, priors, file download', async () => {
  let r = await request('POST', '/dicom/demo', { role: 'admin',
    body: { patientId: PATIENT, visitId: VISIT, studyId: 'ST-V7-2',
      studyInstanceUID: '1.2.3.demo.study.1', instanceNumber: 1 } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  dicomInstanceId = r.body.id;
  assert.equal(r.body.supported, true);
  const study = await db.prepare('SELECT dicom_study_uid FROM imaging_studies WHERE id = ?')
    .get('ST-V7-2');
  assert.equal(study.dicom_study_uid, '1.2.3.demo.study.1');

  r = await request('GET', '/dicom/instances/' + dicomInstanceId + '/pixels',
    { role: 'radiologist' });
  assert.equal(r.status, 200);
  assert.equal(r.body.rows, 128);
  assert.ok(r.body.pixelsBase64.length > 1000);
  assert.deepEqual(r.body.pixelSpacing, [0.5, 0.5]);

  // Prior study (different UID, same patient) shows in priors
  await request('POST', '/dicom/demo', { role: 'admin',
    body: { patientId: PATIENT, visitId: VISIT, studyId: 'ST-V7-2', studyInstanceUID: '1.2.3.demo.study.0' } });
  r = await request('GET', '/dicom/instances/' + dicomInstanceId + '/priors',
    { role: 'radiologist' });
  assert.equal(r.body.length, 1);
  assert.equal(r.body[0].studyUid, '1.2.3.demo.study.0');

  // Multipart upload of a synthetic file
  const form = new FormData();
  form.append('patientId', PATIENT);
  form.append('visitId', VISIT);
  form.append('studyId', 'ST-V7-2');
  form.append('file', new Blob([dicomUtil.buildSyntheticDicom({ patientId: PATIENT, rows: 16, columns: 16 })],
    { type: 'application/dicom' }), 'demo.dcm');
  r = await request('POST', '/dicom/upload', { role: 'radiographer', form });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.rows, 16);

  // Non-DICOM upload rejected cleanly
  const bad = new FormData();
  bad.append('file', new Blob(['not dicom'], { type: 'application/dicom' }), 'bad.dcm');
  r = await request('POST', '/dicom/upload', { role: 'radiographer', form: bad });
  assert.equal(r.status, 400);
});

// ---------- assignment / balancing ----------
test('radiologist queue order, claim, assign, counts', async () => {
  let r = await request('GET', '/dicom/worklist', { role: 'radiologist', user: RAD1 });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.queue[0].id, 'ST-V7-2', 'STAT first');
  assert.equal(r.body.queue[0].priority, 'STAT');
  assert.equal(r.body.unassigned, 3);

  r = await request('POST', '/dicom/studies/ST-V7-2/claim',
    { role: 'radiologist', user: RAD1, name: 'Rad One' });
  assert.equal(r.status, 200);
  assert.equal(r.body.assignedToId, RAD1);

  r = await request('POST', '/dicom/studies/ST-V7-3/assign',
    { role: 'admin', body: { staffId: RAD2 } });
  assert.equal(r.body.assignedToName, 'Rad Two');

  r = await request('GET', '/dicom/worklist', { role: 'radiologist', user: RAD1 });
  assert.equal(r.body.unassigned, 1);
  assert.equal(r.body.radiologists.find(x => x.id === RAD1).assigned, 1);
  assert.equal(r.body.radiologists.find(x => x.id === RAD1).stat, 1);
});

// ---------- TAT ----------
test('TAT maths: median/p90/overdue/recollection restart', async () => {
  assert.equal(lab.median([1, 2, 3, 4]), 2.5);
  assert.equal(lab.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);

  // Completed lab orders with known TATs: 2h, 4h, 10h (target 4h)
  const base = Date.now() - 72 * 3600000;
  for (const [i, hours] of [[1, 2], [2, 4], [3, 10]]) {
    const start = new Date(base + i * 3600000).toISOString();
    const finish = new Date(base + i * 3600000 + hours * 3600000).toISOString();
    await db.prepare(`INSERT INTO specimens (specimen_id, patient_id, patient_name, visit_id,
        tests, received_at, received_by) VALUES (?, ?, 'Ama Serwaa (Demo)', ?, '[]', ?, 'Sci Demo')`)
      .run('SPEC-TAT-' + i, PATIENT, VISIT, start);
    await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority,
        status, result_status, specimen_id, ordered_at, validated_at, validated_by, data_json)
      VALUES (?, ?, ?, 'Laboratory', 'Full Blood Count (FBC)', 'Routine', 'Validated',
        'Validated', ?, ?, ?, 'Sci Demo', '{}')`)
      .run('ORD-TAT-' + i, VISIT, PATIENT, 'SPEC-TAT-' + i, start, finish);
  }
  // Open overdue order: received 10h ago, target 4h
  const overdueStart = new Date(Date.now() - 10 * 3600000).toISOString();
  await db.prepare(`INSERT INTO specimens (specimen_id, patient_id, patient_name, visit_id,
      tests, received_at, received_by) VALUES ('SPEC-TAT-OPEN', ?, 'Ama Serwaa (Demo)', ?, '[]', ?, 'Sci Demo')`)
    .run(PATIENT, VISIT, overdueStart);
  await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority,
      status, specimen_id, ordered_at, data_json)
    VALUES ('ORD-TAT-OPEN', ?, ?, 'Laboratory', 'Full Blood Count (FBC)', 'STAT',
      'Specimen Received', 'SPEC-TAT-OPEN', ?, '{}')`).run(VISIT, PATIENT, overdueStart);

  const r = await request('GET', '/labpower/tat', { role: 'scientist' });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  const fbc = r.body.byTest.find(g => g.name === 'Full Blood Count (FBC)');
  assert.ok(fbc.count >= 3);
  assert.ok(r.body.overdueList.some(o => o.orderId === 'ORD-TAT-OPEN'), 'overdue listed');
  assert.ok(r.body.bottlenecks.some(b => b.name === 'Full Blood Count (FBC)'),
    'p90 over target = bottleneck');
  assert.equal(r.body.summary.rejectedAttempts, 1, 'rejected attempt counted separately');
  assert.ok(r.body.byDoctor.some(g => g.name === 'Dr Demo'));
  assert.ok(r.body.byDepartment.length >= 1);
  assert.match(r.body.definitions.lab, /Recollection restarts/);

  const csvRes = await fetch(baseUrl + '/labpower/tat.csv',
    { headers: { 'x-test-role': 'admin', 'x-test-user': 'test-admin' } });
  assert.equal(csvRes.status, 200);
  const csv = await csvRes.text();
  assert.match(csv, /section,name,completed,median_hours,p90_hours/);
  assert.match(csv, /ORD-TAT-OPEN/);
});

test('config endpoint round-trips delta + escalation settings', async () => {
  let r = await request('GET', '/labpower/config', { role: 'scientist' });
  assert.equal(r.body.deltaThresholds.defaultPercent, 25);
  assert.deepEqual(r.body.criticalEscalation.minutes, [15, 30, 60]);
  r = await request('PUT', '/labpower/config', { role: 'scientist', body: {} });
  assert.equal(r.status, 403, 'admin only');
});
