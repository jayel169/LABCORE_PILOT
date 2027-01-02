// utils/professional-title.js — v8.9.35 (Jacob: MLS title for the
// lab scientists who validate results).
//
// Storage model on staff.professional_title:
//   NULL  = use the role default (Lab Scientist / Lab Manager -> MLS,
//           every other role, custom roles included -> no title)
//   ''    = an admin explicitly cleared the title (show name only,
//           even for a Lab Scientist / Lab Manager)
//   value = the exact professional title an admin set for this person
//           (the only way a custom-role validator gets a title)
//
// orders.validated_by stays the plain staff name (analytics, four-eyes
// and audit matching depend on it). The title snapshot taken at
// validation time rides in data_json as validatedById /
// validatedByTitle / validatedByDisplay; historical orders without a
// snapshot resolve the validator's CURRENT staff title by id, then by
// unique name match.

const MLS_ROLES = new Set(['scientist', 'lab_manager']);

function normalizeProfessionalTitle(value) {
  if (value == null) return null;
  let title = String(value).replace(/\s+/g, ' ').trim();
  // "M.L.S." / "mls" / "MLS." all mean the title Jacob asked for.
  if (/^m\.?l\.?s\.?$/i.test(title)) return 'MLS';
  title = title.replace(/[\s,;]+$/, '').trim();
  return title;
}

function validateProfessionalTitle(value) {
  // Returns { title } (null = role default, '' = cleared) or { error }.
  if (value === undefined || value === null) return { title: null };
  if (typeof value !== 'string') {
    return { error: 'invalid_professional_title',
      message: 'Professional title must be text, for example MLS.' };
  }
  const title = normalizeProfessionalTitle(value);
  if (title.length > 40) {
    return { error: 'invalid_professional_title',
      message: 'Professional title is too long (40 characters maximum), for example MLS.' };
  }
  if (title && !/^[A-Za-z0-9][A-Za-z0-9 .,&()/-]*$/.test(title)) {
    return { error: 'invalid_professional_title',
      message: 'Professional title may use letters, numbers, spaces and . , & ( ) / - only, for example MLS.' };
  }
  return { title };
}

function defaultTitleForRole(role) {
  return MLS_ROLES.has(String(role || '')) ? 'MLS' : '';
}

