// routes/deliveries.js
const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAudit } = require('../utils/audit');
const reservedIds = require('../utils/reserved-ids');
const professionalTitle = require('../utils/professional-title');
const patientAge = require('../utils/patient-age');

function hashPin(pin) {
  return bcrypt.hashSync(String(pin), 10);
}

const router = express.Router();
const publicVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too_many_attempts' }
});

function makePin() {
  // 8-digit PIN (100_000_000 space) — still human-typable on printed slips
  return String(crypto.randomInt(0, 100000000)).padStart(8, '0');
}

// v8.9.6: delivery link IDs are permanently reserved; a revoked,
// expired or factory-reset link ID is never issued again.
async function newDeliveryId(visitId) {
  for (;;) {
    const id = 'DLV-' + crypto.randomBytes(16).toString('hex').toUpperCase(); // 128-bit unguessable link id
    const r = await reservedIds.reserveId('delivery', id, {
      ownerRef: visitId, source: 'delivery-link' });
    if (!r.already) return id;
  }
}

function downloadLimitReached(delivery) {
  if (delivery.download_limit == null) return true;
  const limit = Number(delivery.download_limit);
  return limit > 0 && Number(delivery.downloads) >= limit;
}

/* ---------- ADMIN/STAFF SIDE ---------- */


// v8.8: imaging (X-ray/scan) reports deliver like lab results — a study
// counts when its current report is signed and the study is reported/
// verified/released/amended. Snapshot study+report ids at creation.
async function signedImagingStudies(patientId, visitId, studyId) {
  let sql = "SELECT s.*, r.id AS report_id FROM imaging_studies s " +
    "JOIN imaging_reports r ON r.study_id = s.id AND r.is_current = 1 AND r.signed_at IS NOT NULL " +
    "WHERE s.patient_id = ? AND s.visit_id = ? " +
    "AND s.status IN ('Reported','Verified','Released','Amended')";
  const params = [patientId, visitId];
  if (studyId) { sql += ' AND s.id = ?'; params.push(studyId); }
  return db.prepare(sql).all(...params);
}

