const express = require('express');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { rejectIfUnpaid } = require('../utils/payment');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const reservedIds = require('../utils/reserved-ids');

const router = express.Router();
const TRACKING_ROLES = ['admin', 'scientist', 'lab_manager', 'nurse']; // v8.9.10 receptionist: referrals, not specimen tracking
const NEXT_STATUSES = {
  // v8.9.29 (A1): recollection specimens start awaiting collection;
  // collecting one moves it to received (or straight to rejected).
  'awaiting-collection': ['received', 'rejected'],
  received: ['processing', 'rejected'],
  processing: ['completed', 'rejected'],
  completed: ['dispatched'],
  dispatched: [],
  rejected: []
};
router.use(requireAuth);

function rowToSpecimen(row) {
  return {
    specimenId: row.specimen_id,
    patientId: row.patient_id,
    patientName: row.patient_name,
    visitId: row.visit_id,
    tests: row.tests ? JSON.parse(row.tests) : [],
    container: row.container,
    specimenType: row.specimen_type,
    priority: row.priority,
    receivedAt: row.received_at,
    receivedBy: row.received_by,
    labelPrinted: !!row.label_printed,
    labelPrintedAt: row.label_printed_at,
    labelPrintedBy: row.label_printed_by,
    status: row.status || 'received',
    statusAt: row.status_at || row.received_at,
    statusBy: row.status_by || row.received_by
  };
}

router.get('/', requireRole('admin', 'scientist', 'nurse', 'doctor'), async (req, res) => {
  const rows = await db.prepare(`
    SELECT s.*,
      (SELECT e.status FROM specimen_events e WHERE e.specimen_id=s.specimen_id ORDER BY e.at DESC, e.id DESC LIMIT 1) AS status,
      (SELECT e.at FROM specimen_events e WHERE e.specimen_id=s.specimen_id ORDER BY e.at DESC, e.id DESC LIMIT 1) AS status_at,
      (SELECT e.by_name FROM specimen_events e WHERE e.specimen_id=s.specimen_id ORDER BY e.at DESC, e.id DESC LIMIT 1) AS status_by
    FROM specimens s ORDER BY s.received_at DESC, s.specimen_id DESC LIMIT 500
  `).all();
  res.json(rows.map(rowToSpecimen));
});

