// utils/specimen-sync.js
// Keeps Specimen Tracking in step with Result Entry so nobody has to update it by hand.
//   first result typed/saved            -> processing
//   every test Validated/Delivered/Cancelled -> completed
//     (Delivered/Cancelled are FINAL: one delivered test beside a
//      validated one must not drag tracking back to processing)
//   a validated result is amended        -> back to processing
//   report printed / secure link created -> dispatched   (only from completed)
// Rejected and dispatched specimens are never moved by results.
// Every change is appended to specimen_events (history is never rewritten).
'use strict';

const { v4: uuid } = require('uuid');
const db = require('../db');
const { writeAudit } = require('./audit');

const STARTED = new Set(['Draft', 'Preliminary', 'Awaiting Validation', 'Rejected', 'Validated']);
const FINAL = new Set(['Validated', 'Delivered', 'Completed', 'Cancelled', 'Canceled']);

async function currentStatus(specimenId) {
  const e = await db.prepare(
    'SELECT status FROM specimen_events WHERE specimen_id=? ORDER BY at DESC, id DESC LIMIT 1'
  ).get(specimenId);
  return e ? e.status : 'received';
}

async function addEvent(req, specimen, status, note) {
  await db.prepare(
    'INSERT INTO specimen_events (id, specimen_id, status, at, by_name, note) VALUES (?,?,?,?,?,?)'
  ).run(uuid(), specimen.specimen_id, status, new Date().toISOString(), req.user.name, note);
  await writeAudit(req, 'specimen.status.changed', {
    entity: 'specimen', entityId: specimen.specimen_id,
    patientId: specimen.patient_id, patientName: specimen.patient_name,
    visitId: specimen.visit_id, specimenId: specimen.specimen_id,
    after: { status }, note
  });
}

/** Call after any lab order on this specimen is saved. Never throws. */
async function syncSpecimenFromResults(req, specimenId) {
  try {
    if (!specimenId) return;
    const specimen = await db.prepare('SELECT * FROM specimens WHERE specimen_id=?').get(specimenId);
    if (!specimen) return;
    const status = await currentStatus(specimenId);
    if (['rejected', 'dispatched', 'cancelled', 'canceled'].includes(String(status).toLowerCase())) return;

    const orders = await db.prepare(
      "SELECT status, result_status FROM orders WHERE specimen_id=? AND type='Laboratory' AND deleted_at IS NULL"
    ).all(specimenId);
    if (!orders.length) return;
    const stageOf = o => FINAL.has(o.result_status) ? o.result_status
      : FINAL.has(o.status) ? o.status : o.result_status;
    const started = orders.some(o => STARTED.has(o.result_status));
    const allFinal = orders.every(o => FINAL.has(stageOf(o)));
    // All-cancelled is handled by the cancel path (its own event);
    // only complete when at least one test actually finished.
    const anyDone = orders.some(o =>
      ['Validated', 'Delivered', 'Completed'].includes(stageOf(o)));
    const allValidated = allFinal && anyDone;

    if (allValidated) {
      if (status === 'received') await addEvent(req, specimen, 'processing', 'Auto: results entered in Result Entry');
      if (status !== 'completed') await addEvent(req, specimen, 'completed', 'Auto: all results validated/delivered (cancelled tests are final)');
    } else if (started) {
      if (status === 'received') await addEvent(req, specimen, 'processing', 'Auto: result entry started');
      else if (status === 'completed') await addEvent(req, specimen, 'processing', 'Auto: a validated result was amended');
    }
  } catch (e) {
    console.error('[specimen-sync] failed:', e.message);
  }
}

/** Call when a report is printed or a secure link is created for a visit. Never throws. */
async function markVisitSpecimensDispatched(req, visitId, how) {
  try {
    if (!visitId) return;
    const list = await db.prepare('SELECT * FROM specimens WHERE visit_id=?').all(visitId);
    for (const s of list) {
      if ((await currentStatus(s.specimen_id)) === 'completed') {
        await addEvent(req, s, 'dispatched', 'Auto: report ' + how);
      }
    }
  } catch (e) {
    console.error('[specimen-sync] dispatch failed:', e.message);
  }
}

module.exports = { syncSpecimenFromResults, markVisitSpecimensDispatched };