router.post('/', requireAuth, requireRole('admin','scientist','doctor','receptionist','radiologist','sonographer','radiographer'), async (req, res) => {
  const p = req.body || {};
  const isPrintedQr = p.channel === 'print';
  const recipient = String(p.recipient || '').trim();
  if (!['email', 'whatsapp', 'telegram', 'print'].includes(p.channel) ||
      (!isPrintedQr && !recipient) || !p.reportRef || !p.patientId || !p.visitId) {
    return res.status(400).json({ error: 'valid channel, reportRef, patientId, and visitId required; recipient is required except for print QR links' });
  }
  const patient = await db.prepare('SELECT id, mobile, email FROM patients WHERE id = ?').get(p.patientId);
  const encounter = await db.prepare(
    'SELECT visit_id FROM encounters WHERE visit_id = ? AND patient_id = ?'
  ).get(p.visitId, p.patientId);
  const validatedCount = Number((await db.prepare(
    "SELECT COUNT(*) AS count FROM orders WHERE patient_id=? AND encounter_id=? AND type='Laboratory' " +
    "AND (result_status='Validated' OR status='Validated')"
  ).get(p.patientId, p.visitId)).count);
  const reportType = p.reportType === 'imaging' ? 'imaging' : (p.reportType === 'combined' ? 'combined' : 'lab');
  const imagingStudies = reportType === 'lab' ? [] :
    await signedImagingStudies(p.patientId, p.visitId, p.studyId || null);
  const eligible = reportType === 'imaging' ? imagingStudies.length > 0
    : reportType === 'combined' ? (validatedCount > 0 || imagingStudies.length > 0)
    : validatedCount > 0;
  if (!patient || !encounter || !eligible) {
    return res.status(400).json({ error: 'report_must_have_validated_results',
      message: reportType === 'imaging'
        ? 'This X-ray/scan report must be signed and released before it can be sent.'
        : 'This visit has no validated results to send yet.' });
  }
  const ttl = isPrintedQr ? 168 : (Number(p.ttlHours) || 24);
  if (!Number.isFinite(ttl) || ttl < 1 || ttl > 168) {
    return res.status(400).json({ error: 'ttlHours must be between 1 and 168' });
  }
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  // Quota is per (report, channel, user). Sending the same report via email
  // and then WhatsApp does not burn the same daily allowance.
  // Recipient must match the contact on file, or carry an explicit
  // override reason (audited) — prevents exfiltration to a personal number.
  if (!isPrintedQr && patient) {
    const norm = v => String(v || '').replace(/[^0-9a-z@.]/gi, '').toLowerCase();
    const onFile = [patient.mobile, patient.email].map(norm).filter(Boolean);
    const matches = onFile.some(v => v && (norm(recipient).endsWith(v.slice(-9)) || norm(recipient) === v));
    if (!matches && req.user.role !== 'admin' &&
        String(p.recipientOverrideReason || '').trim().length < 10) {
      return res.status(403).json({
        error: 'recipient_not_on_file',
        message: 'Recipient does not match the patient contact on file. ' +
          'Provide recipientOverrideReason (10+ characters) to send elsewhere.'
      });
    }
  }
  const sentToday = Number((await db.prepare(
    'SELECT COUNT(*) AS count FROM deliveries ' +
    'WHERE patient_id=? AND visit_id=? AND channel=? AND created_at>=? AND created_by=?'
  ).get(p.patientId, p.visitId, p.channel, dayStart.toISOString(), req.user.name)).count);
  if (sentToday >= 3) {
    return res.status(429).json({
      error: 'daily_report_send_limit',
      message: 'You have already sent this report 3 times today via ' + p.channel + '.'
    });
  }
  const now = new Date();
  const expires = new Date(now.getTime() + ttl * 3600 * 1000);

  const snapshotOrders = await db.prepare(
    "SELECT id FROM orders WHERE patient_id=? AND encounter_id=? AND type='Laboratory' " +
    "AND (result_status='Validated' OR status='Validated')"
  ).all(p.patientId, p.visitId);
  // Reissue revokes earlier live links for the same visit+channel.
  await db.prepare(
    'UPDATE deliveries SET revoked=1 WHERE patient_id=? AND visit_id=? AND channel=? AND revoked=0'
  ).run(p.patientId, p.visitId, p.channel);
  const id = await newDeliveryId(p.visitId);
  const pin = makePin();

  await db.prepare(`
    INSERT INTO deliveries (id, report_ref, patient_id, visit_id, channel, recipient, recipient_name,
                            ttl_hours, pin, download_limit, downloads, opened, revoked,
                            created_at, expires_at, created_by, open_log_json, meta_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,0,0,0,?,?,?,?,?)
  `).run(
    id, p.reportRef, p.patientId, p.visitId, p.channel, isPrintedQr ? 'Printed report QR' : recipient,
    p.recipientName || '', ttl, hashPin(pin), isPrintedQr ? 10 : 1,  // QR: max 10 opens; messaging: single open
    now.toISOString(), expires.toISOString(), req.user.name,
    JSON.stringify([]), JSON.stringify({ note: p.note || '', reportType, orderIds: reportType === 'imaging' ? [] : snapshotOrders.map(o => o.id), studyIds: imagingStudies.map(x => x.id), reportIds: imagingStudies.map(x => x.report_id), recipientOverrideReason: String(p.recipientOverrideReason || '').slice(0, 300) })
  );

  await writeAudit(req, isPrintedQr ? 'report.qr_link_created' : 'report.delivery_link_created', {
    entity: 'delivery', entityId: id,
    patientId: p.patientId, visitId: p.visitId,
    note: `${isPrintedQr ? 'Printed QR link created' : 'Secure link created for ' + p.channel + ' (message not confirmed sent)'} · expires ${expires.toLocaleString()}`
  });

  await require('../utils/specimen-sync').markVisitSpecimensDispatched(req, p.visitId, isPrintedQr ? 'printed' : 'released via secure link');

  res.json({
    id,
    pin,                       // shown once
    createdAt: now.toISOString(),
    createdBy: req.user.name,
    expiresAt: expires.toISOString(),
    viewerUrl: `/report-viewer.html?t=${id}`,
    channel: p.channel,
    recipient: isPrintedQr ? 'Printed report QR' : recipient,
    recipientName: p.recipientName || '',
    reportRef: p.reportRef,
    patientId: p.patientId,
    visitId: p.visitId,
    downloadLimit: isPrintedQr ? 10 : 1,
    reportType
  });
});

