// utils/needs-attention.js — v8.9.15 dashboard "Needs attention" aging
// queue. One server-side source for the dashboard cards/list so counts
// agree with the worklists they deep-link to. Categories are filtered
// by the caller's effective roles (custom roles included):
//   specimen-waiting     lab orders still awaiting a specimen
//   awaiting-validation  results entered/submitted, not yet validated
//   unpaid-balance       unpaid / partly-paid bills (money roles only,
//                        and receptionist only when money is visible)
//   imaging-report       studies awaiting assignment or report
// "Too long" uses the panel TAT target when one is set, else the
// facility global default TAT; balances use plain age buckets (today,
// 1-6 days, 7+ days). No new clinical thresholds are invented — items
// are simply oldest-first with a plain waiting-age label, and each item
// says whether it is past its TAT target.
'use strict';

const db = require('../db');
const tatTarget = require('./tat-target');

function ageMinutes(fromIso, now) {
  const t = Date.parse(fromIso || '');
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.round(((now || Date.now()) - t) / 60000));
}

function ageLabel(minutes) {
  if (minutes == null) return '';
  if (minutes < 60) return 'waiting ' + minutes + 'm';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h < 24) return 'waiting ' + h + 'h' + (m ? ' ' + m + 'm' : '');
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return 'waiting ' + d + 'd' + (rh ? ' ' + rh + 'h' : '');
}

async function tatHoursByPanel() {
  const map = new Map();
  try {
    const rows = await db.prepare('SELECT panel, target_hours FROM tat_targets').all();
    rows.forEach(r => map.set(String(r.panel || '').toLowerCase(), Number(r.target_hours)));
  } catch (e) { /* table may not exist on very old DBs */ }
  return map;
}

function effectiveRolesOf(user) {
  const roles = new Set();
  if (user && user.role) roles.add(user.role);
  (user && Array.isArray(user.effectiveRoles) ? user.effectiveRoles : [])
    .forEach(r => roles.add(r));
  return roles;
}

