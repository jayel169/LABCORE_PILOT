// utils/resolve-ids.js
// Patient and visit numbers are generated in the browser, so two computers can
// pick the same one. Give the newcomer the next free number instead of failing
// the whole save or overwriting somebody else's record.
'use strict';
const db = require('../db');

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

// LC-20261223-0001 -> LC-20261223-0002, and so on until nothing uses it.
async function nextFree(id, isTaken) {
  const m = /^(.*?)(\d+)$/.exec(id);
  const head = m ? m[1] : id + '-';
  const width = m ? m[2].length : 1;
  let n = m ? Number(m[2]) : 1;
  let candidate;
  do { candidate = head + String(++n).padStart(width, '0'); } while (await isTaken(candidate));
  return candidate;
}

async function resolvePatientId(p, renamed) {
  const stored = await db.prepare('SELECT * FROM patients WHERE id = ?').get(p.id);
  // Same number, registered at a different moment under a different name = another person.
  if (!stored || !p.createdAt || stored.created_at === p.createdAt || same(stored.full_name, p.fullName)) return;
  const from = p.id;
  // Already renumbered on an earlier save whose reply never arrived?
  const earlier = (await db.prepare('SELECT id, full_name FROM patients WHERE created_at = ?').all(p.createdAt))
    .find(r => same(r.full_name, p.fullName));
  p.id = earlier ? earlier.id : await nextFree(from, async c =>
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
      if (earlier) to = earlier.visit_id;
      else if (used.has(from) ||
        await db.prepare('SELECT 1 AS x FROM encounters WHERE visit_id = ? AND patient_id <> ?').get(from, p.id)) {
        to = await nextFree(from, taken);
      }
    }
    if (used.has(to)) continue; // the same visit sent under its old and new number
    if (to !== from) {
      e.visitId = to;
      renamed.push({ type: 'visit', patientId: p.id, from, to, createdAt: e.createdAt });
    }
    // A new visit's test ids must not collide with another patient's either.
    for (const o of e.orders || []) {
      if (o.encounterId) o.encounterId = to;
      if (!o.id) continue;
      const clash = async c => !!(await db.prepare(
        'SELECT 1 AS x FROM orders WHERE id = ? AND (patient_id <> ? OR encounter_id <> ?)').get(c, p.id, to));
      if (await clash(o.id)) o.id = await nextFree(o.id, clash);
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