router.get('/patient/:patientId', requireAuth, requireRole('admin','scientist','doctor','receptionist','radiologist','sonographer','radiographer'), async (req, res) => {
  const rows = await db.prepare('SELECT * FROM deliveries WHERE patient_id = ? ORDER BY created_at DESC')
    .all(req.params.patientId);
  res.json(rows.map(r => ({
    id: r.id,
    patientId: r.patient_id,
    visitId: r.visit_id,
    ttlHours: r.ttl_hours,
    reportRef: r.report_ref,
    channel: r.channel,
    recipient: r.recipient,
    recipientName: r.recipient_name,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    downloads: r.downloads,
    downloadLimit: r.download_limit,
    opened: !!r.opened,
    revoked: !!r.revoked,
    createdBy: r.created_by,
    openLog: r.open_log_json ? JSON.parse(r.open_log_json) : []
  })));
});

// Reissue: lost PIN / expired link. Revokes the old link, creates a fresh
// link + PIN for the SAME recipient/channel (shown once), audit-logged.
// The PIN itself is never stored in plaintext and never retrievable later.
router.post('/:id/reissue', requireAuth, requireRole('admin','scientist','doctor','receptionist','radiologist','sonographer','radiographer'), async (req, res) => {
  const reason = String((req.body || {}).reason || '').trim();
  if (reason.length < 10) {
    return res.status(400).json({
      error: 'reissue_reason_required',
      message: 'Give a reason for reissuing (at least 10 characters), e.g. "Patient lost the PIN".'
    });
  }
  const old = await db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
  if (!old) return res.status(404).json({ error: 'not_found', message: 'That delivery link was not found.' });
  const validatedCount = Number((await db.prepare(
    "SELECT COUNT(*) AS count FROM orders WHERE patient_id=? AND encounter_id=? AND type='Laboratory' " +
    "AND (result_status='Validated' OR status='Validated')"
  ).get(old.patient_id, old.visit_id)).count);
  let oldMeta = {}; try { oldMeta = JSON.parse(old.meta_json || '{}'); } catch (e) {}
  const oldImaging = oldMeta.reportType === 'lab' || !oldMeta.reportType ? [] :
    await signedImagingStudies(old.patient_id, old.visit_id, null);
  const stillEligible = oldMeta.reportType === 'imaging' ? oldImaging.length > 0
    : oldMeta.reportType === 'combined' ? (validatedCount > 0 || oldImaging.length > 0)
    : validatedCount > 0;
  if (!stillEligible) {
    return res.status(400).json({ error: 'report_must_have_validated_results', message: 'This visit no longer has a signed/validated report to send.' });
  }
  const snapshotOrders = await db.prepare(
    "SELECT id FROM orders WHERE patient_id=? AND encounter_id=? AND type='Laboratory' " +
    "AND (result_status='Validated' OR status='Validated')"
  ).all(old.patient_id, old.visit_id);
  await db.prepare('UPDATE deliveries SET revoked=1 WHERE id = ?').run(old.id);
  const now = new Date();
  const ttl = Number(old.ttl_hours) || 24;
  const expires = new Date(now.getTime() + ttl * 3600 * 1000);
  const id = await newDeliveryId(old.visit_id);
  const pin = makePin();
  await db.prepare(`
    INSERT INTO deliveries (id, report_ref, patient_id, visit_id, channel, recipient, recipient_name,
                            ttl_hours, pin, download_limit, downloads, opened, revoked,
                            created_at, expires_at, created_by, open_log_json, meta_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,0,0,0,?,?,?,?,?)
  `).run(
    id, old.report_ref, old.patient_id, old.visit_id, old.channel, old.recipient, old.recipient_name,
    ttl, hashPin(pin), old.download_limit,
    now.toISOString(), expires.toISOString(), req.user.name,
    JSON.stringify([]),
    JSON.stringify({ note: 'Reissued: ' + reason.slice(0, 300), reissuedFrom: old.id, reportType: oldMeta.reportType || 'lab', orderIds: oldMeta.reportType === 'imaging' ? [] : snapshotOrders.map(o => o.id), studyIds: oldImaging.map(x => x.id), reportIds: oldImaging.map(x => x.report_id) })
  );
  await writeAudit(req, 'report.link_reissued', {
    entity: 'delivery', entityId: id, patientId: old.patient_id, visitId: old.visit_id,
    note: 'Reissued ' + old.channel + ' link (old link revoked). Reason: ' + reason.slice(0, 300)
  });
  res.json({
    id, pin, reissuedFrom: old.id,
    createdAt: now.toISOString(), createdBy: req.user.name,
    expiresAt: expires.toISOString(), viewerUrl: `/report-viewer.html?t=${id}`,
    channel: old.channel, recipient: old.recipient, recipientName: old.recipient_name,
    reportRef: old.report_ref, patientId: old.patient_id, visitId: old.visit_id,
    downloadLimit: old.download_limit
  });
});

