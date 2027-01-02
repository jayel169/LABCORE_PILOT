// utils/notify.js — v8.9.3 central in-app notifications.
//
// One place that writes rows into the existing `notifications` table
// (one row per person, keyed by staff_id since v8.9.50 — staff_name is
// only a display snapshot, so renaming yourself to someone else's name
// can never steal their inbox and same-name staff stay isolated), so every
// workflow (new orders, imaging worklists, results ready, assignment)
// notifies the same way:
//
//   notifyRoles(req, ['scientist'], note)   // every ACTIVE staff member
//                                           // in those roles
//   notifyStaff(req, [staffId, ...], note)  // specific people (ids, or
//                                           // { id } objects); inactive
//                                           // staff are skipped
//
// note = {
//   kind, type, title, body, icon,          // display fields
//   link,                                   // deep link, validated below
//   meta,                                   // stored in meta_json
//   dedupeKey,                              // no duplicate per staff member
//   onlyStaffIds,                           // notifyRoles: restrict to these
//   excludeActor (default true),            // never notify the actor
//   auditEvent, entity, entityId,           // one audit event per batch
//   patientId, patientName, visitId
// }
//
// Dedupe: when dedupeKey is set it is stored in meta_json and a staff
// member who already has a notification with the same dedupeKey is
// skipped, so re-saving / retrying the same clinical action never
// pings twice. Callers must make the key identify the EVENT (e.g.
// order id + validatedAt), not just the entity, so a genuinely new
// event (amended result, reassignment) still notifies.
//
// Deep links: only same-app page links are stored, normalised to a
// leading slash. Query strings (?) and fragments (#) are allowed;
// schemes, protocol-relative URLs, backslashes, whitespace and `..`
// traversal are rejected (the link is dropped, the notification is
// still delivered). Values should be encodeURIComponent()-ed by the
// caller — buildLink() below does that.
//
// Best-effort: a notification failure never blocks the clinical
// action. Both functions resolve to
// { sent, skippedDuplicates, recipientIds } and never throw.
'use strict';

const crypto = require('crypto');
const db = require('../db');
const { writeAudit } = require('./audit');
const customRoles = require('./custom-roles');
const sidebarPagesUtil = require('./sidebar-pages');

function nowIso() { return new Date().toISOString(); }

