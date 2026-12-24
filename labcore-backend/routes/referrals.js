const express = require('express');
const { randomUUID } = require('crypto');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');

const router = express.Router();
router.use(requireAuth, requireRole('admin', 'scientist', 'receptionist', 'doctor', 'radiographer', 'sonographer', 'radiologist'));
const allowedStatuses = ['Dispatched', 'In Transit', 'At Referral Lab', 'Result Ready', 'Received', 'Cancelled'];

router.get('/', async (req, res) => {
  const { from, to, status, q } = req.query;
  const where = [];
  const args = [];
  if (from) { where.push('date_sent >= ?'); args.push(String(from).slice(0, 10)); }
  if (to) { where.push('date_sent <= ?'); args.push(String(to).slice(0, 10)); }
  if (status && status !== 'all') { where.push('status = ?'); args.push(String(status)); }
  if (q) { where.push('(LOWER(patient_name) LIKE ? OR LOWER(test_name) LIKE ? OR LOWER(sent_to) LIKE ? OR LOWER(id) LIKE ?)'); const term = '%' + String(q).toLowerCase().replace(/[\\%_]/g, c => '\\' + c) + '%'; args.push(term, term, term, term); }
  const rows = await db.prepare('SELECT * FROM referral_tests ' + (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY date_sent DESC, created_at DESC LIMIT 5000').all(...args);
  res.json(rows);
});

router.post('/', requireRole('admin', 'scientist', 'receptionist', 'doctor'), async (req, res) => {
  const p = req.body || {};
  const patientName = String(p.patientName || '').trim();
  const testName = String(p.testName || '').trim();
  const dateSent = String(p.dateSent || '').slice(0, 10);
  const sentTo = String(p.sentTo || '').trim();
  if (!patientName || !testName || !dateSent || !sentTo) return res.status(400).json({ error: 'required_fields_missing', message: 'Patient, test, date sent and receiving laboratory are required.' });
  const status = (allowedStatuses.includes(p.status) && p.status !== 'Received')
    ? p.status : 'Dispatched';
  const id = 'REF-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + randomUUID().slice(0, 8).toUpperCase();
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO referral_tests
    (id, patient_id, patient_name, test_name, sample_type, request_date, date_sent, sent_to, tat_hours, status, result_back_date, result_text, comment, source_order_id, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, p.patientId || null, patientName, testName, p.sampleType || '', p.requestDate || dateSent, dateSent, sentTo,
      p.tatHours === '' || p.tatHours == null ? null : Number(p.tatHours), status, p.resultBackDate || null,
      '', p.comment || '', p.sourceOrderId || null, req.user && req.user.name || '', now, now);
  await writeAudit(req, 'referral.created', { entity: 'referral_test', entityId: id, patientName, note: testName + ' sent to ' + sentTo });
  res.status(201).json(await db.prepare('SELECT * FROM referral_tests WHERE id = ?').get(id));
});

router.patch('/:id', requireRole('admin', 'scientist', 'receptionist', 'doctor'), async (req, res) => {
  const old = await db.prepare('SELECT * FROM referral_tests WHERE id = ?').get(req.params.id);
  if (!old) return res.status(404).json({ error: 'not_found' });
  const p = req.body || {};
  if (req.user.role === 'receptionist' &&
      ((p.resultText != null && p.resultText !== old.result_text) || p.status === 'Received')) {
    return res.status(403).json({ error: 'result_entry_not_allowed' });
  }
  const status = p.status && allowedStatuses.includes(p.status) ? p.status : old.status;
  const resultBackDate = p.resultBackDate !== undefined ? (p.resultBackDate || null) : old.result_back_date;
  const nextStatus = resultBackDate && status !== 'Cancelled' ? 'Received' : status;
  const now = new Date().toISOString();
  await db.prepare(`UPDATE referral_tests SET patient_name=?, test_name=?, sample_type=?, request_date=?, date_sent=?, sent_to=?, tat_hours=?, status=?, result_back_date=?, result_text=?, comment=?, updated_at=? WHERE id=?`)
    .run(p.patientName == null ? old.patient_name : p.patientName, p.testName == null ? old.test_name : p.testName,
      p.sampleType == null ? old.sample_type : p.sampleType, p.requestDate == null ? old.request_date : p.requestDate,
      p.dateSent == null ? old.date_sent : p.dateSent, p.sentTo == null ? old.sent_to : p.sentTo,
      p.tatHours == null || p.tatHours === '' ? old.tat_hours : Number(p.tatHours), nextStatus, resultBackDate,
      p.resultText == null ? old.result_text : p.resultText, p.comment == null ? old.comment : p.comment, now, req.params.id);
  await writeAudit(req, 'referral.updated', { entity: 'referral_test', entityId: req.params.id, patientName: old.patient_name, note: 'Referral status/details updated' });
  res.json(await db.prepare('SELECT * FROM referral_tests WHERE id = ?').get(req.params.id));
});

router.get('/activity', async (req, res) => {
  const from = String(req.query.from || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const to = String(req.query.to || from).slice(0, 10);
  const lab = await db.prepare(`SELECT o.id, o.ordered_at AS activity_date, p.id AS patient_id, p.full_name AS patient_name,
      'Laboratory' AS category, o.item AS description, COALESCE(o.result_status, o.status, 'Pending') AS status,
      s.specimen_type AS sample_type, o.encounter_id AS visit_id
    FROM orders o JOIN patients p ON p.id=o.patient_id LEFT JOIN specimens s ON s.specimen_id=o.specimen_id
    WHERE o.type='Laboratory' AND substr(COALESCE(o.ordered_at, ''),1,10) >= ? AND substr(COALESCE(o.ordered_at, ''),1,10) <= ?
      AND LOWER(COALESCE(o.status,'')) <> 'deleted' ORDER BY o.ordered_at DESC LIMIT 10000`).all(from, to);
  const imaging = await db.prepare(`SELECT i.id, COALESCE(i.performed_at, i.created_at) AS activity_date, p.id AS patient_id, p.full_name AS patient_name,
      CASE WHEN i.modality='XR' THEN 'X-ray' ELSE 'Imaging' END AS category,
      i.study_description AS description, i.status, i.modality AS sample_type, i.visit_id
    FROM imaging_studies i JOIN patients p ON p.id=i.patient_id
    WHERE substr(COALESCE(i.performed_at, i.created_at, ''),1,10) >= ? AND substr(COALESCE(i.performed_at, i.created_at, ''),1,10) <= ?
      AND i.status <> 'Cancelled' ORDER BY COALESCE(i.performed_at, i.created_at) DESC LIMIT 10000`).all(from, to);
  res.json({ from, to, rows: lab.concat(imaging).sort((a,b) => String(b.activity_date).localeCompare(String(a.activity_date))) });
});

module.exports = router;