router.post('/', requireRole(...TRACKING_ROLES), async (req, res) => {
  const list = Array.isArray(req.body) ? req.body : [req.body];
  if (!list.length || list.length > 100 || list.some(s =>
    !s || (s.specimenId != null && typeof s.specimenId !== 'string') ||
    (s.tests !== undefined && !Array.isArray(s.tests))
  )) {
    return res.status(400).json({ error: 'invalid_specimen_list' });
  }

  // Patient/visit linkage is verified server-side (no orphan specimens,
  // no payment-gate bypass by omitting/inventing the visit).
  for (const s of list) {
    if (!s.patientId || !s.visitId) {
      return res.status(400).json({ error: 'patient_and_visit_required' });
    }
    const enc = await db.prepare(
      'SELECT visit_id FROM encounters WHERE visit_id = ? AND patient_id = ?'
    ).get(String(s.visitId), String(s.patientId));
    if (!enc) return res.status(400).json({ error: 'invalid_visit' });
    const pat = await db.prepare('SELECT full_name FROM patients WHERE id = ?').get(String(s.patientId));
    s.patientName = pat ? pat.full_name : s.patientName;
  }
  // Payment gate: no specimen can be registered for an unpaid visit.
  const visitIds = Array.from(new Set(list.map(s => s.visitId).filter(Boolean)));
  for (const vid of visitIds) {
    if (await rejectIfUnpaid(res, String(vid), null, 'specimen')) return;
  }

  const addEvent = db.prepare(
    'INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const now = new Date().toISOString();
  let created = 0;
  const specimens = [];

  await db.exec('BEGIN IMMEDIATE');
  try {
    for (const s of list) {
      const ownerRef = String(s.patientId) + '|' + String(s.visitId);
      // v8.9.6 server allocation: no specimenId (or a blank one) means
      // the server issues the next permanent number. A supplied ID is
      // reserved on first use; one that was already issued to a
      // different patient/visit — or is a tombstone from a deleted
      // specimen — is refused 409 instead of silently attaching this
      // specimen to somebody else's label (the old ON CONFLICT DO
      // NOTHING mislabelling). Re-registering the same specimen for
      // the same patient/visit stays idempotent.
      let specimenId = String(s.specimenId || '').trim();
      let allocated = false;
      if (!specimenId) {
        specimenId = (await reservedIds.allocateId('specimen', {
          ownerRef, source: 'specimen-created'
        })).id;
        allocated = true;
      } else {
        const existing = await db.prepare(
          'SELECT specimen_id, patient_id, visit_id FROM specimens WHERE specimen_id = ?'
        ).get(specimenId);
        if (existing && (String(existing.patient_id) !== String(s.patientId) ||
            String(existing.visit_id) !== String(s.visitId))) {
          throw reservedIds.conflictError('specimen', specimenId);
        }
        if (!existing) {
          // Claimable once only if pre-registered for this visit
          // (allocate endpoint, patient save, encounter registration).
          // A specimen that already existed and was deleted is a
          // tombstone: 409 even for the same patient/visit.
          const reservation = await reservedIds.getReservation('specimen', specimenId);
          const claimable = reservation &&
            (!reservation.owner_ref || reservation.owner_ref === ownerRef) &&
            (String(reservation.source || '').startsWith('ids-allocate') ||
             reservation.source === 'patient-save' ||
             reservation.source === 'specimen-registration');
          if (reservation && !claimable) {
            throw reservedIds.conflictError('specimen', specimenId);
          }
          await reservedIds.reserveId('specimen', specimenId, {
            ownerRef, source: 'specimen-created' });
          await reservedIds.markReservation('specimen', specimenId,
            'specimen-created', ownerRef);
        } else {
          await reservedIds.reserveId('specimen', specimenId, {
            ownerRef, source: 'specimen-registration'
          });
        }
      }
      // Server-stamped receipt (client time accepted only within 1 hour).
      let receivedAt = now;
      if (s.receivedAt && Math.abs(Date.parse(s.receivedAt) - Date.now()) < 3600 * 1000) {
        receivedAt = new Date(s.receivedAt).toISOString();
      }

      // Atomic insert-or-detect: RETURNING tells us unambiguously whether
      // this call created the row. On Postgres this is safe under concurrent
      // save because the INSERT itself takes the row lock — the second
      // caller's RETURNING will be empty.
      const ret = await db.prepare(
        'INSERT INTO specimens (specimen_id, patient_id, patient_name, visit_id, tests, container, ' +
        'specimen_type, priority, received_at, received_by, label_printed) ' +
        'VALUES (?,?,?,?,?,?,?,?,?,?,0) ' +
        'ON CONFLICT(specimen_id) DO NOTHING ' +
        'RETURNING specimen_id'
      ).get(
        specimenId, s.patientId || null, s.patientName || null, s.visitId || null,
        JSON.stringify(s.tests || []), s.container || null, s.specimenType || null,
        s.priority || 'Routine', receivedAt, req.user.name
      );
      const wasNew = !!(ret && ret.specimen_id);

      if (!wasNew) {
        // v8.9.29 (A1): registering an existing AWAITING-COLLECTION
        // (recollection) specimen is its collection: stamp receipt and
        // move its orders to Specimen Received so results can be entered.
        const latest = await db.prepare(
          'SELECT status FROM specimen_events WHERE specimen_id = ? ORDER BY at DESC, id DESC LIMIT 1'
        ).get(specimenId);
        if (latest && latest.status === 'awaiting-collection') {
          await db.prepare(
            'UPDATE specimens SET received_at = ?, received_by = ? WHERE specimen_id = ?'
          ).run(receivedAt, req.user.name, specimenId);
          await addEvent.run(uuid(), specimenId, 'received', receivedAt, req.user.name,
            'Recollection specimen collected and received');
          await db.prepare(
            "UPDATE orders SET status = 'Specimen Received' WHERE specimen_id = ? AND status = 'Awaiting Collection'"
          ).run(specimenId);
          created++;
          await writeAudit(req, 'specimen.received', {
            entity: 'specimen', entityId: specimenId, patientId: s.patientId,
            patientName: s.patientName, visitId: s.visitId, specimenId,
            note: 'Recollection specimen collected'
          });
        }
      }
      if (wasNew) {
        await addEvent.run(uuid(), specimenId, 'received', receivedAt, req.user.name, 'Specimen registered and received');
        created++;
        await writeAudit(req, 'specimen.received', {
          entity: 'specimen', entityId: specimenId, patientId: s.patientId,
          patientName: s.patientName, visitId: s.visitId, specimenId,
          note: (s.specimenType || '') + ' · ' + (s.container || '')
        });
      }
      specimens.push({ specimenId, patientId: s.patientId, visitId: s.visitId,
        created: wasNew, allocated });
    }
    await db.exec('COMMIT');
  } catch (e) {
    await db.exec('ROLLBACK');
    if (e.status === 409) {
      return res.status(409).json({ error: e.error || 'reserved_id_conflict',
        message: e.message, entityType: e.entityType, entityId: e.entityId });
    }
    console.error('[specimens] save failed:', e);
    return res.status(500).json({ error: 'save_failed', message: e.message });
  }

  res.json({ ok: true, count: list.length, created, specimens,
    specimenIds: specimens.map(x => x.specimenId) });
});

router.get('/:id/events', requireRole('admin', 'scientist', 'lab_manager', 'nurse', 'doctor'), async (req, res) => {
  const exists = await db.prepare('SELECT specimen_id FROM specimens WHERE specimen_id=?').get(req.params.id);
  if (!exists) return res.status(404).json({ error: 'specimen_not_found' });
  const events = await db.prepare(`
    SELECT status, at, by_name, note, location, from_location FROM specimen_events
    WHERE specimen_id=? ORDER BY at DESC, id DESC
  `).all(req.params.id);
  res.json(events.map(event => ({
    status: event.status, at: event.at, by: event.by_name, note: event.note || '',
    location: event.location || null, fromLocation: event.from_location || null
  })));
});

router.post('/:id/events', requireRole(...TRACKING_ROLES), async (req, res) => {
  const status = String((req.body || {}).status || '').trim().toLowerCase();
  const note = String((req.body || {}).note || '').trim().slice(0, 1000);
  const specimen = await db.prepare('SELECT * FROM specimens WHERE specimen_id=?').get(req.params.id);
  if (!specimen) return res.status(404).json({ error: 'specimen_not_found' });
  if (!Object.prototype.hasOwnProperty.call(NEXT_STATUSES, status)) {
    return res.status(400).json({ error: 'invalid_specimen_status' });
  }
  const currentEvent = await db.prepare(`
    SELECT status FROM specimen_events WHERE specimen_id=?
    ORDER BY at DESC, id DESC LIMIT 1
  `).get(req.params.id);
  const currentStatus = currentEvent ? currentEvent.status : 'received';
  if (!NEXT_STATUSES[currentStatus] || !NEXT_STATUSES[currentStatus].includes(status)) {
    return res.status(409).json({ error: 'invalid_status_transition', currentStatus, requestedStatus: status });
  }
  if (status === 'rejected' && !note) {
    return res.status(400).json({ error: 'rejection_reason_required' });
  }
  if (status === 'rejected') {
    // v7: rejection creates the linked recollection specimen/order,
    // notifies the requesting doctor and writes the custody event.
    try {
      const result = await require('../utils/labpower')
        .rejectSpecimen(req, req.params.id, note, '', {});
      return res.status(201).json({ status, at: new Date().toISOString(),
        by: req.user.name, note, rejection: result });
    } catch (e) {
      return res.status(e.status || 500).json({ error: e.message });
    }
  }
  const at = new Date().toISOString();
  const location = String((req.body || {}).location || '').trim() || null;
  const prevEvent = await db.prepare(
    'SELECT location FROM specimen_events WHERE specimen_id=? ORDER BY at DESC, id DESC LIMIT 1'
  ).get(req.params.id);
  await db.prepare(`
    INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note, location, from_location)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(uuid(), req.params.id, status, at, req.user.name, note, location,
    (req.body || {}).fromLocation || (prevEvent && prevEvent.location) || null);
  if (status === 'received' && currentStatus === 'awaiting-collection') {
    await db.prepare(
      'UPDATE specimens SET received_at = ?, received_by = ? WHERE specimen_id = ?'
    ).run(at, req.user.name, req.params.id);
    await db.prepare(
      "UPDATE orders SET status = 'Specimen Received' WHERE specimen_id = ? AND status = 'Awaiting Collection'"
    ).run(req.params.id);
  }
  await writeAudit(req, 'specimen.status.changed', {
    entity: 'specimen', entityId: req.params.id, specimenId: req.params.id,
    patientId: specimen.patient_id, patientName: specimen.patient_name, visitId: specimen.visit_id,
    before: { status: currentStatus }, after: { status }, note
  });
  res.status(201).json({ status, at, by: req.user.name, note });
});

router.post('/:id/mark-printed', requireRole('admin', 'scientist', 'lab_manager', 'receptionist', 'nurse'), async (req, res) => {
  const result = await db.prepare(
    'UPDATE specimens SET label_printed=1, label_printed_at=?, label_printed_by=? WHERE specimen_id=?'
  ).run(new Date().toISOString(), req.user.name, req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'specimen_not_found' });
  await writeAudit(req, 'label.printed', {
    entity: 'specimen', entityId: req.params.id, specimenId: req.params.id,
    note: 'Marked printed'
  });
  res.json({ ok: true });
});

module.exports = router;