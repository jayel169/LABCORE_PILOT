// v8.9.23 — sonographer/radiologist rich-text report editor (paste from Word).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { sanitizeRichHtml, richHtmlToText } = require('../utils/rich-report');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v8922-'));
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'v8922.sqlite');
process.env.IMAGING_DISK_ROOT = path.join(tempDir, 'imaging-files');
const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
  requireAuth(req, _res, next) {
    const role = req.get('x-test-role') || 'admin';
    req.user = { id: 'test-' + role, name: 'Test ' + role + ' (Demo)', role };
    next();
  },
  requireRole(...roles) {
    return (req, res, next) => roles.includes(req.user.role)
      ? next() : res.status(403).json({ error: 'Forbidden' });
  }
} };
const app = express();
app.use(express.json());
app.use('/api/imaging', require('../routes/imaging'));
let server, baseUrl;
async function request(method, route, role, body) {
  const r = await fetch(baseUrl + route, { method,
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    body: body == null ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const WORD = '<p class="MsoNormal" style="text-align:center"><b><span style="font-size:14pt">ULTRASOUND REPORT</span></b><o:p></o:p></p>' +
  '<p class="MsoNormal">Liver is <b>normal</b>, <i>no focal lesion</i>.</p>' +
  '<ul><li>Gallbladder normal</li><li>No free fluid</li></ul>' +
  '<table class="MsoTableGrid"><tr><th>Organ</th><th>Size</th></tr>' +
  '<tr><td colspan="2" onclick="alert(1)">Kidneys normal</td></tr></table>' +
  '<script>alert("xss")</script><p><a href="javascript:alert(1)">link text</a>' +
  '<img src="https://evil.example/x.png" onerror="alert(1)"></p>';

test.before(async () => {
  await db.ready;
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify({ facilityName: 'Demo Diagnostic Centre', payEnforce: false }));
  await db.prepare('INSERT INTO patients (id, full_name, dob, sex, created_at, updated_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run('PAT-V8922', 'Ama Demo', '1992-01-01', 'Female', now, now,
      JSON.stringify({ id: 'PAT-V8922', fullName: 'Ama Demo', encounters: [] }));
  await db.prepare('INSERT INTO encounters (visit_id, patient_id, service, status, date, created_at, data_json) VALUES (?,?,?,?,?,?,?)')
    .run('VIS-V8922', 'PAT-V8922', 'Imaging', 'Waiting', now.slice(0, 10), now, '{}');
  for (const [id, modality, desc] of [['ST-V8922-US', 'US', 'Abdominal Ultrasound'],
                                      ['ST-V8922-XR', 'XR', 'X-Ray Chest PA']]) {
    await db.prepare(`INSERT INTO imaging_studies
      (id, patient_id, visit_id, modality, study_description, status, created_at, updated_at)
      VALUES (?, 'PAT-V8922', 'VIS-V8922', ?, ?, 'Acquired', ?, ?)`)
      .run(id, modality, desc, now, now);
  }
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  baseUrl = 'http://127.0.0.1:' + server.address().port + '/api';
});
test.after(async () => { if (server) await new Promise(r => server.close(r)); });

test('sanitizer keeps Word formatting, strips MSO/script/handlers/images', () => {
  const clean = sanitizeRichHtml(WORD);
  assert.match(clean, /text-align:center/);
  assert.match(clean, /<b>/);
  assert.match(clean, /<ul><li>Gallbladder normal<\/li>/);
  assert.match(clean, /<table>/);
  assert.match(clean, /colspan="2"/);
  assert.doesNotMatch(clean, /script|onclick|onerror|MsoNormal|o:p|evil\.example|javascript:/i);
  assert.match(richHtmlToText(WORD), /ULTRASOUND REPORT/);
  assert.match(richHtmlToText(WORD), /• Gallbladder normal/);
});

test('sonographer signs rich-only report (no structured fields)', async () => {
  let r = await request('PUT', '/imaging/studies/ST-V8922-US/report-draft', 'sonographer',
    { richHtml: WORD });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.match(r.body.richHtml, /ULTRASOUND REPORT/);
  assert.doesNotMatch(r.body.richHtml, /script|onclick/i);
  r = await request('POST', '/imaging/studies/ST-V8922-US/reports', 'sonographer',
    { richHtml: WORD, release: true });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
  const detail = await request('GET', '/imaging/studies/ST-V8922-US', 'sonographer');
  const rep = detail.body.reports.find(x => x.isCurrent);
  assert.ok(rep.signedAt);
  assert.match(rep.richText, /Liver is normal/);
  // Amend: original version preserved with its rich html.
  r = await request('POST', '/imaging/studies/ST-V8922-US/reports', 'sonographer',
    { richHtml: '<h2>AMENDED</h2><p>Corrected: gallbladder stone seen.</p>',
      release: true, amendedReason: 'Correction after review' });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
  const after = await request('GET', '/imaging/studies/ST-V8922-US', 'sonographer');
  assert.equal(after.body.reports.length, 2);
  const orig = after.body.reports.find(x => !x.isCurrent);
  assert.match(orig.richHtml, /ULTRASOUND REPORT/);
  const cur = after.body.reports.find(x => x.isCurrent);
  assert.match(cur.richHtml, /AMENDED/);
});

test('radiologist signs rich-only; radiographer cannot report', async () => {
  let r = await request('POST', '/imaging/studies/ST-V8922-XR/reports', 'radiographer',
    { richHtml: '<p>Nope</p>', release: true });
  assert.equal(r.status, 403);
  r = await request('POST', '/imaging/studies/ST-V8922-XR/reports', 'radiologist',
    { richHtml: '<h2>CHEST X-RAY</h2><p>Lungs <b>clear</b>.</p><ol><li>No effusion</li></ol>',
      release: true });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
  const detail = await request('GET', '/imaging/studies/ST-V8922-XR', 'radiologist');
  assert.match(detail.body.reports[0].richText, /Lungs clear/);
});

test('empty rich report rejected; structured-only still works', async () => {
  await db.prepare(`INSERT INTO imaging_studies
    (id, patient_id, visit_id, modality, study_description, status, created_at, updated_at)
    VALUES ('ST-V8922-US2', 'PAT-V8922', 'VIS-V8922', 'US', 'Pelvic Ultrasound', 'Acquired', ?, ?)`)
    .run(new Date().toISOString(), new Date().toISOString());
  let r = await request('POST', '/imaging/studies/ST-V8922-US2/reports', 'sonographer',
    { richHtml: '<p><script>alert(1)</script></p>', release: true });
  assert.equal(r.status, 400);
  r = await request('POST', '/imaging/studies/ST-V8922-US2/reports', 'sonographer',
    { clinicalHistory: 'Pain', technique: 'Transabdominal', findings: 'Normal.',
      impression: 'Normal pelvic ultrasound.', release: true });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
});

test('UI: editor primary, structured optional, template explained', () => {
  const root = path.join(__dirname, '..', '..');
  const sono = fs.readFileSync(path.join(root, 'sonographer.html'), 'utf8');
  const rad = fs.readFileSync(path.join(root, 'radiologist-console.html'), 'utf8');
  const shared = fs.readFileSync(path.join(root, 'shared/labcore-rich-report.js'), 'utf8');
  for (const page of [sono, rad]) {
    assert.match(page, /Structured fields \(optional\)/);
    assert.match(page, /Use Template inserts a ready-made normal report/);
    assert.match(page, /labcore-rich-report\.js/);
  }
  assert.match(shared, /contenteditable/);
  assert.match(shared, /insertUnorderedList/);
  assert.match(shared, /Paste plain/);
});
