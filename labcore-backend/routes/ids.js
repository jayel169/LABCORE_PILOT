// routes/ids.js
// ID preview (read-only) + v8.9.6 server allocation.
//
// POST /api/ids/allocate { type } issues the next permanent ID of a
// type from the monotonic server sequence and reserves it forever
// (utils/reserved-ids.js). This is how the browser should obtain
// specimen / employee / receipt numbers (and may obtain patient /
// visit / order / invoice numbers) instead of counting locally —
// a local counter can reissue a number after a delete, a cleared
// browser, or on a second computer. An allocated ID that is never
// used is burned, never reissued.
'use strict';

const express = require('express');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const lcIds = require('../utils/ids');
const reservedIds = require('../utils/reserved-ids');
const employeeIds = require('../utils/employee-ids');

const router = express.Router();

// Which roles may allocate which type. Allocation burns a number, so
// it is limited to the roles that create that kind of record.
const ALLOCATE_ROLES = {
  patient: ['admin', 'receptionist'],
  visit: ['admin', 'receptionist'],
  specimen: ['admin', 'receptionist', 'scientist', 'lab_manager', 'nurse'],
  order: ['admin', 'receptionist', 'scientist', 'lab_manager', 'radiographer', 'sonographer'],
  employee: ['admin'],
  receipt: ['admin', 'billing', 'receptionist'],
  invoice: ['admin', 'billing', 'receptionist'],
  imaging_accession: ['admin', 'radiographer', 'sonographer', 'radiologist']
};
// Settings-format key per allocatable type (for preview compatibility).
const SETTINGS_KEY = {
  patient: 'patient', visit: 'visit', specimen: 'specimen',
  employee: 'employee', receipt: 'receipt', imaging_accession: 'accession'
};

// POST /api/ids/allocate  { type }
// Returns: { id, type, seq, period }
router.post('/allocate', requireAuth, async (req, res) => {
  const type = String((req.body || {}).type || '').trim();
  const roles = ALLOCATE_ROLES[type];
  if (!roles) return res.status(400).json({ error: 'unknown_id_type' });
  if (!roles.includes(req.user.role)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  if (type === 'employee') {
    // v8.9.52: plain 1, 2, 3... once established (fresh install or
    // after the owner's renumber); legacy EMP-##### before that.
    // An allocated-but-unused employee ID is burned, never reused.
    const allocated = await employeeIds.allocateNextEmployeeId(
      null, 'ids-allocate:' + req.user.role);
    return res.status(201).json({ id: allocated.id, type, seq: allocated.seq, period: '' });
  }
  const allocated = await reservedIds.allocateId(type, {
    floor: 0,
    source: 'ids-allocate:' + req.user.role
  });
  res.status(201).json({ id: allocated.id, type, seq: allocated.seq, period: allocated.period });
});

// POST /api/ids/preview
// Body: { type, pattern, reset, facilityShort }
// Returns: { nextId, nextSeq, period } — read-only, does not allocate.
// The preview accounts for the server sequence high-water mark as well
// as the legacy settings counter, so it never promises a number that
// has already been issued.
router.post('/preview', requireAuth, requireRole('admin'), async (req, res) => {
  const body = req.body || {};
  const type = String(body.type || '').trim();
  const pattern = String(body.pattern || '').trim();
  const reset = String(body.reset || 'daily').trim();

  if (!type) return res.status(400).json({ error: 'type_required' });
  if (type === 'employee') {
    // Employee IDs are plain numbers now; there is no pattern to
    // preview. Report the real next number without allocating it.
    const peek = await employeeIds.peekNextEmployeeId();
    return res.json({ nextId: peek.id, nextSeq: peek.seq, period: '' });
  }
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
  let currentSeq = state.period === period ? Number(state.value) || 0 : 0;
  // Server sequence high-water for this type (alloc:<type>).
  const allocType = type === 'accession' ? 'imaging_accession' : type;
  try {
    const seqState = await reservedIds.sequenceState('alloc:' + allocType);
    if (seqState.period === period) currentSeq = Math.max(currentSeq, seqState.value);
  } catch (e) { /* preview still works from the legacy counter */ }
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
