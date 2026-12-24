// routes/collections.js
// Record who collected a printed report and when. "Dispatched" means collected.
const express = require('express');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');

const router = express.Router();

// Ensure table exists (safe to call on every start via server or here)
async function ensureTable() {
  try {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS report_collections (
        id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        visit_id TEXT,
        study_id TEXT,
        collected_by TEXT NOT NULL,
        relation TEXT,
        collected_at TEXT NOT NULL,
        recorded_by TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } catch (e) { /* ignore if already exists or DB mode */ }
}
ensureTable().catch(() => {});

router.get('/', requireAuth, requireRole('admin', 'receptionist', 'scientist', 'nurse', 'doctor'), async (req, res) => {
  const rows = await db.prepare(
    'SELECT * FROM report_collections ORDER BY collected_at DESC LIMIT 200'
  ).all();
  res.json({ collections: rows });
});

router.post('/', requireAuth, requireRole('admin', 'receptionist', 'scientist', 'nurse'), async (req, res) => {
  const p = req.body || {};
  if (!p.patientId || !p.collectedBy) {
    return res.status(400).json({ error: 'patientId and collectedBy required' });
  }
  const id = uuid();
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO report_collections
    (id, patient_id, visit_id, study_id, collected_by, relation, collected_at, recorded_by, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    p.patientId,
    p.visitId || null,
    p.studyId || null,
    String(p.collectedBy).trim().slice(0, 120),
    p.relation || null,
    now, // server-stamped; no backdating
    req.user && req.user.name || req.userId || 'staff',
    p.notes || null
  );
  await writeAudit(req, 'report_collected', { patientId: p.patientId, visitId: p.visitId, collectedBy: p.collectedBy });
  res.json({ ok: true, id });
});

module.exports = router;
