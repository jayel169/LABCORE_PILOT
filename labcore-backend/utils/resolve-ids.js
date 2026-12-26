// utils/resolve-ids.js
// Patient and visit numbers are generated in the browser, so two computers can
// pick the same one. Give the newcomer the next free number instead of failing
// the whole save or overwriting somebody else's record.
//
// v8.9.6: "taken" means reserved forever (utils/reserved-ids.js), not just
// present in the table. A number whose record was deleted, merged or wiped
// by a factory reset is a tombstone: a newcomer carrying it is renumbered
// above every number ever issued in that series, never merged into the old
// record. Re-saving the SAME record (same createdAt / owner) keeps its ID.
'use strict';
const db = require('../db');
const reserved = require('./reserved-ids');

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

async function resolvePatientId(p, renamed) {
  const stored = await db.prepare('SELECT * FROM patients WHERE id = ?').get(p.id);
  // Same number, registered at a different moment under a different name = another person.
  const samePerson = stored && (!p.createdAt || stored.created_at === p.createdAt ||
    same(stored.full_name, p.fullName));
  if (samePerson) return;
  if (!stored) {
    // No live record: free only if the number was never issued. A
    // tombstone (deleted/merged/factory-reset patient) renumbers.
    if (!(await reserved.isReserved('patient', p.id))) return;
  }
  const from = p.id;
  // Already renumbered on an earlier save whose reply never arrived?
  const earlier = p.createdAt
    ? (await db.prepare('SELECT id, full_name FROM patients WHERE created_at = ?').all(p.createdAt))
      .find(r => same(r.full_name, p.fullName))
    : null;
  p.id = earlier ? earlier.id : await reserved.nextFreeId('patient', from, async c =>
    !!(await db.prepare('SELECT 1 AS x FROM patients WHERE id = ?').get(c)));
  for (const e of p.encounters || []) {
    if (e.patientId === from) e.patientId = p.id;
    for (const o of e.orders || []) if (o.patientId === from) o.patientId = p.id;
  }
  renamed.push({ type: 'patient', from, to: p.id, createdAt: p.createdAt });
}

async function resolveVisitIds(p, renamed) {
  if (!Array.isArray(p.encounters)) return;
  const mine = await db.prepare('SELECT visit_id, created_at FROM encounters WHERE patient_id = ?').all(p.id);
  const used = new Map(); // visit id -> createdAt, within this patient
  const result = [];
  for (const e of p.encounters) {
    const from = e.visitId;
    if (used.has(from) && used.get(from) === e.createdAt) continue; // exact duplicate
    let to = from;
    if (!mine.some(r => r.visit_id === from) || used.has(from)) {
      const earlier = e.createdAt && mine.find(r => r.created_at === e.createdAt);
      const taken = async c => used.has(c) ||
        p.encounters.some(x => x !== e && x.visitId === c) ||
        !!(await db.prepare('SELECT 1 AS x FROM encounters WHERE visit_id = ?').get(c));
      // Any reservation here is for a visit that is not currently this
      // patient's live visit (another patient, or a tombstone): renumber.
      // Our own live visit never reaches this branch.
      const reservation = await reserved.getReservation('visit', from);
      const reservedElsewhere = !!reservation;
      if (earlier) to = earlier.visit_id;
      else if (used.has(from) || reservedElsewhere ||
        await db.prepare('SELECT 1 AS x FROM encounters WHERE visit_id = ? AND patient_id <> ?').get(from, p.id)) {
        to = await reserved.nextFreeId('visit', from, taken);
      }
    }
    if (used.has(to)) continue; // the same visit sent under its old and new number
    if (to !== from) {
      e.visitId = to;
      renamed.push({ type: 'visit', patientId: p.id, from, to, createdAt: e.createdAt });
    }
    // Test ids must not collide with another patient's either — including
    // a new order added to an existing visit — and a deleted/cancelled
    // order's ID is never reused. Our own live order keeps its ID.
    for (const o of e.orders || []) {
      if (o.encounterId) o.encounterId = to;
      if (!o.id) continue;
      const own = await db.prepare(
        'SELECT 1 AS x FROM orders WHERE id = ? AND patient_id = ? AND encounter_id = ?'
      ).get(o.id, p.id, to);
      if (own) continue;
      const clash = async c => !!(await db.prepare(
        'SELECT 1 AS x FROM orders WHERE id = ? AND (patient_id <> ? OR encounter_id <> ?)').get(c, p.id, to));
      const reservation = await reserved.getReservation('order', o.id);
      const reservedElsewhere = reservation &&
        reservation.owner_ref !== p.id + '|' + to;
      if (reservedElsewhere || await clash(o.id)) {
        o.id = await reserved.nextFreeId('order', o.id, clash);
      }
    }
    used.set(to, e.createdAt);
    result.push(e);
  }
  p.encounters = result;
}

async function resolveIds(p, renamed) {
  await resolvePatientId(p, renamed);
  await resolveVisitIds(p, renamed);
}

module.exports = { resolveIds };
