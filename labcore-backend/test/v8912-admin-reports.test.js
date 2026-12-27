// v8912-admin-reports.test.js — admin retrieval API (fictional data).
// Quantity of lab analyte/test, X-ray and scan in a period; quantity by
// requesting doctor; results list (Urine Culture as panel analyte AND
// as a standalone test). Admin-only: receptionist/scientist and a
// custom role without admin powers get 403; a custom role WITH admin
// powers (toggle Yes + admin permission) passes, via the real
// requireRole. Only requireAuth is stubbed (identity from header, staff
// row + real attachCustomRole), page-access is the real middleware.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8912-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8912.sqlite');
process.env.DISABLE_DEFAULT_CATALOGUE_SEED = 'true';

const db = require('../db');
const customRoles = require('../utils/custom-roles');
const { pageAccess, ruleFor } = require('../middleware/page-access');
const realAuth = require('../middleware/auth');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: Object.assign({}, realAuth, {
    async requireAuth(req, _res, next) {
      const id = req.get('x-test-user') || 'staff-admin-8912';
      const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
      req.user = row;
      await customRoles.attachCustomRole(db, req.user);
      next();
    }
  })
};

const app = express();
app.use(express.json());
app.use('/api', async (req, _res, next) => {
  const id = req.get('x-test-user') || 'staff-admin-8912';
  const row = await db.prepare('SELECT * FROM staff WHERE id = ?').get(id);
  if (row) { req.user = row; await customRoles.attachCustomRole(db, req.user); }
  next();
});
app.use('/api', pageAccess);
app.use('/api/admin-reports', require('../routes/admin-reports'));

let server; let baseUrl;
async function request(route, user = 'staff-admin-8912') {
  const response = await fetch(baseUrl + route, { headers: { 'x-test-user': user } });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch (e) {}
  return { status: response.status, body, text };
}
const DEC = 'from=2026-12-01&to=2026-12-31';

