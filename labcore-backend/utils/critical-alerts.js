// labcore-backend/utils/critical-alerts.js
// Called from routes/encounters.js and routes/patients.js whenever an order is validated.
// Keeps ONE open alert per order + parameter and refreshes it when a value changes.
// This is essential because patients.js calls this on
// EVERY patient save, and without deduplication a single click would create dozens of alerts.
'use strict';

const { v4: uuid } = require('uuid');
const db = require('../db');
const { writeAudit } = require('./audit');

function isCriticalFlag(flag) {
  return flag === 'LL' || flag === 'HH';
}

// v8.9.21: one acknowledgement truth. The Result Entry popup records a
// per-analyte lab acknowledgement (order.criticalAcks); the follow-up queue
// counts critical_alerts rows. Those two never met, so an acknowledged
// critical still showed "1 not yet acknowledged". Values compare
// numerically so 30 / 30.0 / " 30 " are the same acknowledged value, while
// a genuinely changed value (30 -> 31, >30 -> 30) is a new event.
function normalizeCriticalValue(v) {
  return String(v == null ? '' : v).trim().replace(/[\s,]/g, ''); // 30,000 == 30000
}
function criticalValuesEqual(a, b) {
  const x = normalizeCriticalValue(a), y = normalizeCriticalValue(b);
  if (x === y) return true;
  const mx = x.match(/^([<>]=?|≥|≤)?(-?\d+(?:\.\d+)?)$/);
  const my = y.match(/^([<>]=?|≥|≤)?(-?\d+(?:\.\d+)?)$/);
  if (!mx || !my) return false;
  const op = (o) => (o === '≥' ? '>=' : o === '≤' ? '<=' : o || '');
  return op(mx[1]) === op(my[1]) && Number(mx[2]) === Number(my[2]);
}
async function labAckFor(orderId, test, value) {
  try {
    const row = await db.prepare('SELECT data_json FROM orders WHERE id = ?').get(orderId);
    if (!row || !row.data_json) return null;
    const acks = JSON.parse(row.data_json).criticalAcks || {};
    const ack = acks[test];
    return ack && criticalValuesEqual(ack.value, value) ? ack : null;
  } catch (e) { return null; }
}
// Heal legacy rows: acknowledged in Result Entry before v8.9.21 but still
// pending in the queue. Runs on list/summary reads so Jacob's existing
// stuck "1 not yet acknowledged" clears itself.
async function healLabAcknowledgedAlerts() {
  let healed = 0;
  const rows = await db.prepare(`
    SELECT * FROM critical_alerts
    WHERE is_active = 1 AND status NOT IN ('acknowledged', 'prompted')
    ORDER BY created_at DESC LIMIT 500`).all();
  for (const row of rows) {
    const ack = await labAckFor(row.order_id, row.test, row.result_value);
    if (!ack) continue;
    const r = await db.prepare(`
      UPDATE critical_alerts SET status='acknowledged', acknowledged_at=?,
        acknowledged_by=?, acknowledgement_note=?, next_escalation_at=NULL
      WHERE id=? AND is_active=1 AND status NOT IN ('acknowledged','prompted')`)
      .run(ack.at || new Date().toISOString(), ack.by || 'Lab staff',
        'Acknowledged in Result Entry (seen by lab staff)', row.id);
    healed += r.changes || 0;
  }
  return healed;
}

async function findActiveDoctor(staffId) {
  if (!staffId) return null;
  return db.prepare(
    "SELECT id, name FROM staff WHERE id = ? AND role = 'doctor' AND status = 'active'"
  ).get(staffId);
}

async function findAvailableDoctor() {
  return db.prepare(`
    SELECT s.id, s.name
    FROM staff s
    LEFT JOIN critical_alerts ca
      ON ca.requesting_staff_id = s.id
      AND ca.is_active = 1
      AND ca.status NOT IN ('acknowledged', 'prompted')
    WHERE s.role = 'doctor' AND s.status = 'active'
    GROUP BY s.id, s.name
    ORDER BY COUNT(ca.id), LOWER(s.name), s.id
    LIMIT 1
  `).get();
}

/**
 * createCriticalAlert(req, {
 *   id,                // order id
 *   patientId,
 *   encounterId,       // visit id
 *   specimenId,
 *   item,              // panel/test name
 *   results,           // { paramName: { value, flag, unit, manualCritical } }
 *   resultStatus,
 *   status,
 *   requestedByStaffId // the doctor who ordered
 * })
 *
 * Returns { created, updated, superseded, skipped, assignedTo, manualDeferred }
 */
