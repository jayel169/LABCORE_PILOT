// imaging-v6.test.js — v6 imaging backend: per-study accession, safety
// checklist, amendment, Verified-Today stamp, requesting doctor,
// encounter completion, procedure re-add, EXDEV fallback, print header.
// Fictional demo data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-imaging-v6-'));
process.env.DATABASE_URL = '';
process.env.DB_PATH = path.join(tempDir, 'imaging-v6.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');

const db = require('../db');
const { backfillAccessions } = require('../db/imaging-migration');
const imagingStorage = require('../storage/imaging');

const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    requireAuth(req, _res, next) {
      const role = req.get('x-test-role') || 'admin';
      req.user = { id: req.get('x-test-user') || 'test-' + role, name: 'Test ' + role, role };
      next();
    },
    requireRole(...roles) {
      return (req, res, next) => roles.includes(req.user.role)
        ? next() : res.status(403).json({ error: 'Forbidden' });
    }
  }
};

const app = express();
app.use(express.json());
app.use('/api/imaging', require('../routes/imaging'));
app.use('/api/patients', require('../routes/patients'));
app.use('/api/encounters', require('../routes/encounters'));

let server; let baseUrl;
async function request(method, route, { role = 'admin', user, body } = {}) {
  const response = await fetch(baseUrl + route, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-role': role, 'x-test-user': user || 'test-' + role },
    body: body == null ? undefined : JSON.stringify(body)
  });
  let parsed = null;
  try { parsed = await response.json(); } catch (e) {}
  return { status: response.status, body: parsed };
}

const PATIENT = 'PAT-V6-1';
const VISIT = 'VIS-V6-1';
const DOCTOR = 'Dr. Kyei (Demo)';

