// routes/ids.js
// ID preview endpoint — read-only, does not touch the counter.
'use strict';

const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const lcIds = require('../utils/ids');

const router = express.Router();

// POST /api/ids/preview
// Body: { type, pattern, reset, facilityShort }
// Returns: { nextId, nextSeq, period }
router.post('/preview', requireAuth, requireRole('admin'), async (req, res) => {
  const body = req.body || {};
  const type = String(body.type || '').trim();
  const pattern = String(body.pattern || '').trim();
  const reset = String(body.reset || 'daily').trim();

  if (!type) return res.status(400).json({ error: 'type_required' });
  const v = lcIds.validatePattern(pattern);
  if (!v.ok) return res.status(400).json({ error: 'invalid_pattern', message: v.error });

  const counterKey = 'idCounter:' + type;
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(counterKey);
  let state = { period: '', value: 0 };
  if (row && row.value) {
    try { state = JSON.parse(row.value); } catch (e) {}
  }

  const now = new Date();
  const period = lcIds.periodKey(reset, now);
  const currentSeq = state.period === period ? Number(state.value) || 0 : 0;
  const nextSeq = currentSeq + 1;
  let facilityShort = String(body.facilityShort || '')
    .toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (!facilityShort) {
    try {
      const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
      const settings = row ? JSON.parse(row.value || '{}') : {};
      facilityShort = String(settings.facilityShort || '')
        .toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    } catch (e) {}
  }
  const nextId = lcIds.render(pattern, nextSeq, {
    facilityShort: facilityShort || 'DC',
    date: now
  });

  res.json({ nextId, nextSeq, period });
});

module.exports = router;