async function createCriticalAlert(req, opts) {
  const result = { created: 0, updated: 0, superseded: 0, skipped: 0, assignedTo: null, manualDeferred: 0 };
  if (!opts || !opts.id || !opts.patientId || !opts.encounterId || !opts.results) {
    return result;
  }

  // Look up the patient name once (used in the alert row + audit).
  const patient = await db.prepare('SELECT full_name FROM patients WHERE id = ?').get(opts.patientId);
  const patientName = patient ? patient.full_name : '';

  // Resolve the requesting doctor — must be an ACTIVE doctor.
  const requestedDoctor = await findActiveDoctor(opts.requestedByStaffId);

  // Walk each parameter and decide whether it deserves an alert.
  for (const [test, data] of Object.entries(opts.results)) {
    const resultData = data || {};
    const flag = String(resultData.flag || '').toUpperCase();
    const manual = !!resultData.manualCritical;
    const hasValue = resultData.value != null && String(resultData.value).trim() !== '';
    const isCritical = hasValue && (isCriticalFlag(flag) || manual);
    const resultValue = hasValue ? String(resultData.value) : '';
    const resultUnit = String(resultData.unit || '');
    const resultFlag = manual ? 'HH' : flag;
    const criticalReason = manual ? String(resultData.manualCriticalReason || '').trim().slice(0, 1000) : '';

    const existing = await db.prepare(`
      SELECT * FROM critical_alerts
      WHERE order_id = ? AND test = ? AND status != 'acknowledged' AND is_active = 1
      ORDER BY created_at DESC LIMIT 1
    `).get(opts.id, test);
    if (!isCritical) {
      if (existing) {
        const supersededAt = new Date().toISOString();
        const reason = 'Current result is no longer critical' +
          (hasValue ? ' (' + resultValue + (resultUnit ? ' ' + resultUnit : '') + ', flag ' + flag + ')' : '');
        await db.prepare(`
          UPDATE critical_alerts
          SET is_active=0, superseded_at=?, superseded_by=?, superseded_reason=?,
              escalation_notified_at=NULL
          WHERE id=?
        `).run(
          supersededAt,
          (req && req.user && req.user.name) || 'System',
          reason,
          existing.id
        );
        result.superseded++;
        try {
          await writeAudit(req, 'critical.alert.superseded', {
            entity: 'critical_alert',
            entityId: existing.id,
            patientId: opts.patientId,
            patientName,
            visitId: opts.encounterId,
            specimenId: opts.specimenId,
            panel: opts.item,
            test,
            before: { value: existing.result_value, flag: existing.result_flag },
            after: { value: resultValue || null, flag: flag || null },
            note: reason
          });
        } catch (error) {
          console.warn('[critical-alerts] supersede audit failed:', error.message);
        }
      }
      continue;
    }

    const labAck = await labAckFor(opts.id, test, resultValue);
    // Keep an open alert current when a critical result is amended.
    if (existing) {
      if (labAck) {
        await db.prepare(`
          UPDATE critical_alerts SET patient_name=?, specimen_id=?, panel=?,
            result_value=?, result_unit=?, result_flag=?, critical_reason=?,
            status='acknowledged', acknowledged_at=?, acknowledged_by=?,
            acknowledgement_note=?, next_escalation_at=NULL
          WHERE id=?`).run(
          patientName || 'Patient', opts.specimenId || null, opts.item || 'Laboratory',
          resultValue, resultUnit, resultFlag, criticalReason,
          labAck.at || new Date().toISOString(), labAck.by || 'Lab staff',
          'Acknowledged in Result Entry (seen by lab staff)', existing.id);
        result.skipped++;
        continue;
      }
      const currentDoctor = await findActiveDoctor(existing.requesting_staff_id);
      const assignedDoctor = requestedDoctor || currentDoctor || await findAvailableDoctor();
      const requestingStaffId = assignedDoctor ? assignedDoctor.id : null;
      const requestingName = assignedDoctor ? assignedDoctor.name : null;
      const sameClinical = existing.result_value === resultValue &&
        String(existing.result_unit || '').trim().toLowerCase() === resultUnit.trim().toLowerCase() &&
        existing.result_flag === resultFlag &&
        (existing.critical_reason || '') === criticalReason;
      if (sameClinical && (existing.requesting_staff_id || null) === requestingStaffId) {
        result.skipped++;
        continue;
      }
      if (sameClinical) {
        // Assignment-only change: keep acknowledgement/contact/escalation
        // state so an already-handled alert does not pop up again.
        await db.prepare(
          'UPDATE critical_alerts SET requesting_staff_id = ?, requesting_name = ? WHERE id = ?'
        ).run(requestingStaffId, requestingName, existing.id);
        result.skipped++;
        continue;
      }
      const status = requestingStaffId ? 'pending' : 'unassigned';
      const updatedAt = new Date().toISOString();
      await db.prepare(`
        UPDATE critical_alerts
        SET patient_name = ?, specimen_id = ?, panel = ?, result_value = ?,
            result_unit = ?, result_flag = ?, critical_reason = ?, requesting_staff_id = ?,
            requesting_name = ?, created_at = ?, status = ?,
            is_active = 1, superseded_at = NULL, superseded_by = NULL,
            superseded_reason = NULL,
            acknowledged_at = NULL, acknowledged_by = NULL,
            acknowledgement_note = NULL, escalation_notified_at = NULL,
            contacted_at = NULL, contacted_by = NULL, contact_method = NULL,
            contact_note = NULL
        WHERE id = ?
      `).run(
        patientName || 'Patient', opts.specimenId || null, opts.item || 'Laboratory',
        resultValue, resultUnit, resultFlag, criticalReason, requestingStaffId, requestingName,
        updatedAt, status, existing.id
      );
      result.updated++;
      if (requestingStaffId) result.assignedTo = requestingStaffId;
      try {
        await writeAudit(req, 'critical.alert.updated', {
          entity: 'critical_alert',
          entityId: existing.id,
          patientId: opts.patientId,
          patientName,
          visitId: opts.encounterId,
          specimenId: opts.specimenId,
          panel: opts.item,
          test,
          before: { value: existing.result_value, flag: existing.result_flag },
          after: { value: resultValue, flag: resultFlag, status },
          note: 'Critical result changed; acknowledgement and escalation timers reset'
        });
      } catch (error) {
        console.warn('[critical-alerts] update audit failed:', error.message);
      }
      continue;
    }

    // Re-saving an acknowledged result must be idempotent, but a different
    // critical value is a new clinical event and needs a fresh alert.
    const ackedRows = await db.prepare(`
      SELECT id, result_unit, result_value FROM critical_alerts
      WHERE order_id = ? AND test = ? AND status IN ('acknowledged', 'prompted')
        AND result_flag = ?
      ORDER BY created_at DESC LIMIT 20
    `).all(opts.id, test, resultFlag);
    const acked = ackedRows.find(r => criticalValuesEqual(r.result_value, resultValue) &&
      String(r.result_unit || '').trim().toLowerCase() === resultUnit.trim().toLowerCase());
    if (acked) { result.skipped++; continue; }

    const alertId = 'CRIT-' + uuid();
    const assignedDoctor = requestedDoctor || await findAvailableDoctor();
    const requestingStaffId = assignedDoctor ? assignedDoctor.id : null;
    const requestingName = assignedDoctor ? assignedDoctor.name : null;
    const status = labAck ? 'acknowledged'
      : requestingStaffId ? 'pending' : 'unassigned';
    const createdAt = new Date().toISOString();

    try {
      await db.prepare(`
        INSERT INTO critical_alerts
          (id, order_id, patient_id, patient_name, visit_id, specimen_id,
            panel, test, result_value, result_unit, result_flag, critical_reason,
           requesting_staff_id, requesting_name, created_at, status,
           acknowledged_at, acknowledged_by, acknowledgement_note)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        alertId,
        opts.id,
        opts.patientId,
        patientName || 'Patient',
        opts.encounterId,
        opts.specimenId || null,
        opts.item || 'Laboratory',
        test,
        resultValue,
        resultUnit,
        resultFlag,
        criticalReason,
        requestingStaffId,
        requestingName,
        createdAt,
        status,
        labAck ? (labAck.at || createdAt) : null,
        labAck ? (labAck.by || 'Lab staff') : null,
        labAck ? 'Acknowledged in Result Entry (seen by lab staff)' : null
      );
      result.created++;
      if (requestingStaffId) result.assignedTo = requestingStaffId;
    } catch (error) {
      // Duplicate insertion (unique constraint race) is fine — just skip.
      if (error.code !== '23505' && !String(error.code || '').includes('SQLITE_CONSTRAINT')) {
        throw error;
      }
      console.warn('[critical-alerts] insert failed:', error.message);
      result.skipped++;
    }
  }

  if (result.created > 0) {
    try {
      await writeAudit(req, 'critical.alert.created', {
        entity: 'order',
        entityId: opts.id,
        patientId: opts.patientId,
        patientName,
        visitId: opts.encounterId,
        specimenId: opts.specimenId,
        panel: opts.item,
        note: result.created + ' critical alert(s) created'
      });
    } catch (error) {
      console.warn('[critical-alerts] creation audit failed:', error.message);
    }
  }

  return result;
}

module.exports = { createCriticalAlert, healLabAcknowledgedAlerts, criticalValuesEqual };