test.before(async () => {
  await db.ready;
  const now = '2026-12-01T08:00:00.000Z';
  for (const [id, name, role] of [
    ['staff-admin-8912', 'Ama Admin (Demo)', 'admin'],
    ['staff-reception-8912', 'Efua Reception (Demo)', 'receptionist'],
    ['staff-scientist-8912', 'Kofi Scientist (Demo)', 'scientist'],
    ['staff-custom-8912', 'Custom Helper (Demo)', 'custom:demo-helper']
  ]) {
    await db.prepare(`INSERT INTO staff
      (id, name, role, department, email, phone, pin_hash, password_hash, status, created_at)
      VALUES (?,?,?,'',?,'','x','x','active',?)`)
      .run(id, name, role, id + '@example.com', now);
  }
  await db.prepare(`INSERT INTO custom_roles
    (id, slug, name, description, permissions_json, created_at, updated_at)
    VALUES ('cr-8912','demo-helper','Demo Helper','',?, ?, ?)`)
    .run(JSON.stringify(['patients.view']), now, now);

  for (const [id, name] of [['rd-a', 'Dr. A (Demo)'], ['rd-b', 'Dr. B (Demo)']]) {
    await db.prepare(`INSERT INTO referring_doctors
      (id, name, phone, location, active, created_at, updated_at)
      VALUES (?,?, '', 'Demo Clinic', 1, ?, ?)`).run(id, name, now, now);
  }
  const panels = [
    { id: 'pan-fbc', name: 'Full Blood Count (FBC)', code: 'FBC', categoryId: 'cat-1',
      status: 'active', tests: [
        { name: 'Hemoglobin', code: 'HB', unit: 'g/dL' },
        { name: 'WBC', code: 'WBC', unit: 'x10^9/L' }] },
    { id: 'pan-micro', name: 'Microbiology Culture', code: 'MICRO', categoryId: 'cat-3',
      status: 'active', tests: [
        { name: 'Urine Culture', code: 'UCULT', unit: '' },
        { name: 'Blood Culture', code: 'BCULT', unit: '' }] },
    { id: 'pan-lft', name: 'Liver Function Test', code: 'LFT', categoryId: 'cat-2',
      status: 'active', tests: [{ name: 'ALT', code: 'ALT', unit: 'U/L' }] }
  ];
  for (const p of panels) {
    await db.prepare('INSERT INTO panels (id, name, code, data_json) VALUES (?,?,?,?)')
      .run(p.id, p.name, p.code, JSON.stringify(p));
  }

  async function visit(visitId, patientId, patientName, date, opts = {}) {
    await db.prepare(`INSERT INTO patients
      (id, full_name, status, created_at, updated_at, data_json)
      VALUES (?,?, 'active', ?, ?, '{}') ON CONFLICT(id) DO NOTHING`)
      .run(patientId, patientName, now, now);
    const snap = Object.assign({ visitId, date, orders: [] }, opts.snap || {});
    await db.prepare(`INSERT INTO encounters
      (visit_id, patient_id, date, service, department, consultant, status,
       created_at, data_json)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(visitId, patientId, date, opts.service || 'Laboratory',
        opts.department || 'Laboratory', opts.consultant || null,
        opts.status || 'Completed', date + 'T08:00:00.000Z', JSON.stringify(snap));
  }
  async function order(id, visitId, patientId, type, item, date, opts = {}) {
    await db.prepare(`INSERT INTO orders
      (id, encounter_id, patient_id, type, item, status, result_status,
       specimen_id, ordered_at, validated_at, validated_by, deleted_at, data_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, visitId, patientId, type, item,
        opts.status || 'Validated', opts.resultStatus || opts.status || 'Validated',
        opts.specimenId || null, date + 'T09:00:00.000Z',
        opts.validatedAt || null, opts.validatedBy || null,
        opts.deletedAt || null, JSON.stringify(opts.data || {}));
  }
  async function study(id, visitId, patientId, orderId, modality, description, date, opts = {}) {
    await db.prepare(`INSERT INTO imaging_studies
      (id, patient_id, visit_id, order_id, accession_number, modality,
       study_description, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(id, patientId, visitId, orderId, 'ACC-' + id, modality, description,
        opts.status || 'Verified', date + 'T10:00:00.000Z', date + 'T10:00:00.000Z');
    if (opts.impression) {
      await db.prepare(`INSERT INTO imaging_reports
        (id, study_id, version, findings, impression, written_at,
         signed_by_name, signed_at, is_current)
        VALUES (?,?,1,?,?,?,?,?,1)`)
        .run('rep-' + id, id, opts.findings || '', opts.impression,
          date + 'T12:00:00.000Z', 'Dr Radiologist (Demo)',
          date + 'T12:30:00.000Z');
    }
  }
  const drA = { snap: { referringDoctorId: 'rd-a', referringDoctorName: 'Dr. A (Demo) · 0244000000' } };

  // VIS1 (Dr A): FBC validated + standalone Urine Culture test.
  await visit('VIS-8912-1', 'PAT-8912-1', 'Patient One (Demo)', '2026-12-02',
    Object.assign({ department: 'Microbiology' }, drA));
  await order('ORD-8912-1', 'VIS-8912-1', 'PAT-8912-1', 'Laboratory',
    'Full Blood Count (FBC)', '2026-12-02', { specimenId: 'SP-8912-1',
      validatedAt: '2026-12-02T13:00:00.000Z', validatedBy: 'Kofi Scientist (Demo)',
      data: { results: {
        Hemoglobin: { value: '10.0', unit: 'g/dL', flag: 'L', refText: '12-16' },
        WBC: { value: '5.0', unit: 'x10^9/L', flag: '' } } } });
  await order('ORD-8912-2', 'VIS-8912-1', 'PAT-8912-1', 'Laboratory',
    'Urine Culture', '2026-12-02', { specimenId: 'SP-8912-2',
      data: { results: {
        Organism: { value: 'E. coli (demo)' },
        Sensitivity: { value: 'Sensitive to demo antibiotic' } } } });

  // VIS2 (Dr A): Urine Culture as panel analyte + pending FBC (no results).
  await visit('VIS-8912-2', 'PAT-8912-2', 'Patient Two (Demo)', '2026-12-03', drA);
  await order('ORD-8912-3', 'VIS-8912-2', 'PAT-8912-2', 'Laboratory',
    'Microbiology Culture', '2026-12-03',
    { data: { results: { 'Urine Culture': { value: 'No growth (demo)' } } } });
  await order('ORD-8912-4', 'VIS-8912-2', 'PAT-8912-2', 'Laboratory',
    'Full Blood Count (FBC)', '2026-12-03',
    { status: 'Pending', resultStatus: 'Awaiting Results', data: { results: {} } });

  // VIS3 (Dr B via consultant column): FBC + X-ray order WITH signed study.
  await visit('VIS-8912-3', 'PAT-8912-3', 'Patient Three (Demo)', '2026-12-04',
    { consultant: 'Dr. B (Demo)' });
  await order('ORD-8912-5', 'VIS-8912-3', 'PAT-8912-3', 'Laboratory',
    'Full Blood Count (FBC)', '2026-12-04',
    { data: { results: { Hemoglobin: { value: '12.0', unit: 'g/dL', flag: '' } } } });
  await order('ORD-8912-6', 'VIS-8912-3', 'PAT-8912-3', 'Radiology',
    'X-Ray Chest PA', '2026-12-04', { status: 'Completed', resultStatus: 'Validated' });
  await study('STU-8912-1', 'VIS-8912-3', 'PAT-8912-3', 'ORD-8912-6', 'XR',
    'X-Ray Chest PA', '2026-12-04',
    { impression: 'Normal chest (demo impression)', findings: 'Clear lungs (demo)' });

  // VIS4 (Dr B via data_json name only): scan order (no study) + LFT.
  await visit('VIS-8912-4', 'PAT-8912-4', 'Patient Four (Demo)', '2026-12-05',
    { snap: { referringDoctorName: 'Dr. B (Demo)' } });
  await order('ORD-8912-7', 'VIS-8912-4', 'PAT-8912-4', 'Sonography',
    'Abdominopelvic Ultrasound', '2026-12-05',
    { status: 'Pending', resultStatus: 'Pending' });
  await order('ORD-8912-8', 'VIS-8912-4', 'PAT-8912-4', 'Laboratory',
    'Liver Function Test', '2026-12-05',
    { data: { results: { ALT: { value: '80', unit: 'U/L', flag: 'H' } } } });

  // VIS5 (walk-in): signed ultrasound study + a cancelled X-ray study.
  await visit('VIS-8912-5', 'PAT-8912-5', 'Patient Five (Demo)', '2026-12-06',
    { service: 'Sonographer' });
  await study('STU-8912-2', 'VIS-8912-5', 'PAT-8912-5', null, 'US',
    'Pelvic Ultrasound', '2026-12-06',
    { impression: 'Normal pelvic scan (demo impression)' });
  await study('STU-8912-3', 'VIS-8912-5', 'PAT-8912-5', null, 'XR',
    'X-Ray Hand', '2026-12-06', { status: 'Cancelled' });

  // Out of period + deleted: must never count in December.
  await visit('VIS-8912-6', 'PAT-8912-6', 'Patient Six (Demo)', '2026-11-30', drA);
  await order('ORD-8912-9', 'VIS-8912-6', 'PAT-8912-6', 'Laboratory',
    'Full Blood Count (FBC)', '2026-11-30',
    { data: { results: { Hemoglobin: { value: '9.0', unit: 'g/dL', flag: 'L' } } } });
  await order('ORD-8912-10', 'VIS-8912-1', 'PAT-8912-1', 'Laboratory',
    'Full Blood Count (FBC)', '2026-12-02',
    { status: 'deleted', resultStatus: 'deleted',
      deletedAt: '2026-12-02T15:00:00.000Z',
      data: { results: { Hemoglobin: { value: '1.0' } } } });

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api/admin-reports';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('options: categories, departments, tests+analytes, doctors, statuses', async () => {
  const r = await request('/options');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.deepEqual(r.body.categories.map(c => c.value), ['all', 'lab', 'xray', 'scan']);
  assert.ok(r.body.departments.includes('Microbiology'));
  assert.ok(r.body.departments.includes('Radiography'));
  const fbc = r.body.tests.find(t => t.test === 'Full Blood Count (FBC)');
  assert.ok(fbc && fbc.analytes.includes('Hemoglobin'), JSON.stringify(fbc));
  assert.ok(r.body.tests.some(t => t.test === 'X-Ray Chest PA' && t.category === 'xray'));
  assert.ok(r.body.tests.some(t => t.test === 'Pelvic Ultrasound' && t.category === 'scan'));
  assert.equal(fbc.label, 'Full Blood Count (FBC)');
  const uc = r.body.analytes.find(a => a.analyte === 'Urine Culture');
  assert.equal(uc.label, 'Urine Culture');
  assert.ok(uc && uc.tests.includes('Microbiology Culture'), JSON.stringify(uc));
  assert.ok(r.body.doctors.some(d => d.doctorId === 'rd-a'));
  assert.ok(r.body.doctors.some(d => d.doctorId === 'walk-in'));
  assert.ok(r.body.statuses.includes('Validated'));
  assert.ok(r.body.statuses.includes('Cancelled'));
});

test('period totals: lab/xray/scan, imaging order+study counted once', async () => {
  const r = await request('/query?' + DEC);
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.body.summary.total, 9);
  assert.equal(r.body.summary.lab, 6);
  assert.equal(r.body.summary.xray, 1, 'X-ray order + study = one, cancelled excluded');
  assert.equal(r.body.summary.scan, 2, 'scan order + scan study');
  assert.equal(r.body.totalRows, 9);
  const byTest = Object.fromEntries(r.body.summary.byTest.map(t => [t.test, t.count]));
  assert.equal(byTest['Full Blood Count (FBC)'], 3, 'deleted + November FBC excluded');
  assert.equal(byTest['Urine Culture'], 1);
  const hb = r.body.summary.byAnalyte.find(a => a.analyte === 'Hemoglobin');
  assert.equal(hb.count, 3, 'analyte occurrences incl. pending FBC');
  const xrayRow = r.body.rows.find(row => row.category === 'xray');
  assert.equal(xrayRow.result, 'Normal chest (demo impression)');
  assert.equal(xrayRow.studyId, 'STU-8912-1');
  assert.equal(xrayRow.doctor, 'Dr. B (Demo)');
  // Row cap: summary still counts the full set.
  const capped = await request('/query?' + DEC + '&limit=1');
  assert.equal(capped.body.rows.length, 1);
  assert.equal(capped.body.totalRows, 9);
  assert.equal(capped.body.summary.total, 9);
  assert.equal(capped.body.truncated, true);
});

test('by requesting doctor: id, name and walk-in', async () => {
  let r = await request('/query?' + DEC);
  const byDoctor = Object.fromEntries(
    r.body.summary.byDoctor.map(d => [d.doctorId, d]));
  assert.equal(byDoctor['rd-a'].count, 4);
  assert.equal(byDoctor['rd-a'].lab, 4);
  assert.equal(byDoctor['rd-b'].count, 4, 'consultant column + data_json name both resolve');
  assert.equal(byDoctor['rd-b'].xray, 1);
  assert.equal(byDoctor['rd-b'].scan, 1);
  assert.equal(byDoctor['walk-in'].count, 1);

  r = await request('/query?' + DEC + '&doctor=rd-a');
  assert.equal(r.body.summary.total, 4);
  assert.ok(r.body.rows.every(row => row.doctorId === 'rd-a'));
  r = await request('/query?' + DEC + '&doctor=' + encodeURIComponent('Dr. B (Demo)'));
  assert.equal(r.body.summary.total, 4);
  r = await request('/query?' + DEC + '&doctor=walk-in');
  assert.equal(r.body.summary.total, 1);
  assert.equal(r.body.rows[0].test, 'Pelvic Ultrasound');
});

test('analyte retrieval: Hemoglobin expansion incl. pending, with flags', async () => {
  const r = await request('/query?' + DEC + '&analyte=Hemoglobin');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.body.summary.total, 3);
  assert.equal(r.body.summary.lab, 3);
  const values = r.body.rows.map(row => row.result).sort();
  assert.deepEqual(values, ['', '10.0', '12.0'], 'pending analyte counts, blank result');
  const low = r.body.rows.find(row => row.result === '10.0');
  assert.equal(low.flag, 'L');
  assert.equal(low.unit, 'g/dL');
  assert.equal(low.patientName, 'Patient One (Demo)');
  assert.equal(low.doctorId, 'rd-a');
  assert.equal(low.visitId, 'VIS-8912-1');
  const byDoctor = Object.fromEntries(
    r.body.summary.byDoctor.map(d => [d.doctorId, d.count]));
  assert.deepEqual(byDoctor, { 'rd-a': 2, 'rd-b': 1 });
  // Analyte + doctor together.
  const one = await request('/query?' + DEC + '&analyte=Hemoglobin&doctor=rd-b');
  assert.equal(one.body.summary.total, 1);
  assert.equal(one.body.rows[0].result, '12.0');
});

test('urine culture: panel analyte and standalone test both retrieved', async () => {
  const r = await request('/query?' + DEC + '&analyte=' +
    encodeURIComponent('Urine Culture'));
  assert.equal(r.body.summary.total, 2, JSON.stringify(r.body.rows));
  const results = r.body.rows.map(row => row.result).join(' | ');
  assert.match(results, /E\. coli \(demo\)/, 'standalone test result list');
  assert.match(results, /No growth \(demo\)/, 'panel analyte result');
  assert.ok(r.body.rows.every(row => row.analyte === 'Urine Culture'));
  // As a test filter it also lists both (the UI preset types it in
  // the Test box): standalone order + panel analyte occurrence.
  const asTest = await request('/query?' + DEC + '&test=' +
    encodeURIComponent('Urine Culture'));
  assert.equal(asTest.body.summary.total, 2, JSON.stringify(asTest.body.rows));
  assert.ok(asTest.body.rows.some(row => row.analyte === 'Urine Culture' &&
    row.result === 'No growth (demo)'));
  // Snake-case aliases the frontend table/export read.
  assert.equal(asTest.body.rows[0].patient_name, asTest.body.rows[0].patientName);
  assert.equal(asTest.body.rows[0].patient_id, asTest.body.rows[0].patientId);
  assert.equal(asTest.body.rows[0].visit_id, asTest.body.rows[0].visitId);
  // Free-text search finds the organism.
  const q = await request('/query?' + DEC + '&q=' + encodeURIComponent('E. coli'));
  assert.equal(q.body.summary.total, 1);
  assert.equal(q.body.rows[0].patientId, 'PAT-8912-1');
});

test('category, department, status and period filters', async () => {
  let r = await request('/query?' + DEC + '&category=xray');
  assert.equal(r.body.summary.total, 1);
  r = await request('/query?' + DEC + '&category=scan');
  assert.equal(r.body.summary.total, 2);
  assert.ok(r.body.rows.every(row => row.category === 'scan'));
  r = await request('/query?' + DEC + '&category=lab&department=Microbiology');
  assert.equal(r.body.summary.total, 2, 'culture panel + standalone urine culture');
  r = await request('/query?' + DEC + '&status=Validated');
  assert.equal(r.body.summary.total, 5);
  r = await request('/query?' + DEC + '&status=Verified');
  assert.equal(r.body.summary.total, 2, 'signed X-ray + signed scan studies');
  r = await request('/query?' + DEC + '&status=Cancelled');
  assert.equal(r.body.summary.total, 1, 'cancelled only when asked explicitly');
  assert.equal(r.body.rows[0].test, 'X-Ray Hand');
  r = await request('/query?from=2026-11-01&to=2026-11-30&analyte=Hemoglobin');
  assert.equal(r.body.summary.total, 1, 'November period sees the November FBC');
  r = await request('/query?from=2026-12-04&to=2026-12-04');
  assert.equal(r.body.summary.total, 2, 'single day: FBC + X-ray');
});

test('invalid filters are 400, never silently widened', async () => {
  for (const route of [
    '/query?from=2026-02-30&to=2026-12-31',
    '/query?from=2026-12-31&to=2026-12-01',
    '/query?from=not-a-date&to=2026-12-01',
    '/query?' + DEC + '&category=pharmacy',
    '/query?' + DEC + '&limit=0',
    '/query?from=2020-01-01&to=2026-12-31'
  ]) {
    const r = await request(route);
    assert.equal(r.status, 400, route + ' -> ' + r.text.slice(0, 200));
    assert.ok(r.body.error, route);
  }
});

test('admin-only: receptionist/scientist/custom-without-power 403', async () => {
  for (const user of ['staff-reception-8912', 'staff-scientist-8912',
                      'staff-custom-8912']) {
    for (const route of ['/options', '/query?' + DEC, '/export?' + DEC]) {
      const r = await request(route, user);
      assert.equal(r.status, 403, user + ' ' + route);
    }
  }
  // Custom role WITH admin powers (toggle Yes + admin permission) passes.
  await db.prepare(`INSERT INTO settings (key, value) VALUES ('facility', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify({ customRolesAdminPowers: true }));
  await db.prepare('UPDATE custom_roles SET permissions_json = ? WHERE slug = ?')
    .run(JSON.stringify(['patients.view', 'admin.staff']), 'demo-helper');
  const ok = await request('/query?' + DEC, 'staff-custom-8912');
  assert.equal(ok.status, 200, ok.text.slice(0, 300));
  assert.equal(ok.body.summary.total, 9);
});

test('sidebar checklist mapping + export CSV + audit', async () => {
  assert.deepEqual(ruleFor('GET', '/admin-reports/query').pages,
    ['activity-reports.html', 'management-reports.html']);
  // Admin with an empty tick list is page-restricted; ticking
  // Management Reports opens it again.
  await db.prepare('UPDATE staff SET sidebar_permissions_json = ? WHERE id = ?')
    .run('[]', 'staff-admin-8912');
  let r = await request('/query?' + DEC);
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'page_access_restricted');
  await db.prepare('UPDATE staff SET sidebar_permissions_json = ? WHERE id = ?')
    .run(JSON.stringify(['activity-reports.html']), 'staff-admin-8912');
  r = await request('/query?' + DEC);
  assert.equal(r.status, 200, r.text.slice(0, 300));
  await db.prepare('UPDATE staff SET sidebar_permissions_json = NULL WHERE id = ?')
    .run('staff-admin-8912');

  const csv = await request('/export?' + DEC + '&analyte=' +
    encodeURIComponent('Urine Culture'));
  assert.equal(csv.status, 200);
  assert.match(csv.text, /Patient,Patient ID/);
  assert.match(csv.text, /E\. coli \(demo\)/);
  assert.match(csv.text, /No growth \(demo\)/);
  const audit = await db.prepare(
    "SELECT event FROM audit_log WHERE event LIKE 'admin_reports.%'").all();
  const events = audit.map(a => a.event);
  assert.ok(events.includes('admin_reports.queried'), events.join(','));
  assert.ok(events.includes('admin_reports.exported'), events.join(','));
});
