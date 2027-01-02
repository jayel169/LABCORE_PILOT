// utils/stock-notifications.js — v8.9.52 stock bell notifications.
//
// Stock used to be silent in the bell: a request waited for an admin
// who might never open Stock Requests, and the requester never heard
// the decision. Now, through the central notify layer (staff_id-keyed,
// deduped, deep-linked, best-effort — never blocks the stock action):
//
//   request created        -> every approver (admins; approving is
//                             admin-only in routes/stock-requests.js,
//                             admins cover all departments, plus
//                             custom roles whose effective roles
//                             include admin)
//   approved/rejected/
//   fulfilled              -> the requester (by staff id)
//   low stock / expiry     -> that department's staff + admins only
//                             (department-scoped: another department's
//                             staff never hear about it), deduped to
//                             one bell per item per day per person so
//                             the summary sweep and stock movements
//                             cannot spam the bell.
'use strict';

const db = require('../db');
const stock = require('./stock');
const { notifyStaff, buildLink } = require('./notify');
const customRoles = require('./custom-roles');

function rolesForDepartment(department) {
  return Object.keys(stock.DEPT_BY_ROLE)
    .filter(role => stock.DEPT_BY_ROLE[role] === department);
}

async function activeStaff() {
  return db.prepare(
    "SELECT id, name, role, department, sidebar_permissions_json FROM staff " +
    "WHERE status = 'active' AND deleted_at IS NULL").all();
}

/** Approvers: literal admins + custom roles with effective admin. */
async function approverIds() {
  const ids = [];
  for (const row of await activeStaff()) {
    if (row.role === 'admin') { ids.push(row.id); continue; }
    if (String(row.role || '').startsWith('custom:')) {
      await customRoles.attachCustomRole(db, row);
      if (Array.isArray(row.effectiveRoles) &&
          row.effectiveRoles.includes('admin')) ids.push(row.id);
    }
  }
  return ids;
}

/**
 * Department-scoped recipients for low-stock/expiry: admins (all
 * departments) + staff whose role belongs to the department. Custom
 * roles count only when their effective roles belong to the
 * department AND their recorded department is that department or
 * unset — a Sonography custom account never hears Laboratory stock.
 */
async function departmentRecipientIds(department) {
  const deptRoles = rolesForDepartment(department);
  const ids = [];
  for (const row of await activeStaff()) {
    if (row.role === 'admin') { ids.push(row.id); continue; }
    if (stock.DEPT_BY_ROLE[row.role] === department) { ids.push(row.id); continue; }
    if (String(row.role || '').startsWith('custom:')) {
      const ownDept = String(row.department || '').trim();
      if (ownDept && ownDept !== department) continue;
      await customRoles.attachCustomRole(db, row);
      const eff = Array.isArray(row.effectiveRoles) ? row.effectiveRoles : [];
      if (eff.includes('admin') || eff.some(r => deptRoles.includes(r))) {
        ids.push(row.id);
      }
    }
  }
  return ids;
}

function requestLabel(r) {
  return r.quantity + ' ' + (r.unit || 'pcs') + ' x ' + r.item_name +
    ' (' + r.department + ')';
}

/** A stock request was created: bell every approver (not the actor). */
async function notifyStockRequestCreated(req, request) {
  try {
    return await notifyStaff(req, await approverIds(), {
      kind: 'stock_request',
      type: request.urgency === 'urgent' ? 'warning' : 'info',
      icon: '📦',
      title: 'Stock request: ' + request.item_name,
      body: (request.requested_by_name || 'A staff member') + ' requested ' +
        requestLabel(request) +
        (request.urgency === 'urgent' ? ' — marked URGENT' : '') +
        '. Approve, reject or fulfil it in Stock Requests.',
      link: buildLink('stock-requests.html', {
        department: request.department, requestId: request.id
      }),
      dedupeKey: 'stock-request-created:' + request.id,
      auditEvent: 'stock_request.notified',
      entity: 'stock_request',
      entityId: request.id,
      meta: { event: 'stock_request.created', department: request.department,
        requestId: request.id, urgency: request.urgency || 'normal' }
    });
  } catch (e) {
    console.warn('[stock-notify] created failed:', e.message);
    return { sent: 0, skippedDuplicates: 0, recipientIds: [] };
  }
}

