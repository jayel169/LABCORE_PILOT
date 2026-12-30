// utils/encounter-status.js
// Shared encounter/order status synchronisation + requesting-doctor lookup.
//
// Requesting doctor: registration stores the referring doctor in the
// encounter snapshot (referringDoctorName / referringDoctorId); the
// encounters.consultant column is only populated for Consultation visits.
// Every worklist/print that showed "consultant" therefore blanked the
// requesting doctor for lab/imaging visits. requestingDoctorName() is the
// one place that resolves it.
//
// Encounter status: an encounter must not stay Waiting/Pending after all
// its work is finished, and a stale browser save must not resurrect it.
// syncEncounterStatus() recomputes from the orders + imaging_studies rows
// (the server truth) and patches the encounter row AND both data_json
// snapshots (encounters + patients), because POST /patients rebuilds the
// row from the patient snapshot.
'use strict';

const db = require('../db');

function parseJson(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value) || {}; } catch (e) { return {}; }
}

// "Dr. Kyei · +233..." (directory picks append the phone) -> "Dr. Kyei".
function cleanDoctorName(name) {
  const text = String(name || '').trim();
  if (!text) return null;
  const stripped = text.replace(/\s*·\s*[+()\-.\d\s]+$/, '').trim();
  return stripped || text;
}

// Accepts an encounters row (consultant + data_json) or a plain encounter
// snapshot object.
function requestingDoctorName(encounter) {
  if (!encounter) return null;
  const snap = parseJson(encounter.data_json);
  const candidates = [
    snap.referringDoctorName, snap.referringDoctor, snap.requestingDoctor,
    snap.doctor, encounter.referringDoctorName, encounter.referringDoctor,
    encounter.requestingDoctor, encounter.doctor,
    encounter.consultant, snap.consultant
  ];
  for (const candidate of candidates) {
    const name = cleanDoctorName(candidate);
    if (name) return name;
  }
  return null;
}

const ORDER_TERMINAL = new Set(['Completed', 'Dispensed', 'Cancelled', 'Validated', 'Delivered', 'deleted']);
const ORDER_NOT_STARTED = new Set(['Pending', 'Awaiting Specimen', 'Awaiting Sample', 'Sample Pending', 'Requested', '']);

function orderState(row) {
  const status = String(row.status || '').trim();
  const result = String(row.result_status || '').trim();
  if (row.deleted_at || status === 'deleted' || result === 'deleted') return 'terminal';
  if (result === 'Validated' || result === 'Delivered' || ORDER_TERMINAL.has(status)) return 'terminal';
  if (ORDER_NOT_STARTED.has(status) && !row.specimen_id) return 'not-started';
  return 'active';
}

function studyState(row) {
  const status = String(row.status || '').trim();
  if (['Verified', 'Released', 'Delivered', 'Cancelled'].includes(status)) return 'terminal';
  // Ultrasound is reported by the sonographer: Reported is final there.
  // Other modalities still await radiologist verification after Reported.
  // v8.9.28 (A6): Reported ultrasound is final only when SIGNED; an
  // unsigned draft (legacy rows) must not complete the visit.
  if (status === 'Reported' && String(row.modality || '').toUpperCase() === 'US' &&
      row.signed_at) return 'terminal';
  if (status === 'Requested') return 'not-started';
  return 'active';
}

// Recompute and persist the encounter status for one visit. Safe to call
// inside an open transaction (uses the same connection). Returns the new
// status, or null when there is nothing to decide (no work items, deleted
// encounter, or work ordered but not started yet — that stays Waiting).
async function syncEncounterStatus(visitId, now) {
  if (!visitId) return null;
  const stamp = now || new Date().toISOString();
  const encounter = await db.prepare(
    'SELECT visit_id, patient_id, status, closed_at, deleted_at, data_json FROM encounters WHERE visit_id = ?'
  ).get(visitId);
  if (!encounter || encounter.deleted_at) return null;
  if (['Deleted', 'Cancelled'].includes(String(encounter.status || ''))) return null;

  const orders = await db.prepare(
    'SELECT id, status, result_status, specimen_id, deleted_at FROM orders WHERE encounter_id = ?'
  ).all(visitId);
  const studies = await db.prepare(
    'SELECT s.id, s.status, s.modality, ' +
    '(SELECT r.signed_at FROM imaging_reports r WHERE r.study_id = s.id ' +
    ' AND r.is_current = 1 ORDER BY r.version DESC LIMIT 1) AS signed_at ' +
    'FROM imaging_studies s WHERE s.visit_id = ?'
  ).all(visitId).catch(async () => db.prepare(
    'SELECT id, status, modality FROM imaging_studies WHERE visit_id = ?'
  ).all(visitId));
  if (!orders.length && !studies.length) return null;

  const states = orders.map(orderState).concat(studies.map(studyState));
  const allTerminal = states.every(state => state === 'terminal');
  const anyStarted = states.some(state => state !== 'not-started');
  let next = null;
  if (allTerminal) next = 'Completed';
  else if (anyStarted) next = 'In Progress';
  if (!next) return null;

  const closedAt = next === 'Completed' ? (encounter.closed_at || stamp) : null;

  // Patch snapshots so the next patient save cannot resurrect Waiting /
  // Pending: encounter status + each order's status/resultStatus.
  const orderById = new Map(orders.map(row => [row.id, row]));
  function patchEncounterSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return snap;
    snap.status = next;
    snap.closedAt = closedAt;
    (snap.orders || []).forEach(item => {
      const row = item && orderById.get(item.id);
      if (!row) return;
      item.status = row.status;
      if (row.result_status) item.resultStatus = row.result_status;
      if (row.specimen_id) item.specimenId = row.specimen_id;
    });
    return snap;
  }

  const encounterSnap = patchEncounterSnapshot(parseJson(encounter.data_json));
  await db.prepare(
    'UPDATE encounters SET status = ?, closed_at = ?, data_json = ? WHERE visit_id = ?'
  ).run(next, closedAt, JSON.stringify(encounterSnap), visitId);

  const patient = await db.prepare(
    'SELECT data_json FROM patients WHERE id = ?'
  ).get(encounter.patient_id);
  if (patient) {
    const patientData = parseJson(patient.data_json);
    let touched = false;
    (patientData.encounters || []).forEach(snap => {
      if (snap && snap.visitId === visitId) { patchEncounterSnapshot(snap); touched = true; }
    });
    if (touched) {
      await db.prepare('UPDATE patients SET data_json = ? WHERE id = ?')
        .run(JSON.stringify(patientData), encounter.patient_id);
    }
  }
  return next;
}

module.exports = { requestingDoctorName, cleanDoctorName, syncEncounterStatus, orderState, studyState };