function effectiveProfessionalTitle(staff) {
  if (!staff) return '';
  const stored = staff.professional_title !== undefined
    ? staff.professional_title : staff.professionalTitle;
  if (stored === null || stored === undefined) {
    return defaultTitleForRole(staff.role);
  }
  return normalizeProfessionalTitle(stored) || '';
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// "Ama Owusu" + "MLS" -> "Ama Owusu, MLS". Never duplicates a title
// the name already carries ("Ama Owusu, MLS", "Ama Owusu MLS",
// "Ama Owusu, M.L.S." all stay single).
function formatNameWithTitle(name, title) {
  const cleanName = String(name || '').replace(/\s+/g, ' ').trim();
  const cleanTitle = normalizeProfessionalTitle(title) || '';
  if (!cleanName) return cleanTitle;
  if (!cleanTitle) return cleanName;
  const titlePattern = cleanTitle === 'MLS'
    ? 'M\\.?L\\.?S\\.?' : escapeRegExp(cleanTitle);
  const already = new RegExp(
    '(?:,|\\s)\\s*' + titlePattern + '\\.?\\s*$', 'i');
  if (already.test(cleanName)) {
    // Normalise an existing MLS suffix to the exact requested form.
    if (cleanTitle === 'MLS') {
      return cleanName.replace(
        /(?:,|\s)\s*M\.?L\.?S\.?\s*$/i, ', MLS');
    }
    return cleanName;
  }
  return cleanName + ', ' + cleanTitle;
}

function displayNameForStaff(staff) {
  if (!staff) return '';
  return formatNameWithTitle(staff.name, effectiveProfessionalTitle(staff));
}

// Snapshot fields stamped on an order at validation time.
function validatorSnapshot(staff) {
  const title = effectiveProfessionalTitle(staff);
  return {
    validatedById: staff && staff.id ? staff.id : null,
    validatedByTitle: title,
    validatedByDisplay: formatNameWithTitle(staff && staff.name, title)
  };
}

// v8.9.47 (Jacob): Performed By = who typed/submitted for validation.
// Snapshot name/title/date at submission so later renames, title edits
// or account deletion never rewrite a signed report.
function performerSnapshot(staff, at) {
  const title = effectiveProfessionalTitle(staff);
  return {
    performedBy: staff && staff.name ? staff.name : null,
    performedById: staff && staff.id ? staff.id : null,
    performedByTitle: title,
    performedByDisplay: formatNameWithTitle(staff && staff.name, title),
    performedAt: at || new Date().toISOString()
  };
}
function clearPerformerSnapshot(order) {
  if (!order) return order;
  order.performedBy = null; order.performedById = null;
  order.performedByTitle = null; order.performedByDisplay = null;
  order.performedAt = null;
  return order;
}
// Legacy fallback: submittedBy (then enteredBy) is reliable evidence of
// who performed; never guess the validator as performer. Unknown ->
// performedBy stays null and the left sign-off side is left blank.
function enrichPerformerTitle(order, index) {
  if (!order || typeof order !== 'object') return order;
  if (!order.performedBy) {
    order.performedBy = order.submittedBy || order.enteredBy || null;
    order.performedById = order.performedById || order.submittedById || order.enteredById || null;
    order.performedAt = order.performedAt || order.submittedAt || order.enteredAt || null;
  }
  if (!order.performedBy) {
    if (order.performedByDisplay === undefined) order.performedByDisplay = null;
    if (order.performedByTitle === undefined) order.performedByTitle = null;
    return order;
  }
  if (order.performedByDisplay) return order;
  let title = null;
  if (order.performedByTitle !== undefined && order.performedByTitle !== null) {
    title = normalizeProfessionalTitle(order.performedByTitle) || '';
  } else if (index) {
    let staff = null;
    if (order.performedById && index.byId.has(String(order.performedById))) {
      staff = index.byId.get(String(order.performedById));
    }
    if (!staff) {
      const key = String(order.performedBy).replace(/\s+/g, ' ').trim().toLowerCase();
      const matches = index.byName.get(key) || [];
      if (matches.length === 1) staff = matches[0];
      else if (matches.length > 1) {
        const titles = new Set(matches.map(effectiveProfessionalTitle));
        if (titles.size === 1) staff = matches[0];
      }
    }
    if (staff) title = effectiveProfessionalTitle(staff);
  }
  order.performedByTitle = title == null ? '' : title;
  order.performedByDisplay = formatNameWithTitle(order.performedBy, order.performedByTitle);
  return order;
}

function clearValidatorSnapshot(order) {
  if (!order) return order;
  order.validatedById = null;
  order.validatedByTitle = null;
  order.validatedByDisplay = null;
  return order;
}

// Index staff rows for historical resolution: by id, and by lower-case
// name only when the match is unambiguous for title purposes (one
// person, or several people who all resolve to the same title).
function staffTitleIndex(rows) {
  const byId = new Map();
  const byName = new Map();
  (rows || []).forEach(row => {
    if (!row) return;
    if (row.id) byId.set(String(row.id), row);
    const key = String(row.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!key) return;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(row);
  });
  return { byId, byName };
}

async function loadStaffTitleIndex(db) {
  try {
    const rows = await db.prepare(
      'SELECT id, name, role, professional_title FROM staff').all();
    return staffTitleIndex(rows);
  } catch (e) {
    // Column not migrated yet (very old database mid-upgrade): fall
    // back to role defaults so MLS still shows for lab validators.
    try {
      const rows = await db.prepare('SELECT id, name, role FROM staff').all();
      return staffTitleIndex(rows);
    } catch (e2) {
      return staffTitleIndex([]);
    }
  }
}

// Resolve validatedByTitle / validatedByDisplay on one order-shaped
// object. A validation-time snapshot wins; otherwise the validator's
// current staff title (by id, then unique name); otherwise the plain
// name unchanged (unknown/legacy validator, custom role with no title
// set, or a title an admin cleared).
function enrichValidatorTitle(order, index) {
  if (!order || typeof order !== 'object') return order;
  enrichPerformerTitle(order, index);
  // Internal amendment history carries its own before/after validator
  // snapshots; resolve those too (patient print stays clean-final).
  if (Array.isArray(order.amendments)) {
    order.amendments.forEach(amend => {
      if (amend && amend.before) enrichValidatorTitle(amend.before, index);
      if (amend && amend.after) enrichValidatorTitle(amend.after, index);
    });
  }
  if (order.previousValidation) {
    enrichValidatorTitle(order.previousValidation, index);
  }
  const name = order.validatedBy || order.validated_by || null;
  if (!name) {
    if (order.validatedByDisplay === undefined) order.validatedByDisplay = null;
    if (order.validatedByTitle === undefined) order.validatedByTitle = null;
    return order;
  }
  if (order.validatedByDisplay) {
    // Snapshot display already present; still normalise a possible
    // duplicate MLS suffix from older/manual data.
    order.validatedByDisplay = formatNameWithTitle(
      order.validatedByDisplay,
      order.validatedByTitle != null ? order.validatedByTitle : '');
    if (order.validatedByTitle === undefined) {
      order.validatedByTitle = /,\s*MLS$/i.test(order.validatedByDisplay)
        ? 'MLS' : '';
    }
    return order;
  }
  let title = null;
  if (order.validatedByTitle !== undefined && order.validatedByTitle !== null) {
    title = normalizeProfessionalTitle(order.validatedByTitle) || '';
  } else if (index) {
    let staff = null;
    const id = order.validatedById || order.validated_by_id;
    if (id && index.byId.has(String(id))) staff = index.byId.get(String(id));
    if (!staff) {
      const key = String(name).replace(/\s+/g, ' ').trim().toLowerCase();
      const matches = index.byName.get(key) || [];
      if (matches.length === 1) staff = matches[0];
      else if (matches.length > 1) {
        const titles = new Set(matches.map(effectiveProfessionalTitle));
        if (titles.size === 1) staff = matches[0];
      }
    }
    if (staff) title = effectiveProfessionalTitle(staff);
  }
  order.validatedByTitle = title == null ? '' : title;
  order.validatedByDisplay = formatNameWithTitle(name, order.validatedByTitle);
  return order;
}

function enrichOrdersValidatorTitles(orders, index) {
  (orders || []).forEach(order => enrichValidatorTitle(order, index));
  return orders;
}

// Patient DTOs nest orders under encounters (and sometimes a flat
// orders list); enrich every nested validator in place.
function enrichPatientValidatorTitles(patient, index) {
  if (!patient || typeof patient !== 'object') return patient;
  enrichOrdersValidatorTitles(patient.orders, index);
  [].concat(patient.encounters || [], patient.visits || []).forEach(enc => {
    if (enc) enrichOrdersValidatorTitles(enc.orders, index);
  });
  return patient;
}

module.exports = {
  MLS_ROLES,
  normalizeProfessionalTitle,
  validateProfessionalTitle,
  defaultTitleForRole,
  effectiveProfessionalTitle,
  formatNameWithTitle,
  displayNameForStaff,
  validatorSnapshot,
  performerSnapshot,
  clearPerformerSnapshot,
  enrichPerformerTitle,
  clearValidatorSnapshot,
  staffTitleIndex,
  loadStaffTitleIndex,
  enrichValidatorTitle,
  enrichOrdersValidatorTitles,
  enrichPatientValidatorTitles
};