router.post('/:id/revoke' , requireAuth, requireRole('admin','scientist','doctor','receptionist','radiologist','sonographer','radiographer'), async (req, res) => {
  await db.prepare('UPDATE deliveries SET revoked=1 WHERE id = ?').run(req.params.id);
  await writeAudit(req, 'report.link_revoked', { entity: 'delivery', entityId: req.params.id, note: req.body.reason || 'Revoked' });
  res.json({ ok: true });
});

/* ---------- PUBLIC VIEWER SIDE (no auth) ---------- */

/** GET /api/deliveries/public/:id  — returns metadata (not PIN) */
router.get('/public/:id', publicVerifyLimiter, async (req, res) => {
  const d = await db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).json({ error: 'not_found' });
  if (d.revoked) return res.status(403).json({ error: 'revoked' });
  if (new Date(d.expires_at).getTime() < Date.now()) return res.status(410).json({ error: 'expired' });
  if (downloadLimitReached(d)) return res.status(410).json({ error: 'limit' });
  // Pre-PIN metadata is deliberately minimal: no patient/recipient names.
  res.json({ id: d.id, expiresAt: d.expires_at });
});

/** POST /api/deliveries/public/:id/verify  — { pin } → returns report data if OK */
router.post('/public/:id/verify', publicVerifyLimiter, async (req, res) => {
  await db.exec('BEGIN IMMEDIATE');
  try {
    const d = await db.prepare(`SELECT * FROM deliveries WHERE id = ?${db.postgres ? ' FOR UPDATE' : ''}`).get(req.params.id);
    if (!d) { await db.exec('ROLLBACK'); return res.status(404).json({ error: 'not_found' }); }
    if (d.revoked) { await db.exec('ROLLBACK'); return res.status(403).json({ error: 'revoked' }); }
    if (new Date(d.expires_at).getTime() < Date.now()) { await db.exec('ROLLBACK'); return res.status(410).json({ error: 'expired' }); }
    if (downloadLimitReached(d)) { await db.exec('ROLLBACK'); return res.status(410).json({ error: 'limit' }); }
    if (d.locked_until && Date.parse(d.locked_until) > Date.now()) {
      await db.exec('ROLLBACK');
      return res.status(429).json({ error: 'too_many_attempts', message: 'Too many incorrect PIN attempts. Try again later.' });
    }
    // Stored PIN is a bcrypt hash. bcrypt.compareSync handles both.
    // Transitional path: legacy rows still hold plaintext — if the input
    // matches a plaintext stored PIN, migrate that row to a hash immediately
    // so the next verify uses the secure path.
    const submittedPin = String((req.body && req.body.pin) || '');
    const storedPin = String(d.pin || '');
    const looksHashed = storedPin.startsWith('$2a$') || storedPin.startsWith('$2b$') || storedPin.startsWith('$2y$');
    let pinOk = false;
    if (looksHashed) {
      pinOk = bcrypt.compareSync(submittedPin, storedPin);
    } else {
      // v8 fail-closed: legacy plaintext PIN rows are never accepted
      // (empty stored PIN can never match). Staff must reissue the link.
      pinOk = false;
    }
    if (!pinOk) {
      const attempts = (Number(d.failed_attempts) || 0) + 1;
      const lock = attempts >= 10 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;
      await db.prepare('UPDATE deliveries SET failed_attempts = ?, locked_until = ? WHERE id = ?')
        .run(attempts, lock, d.id);
      await db.exec('COMMIT');
      await writeAudit({ user: { name: 'Public link', role: 'public' }, ip: req.ip },
        'report.pin_failed', { entity: 'delivery', entityId: d.id, patientId: d.patient_id, visitId: d.visit_id, note: 'Incorrect PIN attempt ' + attempts });
      return res.status(401).json({ error: 'wrong_pin' });
    }

    const patient = await db.prepare('SELECT * FROM patients WHERE id = ?').get(d.patient_id);
    const enc = await db.prepare(
      'SELECT * FROM encounters WHERE visit_id = ? AND patient_id = ?'
    ).get(d.visit_id, d.patient_id);
    if (!patient || !enc) {
      await db.exec('ROLLBACK');
      return res.status(404).json({ error: 'report_not_found' });
    }
    const facilityRow = await db.prepare(
      "SELECT value FROM settings WHERE key = 'facility'"
    ).get();
    let facilitySettings = {};
    if (facilityRow && facilityRow.value) {
      try {
        facilitySettings = JSON.parse(facilityRow.value) || {};
      } catch (error) {
        console.error('[deliveries] facility settings could not be parsed:', error);
      }
    }
    let orders = await db.prepare(
      "SELECT * FROM orders WHERE patient_id = ? AND encounter_id = ? AND type='Laboratory' " +
      "AND (result_status='Validated' OR status='Validated')"
    ).all(d.patient_id, d.visit_id);
    // Snapshot: only orders validated when the link was created.
    try {
      const meta = d.meta_json ? JSON.parse(d.meta_json) : {};
      if (Array.isArray(meta.orderIds) && meta.orderIds.length) {
        orders = orders.filter(o => meta.orderIds.includes(o.id));
      }
    } catch (e) {}
    let imaging = [];
    try {
      const meta2 = d.meta_json ? JSON.parse(d.meta_json) : {};
      if (meta2.reportType === 'imaging' || meta2.reportType === 'combined') {
        const studies = await signedImagingStudies(d.patient_id, d.visit_id, null);
        const wanted = Array.isArray(meta2.studyIds) && meta2.studyIds.length ? meta2.studyIds : null;
        for (const st of studies) {
          if (wanted && !wanted.includes(st.id)) continue;
          const rep = await db.prepare(
            'SELECT * FROM imaging_reports WHERE study_id = ? AND is_current = 1').get(st.id);
          if (!rep || !rep.signed_at) continue;
          imaging.push({
            studyDescription: st.study_description, modality: st.modality,
            bodyPart: st.body_part || '', accessionNumber: st.accession_number || '',
            status: st.status, clinicalHistory: rep.clinical_history || '',
            technique: rep.technique || '', findings: rep.findings || '',
            impression: rep.impression || '', recommendation: rep.recommendation || '',
            richHtml: rep.rich_html || '', richText: rep.rich_text || '',
            signedBy: rep.signed_by_name || rep.written_by_name || '', signedAt: rep.signed_at
          });
        }
        if (meta2.reportType === 'imaging') orders = [];
      }
    } catch (e) { imaging = []; }
    const openLog = d.open_log_json ? JSON.parse(d.open_log_json) : [];
    openLog.push({ at: new Date().toISOString(), ua: (req.headers['user-agent'] || '').slice(0, 140) });
    await db.prepare('UPDATE deliveries SET opened=1, downloads=downloads+1, failed_attempts=0, locked_until=NULL, open_log_json=? WHERE id = ?')
      .run(JSON.stringify(openLog), d.id);
    await db.exec('COMMIT');
    const titleIndex = await professionalTitle.loadStaffTitleIndex(db);
    return res.json({
      ok: true,
      report: {
        facility: {
          name: facilitySettings.facilityName || '',
          shortName: facilitySettings.facilityShort || '',
          logoDataUrl: facilitySettings.logoDataUrl || '',
          phonePrimary: facilitySettings.phonePrimary || '',
          phoneSecondary: facilitySettings.phoneSecondary || '',
          email: facilitySettings.email || '',
          website: facilitySettings.website || '',
          addressLine1: facilitySettings.addressLine1 || '',
          addressLine2: facilitySettings.addressLine2 || '',
          city: facilitySettings.city || '',
          region: facilitySettings.region || '',
          country: facilitySettings.country || '',
          reportFooter: facilitySettings.reportFooter || '',
          confidentialityNote: facilitySettings.confidentialityNote || '',
          reportValidityNote: facilitySettings.reportValidityNote || ''
        },
        patient: { id: patient.id, fullName: patient.full_name, dob: patient.dob, ageValue: patient.age_value ?? null, ageUnit: patient.age_unit || null, ageDisplay: patientAge.displayAge(patient.dob), sex: patient.sex },
        encounter: { visitId: enc.visit_id, date: enc.date,
          consultant: enc.consultant || (() => { try { const d = JSON.parse(enc.data_json || '{}'); return d.referringDoctorName || d.referringDoctor || ''; } catch (e) { return ''; } })() },
        orders: orders.map(o => {
          const data = JSON.parse(o.data_json || '{}');
          const validator = professionalTitle.enrichValidatorTitle({
            validatedBy: o.validated_by || data.validatedBy || null,
            validatedById: data.validatedById || null,
            validatedByTitle: data.validatedByTitle === undefined ? null : data.validatedByTitle,
            validatedByDisplay: data.validatedByDisplay || null
          }, titleIndex);
          return {
            item: o.item,
            resultStatus: o.result_status,
            status: o.status,
            validatedAt: o.validated_at || data.validatedAt,
            validatedBy: validator.validatedBy,
            validatedByTitle: validator.validatedByTitle,
            validatedByDisplay: validator.validatedByDisplay,
      performedBy: (professionalTitle.enrichPerformerTitle(data, titleIndex), data.performedBy || null),
      performedByTitle: data.performedByTitle === undefined ? null : data.performedByTitle,
      performedByDisplay: data.performedByDisplay || null,
      performedAt: data.performedAt || null,
            panelComment: data.panelComment || '',
            results: data.results || {}
          };
        }),
        imaging
      }
    });
  } catch (error) {
    try { await db.exec('ROLLBACK'); } catch (rollbackError) {
      console.error('[deliveries] verification rollback failed:', rollbackError);
    }
    console.error('[deliveries] report verification failed:', error);
    return res.status(500).json({ error: 'verification_failed' });
  }
});

/** POST /api/deliveries/public/:id/download  — increments counter */
router.post('/public/:id/download', async (req, res) => {
  res.status(410).json({ error: 'link_already_consumed' });
});

module.exports = router;