// ---- deep-link validation -------------------------------------------
// /page.html, /page.html?a=1&b=2, /page.html?a=1#section, page.html?a=1
// (normalised to /page.html?a=1). Everything else -> null.
const DEEP_LINK_RE =
  /^\/?([A-Za-z0-9._~%-]+(?:\/[A-Za-z0-9._~%-]+)*)(\?[A-Za-z0-9._~%=&+\/-]*)?(#[A-Za-z0-9._~%=&+\/-]*)?$/;

function validateDeepLink(link) {
  if (link == null || link === '') return null;
  const raw = String(link).trim();
  if (!raw || raw.length > 500) return null;
  if (/[\s\\<>"']/.test(raw)) return null;
  if (raw.startsWith('//') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) return null;
  const match = DEEP_LINK_RE.exec(raw);
  if (!match) return null;
  const path = match[1];
  // No traversal, including percent-encoded dots/slashes.
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch (e) { return null; }
  if (decoded.split('/').some(seg => seg === '..' || seg === '.')) return null;
  if (/%2f|%5c/i.test(raw)) return null;
  return '/' + path + (match[2] || '') + (match[3] || '');
}

/** Build a validated deep link: buildLink('results-ready.html', { patientId, visitId }) */
function buildLink(page, params) {
  // encodeURIComponent leaves ! ' ( ) * unescaped, but the deep-link
  // validator (and the frontend link check) reject them — generated
  // order ids embed the item name, e.g. "...-Full Blood Count (FBC)-x",
  // which silently dropped the whole result-ready link. Encode them too.
  const enc = s => encodeURIComponent(String(s))
    .replace(/[!()'*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const query = Object.entries(params || {})
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => enc(k) + '=' + enc(v))
    .join('&');
  return validateDeepLink(String(page || '') + (query ? '?' + query : ''));
}

// ---- dedupe keys ------------------------------------------------------
// Keys are matched inside meta_json, so keep them to a safe alphabet
// (letters, digits and : . _ / -) — anything else becomes '-'.
function sanitizeDedupeKey(key) {
  if (key == null || key === '') return null;
  const clean = String(key).replace(/[^A-Za-z0-9:._\/-]/g, '-').slice(0, 300);
  return clean || null;
}

/** Stable short hash for keying a SET (e.g. the new order ids of a visit). */
function hashKey(parts) {
  const joined = (Array.isArray(parts) ? parts : [parts])
    .map(p => String(p == null ? '' : p)).join('|');
  return crypto.createHash('sha256').update(joined).digest('hex').slice(0, 16);
}

function likeEscape(v) { return String(v).replace(/[\\%_]/g, c => '\\' + c); }

async function alreadyNotified(staffId, dedupeKey) {
  const rows = await db.prepare(
    "SELECT meta_json FROM notifications WHERE staff_id = ? AND meta_json LIKE ? ESCAPE '\\'"
  ).all(staffId, '%"dedupeKey":"' + likeEscape(dedupeKey) + '"%');
  return rows.some(row => {
    try { return JSON.parse(row.meta_json || '{}').dedupeKey === dedupeKey; }
    catch (e) { return false; }
  });
}

// ---- core send ---------------------------------------------------------
async function send(req, recipients, note) {
  const result = { sent: 0, skippedDuplicates: 0, recipientIds: [] };
  try {
    const n = note || {};
    const dedupeKey = sanitizeDedupeKey(
      n.dedupeKey || (n.meta && n.meta.dedupeKey));
    const link = validateDeepLink(n.link);
    if (n.link && !link) {
      console.warn('[notify] dropped invalid deep link:', String(n.link).slice(0, 120));
    }
    const actorId = req && req.user ? req.user.id : null;
    const excludeActor = n.excludeActor !== false && !n.includeActor;

    const seen = new Set();
    const targets = [];
    for (const person of recipients || []) {
      if (!person || !person.id || !person.name) continue;
      if (seen.has(person.id)) continue;
      seen.add(person.id);
      if (excludeActor && actorId && person.id === actorId) continue;
      targets.push(person);
    }

    const at = nowIso();
    for (const person of targets) {
      if (dedupeKey && await alreadyNotified(person.id, dedupeKey)) {
        result.skippedDuplicates++;
        continue;
      }
      await db.prepare(`
        INSERT INTO notifications (id, staff_id, staff_name, kind, type, title, body, link, icon, read, at, meta_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run('NOTIF-' + crypto.randomUUID().slice(0, 12), person.id, person.name,
        n.kind || 'generic', n.type || 'info',
        String(n.title || 'Notification').slice(0, 200),
        String(n.body || '').slice(0, 2000),
        link,
        n.icon || '🔔', at,
        JSON.stringify(Object.assign({}, n.meta || {},
          dedupeKey ? { dedupeKey } : {},
          { staffId: person.id, targetRole: person.role || null })));
      result.sent++;
      result.recipientIds.push(person.id);
    }

    // One audit event per notification batch (not per recipient, and
    // not when every recipient was a duplicate — a re-save stays quiet).
    if (result.sent > 0) {
      await writeAudit(req, n.auditEvent || 'notification.sent', {
        entity: n.entity || 'notification',
        entityId: n.entityId || dedupeKey || '',
        patientId: n.patientId || (n.meta && n.meta.patientId) || '',
        patientName: n.patientName || '',
        visitId: n.visitId || (n.meta && n.meta.visitId) || '',
        after: {
          kind: n.kind || 'generic',
          event: (n.meta && n.meta.event) || null,
          title: String(n.title || 'Notification').slice(0, 200),
          link,
          dedupeKey,
          recipients: result.recipientIds,
          sent: result.sent,
          skippedDuplicates: result.skippedDuplicates
        },
        note: 'Notified ' + result.sent + ' staff: ' +
          String(n.title || 'Notification').slice(0, 200)
      });
    }
    return result;
  } catch (e) {
    console.warn('[notify] notification failed:', e.message);
    return result;
  }
}

// v8.9.15: custom-role staff receive role notifications when their
// custom role's effective base roles (from ticked permissions) include
// a target role — a lab-like custom role hears scientist events, a
// reception-like one hears receptionist events. The sidebar tick list
// still restricts: when the person has an effective tick list and the
// notification's deep-link page is a catalogue sidebar page that is not
// ticked, the notification is not sent (no leaking work they cannot
// open). Dashboard/My Account are always visible. Main-role recipients
// are unchanged.
function linkPageOf(link) {
  const valid = validateDeepLink(link);
  if (!valid) return null;
  return valid.slice(1).split(/[?#]/)[0];
}

async function customRoleRecipients(roleList, note) {
  let rows = [];
  try {
    rows = await db.prepare(
      "SELECT id, name, role, sidebar_permissions_json FROM staff " +
      "WHERE role LIKE 'custom:%' AND status = 'active'"
    ).all();
  } catch (e) { return []; }
  const page = linkPageOf(note && note.link);
  const pageInCatalogue = page && sidebarPagesUtil.SIDEBAR_HREFS.includes(page);
  const out = [];
  for (const row of rows) {
    await customRoles.attachCustomRole(db, row);
    const eff = Array.isArray(row.effectiveRoles) ? row.effectiveRoles : [];
    if (!roleList.some(r => eff.includes(r))) continue;
    if (pageInCatalogue && Array.isArray(row.sidebarPages) &&
        page !== 'dashboard.html' && page !== 'my-account.html' &&
        !row.sidebarPages.includes(page)) continue;
    out.push({ id: row.id, name: row.name, role: row.role });
  }
  return out;
}

/** Notify every active staff member in the given roles. */
async function notifyRoles(req, roles, note) {
  try {
    const roleList = (Array.isArray(roles) ? roles : [roles]).filter(Boolean);
    // v8.9.32: lab work pings the Lab Manager too.
    if (roleList.includes('scientist') && !roleList.includes('lab_manager')) {
      roleList.push('lab_manager');
    }
    if (!roleList.length) return { sent: 0, skippedDuplicates: 0, recipientIds: [] };
    const marks = roleList.map(() => '?').join(',');
    let staff = await db.prepare(
      "SELECT id, name, role FROM staff WHERE role IN (" + marks + ") AND status = 'active'"
    ).all(...roleList);
    staff = staff.concat(await customRoleRecipients(roleList, note));
    if (note && Array.isArray(note.onlyStaffIds)) {
      const only = new Set(note.onlyStaffIds);
      staff = staff.filter(person => only.has(person.id));
    }
    return await send(req, staff, note);
  } catch (e) {
    console.warn('[notify] notifyRoles failed:', e.message);
    return { sent: 0, skippedDuplicates: 0, recipientIds: [] };
  }
}

/** Notify specific staff by id (strings or { id } objects); inactive skipped. */
async function notifyStaff(req, staff, note) {
  try {
    const ids = (Array.isArray(staff) ? staff : [staff])
      .map(person => (person && typeof person === 'object' ? person.id : person))
      .filter(Boolean);
    if (!ids.length) return { sent: 0, skippedDuplicates: 0, recipientIds: [] };
    const marks = ids.map(() => '?').join(',');
    const rows = await db.prepare(
      "SELECT id, name, role, sidebar_permissions_json FROM staff WHERE id IN (" + marks + ") AND status = 'active'"
    ).all(...ids);
    // v8.9.16: a custom-role person is only pinged about a page their
    // sidebar tick list lets them open (same rule as notifyRoles).
    const page = linkPageOf(note && note.link);
    const pageInCatalogue = page && sidebarPagesUtil.SIDEBAR_HREFS.includes(page);
    const targets = [];
    for (const row of rows) {
      if (String(row.role || '').startsWith('custom:') && pageInCatalogue &&
          page !== 'dashboard.html' && page !== 'my-account.html') {
        await customRoles.attachCustomRole(db, row);
        if (Array.isArray(row.sidebarPages) && !row.sidebarPages.includes(page)) continue;
      }
      targets.push(row);
    }
    return await send(req, targets, note);
  } catch (e) {
    console.warn('[notify] notifyStaff failed:', e.message);
    return { sent: 0, skippedDuplicates: 0, recipientIds: [] };
  }
}

module.exports = {
  notifyRoles, notifyStaff, validateDeepLink, buildLink,
  sanitizeDedupeKey, hashKey
};