/** Approved / rejected / fulfilled: bell the requester by staff id. */
async function notifyStockRequestDecided(req, request, status, adminNote) {
  try {
    if (!request || !request.requested_by_id) {
      return { sent: 0, skippedDuplicates: 0, recipientIds: [] };
    }
    const wording = {
      approved: ['Stock request approved', 'success', '✅',
        'Your stock request was approved. It will be fulfilled from ' +
          request.department + ' stock.'],
      rejected: ['Stock request rejected', 'warning', '❌',
        'Your stock request was rejected.'],
      fulfilled: ['Stock request fulfilled', 'success', '📦',
        'Your stock request was fulfilled and deducted from ' +
          request.department + ' stock.']
    }[status];
    if (!wording) return { sent: 0, skippedDuplicates: 0, recipientIds: [] };
    return await notifyStaff(req, [request.requested_by_id], {
      kind: 'stock_request_' + status,
      type: wording[1],
      icon: wording[2],
      title: wording[0] + ': ' + request.item_name,
      body: wording[3] + ' (' + requestLabel(request) + ')' +
        (adminNote ? ' Admin note: ' + String(adminNote).slice(0, 300) : ''),
      link: buildLink('stock-requests.html', {
        department: request.department, requestId: request.id
      }),
      dedupeKey: 'stock-request-' + status + ':' + request.id,
      // The requester hears the outcome even when they are also the
      // admin who decided it.
      includeActor: true,
      auditEvent: 'stock_request.notified',
      entity: 'stock_request',
      entityId: request.id,
      meta: { event: 'stock_request.' + status, department: request.department,
        requestId: request.id }
    });
  } catch (e) {
    console.warn('[stock-notify] decided failed:', e.message);
    return { sent: 0, skippedDuplicates: 0, recipientIds: [] };
  }
}

/**
 * Low-stock / expiry bells for the given stock_items rows (existing
 * utils/stock rules: isLowStock at-or-below min level; expiryStatus
 * expired/expiring_soon within the warning window, quantity > 0).
 * Deduped per item per day, so calling this from stock movements and
 * from the summary sweep is safe. Best-effort; returns counts.
 */
async function notifyStockWarnings(req, items) {
  const result = { low: 0, expiry: 0 };
  try {
    const today = stock.todayIso();
    const rows = (Array.isArray(items) ? items : [items])
      .filter(r => r && Number(r.active) !== 0 &&
        (stock.isLowStock(r.quantity, r.min_level) ||
          (Number(r.quantity) > 0 &&
            ['expired', 'expiring_soon'].includes(
              stock.expiryStatus(r.expiry_date, today)))))
      .slice(0, 200);
    const recipientsByDept = new Map();
    async function recipients(department) {
      if (!recipientsByDept.has(department)) {
        recipientsByDept.set(department,
          await departmentRecipientIds(department));
      }
      return recipientsByDept.get(department);
    }
    for (const item of rows) {
      const link = buildLink('stock.html', {
        department: item.department, itemId: item.id
      });
      if (stock.isLowStock(item.quantity, item.min_level)) {
        const sent = await notifyStaff(req, await recipients(item.department), {
          kind: 'stock_low',
          type: 'warning',
          icon: '⚠',
          title: 'Low stock: ' + item.name,
          body: item.name + ' (' + item.department + ') is at ' +
            item.quantity + ' ' + (item.unit || 'pcs') +
            ', at or below the minimum level of ' + item.min_level +
            '. Raise a stock request if more is needed.',
          link,
          dedupeKey: 'stock-low:' + item.id + ':' + today,
          includeActor: true,
          auditEvent: 'stock.low_notified',
          entity: 'stock_item',
          entityId: item.id,
          meta: { event: 'stock.low', department: item.department,
            itemId: item.id, quantity: Number(item.quantity),
            minLevel: Number(item.min_level) }
        });
        result.low += sent.sent;
      }
      const expiry = stock.expiryStatus(item.expiry_date, today);
      if (Number(item.quantity) > 0 &&
          (expiry === 'expired' || expiry === 'expiring_soon')) {
        const sent = await notifyStaff(req, await recipients(item.department), {
          kind: expiry === 'expired' ? 'stock_expired' : 'stock_expiring_soon',
          type: expiry === 'expired' ? 'critical' : 'warning',
          icon: '⚠',
          title: (expiry === 'expired' ? 'Expired stock: ' : 'Stock expiring soon: ') +
            item.name,
          body: item.name + ' (' + item.department +
            (item.batch_number ? ', batch ' + item.batch_number : '') +
            ') ' + (expiry === 'expired' ? 'expired on ' : 'expires on ') +
            item.expiry_date + ' with ' + item.quantity + ' ' +
            (item.unit || 'pcs') + ' still in stock.',
          link,
          dedupeKey: 'stock-expiry:' + item.id + ':' + item.expiry_date +
            ':' + expiry + ':' + today,
          includeActor: true,
          auditEvent: 'stock.expiry_notified',
          entity: 'stock_item',
          entityId: item.id,
          meta: { event: 'stock.' + expiry, department: item.department,
            itemId: item.id, expiryDate: item.expiry_date }
        });
        result.expiry += sent.sent;
      }
    }
  } catch (e) {
    console.warn('[stock-notify] warnings failed:', e.message);
  }
  return result;
}

module.exports = {
  notifyStockRequestCreated,
  notifyStockRequestDecided,
  notifyStockWarnings,
  approverIds,
  departmentRecipientIds
};