async function buildNeedsAttention(user, opts) {
  const now = (opts && opts.now) || Date.now();
  let currency = 'GHS';
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'facility'").get();
    if (row && row.value) currency = JSON.parse(row.value).currency || currency;
  } catch (e) { /* default */ }
  const roles = effectiveRolesOf(user);
  const isAdmin = roles.has('admin');
  const canLab = isAdmin || roles.has('scientist');
  const canMoney = isAdmin || roles.has('receptionist') || roles.has('billing');
  const canImaging = isAdmin || roles.has('radiographer') ||
    roles.has('radiologist') || roles.has('sonographer');
  const categories = [];
  const globalTat = await tatTarget.globalDefaultHours();
  const panelTat = await tatHoursByPanel();
  const tatFor = item => {
    const v = panelTat.get(String(item || '').toLowerCase());
    return Number.isFinite(v) && v > 0 ? v : globalTat;
  };
  const finish = (key, label, link, items) => {
    items.sort((a, b) => (b.ageMinutes || 0) - (a.ageMinutes || 0));
    categories.push({
      key, label, link,
      count: items.length,
      overdue: items.filter(i => i.overdue).length,
      items: items.slice(0, 8)
    });
  };

  if (canLab) {
    const waiting = await db.prepare(`
      SELECT o.id, o.encounter_id AS visit_id, o.patient_id, p.full_name,
             o.item, o.ordered_at, o.priority
      FROM orders o JOIN patients p ON p.id = o.patient_id
      WHERE o.type = 'Laboratory' AND o.deleted_at IS NULL
        AND o.specimen_id IS NULL
        AND (o.result_status IS NULL OR o.result_status IN ('', 'Pending', 'Awaiting Specimen'))
        AND (o.status IS NULL OR o.status NOT IN ('Cancelled', 'Deleted', 'Completed'))
      ORDER BY o.ordered_at ASC LIMIT 200`).all();
    finish('specimen-waiting', 'Specimens waiting', 'lab-reception.html',
      waiting.map(r => {
        const mins = ageMinutes(r.ordered_at, now);
        const tat = tatFor(r.item);
        return {
          id: r.id, patientId: r.patient_id, patient: r.full_name,
          visitId: r.visit_id, item: r.item, since: r.ordered_at,
          ageMinutes: mins, ageLabel: ageLabel(mins),
          overdue: mins != null && mins > tat * 60,
          detail: (r.item || 'Lab test') + ' · specimen not yet received',
          link: 'lab-reception.html?patientId=' + encodeURIComponent(r.patient_id) +
            '&visitId=' + encodeURIComponent(r.visit_id)
        };
      }));

    const validating = await db.prepare(`
      SELECT o.id, o.encounter_id AS visit_id, o.patient_id, p.full_name,
             o.item, o.ordered_at, o.entered_at, o.result_status
      FROM orders o JOIN patients p ON p.id = o.patient_id
      WHERE o.type = 'Laboratory' AND o.deleted_at IS NULL
        AND o.result_status IN ('Preliminary', 'Awaiting Validation')
      ORDER BY COALESCE(o.entered_at, o.ordered_at) ASC LIMIT 200`).all();
    finish('awaiting-validation', 'Awaiting validation', 'result-entry.html?stage=validation',
      validating.map(r => {
        const since = r.entered_at || r.ordered_at;
        const mins = ageMinutes(since, now);
        const tat = tatFor(r.item);
        return {
          id: r.id, patientId: r.patient_id, patient: r.full_name,
          visitId: r.visit_id, item: r.item, since,
          ageMinutes: mins, ageLabel: ageLabel(mins),
          overdue: mins != null && mins > tat * 60,
          detail: (r.item || 'Lab test') + ' · ' + r.result_status,
          link: 'result-entry.html?patientId=' + encodeURIComponent(r.patient_id) +
            '&visitId=' + encodeURIComponent(r.visit_id)
        };
      }));
  }

  // v8.9.44: pending amendment requests — every scientist reviews.
  const canReviewAmendments = isAdmin || roles.has('scientist') ||
    roles.has('lab_manager') ||
    (Array.isArray(user.permissions) &&
     user.permissions.includes('lab.amendments.review'));
  if (canReviewAmendments) {
    try {
      const pending = await db.prepare(`
        SELECT id, patient_id, patient_name, visit_id, reason,
               requested_by_name, created_at
        FROM deletion_requests
        WHERE entity_type = 'result'
          AND request_type = 'Change validated result'
          AND status = 'pending'
          AND (requested_by_id IS NULL OR requested_by_id != ?)
        ORDER BY created_at ASC LIMIT 200`).all(String(user.id || ''));
      finish('amendment-requests', 'Amendment requests to review',
        'amendment-requests.html',
        pending.map(r => {
          const mins = ageMinutes(r.created_at, now);
          return {
            id: r.id, patientId: r.patient_id, patient: r.patient_name,
            visitId: r.visit_id, since: r.created_at,
            ageMinutes: mins, ageLabel: ageLabel(mins),
            overdue: mins != null && mins > 24 * 60,
            detail: 'Requested by ' + (r.requested_by_name || 'lab staff') +
              ' · ' + String(r.reason || '').slice(0, 80),
            link: 'amendment-requests.html?id=' + encodeURIComponent(r.id)
          };
        }));
    } catch (e) { /* queue table shape on very old DBs */ }
  }

  if (canMoney) {
    let moneyVisible = true;
    if (!isAdmin && roles.has('receptionist') && !roles.has('billing')) {
      try {
        moneyVisible = await require('../middleware/money-policy').receptionSeesMoney();
      } catch (e) { moneyVisible = false; }
    }
    if (moneyVisible) {
      const rows = await db.prepare(
        'SELECT id, full_name, data_json FROM patients WHERE status != ?').all('merged');
      const items = [];
      for (const row of rows) {
        let pt; try { pt = JSON.parse(row.data_json || '{}'); } catch (e) { continue; }
        for (const enc of (pt.encounters || [])) {
          if (enc.deleted_at || enc.deleted) continue;
          const lines = enc.billing || [];
          if (!lines.length) continue;
          let total = 0;
          for (const l of lines) { if (l.voided) continue; const n = Number(l.amount); if (Number.isFinite(n)) total += n; }
          if (!total && Number(enc.totalAmount)) total = Number(enc.totalAmount);
          const paid = Number(enc.amountPaid) || 0;
          const balance = Math.max(0, total - paid);
          if (balance <= 0.004) continue;
          const day = String(enc.date || enc.created_at || enc.createdAt || '').slice(0, 10);
          const mins = day ? ageMinutes(day + 'T00:00:00', now) : null;
          const days = mins == null ? 0 : Math.floor(mins / 1440);
          items.push({
            id: enc.visitId, patientId: row.id,
            patient: row.full_name || pt.fullName || row.id,
            visitId: enc.visitId, since: day || null,
            ageMinutes: mins, ageLabel: ageLabel(mins),
            overdue: days >= 7,
            balance: Math.round(balance * 100) / 100,
            detail: (paid > 0 ? 'Part paid' : 'Unpaid') + ' · balance ' + currency + ' ' +
              balance.toFixed(2) + (days >= 7 ? ' · 7+ days' : days >= 1 ? ' · ' + days + 'd old' : ' · today'),
            link: 'billing.html?patientId=' + encodeURIComponent(row.id) +
              '&visitId=' + encodeURIComponent(enc.visitId)
          });
        }
      }
      finish('unpaid-balance', 'Balances to follow up', 'billing.html', items);
    }
  }

  if (canImaging) {
    const studies = await db.prepare(`
      SELECT i.id, i.visit_id, i.patient_id, p.full_name, i.modality,
             i.study_description, i.status, i.assigned_to_id, i.assigned_to_name,
             i.claimed_by_id, i.created_at, i.updated_at
      FROM imaging_studies i JOIN patients p ON p.id = i.patient_id
      WHERE i.status IN ('Requested', 'In Progress', 'Acquired', 'With Radiologist')
      ORDER BY i.created_at ASC LIMIT 200`).all();
    const visible = studies.filter(r => {
      if (isAdmin) return true;
      const mine = r.assigned_to_id === user.id || r.claimed_by_id === user.id;
      if (roles.has('radiologist')) {
        return mine || (r.status === 'With Radiologist' && !r.assigned_to_id && !r.claimed_by_id) ||
          r.status === 'Acquired';
      }
      if (roles.has('sonographer') && !roles.has('radiographer')) {
        return r.modality === 'US' || mine;
      }
      if (roles.has('radiographer')) return r.modality !== 'US' || mine;
      return mine;
    });
    const pageFor = r => r.modality === 'US' && roles.has('sonographer') && !isAdmin
      ? 'sonographer.html'
      : (roles.has('radiologist') && !isAdmin && !roles.has('radiographer')
        ? 'radiologist-console.html' : 'radiographer.html');
    const categoryPage = !isAdmin && roles.has('sonographer') && !roles.has('radiographer')
      ? 'sonographer.html'
      : (!isAdmin && roles.has('radiologist') && !roles.has('radiographer')
        ? 'radiologist-console.html' : 'radiographer.html');
    finish('imaging-report', 'Imaging awaiting report', categoryPage,
      visible.map(r => {
        const since = r.updated_at || r.created_at;
        const mins = ageMinutes(since, now);
        const unassigned = !r.assigned_to_id && !r.claimed_by_id &&
          ['Acquired', 'With Radiologist'].includes(r.status);
        return {
          id: r.id, patientId: r.patient_id, patient: r.full_name,
          visitId: r.visit_id, since,
          ageMinutes: mins, ageLabel: ageLabel(mins),
          overdue: mins != null && mins > globalTat * 60,
          detail: [r.modality, r.study_description].filter(Boolean).join(' ') +
            ' · ' + r.status + (unassigned ? ' · not assigned' :
              r.assigned_to_name ? ' · ' + r.assigned_to_name : ''),
          link: pageFor(r) + '?study=' + encodeURIComponent(r.id) +
            '&patientId=' + encodeURIComponent(r.patient_id) +
            '&visitId=' + encodeURIComponent(r.visit_id)
        };
      }));
  }

  return {
    categories,
    total: categories.reduce((n, c) => n + c.count, 0),
    overdue: categories.reduce((n, c) => n + c.overdue, 0),
    generatedAt: new Date(now).toISOString()
  };
}

module.exports = { buildNeedsAttention, ageLabel, ageMinutes, effectiveRolesOf };