async function seedVisit() {
  const now = new Date().toISOString();
  const orders = [
    { id: 'ORD-V6-LAB', type: 'Laboratory', item: 'Malaria Panel', priority: 'Routine', status: 'Pending' },
    { id: 'ORD-V6-XR', type: 'Radiology', item: 'X-Ray Chest PA', priority: 'Routine', status: 'Pending' },
    { id: 'ORD-V6-US', type: 'Sonography', item: 'Abdominopelvic Ultrasound', priority: 'Routine', status: 'Pending' }
  ];
  const encounter = {
    visitId: VISIT, date: now.slice(0, 10), service: 'Laboratory', status: 'Waiting',
    referringDoctorName: DOCTOR + ' · 0244000000', consultant: null,
    billing: [], orders
  };
  const patient = {
    id: PATIENT, fullName: 'Ama Serwaa (Demo)', dob: '1992-01-15', sex: 'Female',
    encounters: [encounter]
  };
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(PATIENT, patient.fullName, patient.dob, patient.sex, now, now, JSON.stringify(patient));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, service, status, date, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run(VISIT, PATIENT, 'Laboratory', 'Waiting', encounter.date, now, JSON.stringify(encounter));
  for (const o of orders) {
    await db.prepare(`INSERT INTO orders (id, encounter_id, patient_id, type, item, priority, status, ordered_at, data_json)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(o.id, VISIT, PATIENT, o.type, o.item, 'Routine', 'Pending', now, '{}');
  }
}

test.before(async () => {
  await db.ready;
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?) " +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(JSON.stringify({ facilityName: 'Demo Diagnostic Centre', payEnforce: false }));
  await seedVisit();
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

let xrStudy; let usStudy;

test('requesting doctor on pending, orders list; accession unique per study + searchable', async () => {
  let r = await request('GET', '/imaging/pending', { role: 'admin' });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  const pending = (Array.isArray(r.body) ? r.body : r.body.pending || [])
    .filter(p => p.visitId === VISIT);
  assert.ok(pending.length >= 2, 'pending imaging orders: ' + JSON.stringify(pending).slice(0, 300));
  assert.ok(pending.every(p => p.requestingDoctor === DOCTOR),
    'pending requestingDoctor stripped of phone: ' + JSON.stringify(pending));

  r = await request('GET', '/encounters?type=Laboratory', { role: 'scientist' });
  assert.equal(r.status, 200);
  const lab = r.body.find(o => o.id === 'ORD-V6-LAB');
  assert.equal(lab.requestingDoctor, DOCTOR);
  assert.equal(lab.consultant, DOCTOR, 'back-compat alias');

  r = await request('POST', '/imaging/studies', {
    role: 'radiographer',
    body: { patientId: PATIENT, visitId: VISIT, modality: 'XR', bodyPart: 'Chest',
      studyDescription: 'X-Ray Chest PA', orderId: 'ORD-V6-XR', clinicalIndication: 'Demo cough' }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  xrStudy = r.body;
  assert.match(xrStudy.accessionNumber, /^IMG-\d{8}-\d{4}$/);
  assert.notEqual(xrStudy.accessionNumber, VISIT);
  assert.equal(xrStudy.requestingDoctor, DOCTOR);

  r = await request('POST', '/imaging/studies', {
    role: 'sonographer',
    body: { patientId: PATIENT, visitId: VISIT, modality: 'US', bodyPart: 'Abdomen and Pelvis',
      studyDescription: 'Abdominopelvic Ultrasound', orderId: 'ORD-V6-US', clinicalIndication: 'Demo pain' }
  });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300));
  usStudy = r.body;
  assert.match(usStudy.accessionNumber, /^IMG-\d{8}-\d{4}$/);
  assert.notEqual(usStudy.accessionNumber, xrStudy.accessionNumber, 'same visit, different accession');

  r = await request('GET', '/imaging/studies/all?q=' + encodeURIComponent(xrStudy.accessionNumber), { role: 'radiologist' });
  assert.equal(r.status, 200);
  assert.ok(r.body.some(s => s.id === xrStudy.id), 'accession searchable');
  assert.ok(r.body.every(s => s.accessionNumber === xrStudy.accessionNumber), 'search narrows to accession');
});

test('safety checklist gates acquisition; pregnant needs acknowledgement; override documented; US exempt', async () => {
  let r = await request('PATCH', '/imaging/studies/' + xrStudy.id + '/status', {
    role: 'radiographer', body: { status: 'In Progress' } });
  assert.equal(r.status, 200, 'In Progress not blocked');
  r = await request('PATCH', '/imaging/studies/' + xrStudy.id + '/status', {
    role: 'radiographer', body: { status: 'Acquired' } });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'safety_checklist_required');

  r = await request('PUT', '/imaging/studies/' + xrStudy.id + '/safety-checklist', {
    role: 'radiographer',
    body: { pregnancyStatus: 'possibly_pregnant', identityConfirmed: true, examConfirmed: true } });
  assert.equal(r.status, 400, 'pregnancy risk must be acknowledged: ' + JSON.stringify(r.body));

  r = await request('PUT', '/imaging/studies/' + xrStudy.id + '/safety-checklist', {
    role: 'radiographer',
    body: { pregnancyStatus: 'possibly_pregnant', pregnancyRiskAcknowledged: true,
      identityConfirmed: true, examConfirmed: true, shieldingUsed: true,
      notes: 'Demo justification documented' } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.safetyChecklist.pregnancyStatus, 'possibly_pregnant');
  assert.ok(r.body.safetyCheckedAt);

  r = await request('PATCH', '/imaging/studies/' + xrStudy.id + '/status', {
    role: 'radiographer', body: { status: 'Acquired' } });
  assert.equal(r.status, 200);
  r = await request('PATCH', '/imaging/studies/' + xrStudy.id + '/status', {
    role: 'radiographer', body: { status: 'With Radiologist' } });
  assert.equal(r.status, 200);

  // Ultrasound: no checklist needed.
  r = await request('PATCH', '/imaging/studies/' + usStudy.id + '/status', {
    role: 'sonographer', body: { status: 'In Progress' } });
  assert.equal(r.status, 200);
  r = await request('PATCH', '/imaging/studies/' + usStudy.id + '/status', {
    role: 'sonographer', body: { status: 'Acquired' } });
  assert.equal(r.status, 200, 'US acquisition not gated: ' + JSON.stringify(r.body).slice(0, 200));

  // Emergency override: documented reason lets acquisition proceed.
  r = await request('POST', '/imaging/studies', {
    role: 'radiographer',
    body: { patientId: PATIENT, visitId: VISIT, modality: 'CT', bodyPart: 'Head',
      studyDescription: 'CT Scan Head', clinicalIndication: 'Demo trauma' } });
  assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 200));
  const ctId = r.body.id;
  r = await request('PUT', '/imaging/studies/' + ctId + '/safety-checklist', {
    role: 'radiographer', body: { overrideReason: 'Demo emergency: patient unconscious' } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  assert.match(r.body.safetyOverrideReason, /unconscious/);
  r = await request('PATCH', '/imaging/studies/' + ctId + '/status', {
    role: 'radiographer', body: { status: 'In Progress' } });
  assert.equal(r.status, 200);
  r = await request('PATCH', '/imaging/studies/' + ctId + '/status', {
    role: 'radiographer', body: { status: 'Acquired' } });
  assert.equal(r.status, 200, 'override does not block acquisition');
  r = await request('PATCH', '/imaging/studies/' + ctId + '/status', {
    role: 'admin', body: { status: 'Cancelled', reason: 'Demo cleanup' } });
  assert.equal(r.status, 200, 'CT cancelled so visit can complete');

  const audit = await db.prepare(
    "SELECT event FROM audit_log WHERE event LIKE 'imaging.safety_checklist%'").all();
  assert.ok(audit.some(a => a.event === 'imaging.safety_checklist.recorded'));
  assert.ok(audit.some(a => a.event === 'imaging.safety_checklist.override'));
});

test('release stamps verifiedAt (KPI); amendment preserves v1 + audit; rules enforced', async () => {
  let r = await request('POST', '/imaging/studies/' + xrStudy.id + '/reports', {
    role: 'radiologist',
    body: { clinicalHistory: 'Demo cough', technique: 'PA erect chest radiograph.',
      findings: 'Lungs clear.', impression: 'Normal chest radiograph.', release: true } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body).slice(0, 300));

  r = await request('GET', '/imaging/studies/' + xrStudy.id, { role: 'radiologist' });
  assert.equal(r.body.study.status, 'Released');
  assert.ok(r.body.study.verifiedAt, 'verifiedAt stamped for Verified Today KPI');
  assert.equal(new Date(r.body.study.verifiedAt).toDateString(), new Date().toDateString());
  assert.equal(r.body.study.safetyChecklist.pregnancyStatus, 'possibly_pregnant',
    'checklist visible to radiologist');
  const v1 = r.body.reports.find(x => x.isCurrent);
  assert.ok(v1 && v1.signedAt);

  // No reason -> refused; reason without release -> 409; radiographer -> 403.
  r = await request('POST', '/imaging/studies/' + xrStudy.id + '/reports', {
    role: 'radiologist', body: { clinicalHistory: 'Demo cough', technique: 'PA', findings: 'Changed.', impression: 'Changed.', release: true } });
  assert.ok(r.status >= 400, 'amendment without reason refused: ' + r.status);
  r = await request('POST', '/imaging/studies/' + xrStudy.id + '/reports', {
    role: 'radiologist',
    body: { clinicalHistory: 'Demo cough', technique: 'PA', findings: 'Changed.', impression: 'Changed.', amendedReason: 'Demo correction' } });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'amendment_requires_release');
  r = await request('POST', '/imaging/studies/' + xrStudy.id + '/reports', {
    role: 'radiographer',
    body: { clinicalHistory: 'Demo cough', technique: 'PA', findings: 'Changed.', impression: 'Changed.', amendedReason: 'Demo', release: true } });
  assert.equal(r.status, 403, 'radiographer cannot amend a released report');

  r = await request('POST', '/imaging/studies/' + xrStudy.id + '/reports', {
    role: 'radiologist',
    body: { clinicalHistory: 'Demo cough', technique: 'PA erect chest radiograph.',
      findings: 'Lungs clear. Small granuloma, left upper lobe.',
      impression: 'No acute abnormality; likely old granuloma.',
      amendedReason: 'Demo: granuloma missed on first read', release: true } });
  assert.ok([200, 201].includes(r.status), 'amend+re-release: ' + JSON.stringify(r.body).slice(0, 300));

  r = await request('GET', '/imaging/studies/' + xrStudy.id, { role: 'radiologist' });
  assert.equal(r.body.study.status, 'Released');
  const versions = r.body.reports.slice().sort((a, b) => a.version - b.version);
  assert.equal(versions.length, 2, 'previous version preserved');
  assert.equal(versions[0].isCurrent, false);
  assert.equal(versions[0].impression, 'Normal chest radiograph.', 'v1 untouched');
  assert.equal(versions[1].isCurrent, true);
  assert.ok(versions[1].signedAt);
  assert.match(versions[1].amendedReason || '', /granuloma/);

  const audit = await db.prepare(
    "SELECT event, note FROM audit_log WHERE event = 'imaging.report.amended'").all();
  assert.equal(audit.length, 1);
  assert.match(JSON.stringify(audit[0]), /granuloma/);
});

test('sonographer signs/releases US; lab validation completes encounter; stale save cannot reopen', async () => {
  let r = await request('POST', '/imaging/studies/' + usStudy.id + '/reports', {
    role: 'sonographer',
    body: { clinicalHistory: 'Demo pain', technique: 'Transabdominal ultrasound.', findings: 'Normal abdomen and pelvis.',
      impression: 'Normal abdominopelvic ultrasound.', release: true } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body).slice(0, 300));
  r = await request('GET', '/imaging/studies/' + usStudy.id, { role: 'sonographer' });
  assert.equal(r.body.study.status, 'Released');
  assert.ok(r.body.study.verifiedAt);

  // Lab leg: specimen, enter + validate (four-eyes: different scientist).
  r = await request('PUT', '/encounters/' + VISIT + '/specimens', {
    role: 'scientist',
    body: { orders: [{ id: 'ORD-V6-LAB', specimenId: 'SP-V6-1',
      specimenReceivedDate: new Date().toISOString().slice(0, 10),
      specimenReceivedTime: '09:30', container: 'EDTA Tube', specimenType: 'Whole Blood' }] } });
  assert.equal(r.status, 200, 'specimen: ' + JSON.stringify(r.body).slice(0, 300));
  r = await request('PUT', '/encounters/' + VISIT + '/orders/ORD-V6-LAB', {
    role: 'scientist', user: 'scientist-a',
    body: { id: 'ORD-V6-LAB', resultStatus: 'Preliminary', status: 'Preliminary',
      results: { 'Malaria RDT': { value: 'Negative' } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  r = await request('PUT', '/encounters/' + VISIT + '/orders/ORD-V6-LAB', {
    role: 'scientist', user: 'scientist-a',
    body: { id: 'ORD-V6-LAB', resultStatus: 'Awaiting Validation', status: 'Awaiting Validation',
      results: { 'Malaria RDT': { value: 'Negative' } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  r = await request('PUT', '/encounters/' + VISIT + '/orders/ORD-V6-LAB', {
    role: 'scientist', user: 'scientist-b',
    body: { id: 'ORD-V6-LAB', resultStatus: 'Validated', status: 'Validated' } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));

  let enc = await db.prepare('SELECT status, closed_at, data_json FROM encounters WHERE visit_id = ?').get(VISIT);
  assert.equal(enc.status, 'Completed', 'encounter not stuck Waiting/Pending');
  assert.ok(enc.closed_at);
  assert.equal(JSON.parse(enc.data_json).status, 'Completed');

  // Stale browser snapshot (Waiting + Pending orders) must not reopen it.
  r = await request('GET', '/patients/' + PATIENT, { role: 'receptionist' });
  const stale = r.body;
  stale.encounters[0].status = 'Waiting';
  stale.encounters[0].orders = stale.encounters[0].orders.map(o => ({ ...o, status: 'Pending', resultStatus: null }));
  r = await request('POST', '/patients', { role: 'receptionist', body: stale });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  enc = await db.prepare('SELECT status FROM encounters WHERE visit_id = ?').get(VISIT);
  assert.equal(enc.status, 'Completed', 'stale save did not resurrect Waiting');
  const labOrder = await db.prepare('SELECT status, result_status FROM orders WHERE id = ?').get('ORD-V6-LAB');
  assert.ok(labOrder.result_status === 'Validated' || labOrder.status === 'Validated',
    'validated lab order preserved: ' + JSON.stringify(labOrder));
});

test('procedure re-add is idempotent (no 409, same id)', async () => {
  let r = await request('POST', '/imaging/procedures', {
    role: 'sonographer',
    body: { name: 'Abdominopelvic Ultrasound', modality: 'US', bodyPart: 'Abdomen and Pelvis' } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body).slice(0, 300));
  const firstId = r.body.id;
  r = await request('POST', '/imaging/procedures', {
    role: 'sonographer',
    body: { name: 'Abdominopelvic Ultrasound', modality: 'US', bodyPart: 'Abdomen and Pelvis' } });
  assert.equal(r.status, 200, 're-add not 409: ' + JSON.stringify(r.body).slice(0, 200));
  assert.equal(r.body.id, firstId);
  assert.equal(r.body.alreadyExisted, true);
  const rows = await db.prepare(
    "SELECT id FROM imaging_exams WHERE lower(name) = 'abdominopelvic ultrasound' AND modality = 'US'").all();
  assert.equal(rows.length, 1, 'no duplicate catalogue row');
});

test('accession backfill: duplicates/visit numbers renumbered, unique kept, idempotent', async () => {
  const studies = [
    { id: 'S1', visit_id: 'V1', accession_number: 'V1', created_at: '2026-12-20T09:00:00Z' },
    { id: 'S2', visit_id: 'V1', accession_number: 'V1', created_at: '2026-12-20T09:05:00Z' },
    { id: 'S3', visit_id: 'V2', accession_number: 'IMG-20261220-0007', created_at: '2026-12-20T09:10:00Z' },
    { id: 'S4', visit_id: 'V3', accession_number: null, created_at: '2026-12-21T09:00:00Z' },
    { id: 'S5', visit_id: 'V4', accession_number: 'IMG-20261220-0007', created_at: '2026-12-21T09:05:00Z' }
  ];
  const settings = {};
  const q = {
    all: async () => studies.map(s => ({ ...s })),
    get: async (sql) => {
      const key = sql.includes('idCounter') ? 'idCounter:accession' : 'facility';
      return settings[key] ? { value: settings[key] } : null;
    },
    run: async (sql, ...args) => {
      if (sql.startsWith('UPDATE imaging_studies')) {
        studies.find(s => s.id === args[1]).accession_number = args[0];
      } else if (sql.includes('settings')) {
        settings[args[0]] = args[1];
      }
    }
  };
  const first = await backfillAccessions(q);
  assert.equal(first.renumbered, 4);
  const accs = studies.map(s => s.accession_number);
  assert.equal(new Set(accs).size, 5, 'all unique: ' + accs.join(','));
  assert.equal(studies[2].accession_number, 'IMG-20261220-0007', 'already-unique kept');
  assert.ok(accs.every(a => a && !['V1', 'V2', 'V3', 'V4'].includes(a)));
  assert.match(studies[0].accession_number, /^IMG-20261220-\d{4}$/);
  assert.match(studies[3].accession_number, /^IMG-20261221-\d{4}$/);
  const second = await backfillAccessions(q);
  assert.equal(second.renumbered, 0, 'idempotent');
});

test('EXDEV upload fallback copies then unlinks; other errors rethrown', async () => {
  const src = path.join(tempDir, 'exdev-src.png');
  const dest = path.join(tempDir, 'exdev-dest.png');
  fs.writeFileSync(src, 'synthetic-image-bytes');
  await imagingStorage._moveFile(src, dest, async () => {
    const e = new Error('cross-device'); e.code = 'EXDEV'; throw e;
  });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'synthetic-image-bytes');
  assert.equal(fs.existsSync(src), false, 'source unlinked after copy');

  const src2 = path.join(tempDir, 'exdev-src2.png');
  fs.writeFileSync(src2, 'x');
  await assert.rejects(
    imagingStorage._moveFile(src2, path.join(tempDir, 'nope.png'), async () => {
      const e = new Error('permission'); e.code = 'EACCES'; throw e;
    }), /permission/);
  assert.equal(fs.existsSync(src2), true, 'source kept on non-EXDEV failure');
  assert.ok(imagingStorage.tmpDir().startsWith(path.join(tempDir, 'imaging-files')),
    'upload tmp dir on imaging filesystem');
});

test('print header: age not DOB, requested by, accession, visit, sex, no amended banner (v8.9.33 clean final)', () => {
  const code = fs.readFileSync(path.join(__dirname, '..', '..', 'shared', 'labcore-print.js'), 'utf8');
  const sandbox = { window: {}, console };
  sandbox.window = sandbox; // print module attaches to window.*
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const dob = new Date();
  dob.setFullYear(dob.getFullYear() - 34);
  const dobIso = dob.toISOString().slice(0, 10);
  const html = sandbox.lcPrintPreviewHTML('imaging', {
    patient: { id: PATIENT, fullName: 'Ama Serwaa (Demo)', sex: 'Female', dob: dobIso },
    encounter: { visitId: VISIT, requestingDoctor: DOCTOR },
    study: { modality: 'XR', studyDescription: 'X-Ray Chest PA', visitId: VISIT,
      accessionNumber: 'IMG-20261224-0001', requestingDoctor: DOCTOR, sex: 'Female', dob: dobIso,
      performedAt: new Date().toISOString() },
    report: { findings: 'Lungs clear.', impression: 'Normal.', version: 2,
      amendedReason: 'Demo correction', signedByName: 'Test radiologist',
      signedAt: new Date().toISOString() }
  });
  assert.match(html, /34 yrs/, 'AGE is age');
  assert.ok(!html.includes(dobIso), 'DOB not printed as age');
  assert.match(html, /Dr\. Kyei \(Demo\)/, 'REQUESTED BY populated');
  assert.match(html, /IMG-20261224-0001/, 'accession printed');
  assert.ok(html.includes(VISIT), 'visit printed');
  assert.match(html, /Female/, 'sex printed');
  assert.doesNotMatch(html, /AMENDED REPORT/, 'no amended banner on patient template');
  assert.doesNotMatch(html, /Demo correction/, 'amendment reason not on patient template');
});

test('radiologist templates cover catalogue names; sonographer catalogue includes Abdominopelvic', () => {
  const rad = fs.readFileSync(path.join(__dirname, '..', '..', 'radiologist-console.html'), 'utf8');
  for (const name of ['X-Ray Chest PA', 'X-Ray Chest AP', 'CT Scan Head', 'Abdominopelvic Ultrasound']) {
    assert.ok(rad.includes("'" + name + "':"), 'template for ' + name);
  }
  assert.match(rad, /function templateForStudy/);
  const sono = fs.readFileSync(path.join(__dirname, '..', '..', 'sonographer.html'), 'utf8');
  assert.match(sono, /Abdominopelvic Ultrasound/);
  assert.match(sono, /lcApiGetImagingProcedures\(\{ modality: 'US' \}\)/);
});
