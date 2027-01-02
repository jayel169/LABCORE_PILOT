/* Extracted verbatim from patient-registration.html inline <script> (v2, 2026-12-23).
   Loaded as a classic script at the same position, so execution order
   and global scope are unchanged. */

/* =========================================================
   DATA & CONFIGURATION
========================================================= */


var departments = {};
var clinicianDirectory = [];
var clinicianDirectoryPromise = null;

function loadClinicianDirectory() {
  if (clinicianDirectoryPromise) return clinicianDirectoryPromise;
  clinicianDirectoryPromise = window.lcApiGetStaffDirectory().then(function (staff) {
    if (!Array.isArray(staff)) throw new Error('The staff directory response was invalid.');
    clinicianDirectory = staff;
    departments = {};
    staff.filter(function (member) { return member.role === 'doctor' && member.department; })
      .forEach(function (doctor) {
        if (!departments[doctor.department]) departments[doctor.department] = [];
        departments[doctor.department].push(doctor);
      });
    populateDepartmentOptions('np');
    populateDepartmentOptions('enc');
    populateAdmissionStaffOptions();
    return staff;
  }).catch(function (error) {
    clinicianDirectoryPromise = null;
    console.error('Unable to load saved clinician accounts:', error);
    showToast('Could not load saved clinician accounts. Please retry before assigning staff.', 'error');
    throw error;
  });
  return clinicianDirectoryPromise;
}

function populateDepartmentOptions(prefix) {
  var select = document.getElementById(prefix + '_department');
  if (!select) return;
  var current = select.value;
  select.innerHTML = '<option value="">Select department…</option>';
  Object.keys(departments).sort().forEach(function (name) {
    var option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    select.appendChild(option);
  });
  if (current && departments[current]) select.value = current;
}

function populateAdmissionStaffOptions() {
  ['doctor', 'nurse'].forEach(function (role) {
    var select = document.getElementById('np_attendingDoctor');
    if (role === 'nurse') select = document.getElementById('np_primaryNurse');
    if (!select) return;
    select.innerHTML = '<option value="">Select saved ' + role + '…</option>';
    clinicianDirectory.filter(function (staff) { return staff.role === role; })
      .forEach(function (staff) {
        var option = document.createElement('option');
        option.value = staff.id;
        option.textContent = staff.name + (staff.department ? ' · ' + staff.department : '');
        select.appendChild(option);
      });
  });
}

var serviceOptions = [
  // Diagnostic centre: only lab and imaging visit types
  { id: "Laboratory", icon: "Lab", name: "Laboratory", desc: "Sample / Tests" },
  { id: "Radiographer", icon: "X-ray", name: "Radiographer", desc: "X-ray / CT / MRI / Mammogram" },
  { id: "Sonographer", icon: "US", name: "Sonographer", desc: "Ultrasound / Doppler / Echo" }
];

/* =========================================================
   LAB TEST CATALOGUE
========================================================= */
var configuredPanels = [];
try { configuredPanels = JSON.parse(localStorage.getItem("labcore_panels") || "null") || []; } catch (e) { configuredPanels = []; }
if (!configuredPanels.length) {
  try { configuredPanels = JSON.parse(localStorage.getItem("lc_panels") || "[]"); } catch (e) { configuredPanels = []; }
}

var labCatalogue = [];
configuredPanels.forEach(function(p) {
  var panelName = p.name || p.code || "Panel";
  var panelCode = p.code || "";
  labCatalogue.push({
    name: panelName, code: panelCode, panel: panelName, kind: "panel",
    label: panelName + (panelCode ? " (" + panelCode + ")" : "") + " · Panel"
  });
  (p.tests || []).forEach(function(t) {
    if (!t || !t.name) return;
    labCatalogue.push({
      name: t.name, code: t.code || "", panel: panelName, kind: "test",
      label: t.name + " — " + panelName
    });
  });
});

if (labCatalogue.length === 0) {
  var fallback = [
    { name: "Full Blood Count", code: "FBC", kind: "panel" },
    { name: "Liver Function Test", code: "LFT", kind: "panel" },
    { name: "Renal Function Test", code: "RFT", kind: "panel" },
    { name: "Lipid Profile", code: "LIP", kind: "panel" },
    { name: "Malaria RDT", code: "MRDT", kind: "test" },
    { name: "Blood Glucose (RBS)", code: "RBS", kind: "test" },
    { name: "HbA1c", code: "HBA1C", kind: "test" },
    { name: "Urinalysis", code: "URINE", kind: "panel" },
    { name: "HIV Screening", code: "HIV", kind: "test" },
    { name: "HBsAg", code: "HBSAG", kind: "test" },
    { name: "HCV", code: "HCV", kind: "test" }
  ];
  labCatalogue = fallback.map(function(f) {
    return {
      name: f.name,
      code: f.code,
      panel: f.name,
      kind: f.kind,
      label: f.name + (f.kind === "panel" ? " · Panel" : ""),
      source: "fallback"
    };
  });
}

async function syncLabCatalogueFromServer() {
  if (!window.lcApiFetch) return;
  try {
    var panels = await window.lcApiFetch('/config/panels');
    if (!Array.isArray(panels) || !panels.length) return;
    localStorage.setItem('labcore_panels', JSON.stringify(panels));
    labCatalogue = [];
    panels.forEach(function (panel) {
      var panelName = panel.name || panel.code || 'Panel';
      var panelCode = panel.code || '';
      labCatalogue.push({
        name: panelName, code: panelCode, panel: panelName, kind: 'panel',
        label: panelName + (panelCode ? ' (' + panelCode + ')' : '') + ' · Panel'
      });
      (panel.tests || []).forEach(function (test) {
        if (!test || !test.name) return;
        labCatalogue.push({
          name: test.name, code: test.code || '', panel: panelName, kind: 'test',
          label: test.name + ' — ' + panelName
        });
      });
    });
  } catch (error) {
    console.warn('[patient-registration] could not sync configured panels:', error.message);
  }
}

syncLabCatalogueFromServer();

function isLabType(t) {
  var s = String(t || '').toLowerCase().replace(/[^a-z]/g, '');
  // Accept common misspellings: labopratory, laborator, lab, labs
  return s === 'laboratory' || s === 'lab' || s === 'labs' ||
         s.indexOf('laborat') === 0 || s.indexOf('labo') === 0;
}
function isImagingType(t) {
  var s = String(t || '').toLowerCase().replace(/[^a-z]/g, '');
  return s.indexOf('imag') === 0 || s.indexOf('radio') === 0 || s.indexOf('sono') === 0 ||
         s.indexOf('xray') >= 0 || s === 'scan' || s === 'ultrasound';
}


var selectedLabTests = { np: [], enc: [] };
var selectedImagingExams = { np: [], enc: [] };

/* =========================================================
   PATIENTS DATA
========================================================= */
var patients = window.lcMemPatientsOrNull() || [];

// Pull the freshest copy from the server in the background.
(async function refreshPatientsFromServer() {
  if (!window.lcApiGetPatients || !window.lcApiReady || !window.lcApiReady()) return;
  try {
    var serverPatients = await window.lcApiGetPatients();
    if (!Array.isArray(serverPatients)) return;

    // Merge strategy:
    //  - Server version wins for any patient that exists on both sides.
    //  - Local-only patients (created offline) stay local until pushed.
    var byId = {};
    serverPatients.forEach(function (p) { byId[p.id] = p; });
    // Never throw away work that has not reached the server yet.
    var unsentPatients = [];
    var others = [];
    patients.forEach(function (p) {
      var server = byId[p.id];
      if (!server) { byId[p.id] = p; unsentPatients.push(p); return; }
      if (p.createdAt && server.createdAt && p.createdAt !== server.createdAt &&
          String(p.fullName).toLowerCase() !== String(server.fullName).toLowerCase()) {
        others.push(p); unsentPatients.push(p); return; // different person, same number
      }
      server.encounters = server.encounters || [];
      (p.encounters || []).forEach(function (e) {
        var known = server.encounters.some(function (s) {
          return s.createdAt && e.createdAt ? s.createdAt === e.createdAt : s.visitId === e.visitId;
        });
        if (!known) {
          server.encounters.push(e);
          if (unsentPatients.indexOf(server) < 0) unsentPatients.push(server);
        }
      });
    });

    patients = Object.values(byId).concat(others);
    // Push only the patients the server has not seen — never the
    // whole loaded list (200 loaded vs the server's 100-per-save cap
    // used to reject the save and lose the new patient).
    if (unsentPatients.length) saveToStorage(unsentPatients).catch(function () {});
    patients.sort(function(a, b) {
      var da = new Date((a && (a.createdAt || a.created_at)) || 0).getTime();
      var db = new Date((b && (b.createdAt || b.created_at)) || 0).getTime();
      return db - da;
    });
    window.lcMemSetPatients(patients);

    if (typeof renderPatients === 'function') {
      try { renderPatients(); } catch (e) {}
    }
    if (typeof updateDashboardStats === 'function') {
      try { updateDashboardStats(); } catch (e) {}
    }
    console.log('[patients] refreshed from server:', serverPatients.length, 'records');
    // Deep link: patient-registration.html?profile=<patientId>
    // (e.g. "Open patient" recovery from the report window).
    try {
      var wanted = new URLSearchParams(window.location.search);
      var profileId = wanted.get('profile') || wanted.get('patientId') || wanted.get('focus');
      if (profileId && typeof openProfile === 'function' &&
          patients.some(function (x) { return x.id === profileId; })) {
        openProfile(profileId);
      }
    } catch (e) {}
  } catch (e) {
    console.warn('[patients] could not load from server:', e.message);
  }
})();

var selectedService = null;
/* =========================================================
   WARD / LOCATION / ADMISSION HANDLING
========================================================= */
function populateWardSelect() {
  var sel = document.getElementById('np_wardId');
  if (!sel) return;
  var wards = (window.lcWardCatalogue && window.lcWardCatalogue.wards) || [];
  sel.innerHTML = '<option value="">Select ward…</option>' +
    wards.map(function (w) {
      return '<option value="' + w.id + '">' + w.name + ' (' + w.beds + ' beds)</option>';
    }).join('');
}

function onLocationChange(prefix) {
  var loc = document.getElementById(prefix + '_locationType').value;
  var triageWrap = document.getElementById(prefix + '_triageWrap');
  var wardRow = document.getElementById(prefix + '_wardRow');
  var admissionRow = document.getElementById(prefix + '_admissionRow');
  var triageNoteWrap = document.getElementById(prefix + '_triageNoteWrap');

  var needsTriage = (loc === 'Emergency');
  var needsWard = (loc === 'Ward' || loc === 'ICU' || loc === 'HDU' || loc === 'Theatre' || loc === 'DayCase');

  if (triageWrap) triageWrap.style.display = needsTriage ? 'block' : 'none';
  if (triageNoteWrap) triageNoteWrap.style.display = needsTriage ? 'block' : 'none';
  if (wardRow) wardRow.style.display = needsWard ? 'grid' : 'none';
  if (admissionRow) admissionRow.style.display = needsWard ? 'grid' : 'none';

  if (needsWard && !document.getElementById(prefix + '_wardId').dataset.wired) {
    populateWardSelect();
    document.getElementById(prefix + '_wardId').dataset.wired = '1';
  }
}

// wire location on modal open
var _origOpenNewPatient = openNewPatientModal;
openNewPatientModal = function () {
  _origOpenNewPatient();
  var loc = document.getElementById('np_locationType');
  if (loc) loc.value = '';
  onLocationChange('np');
  resetRequestProgress('np');
};
var currentPatientForEncounter = null;
var currentProfilePatient = null;

/* =========================================================
   TOAST FUNCTION
========================================================= */
function showToast(message, type) {
  type = type || 'info';
  if (window.lcMessage) return window.lcMessage(message, type);
  var container = document.getElementById('toastContainer');
  var toast = document.createElement('div');
  toast.className = 'toast toast-' + type;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(function() {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(100%)';
    toast.style.transition = 'all 0.3s ease-out';
    setTimeout(function() { toast.remove(); }, 400);
  }, 4000);
}

/* =========================================================
   UTILITY FUNCTIONS
========================================================= */
function $(id) {
  return document.getElementById(id);
}


function toggleAgeMode(prefix) {
  var mode = document.getElementById(prefix + "_ageMode").value;
  var ageInput = document.getElementById(prefix + "_ageInput");
  var dobInput = document.getElementById(prefix + "_dob");
  var ageWrap = document.getElementById(prefix + "_ageWrap");
  if (mode === "age") {
    if (ageWrap) ageWrap.style.display = "flex"; else ageInput.style.display = "block";
    dobInput.style.display = "none";
    if (ageInput.value) ageToDob(prefix);
  } else {
    if (ageWrap) ageWrap.style.display = "none"; else ageInput.style.display = "none";
    dobInput.style.display = "block";
    if (dobInput.value) calcAge(prefix);
  }
}

function ageUnitLimits(unit) { return {days:47450,weeks:6778,months:1560,years:130}[unit] || 130; }
function subtractAge(value, unit) {
  var d = new Date(); d.setHours(0,0,0,0);
  if (unit === 'days') d.setDate(d.getDate() - value);
  else if (unit === 'weeks') d.setDate(d.getDate() - value * 7);
  else {
    var months = unit === 'years' ? value * 12 : value;
    var day = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() - months);
    var last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
  }
  return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
}
function ageToDob(prefix) {
  var ageVal = document.getElementById(prefix + "_ageInput").value;
  var unitEl = document.getElementById(prefix + "_ageUnit");
  var unit = unitEl ? unitEl.value : 'years';
  var age = Number(ageVal);
  if (ageVal === '' || !Number.isInteger(age) || age < 0 || age > ageUnitLimits(unit)) {
    document.getElementById(prefix + "_dob").value = "";
    document.getElementById(prefix + "_age").value = "";
    return false;
  }
  document.getElementById(prefix + "_dob").value = subtractAge(age, unit);
  document.getElementById(prefix + "_age").value = age + " " + (age === 1 ? unit.slice(0,-1) : unit);
  return true;
}
function calcAge(prefix) {
  var dob = $(prefix + "_dob").value;
  $(prefix + "_age").value = dob ? ageFromDob(dob) : "";
}
function ageFromDob(dob) {
  if (window.lcAgeDisplay) return window.lcAgeDisplay(dob);
  if (!dob) return "—";
  var birth = new Date(String(dob).slice(0,10) + 'T00:00:00');
  var today = new Date(); today.setHours(0,0,0,0);
  var days = Math.floor((today - birth) / 86400000);
  if (isNaN(days) || days < 0) return "—";
  if (days < 14) return days + (days === 1 ? " day" : " days");
  if (days < 60) { var w = Math.floor(days/7); return w + (w === 1 ? " week" : " weeks"); }
  var years = today.getFullYear() - birth.getFullYear();
  var months = today.getMonth() - birth.getMonth();
  if (today.getDate() < birth.getDate()) months--;
  if (months < 0) { years--; months += 12; }
  if (years < 2) { var m = years*12+months; return m + (m === 1 ? " month" : " months"); }
  return years + (years === 1 ? " year" : " years");
}
function patientAgeFields(prefix) {
  var mode = document.getElementById(prefix + "_ageMode");
  if (mode && mode.value === 'age') {
    return { ageValue: Number(document.getElementById(prefix + "_ageInput").value),
      ageUnit: document.getElementById(prefix + "_ageUnit").value, dob: document.getElementById(prefix + "_dob").value };
  }
  return { ageValue: null, ageUnit: null, dob: document.getElementById(prefix + "_dob").value };
}

function generatePatientId() {
  // Facility short code from Settings, neutral DC fallback
  var shortCode = "DC";
  try {
    if (window.lcSettings && typeof window.lcSettings.facilityShort === "function") {
      var s = window.lcSettings.facilityShort();
      if (s && s.trim()) shortCode = s.trim().toUpperCase();
    }
  } catch (e) {}
  // Sanitise: uppercase letters/digits only, max 8 chars
  shortCode = shortCode.replace(/[^A-Z0-9]/g, "").slice(0, 8) || "DC";

  // Date stamp: YYMMDD
  var d = new Date();
  var yy = String(d.getFullYear()).slice(-2);
  var mm = String(d.getMonth() + 1).padStart(2, "0");
  var dd = String(d.getDate()).padStart(2, "0");
  var datePart = yy + mm + dd;

  // Sequence resets each day: count how many patients were registered today
  var prefix = shortCode + "-" + datePart;
  var todayCount = 0;
  patients.forEach(function (p) {
    if (p.id && p.id.indexOf(prefix) === 0) {
      var seqStr = p.id.slice(prefix.length);
      var n = parseInt(seqStr, 10);
      if (!isNaN(n) && n > todayCount) todayCount = n;
    }
  });
  var next = todayCount + 1;
  var seqPadded = next < 1000 ? String(next).padStart(3, "0") : String(next);
  return prefix + seqPadded;
}

function generateEncounterId() {
  if (typeof window.lcGenerateEncounterId === 'function') {
    return window.lcGenerateEncounterId();
  }
  return "VIS-" + new Date().toISOString().slice(0, 10).replace(/-/g, "") + "-" +
    String(Math.floor(Math.random() * 9000) + 1000);
}

/* Save the changed patient(s) to the server. `changed` is one
   patient or an array; when omitted the whole loaded list is sent
   (chunked by lcApiSavePatients). Resolves only when the server
   confirms (or there is no server API); REJECTS on failure so
   callers never show a success toast for a save the server refused.
   The local copy is kept either way for offline recovery. */
function saveToStorage(changed) {
  window.lcMemSetPatients(patients);
  if (!window.lcApiSavePatients) return Promise.resolve({ ok: true, localOnly: true });
  var list = changed == null ? patients
    : (Array.isArray(changed) ? changed : [changed]);
  if (!list.length) return Promise.resolve({ ok: true, count: 0 });
  return window.lcApiSavePatients(list)
    .then(function (res) {
      console.log('[patients] synced to server:', res);
      return res;
    })
    .catch(function (err) {
      console.warn('[patients] server sync failed:', err.message);
      if (window.lcToast) {
        window.lcToast('NOT saved on the server: ' + err.message +
          ' The record is kept on this device only — fix the problem and save again.', 'error');
      }
      throw err;
    });
}

/* ---------- WhatsApp / email notification opt-ins ----------
   The checkboxes are stored on the patient record (whatsappOptIn /
   emailOptIn) and mirrored to the canonical opt-in endpoints, which are
   what the senders actually check. Only admin/reception/billing may call
   those endpoints; other roles keep the record flag for front desk to
   activate on the WhatsApp / Email Messages pages. */
function looksLikeEmailAddress(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());
}
/* v8.9.8 (Jacob): sonographer does not see DICOM viewer buttons.
   Their own ultrasound upload/report stays on sonographer.html. */
function dicomHiddenForUser() {
  return !!(window.lcIsSonographerOnly && window.lcIsSonographerOnly());
}
function notificationOptInRole() {
  var u = window.lcGetUser && window.lcGetUser();
  var r = u && (u.role || u.id);
  return ['admin', 'receptionist', 'billing'].indexOf(r) > -1;
}
function syncNotificationOptIns(patient, channels) {
  if (!patient || !patient.id || !window.lcApiFetch) return;
  channels = channels || {};
  if (!channels.whatsapp && !channels.email) return;
  if (!notificationOptInRole()) {
    if (patient.whatsappOptIn || patient.emailOptIn) {
      showToast('Notification opt-in saved on the patient record. Reception or admin must activate it on the WhatsApp / Email Messages page.', 'warning');
    }
    return;
  }
  if (channels.whatsapp) {
    window.lcApiFetch('/whatsapp/optins/' + encodeURIComponent(patient.id), {
      method: 'PUT',
      body: JSON.stringify({
        optedIn: !!patient.whatsappOptIn,
        // Opting out sends no phone: the server keeps the stored number
        // and an invalid mobile must never block an opt-out.
        phone: patient.whatsappOptIn ? (patient.mobile || '') : '',
        source: 'registration'
      })
    }).catch(function (e) {
      showToast('WhatsApp opt-in not saved: ' + ((e.data && e.data.message) || e.message) +
        ' — fix it on the WhatsApp Messages page.', 'warning');
    });
  }
  if (channels.email) {
    window.lcApiFetch('/email/optins/' + encodeURIComponent(patient.id), {
      method: 'PUT',
      body: JSON.stringify({
        optedIn: !!patient.emailOptIn,
        email: looksLikeEmailAddress(patient.email) ? patient.email.trim() : '',
        source: 'registration'
      })
    }).catch(function (e) {
      showToast('Email opt-in not saved: ' + ((e.data && e.data.message) || e.message) +
        ' — fix it on the Email Messages page.', 'warning');
    });
  }
}
function syncOptInsAfterSave(patient, channels, savedPromise) {
  if (!channels || (!channels.whatsapp && !channels.email)) return;
  if (savedPromise && typeof savedPromise.then === 'function') {
    savedPromise.then(function () {
      syncNotificationOptIns(patient, channels);
    }, function () {
      if (patient.whatsappOptIn || patient.emailOptIn) {
        showToast('Patient saved locally only, so the notification opt-in was not activated. Activate it on the WhatsApp / Email Messages page once the server is reachable.', 'warning');
      }
    });
  } else {
    syncNotificationOptIns(patient, channels);
  }
}
/* The opt-in endpoints are the source of truth (front desk may have
   changed them since registration); refresh the edit checkboxes. */
function refreshEditOptIns(patientId) {
  if (!notificationOptInRole() || !window.lcApiFetch) return;
  [
    ['/whatsapp/optins?search=', 'ep_whatsappOptIn'],
    ['/email/optins?search=', 'ep_emailOptIn']
  ].forEach(function (job) {
    window.lcApiFetch(job[0] + encodeURIComponent(patientId)).then(function (data) {
      var rows = (data && (data.patients || data.optins || data.items)) || [];
      var row = rows.find(function (r) { return r.patientId === patientId; });
      var modal = document.getElementById('editPatientModal');
      if (!row || !modal || modal.dataset.patientId !== patientId) return;
      var box = document.getElementById(job[1]);
      if (box) box.checked = !!row.optedIn;
    }).catch(function () {});
  });
}

function showPageAlert(msg, type, actionHtml) {
  type = type || 'success';
  var el = document.getElementById("pageAlert");
  if (!el) return;
  el.innerHTML = '<div class="alert alert-' + type + '" style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;">' +
    '<span style="flex:1;min-width:200px;">' + esc(msg) + '</span>' +
    (actionHtml || '') +
    (actionHtml
      ? '<button type="button" aria-label="Dismiss" onclick="document.getElementById(\'pageAlert\').innerHTML=\'\'" ' +
        'style="border:0;background:none;font-size:16px;line-height:1;cursor:pointer;color:inherit;padding:2px;">×</button>'
      : '') +
    '</div>';
  // An alert carrying an action (e.g. "Bill patient now") stays until the
  // user clicks it or dismisses it — it must not vanish mid-registration.
  if (!actionHtml) setTimeout(function() { el.innerHTML = ""; }, 8000);
}

/* ---------- Direct billing (v8.9.3) ----------
   Straight to the billing desk for one visit instead of the read-only
   billing-history modal. billing.html reads patientId/visitId, asks the
   server for a draft invoice and opens that bill prefilled. Every entry
   point keeps the lc-money gate, so roles that must not see money never
   see the button. */
function billingUrl(patientId, visitId) {
  var url = 'billing.html?patientId=' + encodeURIComponent(patientId || '');
  if (visitId) url += '&visitId=' + encodeURIComponent(visitId);
  return url;
}
function latestEncounter(patient) {
  var encs = ((patient && patient.encounters) || []).filter(function (e) {
    return e && e.status !== 'Deleted' && e.visitId;
  });
  return encs.length ? encs[encs.length - 1] : null;
}
function billNowButtonHtml(patientId, visitId, label, cls) {
  return '<a class="btn ' + (cls || 'btn-warning btn-sm') + ' lc-money" style="text-decoration:none;" href="' +
    esc(billingUrl(patientId, visitId)) + '">' + esc(label || '🧾 Bill patient now') + '</a>';
}

function showModalAlert(prefix, msg) {
  var el = $(prefix + "Alert");
  if (el) el.innerHTML = '<div class="alert alert-danger">' + esc(msg) + '</div>';
}

function esc(str) { return window.lcEsc ? window.lcEsc(str) : String(str || ''); }

function moneyOK() { return !window.lcCanSeeMoney || window.lcCanSeeMoney(); }
function formatMoney(n) {
  if (!moneyOK()) return "";
  return "GHS " + Number(n).toFixed(2);
}

function statusBadge(status) {
  var map = {
    "Waiting": "badge-warning",
    "In Progress": "badge-info",
    "Completed": "badge-success",
    "Cancelled": "badge-danger"
  };
  return '<span class="badge ' + (map[status] || "badge-secondary") + '">' + status + '</span>';
}

/* =========================================================
   DASHBOARD STATS
========================================================= */
function updateDashboardStats() {
  var total = patients.length;
  var active = 0, male = 0, female = 0, labOrders = 0, encounters = 0;

  patients.forEach(function (p) {
    var visibleEncounters = (p.encounters || []).filter(function (e) {
      return e.status !== "Deleted";
    });

    if (visibleEncounters.length > 0) {
      active++;
      encounters += visibleEncounters.length;
      visibleEncounters.forEach(function (e) {
        (e.orders || []).forEach(function (o) {
          if (isLabType(o.type)) labOrders++;
        });
      });
    }

    if (p.sex === "Male") male++;
    else if (p.sex === "Female") female++;
  });

  document.getElementById('statTotal').textContent = total;
  document.getElementById('statActive').textContent = active;
  document.getElementById('statLabOrders').textContent = labOrders;
  document.getElementById('statMale').textContent = male;
  document.getElementById('statFemale').textContent = female;
  document.getElementById('statEncounters').textContent = encounters;
}

/* =========================================================
   RENDER PATIENTS
========================================================= */
var currentFilter = 'all';

function renderPatients(list) {
  var baseList = list || patients.filter(function(p) { return p.status !== 'merged'; });
  list = baseList.slice().sort(function(a, b) {
    var da = new Date((a && (a.createdAt || a.created_at)) || 0).getTime();
    var db = new Date((b && (b.createdAt || b.created_at)) || 0).getTime();
    return db - da;
  });
  document.getElementById("patientCount").textContent = list.length + " patient" + (list.length !== 1 ? "s" : "");
  var tbody = document.getElementById("patientTable");
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty">No patients match the current filter.</td></tr>';
    return;
  }
  var html = '';
  list.forEach(function(p) {
    var last = p.encounters && p.encounters.length ? p.encounters[p.encounters.length - 1] : null;
    var lastText = last ? last.date + ' · ' + last.service : "No encounters";
    var hasOrders = p.encounters && p.encounters.some(function(e) { return (e.orders || []).length > 0; });
    html += '<tr>' +
      '<td><strong>' + p.id + '</strong></td>' +
      '<td><strong>' + esc(p.fullName) + '</strong></td>' +
      '<td>' + (p.dob || "—") + ' <span style="color:#5F5B75">(' + ageFromDob(p.dob) + ')</span></td>' +
      '<td>' + (p.sex || "—") + '</td>' +
      '<td>' + (p.mobile || "—") + '</td>' +
      '<td>' + lastText + '</td>' +
      '<td>' + (p.encounters ? p.encounters.length : 0) + '</td>' +
      '<td class="actions-cell">' +
      '<button class="btn btn-primary btn-sm" onclick="openEncounterModal(\'' + p.id + '\')">Open Encounter</button> ' +
      '<button class="btn btn-outline btn-sm" onclick="openProfile(\'' + p.id + '\')">View Patient</button> ' +
      '<button class="btn btn-outline btn-sm" onclick="openEditPatient(\'' + p.id + '\')">✏️ Edit</button> ' +
      billNowButtonHtml(p.id, (last && last.visitId) || '', '🧾 Billing') +
      '</td>' +
      '</tr>';
  });
  tbody.innerHTML = html;
  updateDashboardStats();
}

/* =========================================================
   FILTER PATIENTS
========================================================= */
function filterPatients() {
  var q = document.getElementById("searchInput").value.toLowerCase().trim();
  var field = document.getElementById("searchField").value;
  var fromDate = document.getElementById("fromDate").value;
  var toDate = document.getElementById("toDate").value;
  var filtered = patients.filter(function(p) { return p.status !== 'merged'; });
  
  if (currentFilter !== 'all') {
    if (currentFilter === 'active') {
      filtered = filtered.filter(function(p) { return p.encounters && p.encounters.length > 0; });
    } else if (currentFilter === 'lab') {
      filtered = filtered.filter(function(p) { return p.encounters && p.encounters.some(function(e) { return (e.orders || []).some(function(o) { return isLabType(o.type); }); }); });
    } else if (currentFilter === 'male') {
      filtered = filtered.filter(function(p) { return p.sex === "Male"; });
    } else if (currentFilter === 'female') {
      filtered = filtered.filter(function(p) { return p.sex === "Female"; });
    }
  }
  
  if (q) {
    filtered = filtered.filter(function(p) {
      var name = String(p.fullName || p.name || "").toLowerCase();
      var id = String(p.id || p.patientId || "").toLowerCase();
      var mobile = String(p.mobile || p.phone || "").toLowerCase();
      var nid = String(p.nationalId || "").toLowerCase();
      var hay = name + " " + id + " " + mobile + " " + nid;
      if (field === "name") hay = name;
      else if (field === "id" || field === "patientId") hay = id;
      else if (field === "mobile" || field === "phone") hay = mobile;
      else if (field === "nationalId") hay = nid;
      if (hay.indexOf(q) >= 0) return true;
      // similar / starts-with letters (e.g. "ama" matches "Amankwa")
      var tokens = name.split(/\s+/);
      for (var ti = 0; ti < tokens.length; ti++) {
        if (tokens[ti].indexOf(q) === 0) return true;
      }
      // light fuzzy on name only when query length >= 3
      if (q.length >= 3 && name) {
        var a = name.replace(/[^a-z0-9]/g, "").slice(0, 40);
        var b = q.replace(/[^a-z0-9]/g, "").slice(0, 40);
        if (!b) return false;
        var row = Array(b.length + 1).fill(0).map(function (_, i) { return i; });
        for (var j = 1; j <= a.length; j++) {
          var next = [j];
          for (var k = 1; k <= b.length; k++) {
            next[k] = Math.min(next[k - 1] + 1, row[k] + 1, row[k - 1] + (a[j - 1] === b[k - 1] ? 0 : 1));
          }
          row = next;
        }
        var sim = 1 - row[b.length] / Math.max(a.length, b.length, 1);
        if (sim >= 0.62) return true;
      }
      return false;
    });
  }

  // Date filter on registration date or last encounter
  if (fromDate || toDate) {
    filtered = filtered.filter(function(p) {
      var dateStr = p.createdAt || p.created_at || (p.encounters && p.encounters.length ? p.encounters[p.encounters.length - 1].date : null);
      if (!dateStr) return false;
      var d = dateStr.slice(0, 10);
      if (fromDate && d < fromDate) return false;
      if (toDate && d > toDate) return false;
      return true;
    });
  }

  window.__lcFilteredPatients = filtered;
  renderPatients(filtered);
}

function clearSearch() {
  document.getElementById("searchInput").value = "";
  document.getElementById("searchField").value = "all";
  document.getElementById("fromDate").value = "";
  document.getElementById("toDate").value = "";
  currentFilter = 'all';
  renderPatients();
}

function quickFilter(type) {
  currentFilter = type;
  filterPatients();
}

/* =========================================================
   SERVICE CARDS
========================================================= */
function buildServiceCards(containerId, prefix) {
  var container = $(containerId);
  var html = '<div class="service-grid">';
  serviceOptions.forEach(function(s) {
    html += '<div class="service-card" data-service="' + s.id + '" onclick="selectService(\'' + prefix + '\', \'' + s.id + '\', this)">' +
      '<div class="icon">' + s.icon + '</div>' +
      '<div class="name">' + s.name + '</div>' +
      '<div class="desc">' + s.desc + '</div>' +
      '</div>';
  });
  html += '</div>';
  container.innerHTML = html;
}

var RADIOGRAPHER_EXAMS = [];
var SONOGRAPHER_EXAMS = [];

function loadImagingCatalogue() {
  var radio = [];
  var sono = [];

  // 1) Pull from Price Management (imaging category) — primary source the user expects
  if (typeof window.lcGetAllImaging === "function") {
    try {
      var priced = window.lcGetAllImaging() || {};
      Object.keys(priced).forEach(function (name) {
        if (!name) return;
        var item = priced[name] || {};
        var cat = String(item.category || "").toLowerCase();
        var n = String(name).toLowerCase();
        var isUS = cat.indexOf("ultrasound") >= 0 || cat.indexOf("sono") >= 0 ||
                   /ultrasound|sonograph|doppler|echo/.test(n);
        if (isUS) sono.push(name);
        else radio.push(name);
      });
    } catch (e) { console.warn("price imaging load failed", e); }
  }

  // 2) Also pull from the shared procedure catalogue (radiographer/sonographer "new scan")
  var cataloguePromise = Promise.resolve();
  if (window.lcApiGetImagingProcedures) {
    cataloguePromise = Promise.all([
      window.lcApiGetImagingProcedures({ modality: 'XR' }).catch(function () { return []; }),
      window.lcApiGetImagingProcedures({ modality: 'CT' }).catch(function () { return []; }),
      window.lcApiGetImagingProcedures({ modality: 'MRI' }).catch(function () { return []; }),
      window.lcApiGetImagingProcedures({ modality: 'MG' }).catch(function () { return []; }),
      window.lcApiGetImagingProcedures({ modality: 'FL' }).catch(function () { return []; }),
      window.lcApiGetImagingProcedures({ modality: 'US' }).catch(function () { return []; })
    ]).then(function (results) {
      results.forEach(function (list, idx) {
        var modality = ['XR','CT','MRI','MG','FL','US'][idx];
        (list || []).forEach(function (proc) {
          if (!proc || !proc.name) return;
          if (modality === 'US') sono.push(proc.name);
          else radio.push(proc.name);
        });
      });
    });
  }

  return cataloguePromise.then(function () {
    // unique + sort
    function uniq(arr) {
      var seen = {};
      var out = [];
      arr.forEach(function (n) {
        var k = String(n).toLowerCase();
        if (!seen[k]) { seen[k] = true; out.push(n); }
      });
      return out.sort();
    }
    RADIOGRAPHER_EXAMS.length = 0;
    Array.prototype.push.apply(RADIOGRAPHER_EXAMS, uniq(radio));
    SONOGRAPHER_EXAMS.length = 0;
    Array.prototype.push.apply(SONOGRAPHER_EXAMS, uniq(sono));
  });
}
function modalityFromImagingExam(name) {
  var n = String(name || "").toLowerCase();
  if (/ultrasound|sonograph|doppler|echo/.test(n)) return "US";
  if (/\bct\b|ct scan|computed tomography/.test(n)) return "CT";
  if (/mri|magnetic resonance/.test(n)) return "MRI";
  if (/mammogram|mammograph/.test(n)) return "MG";
  if (/fluoroscop/.test(n)) return "FL";
  return "XR";
}

function getImagingExamsForService(serviceId) {
  return serviceId === "Sonographer" ? SONOGRAPHER_EXAMS : RADIOGRAPHER_EXAMS;
}

function setupImagingAutocomplete(prefix, serviceId) {
  var input = document.getElementById(prefix + "_imagingExamInput");
  var list = document.getElementById(prefix + "_imagingSuggestions");
  if (!input || !list) return;

  // Remove old listeners by cloning
  var newInput = input.cloneNode(true);
  input.parentNode.replaceChild(newInput, input);
  input = newInput;

  var exams = getImagingExamsForService(serviceId);

  input.addEventListener("input", function() {
    var q = input.value.trim().toLowerCase();
    if (q.length < 1) { list.classList.remove("show"); return; }
    var matches = exams.filter(function(name) {
      return String(name || "").toLowerCase().includes(q);
    }).slice(0, 14);

    if (matches.length) {
      var html = "";
      matches.forEach(function(name) {
        html += '<div class="autocomplete-item" data-value="' + esc(name) + '">' + esc(name) + '</div>';
      });
      list.innerHTML = html;
    } else {
      list.innerHTML = '<div class="autocomplete-item" style="color:#5F5B75;font-style:italic">No match – you can still add "' + esc(input.value) + '"</div>';
    }
    list.classList.add("show");
  });

  list.addEventListener("click", function(e) {
    var item = e.target.closest(".autocomplete-item");
    if (!item || !item.dataset.value) return;
    input.value = item.dataset.value;
    list.classList.remove("show");
    addImagingExamChip(prefix);
  });

  document.addEventListener("click", function(e) {
    if (!input.contains(e.target) && !list.contains(e.target)) list.classList.remove("show");
  });
}

function addImagingExamChip(prefix) {
  var input = document.getElementById(prefix + "_imagingExamInput");
  if (!input) return;
  var name = input.value.trim();
  if (!name) return;
  if (!selectedImagingExams[prefix]) selectedImagingExams[prefix] = [];
  if (!selectedImagingExams[prefix].some(function(t) { return t.toLowerCase() === name.toLowerCase(); })) {
    selectedImagingExams[prefix].push(name);
  }
  input.value = "";
  var list = document.getElementById(prefix + "_imagingSuggestions");
  if (list) list.classList.remove("show");
  renderImagingChips(prefix);
}

function removeImagingExamChip(prefix, index) {
  if (selectedImagingExams[prefix]) selectedImagingExams[prefix].splice(index, 1);
  renderImagingChips(prefix);
}

function renderImagingChips(prefix) {
  var host = document.getElementById(prefix + "_imagingChipList");
  if (!host) return;
  var list = selectedImagingExams[prefix] || [];
  host.innerHTML = list.map(function(name, i) {
    return '<span class="lab-chip">' + esc(name) +
      ' <button type="button" onclick="removeImagingExamChip(\'' + prefix + '\',' + i + ')">×</button></span>';
  }).join("");
}

function applyImagingOrdersToEncounter(encounter, prefix) {
  if (!selectedImagingExams[prefix] || !selectedImagingExams[prefix].length) return;
  var priority = document.getElementById(prefix + "_priority") ? document.getElementById(prefix + "_priority").value : "Routine";
  var now = new Date().toISOString();
  var isSono = encounter.service === "Sonographer";
  (selectedImagingExams[prefix] || []).forEach(function (examName) {
    encounter.orders = encounter.orders || [];
    encounter.orders.push({
      type: isSono ? "Sonography" : "Radiology",
      item: examName,
      priority: priority,
      note: "",
      status: "Pending",
      orderedAt: now
    });

    var price = window.lcGetImagingPrice ? window.lcGetImagingPrice(examName, 0) : 0;
    encounter.billing = encounter.billing || [];
    var billingLine = { item: examName, amount: price };
    if (price <= 0) billingLine.needsPricing = true;
    encounter.billing.push(billingLine);
  });
  // Keep first exam for backward compatibility
  if (!encounter.imagingExam && selectedImagingExams[prefix].length) {
    encounter.imagingExam = selectedImagingExams[prefix][0];
    encounter.imagingModality = isSono ? "US" : (modalityFromImagingExam(encounter.imagingExam) || null);
  }
}

function selectService(prefix, serviceId, el) {
  var container = el.closest(".service-grid");
  container.querySelectorAll(".service-card").forEach(function(c) { c.classList.remove("selected"); });
  el.classList.add("selected");
  selectedService = serviceId;

  var consultBox = $(prefix + "_consultFields");
  var labBox = $(prefix + "_labFields");
  var imagingBox = $(prefix + "_imagingFields");

  if (serviceId === "Consultation") {
    consultBox.classList.add("show");
    var deptSelect = $(prefix + "_department");
    if (deptSelect.options.length <= 1) {
      loadClinicianDirectory().catch(function () {});
    }
  } else {
    consultBox.classList.remove("show");
  }

  if (serviceId === "Laboratory") {
    labBox.classList.add("show");
    if (!labBox.dataset.wired) {
      setupLabAutocomplete(prefix);
      labBox.dataset.wired = "1";
    }
  } else {
    labBox.classList.remove("show");
  }

  if (serviceId === "Radiographer" || serviceId === "Sonographer") {
    imagingBox.classList.add("show");
    if (!selectedImagingExams[prefix]) selectedImagingExams[prefix] = [];
    renderImagingChips(prefix);
    setupImagingAutocomplete(prefix, serviceId);
    var hint = $(prefix + "_imagingHint");
    if (hint) {
      hint.textContent = serviceId === "Sonographer"
        ? "This visit will appear on the sonographer worklist."
        : "This visit will appear on the radiographer worklist.";
    }
  } else if (imagingBox) {
    imagingBox.classList.remove("show");
  }
}

function populateConsultants(prefix) {
  var dept = $(prefix + "_department").value;
  var consSelect = $(prefix + "_consultant");
  consSelect.innerHTML = '<option value="">Select consultant…</option>';
  if (dept && departments[dept]) {
    departments[dept].forEach(function(c) {
      var opt = document.createElement("option");
      opt.value = c.id; opt.textContent = c.name;
      consSelect.appendChild(opt);
    });
  }
}

/* =========================================================
   LAB AUTOCOMPLETE
========================================================= */
function labSearchScore(item, query) {
  var q = String(query || '').trim().toLowerCase();
  var name = String(item.name || '').toLowerCase();
  var code = String(item.code || '').toLowerCase();
  var panel = String(item.panel || '').toLowerCase();
  var label = String(item.label || '').toLowerCase();
  if (!q) return 0;
  if (name === q || code === q) return 1000;
  if (name.startsWith(q) || code.startsWith(q) || panel.startsWith(q)) return 800;
  if (name.includes(q) || code.includes(q) || label.includes(q)) return 600;

  var compactQuery = q.replace(/[^a-z0-9]/g, '');
  var compactName = name.replace(/[^a-z0-9]/g, '');
  var subsequence = 0;
  var at = 0;
  for (var i = 0; i < compactQuery.length; i++) {
    var found = compactName.indexOf(compactQuery[i], at);
    if (found < 0) break;
    subsequence++;
    at = found + 1;
  }
  if (subsequence === compactQuery.length) return 350;

  var distance = 0;
  var a = compactName.slice(0, 32);
  var b = compactQuery.slice(0, 32);
  var row = Array(b.length + 1).fill(0).map(function (_, i) { return i; });
  for (var j = 1; j <= a.length; j++) {
    var next = [j];
    for (var k = 1; k <= b.length; k++) {
      next[k] = Math.min(next[k - 1] + 1, row[k] + 1, row[k - 1] + (a[j - 1] === b[k - 1] ? 0 : 1));
    }
    row = next;
  }
  distance = row[b.length];
  var maxLength = Math.max(a.length, b.length) || 1;
  var similarity = 1 - distance / maxLength;
  // Accept similar spellings (e.g. labopratory ~ laboratory, fbc ~ fbc)
  if (similarity >= 0.55) return Math.round(similarity * 320);
  // First letters of each word (FBC from Full Blood Count already handled by code)
  var initials = name.split(/\s+/).map(function (w) { return w.charAt(0); }).join('');
  if (initials && (initials.indexOf(q) === 0 || q.indexOf(initials) === 0)) return 400;
  return 0;
}

function setupLabAutocomplete(prefix) {
  var input = document.getElementById(prefix + "_labTestInput");
  var list = document.getElementById(prefix + "_labSuggestions");
  if (!input || !list) return;

  input.addEventListener("input", function() {
    var q = input.value.trim().toLowerCase();
    if (q.length < 1) { list.classList.remove("show"); return; }
    var matches = labCatalogue.map(function (item) {
      return { item: item, score: labSearchScore(item, q) };
    }).filter(function (match) {
      return match.score > 0;
    }).sort(function (a, b) {
      return b.score - a.score;
    }).map(function (match) {
      return match.item;
    }).slice(0, 14);

    if (matches.length) {
      var html = '';
      matches.forEach(function(item) {
        var kindBadge = item.kind === "panel"
          ? '<span class="code" style="background:#E5F1EA;color:#23714c">PANEL</span>'
          : '<span class="code">TEST</span>';
        html += '<div class="autocomplete-item" data-value="' + esc(item.name) + '">' + esc(item.label) + ' ' + kindBadge + '</div>';
      });
      list.innerHTML = html;
    } else {
      list.innerHTML = '<div class="autocomplete-item" style="color:#5F5B75;font-style:italic">No match – you can still add "' + esc(input.value) + '"</div>';
    }
    list.classList.add("show");
  });

  list.addEventListener("click", function(e) {
    var item = e.target.closest(".autocomplete-item");
    if (!item || !item.dataset.value) return;
    input.value = item.dataset.value;
    list.classList.remove("show");
    addLabTestChip(prefix);
  });

  document.addEventListener("click", function(e) {
    if (!input.contains(e.target) && !list.contains(e.target)) list.classList.remove("show");
  });
}

function addLabTestChip(prefix) {
  var input = document.getElementById(prefix + "_labTestInput");
  var name = input.value.trim();
  if (!name) return;
  if (!selectedLabTests[prefix]) selectedLabTests[prefix] = [];
  if (!selectedLabTests[prefix].some(function(t) { return t.toLowerCase() === name.toLowerCase(); })) {
    selectedLabTests[prefix].push(name);
  }
  input.value = "";
  document.getElementById(prefix + "_labSuggestions").classList.remove("show");
  renderLabChips(prefix);
}

function removeLabTestChip(prefix, index) {
  selectedLabTests[prefix].splice(index, 1);
  renderLabChips(prefix);
}

function renderLabChips(prefix) {
  var wrap = document.getElementById(prefix + "_labChipList");
  if (!wrap) return;
  var list = selectedLabTests[prefix] || [];
  var html = '';
  list.forEach(function(name, i) {
    html += '<span class="lab-chip">' + esc(name) + ' <button type="button" onclick="removeLabTestChip(\'' + prefix + '\', ' + i + ')">✕</button></span>';
  });
  wrap.innerHTML = html;
}

function applyLabOrdersToEncounter(encounter, prefix) {
  var priority = $(prefix + "_priority") ? $(prefix + "_priority").value : "Routine";
  var now = new Date().toISOString();
  (selectedLabTests[prefix] || []).forEach(function (testName) {
    var cfg = labCatalogue.find(function (x) { return x.name === testName; });
    var isPanel = cfg && cfg.kind === 'panel';

    encounter.orders.push({
      type: "Laboratory",
      item: testName,
      kind: isPanel ? 'panel' : 'test',
      priority: priority,
      note: "",
      status: "Pending",
      orderedAt: now
    });

    var price = 0;
    if (window.lcGetPanelPrice && window.lcGetTestPrice) {
      price = isPanel
        ? window.lcGetPanelPrice(testName, 0)
        : window.lcGetTestPrice(testName, 0);
    } else if (window.lcGetLabTestPrice) {
      price = window.lcGetLabTestPrice(testName, 0);
    }
    var billingLine = { item: testName, amount: price };
    if (price <= 0) billingLine.needsPricing = true;
    encounter.billing.push(billingLine);
  });
}

/* =========================================================
   NEW PATIENT - FIXED & WORKING
========================================================= */
function openNewPatientModal() {
  selectedService = null;
  selectedProcedures.np = [];
  renderProcedureChips('np');
  loadClinicianDirectory().catch(function () {});
  
  // Reset all text inputs
  var textFields = ["fullName","preferredName","nationalId","mobile","email","address",
    "emgName","emgMobile","altPhone","allergies","chronic","insName","insNumber","complaint"];
  textFields.forEach(function(f) { 
    var el = document.getElementById("np_" + f);
    if (el) { 
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
        el.value = ""; 
      }
    }
  });
  
  // Reset date
  var dob = document.getElementById("np_dob");
  if (dob) dob.value = "";
  
  // Reset age
  var age = document.getElementById("np_age");
  if (age) age.value = "";
  var ageInput = document.getElementById("np_ageInput");
  if (ageInput) ageInput.value = "";
  var ageMode = document.getElementById("np_ageMode");
  if (ageMode) { ageMode.value = "age"; toggleAgeMode("np"); }
  var procedureInput = document.getElementById("np_procedureInput");
  if (procedureInput) procedureInput.value = "";
  
  // Reset selects
  var selectFields = ["sex","emgRelation","bloodGroup","paymentType","priority"];
  selectFields.forEach(function(s) {
    var el = document.getElementById("np_" + s);
    if (el) { 
      el.value = ""; 
      if (s === "paymentType") el.value = "Self-Pay";
      if (s === "priority") el.value = "Routine";
    }
  });
  
  // Reset notification opt-ins (never carry consent to the next patient)
  ['np_whatsappOptIn', 'np_emailOptIn'].forEach(function (id) {
    var box = document.getElementById(id);
    if (box) box.checked = false;
  });

  // Hide consult fields
  var consultBox = document.getElementById("np_consultFields");
  if (consultBox) consultBox.classList.remove("show");
  
  // Reset department dropdown
  var deptSelect = document.getElementById("np_department");
  if (deptSelect) {
    deptSelect.innerHTML = '<option value="">Select department…</option>';
    populateDepartmentOptions("np");
  }
  
  // Reset consultant dropdown
  var consSelect = document.getElementById("np_consultant");
  if (consSelect) {
    consSelect.innerHTML = '<option value="">Select consultant…</option>';
  }
  populateAdmissionStaffOptions();
  
  // Hide lab fields
  var labFields = document.getElementById("np_labFields");
  if (labFields) labFields.classList.remove("show");
  var imagingFields = document.getElementById("np_imagingFields");
  if (imagingFields) imagingFields.classList.remove("show");
  
  // Reset lab tests
  selectedLabTests.np = [];
  selectedImagingExams.np = [];
  renderImagingChips("np");
  renderLabChips("np");
  
  // Clear alert
  var alertEl = document.getElementById("newPatientAlert");
  if (alertEl) alertEl.innerHTML = "";
  
  // Build service cards
  var container = document.getElementById("np_serviceContainer");
  if (container) {
    buildServiceCards("np_serviceContainer", "np");
  }
  
  // Show modal
  var modal = document.getElementById("newPatientModal");
  if (modal) {
    modal.classList.add("show");
  }
  
  // Focus on name field
  setTimeout(function() { 
    var nameField = document.getElementById("np_fullName");
    if (nameField) nameField.focus(); 
  }, 200);
}

/* v8.9.15: duplicate-patient warning. Before a NEW patient is saved,
   ask the server for likely duplicates (same phone, name+DOB, similar
   name/phone). Staff can open the existing record or continue
   registering (override is audited server-side). Never blocks. */
var duplicateCheckBypass = false;
async function saveNewPatient() {
  if (duplicateCheckBypass || !window.lcApiFetch) {
    duplicateCheckBypass = false;
    return saveNewPatientConfirmed();
  }
  var nameEl = document.getElementById("np_fullName");
  var mobileEl = document.getElementById("np_mobile");
  var dobEl = document.getElementById("np_dob");
  var altEl = document.getElementById("np_altPhone");
  if (!nameEl || !nameEl.value.trim() || !mobileEl || !mobileEl.value.trim()) {
    return saveNewPatientConfirmed(); // required-field alerts handle it
  }
  var matches = [];
  try {
    var res = await window.lcApiFetch('/patients/duplicate-check', {
      method: 'POST',
      body: JSON.stringify({
        fullName: nameEl.value.trim(),
        dob: dobEl ? dobEl.value : null,
        mobile: mobileEl.value.trim(),
        altPhone: altEl ? altEl.value.trim() : ''
      })
    });
    matches = (res && res.matches) || [];
  } catch (e) { matches = []; }
  if (!matches.length) return saveNewPatientConfirmed();
  showDuplicateWarning(matches, nameEl.value.trim());
}

function showDuplicateWarning(matches, newName) {
  var old = document.getElementById('duplicateWarningOverlay');
  if (old) old.remove();
  var overlay = document.createElement('div');
  overlay.id = 'duplicateWarningOverlay';
  overlay.setAttribute('role', 'alertdialog');
  overlay.setAttribute('aria-label', 'Possible duplicate patient');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(20,18,40,.55);' +
    'z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:16px;';
  var rows = matches.map(function (m) {
    return '<div style="border:1px solid #e5e0d8;border-radius:10px;padding:10px 12px;margin:8px 0;">' +
      '<strong>' + esc(m.fullName) + '</strong> <span style="color:#6b6785;">' + esc(m.id) + '</span><br>' +
      '<span style="font-size:13px;color:#4a4660;">' +
      esc([m.dob ? 'DOB ' + m.dob : '', m.sex || '', m.mobile || ''].filter(Boolean).join(' · ')) +
      '</span><br><span style="font-size:12px;font-weight:700;color:#9a6200;">' +
      esc(m.reasonLabel) + '</span> ' +
      '<button type="button" class="btn btn-outline btn-sm" data-dup-open="' + esc(m.id) +
      '" style="margin-left:8px;">Open existing</button></div>';
  }).join('');
  overlay.innerHTML =
    '<div style="background:#fff;border-radius:14px;max-width:520px;width:100%;max-height:90vh;overflow:auto;padding:20px;">' +
    '<h3 style="margin:0 0 6px;">Possible duplicate patient</h3>' +
    '<p style="margin:0 0 8px;color:#4a4660;font-size:14px;">Someone similar is already registered. ' +
    'Open the existing record if this is the same person, or continue if it is a different patient.</p>' +
    rows +
    '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:14px;">' +
    '<button type="button" class="btn btn-primary" id="dupContinueBtn">Continue registering</button>' +
    '<button type="button" class="btn btn-outline" id="dupCancelBtn">Go back</button>' +
    '</div></div>';
  document.body.appendChild(overlay);
  overlay.querySelector('#dupCancelBtn').addEventListener('click', function () {
    overlay.remove();
  });
  overlay.querySelector('#dupContinueBtn').addEventListener('click', function () {
    overlay.remove();
    if (window.lcApiFetch) {
      window.lcApiFetch('/patients/duplicate-override', {
        method: 'POST',
        body: JSON.stringify({
          fullName: newName,
          matchIds: matches.map(function (m) { return m.id; }),
          reasons: matches.map(function (m) { return m.reason; })
        })
      }).catch(function () {});
    }
    duplicateCheckBypass = true;
    saveNewPatient();
  });
  Array.prototype.forEach.call(overlay.querySelectorAll('[data-dup-open]'), function (btn) {
    btn.addEventListener('click', function () {
      overlay.remove();
      closeModal('newPatientModal');
      openProfile(btn.getAttribute('data-dup-open'));
    });
  });
}

async function saveNewPatientConfirmed() {
  var required = [
    ["np_fullName","Full Legal Name"],["np_sex","Sex"],
    ["np_mobile","Mobile Number"]
  ];

  // Age or DOB: if age mode, convert age to approximate DOB before checking
  var ageMode = document.getElementById("np_ageMode");
  if (ageMode && ageMode.value === "age") {
    ageToDob("np");
  }
  var dobEl = document.getElementById("np_dob");
  var ageInput = document.getElementById("np_ageInput");
  if (!dobEl || !dobEl.value.trim()) {
    if (ageMode && ageMode.value === "age" && ageInput && ageInput.value.trim()) {
      // age was entered but conversion failed
      showModalAlert("newPatient", "Please enter a valid age and choose Days, Weeks, Months or Years.");
    } else {
      showModalAlert("newPatient", "Please enter either Age or Date of Birth.");
    }
    return;
  }

    var locType = document.getElementById("np_locationType").value;
  if (locType === 'Emergency' && !document.getElementById("np_triageLevel").value) {
    showModalAlert("newPatient", "Please select a triage level for Emergency patients.");
    return;
  }
  if (['Ward','ICU','HDU','Theatre','DayCase'].indexOf(locType) >= 0) {
    if (!document.getElementById("np_wardId").value) {
      showModalAlert("newPatient", "Please select a ward.");
      return;
    }
    if (!document.getElementById("np_bedNumber").value.trim()) {
      showModalAlert("newPatient", "Please enter a bed number.");
      return;
    }
  }
  for (var i = 0; i < required.length; i++) {
    var id = required[i][0];
    var label = required[i][1];
    var el = document.getElementById(id);
    if (!el || !el.value.trim()) { 
      showModalAlert("newPatient", "Please complete: " + label);
      if (el) el.focus();
      return; 
    }
  }
  if (!selectedProcedures.np || !selectedProcedures.np.length) {
    showModalAlert("newPatient", "Add at least one test or exam."); return;
  }
  var npEmailOptInBox = document.getElementById("np_emailOptIn");
  if (npEmailOptInBox && npEmailOptInBox.checked &&
      !looksLikeEmailAddress(document.getElementById("np_email").value)) {
    showModalAlert("newPatient", "Email notifications are ticked — enter a valid email address, or untick it.");
    document.getElementById("np_email").focus();
    return;
  }
  syncProceduresToLegacy('np');

  var patient = {
    id: generatePatientId(),
    fullName: document.getElementById("np_fullName").value.trim(),
    preferredName: document.getElementById("np_preferredName").value.trim(),
    dob: document.getElementById("np_dob").value,
    ageValue: patientAgeFields('np').ageValue,
    ageUnit: patientAgeFields('np').ageUnit,
    sex: document.getElementById("np_sex").value,
    nationalId: document.getElementById("np_nationalId").value.trim(),
    mobile: document.getElementById("np_mobile").value.trim(),
    email: document.getElementById("np_email").value.trim(),
    whatsappOptIn: !!(document.getElementById("np_whatsappOptIn") || {}).checked,
    emailOptIn: !!(document.getElementById("np_emailOptIn") || {}).checked,
    address: document.getElementById("np_address").value.trim(),
    emgName: document.getElementById("np_emgName").value.trim(),
    emgRelation: document.getElementById("np_emgRelation").value,
    emgMobile: document.getElementById("np_emgMobile").value.trim(),
    altPhone: document.getElementById("np_altPhone").value.trim(),
    allergies: document.getElementById("np_allergies").value.trim(),
    chronic: document.getElementById("np_chronic").value.trim(),
    bloodGroup: document.getElementById("np_bloodGroup").value,
    paymentType: document.getElementById("np_paymentType").value,
    insName: document.getElementById("np_insName").value.trim(),
    insNumber: document.getElementById("np_insNumber").value.trim(),
    encounters: []
  };

  var selectedDoctor = clinicianDirectory.find(function (staff) {
    return staff.id === document.getElementById("np_consultant").value;
  });
  var attendingDoctor = clinicianDirectory.find(function (staff) {
    return staff.id === document.getElementById("np_attendingDoctor").value;
  });
  var primaryNurse = clinicianDirectory.find(function (staff) {
    return staff.id === document.getElementById("np_primaryNurse").value;
  });
  var encounter = {
    visitId: generateEncounterId(),
    date: new Date().toISOString().slice(0, 10),
    service: selectedService,
    department: selectedService === "Consultation" ? document.getElementById("np_department").value : null,
    consultant: selectedService === "Consultation" && selectedDoctor ? selectedDoctor.name : null,
    consultantId: selectedService === "Consultation" && selectedDoctor ? selectedDoctor.id : null,
    chiefComplaint: document.getElementById("np_complaint").value.trim(),
    referringDoctorId: document.getElementById("np_referringDoctorId") ? document.getElementById("np_referringDoctorId").value : null,
    referringDoctorName: (function(){ var v = document.getElementById("np_referringDoctor"); return v ? v.value.trim() : ""; })(),
    imagingExam: (selectedService === "Radiographer" || selectedService === "Sonographer" && selectedImagingExams.np && selectedImagingExams.np.length)
      ? selectedImagingExams.np[0] : null,
    imagingModality: selectedService === "Sonographer" ? "US"
      : (selectedService === "Radiographer" && selectedImagingExams.np && selectedImagingExams.np.length
        ? modalityFromImagingExam(selectedImagingExams.np[0])
        : null),
    priority: document.getElementById("np_priority").value,
    status: "Waiting",
    createdAt: new Date().toISOString(),
    closedAt: null,
    clinicalNotes: "",
    orders: [],
    billing: [],
        locationType: document.getElementById("np_locationType").value || "OPD",
    triageLevel: document.getElementById("np_triageLevel") ? Number(document.getElementById("np_triageLevel").value) || null : null,
    triageNote: document.getElementById("np_triageNote") ? document.getElementById("np_triageNote").value.trim() : ""
    
  };
  patient.encounters.push(encounter);
    // If this is an admission (Ward/ICU/HDU/Theatre/DayCase), create an admission record
  var locType = encounter.locationType;
  var admissionLocations = ['Ward', 'ICU', 'HDU', 'Theatre', 'DayCase'];
  if (admissionLocations.indexOf(locType) >= 0) {
    var wardSel = document.getElementById("np_wardId");
    var wardId = wardSel ? wardSel.value : '';
    var ward = (window.lcWardCatalogue && window.lcWardCatalogue.wards.find(function(w){return w.id === wardId;})) || null;
    var admitResult = window.lcAdmit(patient.id, {
      ward: ward ? ward.name : '',
      wardId: wardId,
      bed: document.getElementById("np_bedNumber").value.trim(),
      locationType: locType,
      triageLevel: encounter.triageLevel,
      triageNote: encounter.triageNote,
      diagnosis: document.getElementById("np_admissionDx").value.trim(),
      expectedStay: document.getElementById("np_expectedStay").value,
      attendingDoctor: attendingDoctor ? attendingDoctor.name : "",
      attendingDoctorId: attendingDoctor ? attendingDoctor.id : "",
      primaryNurse: primaryNurse ? primaryNurse.name : "",
      primaryNurseId: primaryNurse ? primaryNurse.id : ""
    });
    if (admitResult.ok) {
      encounter.admissionId = admitResult.admissionId;
    }
  }
  // Apply orders based on what was actually selected (supports mixed lab + imaging)
  if (selectedLabTests.np && selectedLabTests.np.length) applyLabOrdersToEncounter(encounter, "np");
  if (selectedImagingExams.np && selectedImagingExams.np.length) applyImagingOrdersToEncounter(encounter, "np");
  if (encounter.imagingExam && !encounter.chiefComplaint) encounter.chiefComplaint = encounter.imagingExam;
  patients.unshift(patient);
  var savedNew = saveToStorage(patient);
  syncOptInsAfterSave(patient,
    { whatsapp: patient.whatsappOptIn, email: patient.emailOptIn }, savedNew);
  try { await savedNew; } catch (e) {
    closeModal("newPatientModal"); renderPatients();
    showPageAlert("Patient " + patient.id + " was NOT saved on the server (" + e.message +
      "). The record is on this device only — do not bill or send samples until it saves. Reload this page to retry.", 'danger');
    return;
  }
  closeModal("newPatientModal");
  renderPatients();
  showToast("Patient " + patient.id + " created and encounter " + encounter.visitId + " opened", "success");
  showPageAlert("Patient " + patient.id + " created and encounter " + encounter.visitId + " opened (" + encounter.service + ").",
    'success', moneyOK() ? billNowButtonHtml(patient.id, encounter.visitId, '🧾 Bill patient now', 'btn-warning') : '');
}

/* =========================================================
   OPEN ENCOUNTER
========================================================= */
function openEncounterModal(patientId) {
  loadClinicianDirectory().catch(function () {});
  currentPatientForEncounter = patients.find(function(p) { return p.id === patientId; });
  if (!currentPatientForEncounter) return;
  selectedService = null;
  selectedProcedures.enc = [];
  renderProcedureChips('enc');
  document.getElementById("encSubTitle").textContent = currentPatientForEncounter.fullName + " · " + currentPatientForEncounter.id;
  document.getElementById("enc_complaint").value = ""; 
  document.getElementById("enc_priority").value = "Routine";
  var rd = document.getElementById("enc_referringDoctor"); if (rd) rd.value = "";
  var rdId = document.getElementById("enc_referringDoctorId"); if (rdId) rdId.value = "";
  document.getElementById("enc_labFields").classList.remove("show");
  document.getElementById("enc_imagingFields").classList.remove("show");
  selectedLabTests.enc = [];
  selectedImagingExams.enc = [];
  document.getElementById("encAlert").innerHTML = "";
  var encProcedureInput = document.getElementById("enc_procedureInput");
  if (encProcedureInput) encProcedureInput.value = "";
  document.getElementById("encounterModal").classList.add("show");
  resetRequestProgress('enc');
}

async function createEncounter() {
  if (!selectedProcedures.enc || !selectedProcedures.enc.length) {
    showModalAlert("enc", "Add at least one test or exam."); return;
  }
  var requirePrice = !(window.lcSettings && window.lcSettings.get && window.lcSettings.get().requirePrice === false);
  var missing = requirePrice ? selectedProcedures.enc.filter(function (p) { return !p.price || Number(p.price) <= 0; }) : [];
  if (missing.length) {
    showModalAlert("enc", "Cannot register — these have no price: " + missing.map(function (p) { return p.name; }).join(", ") + ". Set prices in Price Management first.");
    return;
  }
  syncProceduresToLegacy('enc');
  var consultant = clinicianDirectory.find(function (staff) {
    return staff.id === document.getElementById("enc_consultant").value;
  });
  var encounter = {
    visitId: generateEncounterId(),
    date: new Date().toISOString().slice(0, 10),
    service: selectedService,
    department: selectedService === "Consultation" ? document.getElementById("enc_department").value : null,
    consultant: selectedService === "Consultation" && consultant ? consultant.name : null,
    consultantId: selectedService === "Consultation" && consultant ? consultant.id : null,
    chiefComplaint: document.getElementById("enc_complaint").value.trim(),
    referringDoctorId: document.getElementById("enc_referringDoctorId") ? document.getElementById("enc_referringDoctorId").value : null,
    referringDoctorName: (function(){ var v = document.getElementById("enc_referringDoctor"); return v ? v.value.trim() : ""; })(),
    imagingExam: (selectedService === "Radiographer" || selectedService === "Sonographer" && selectedImagingExams.enc && selectedImagingExams.enc.length)
      ? selectedImagingExams.enc[0] : null,
    imagingModality: selectedService === "Sonographer" ? "US"
      : (selectedService === "Radiographer" && selectedImagingExams.enc && selectedImagingExams.enc.length
        ? modalityFromImagingExam(selectedImagingExams.enc[0])
        : null),
    priority: document.getElementById("enc_priority").value,
    status: "Waiting",
    createdAt: new Date().toISOString(),
    closedAt: null,
    clinicalNotes: "",
    orders: [],
    billing: []
  };

  currentPatientForEncounter.encounters = currentPatientForEncounter.encounters || [];
  currentPatientForEncounter.encounters.push(encounter);
  if (selectedLabTests.enc && selectedLabTests.enc.length) applyLabOrdersToEncounter(encounter, "enc");
  if (selectedImagingExams.enc && selectedImagingExams.enc.length) applyImagingOrdersToEncounter(encounter, "enc");
  if (encounter.imagingExam && !encounter.chiefComplaint) encounter.chiefComplaint = encounter.imagingExam;
  try { await saveToStorage(currentPatientForEncounter); } catch (e) {
    closeModal("encounterModal"); renderPatients();
    showPageAlert("Encounter " + encounter.visitId + " was NOT saved on the server (" + e.message +
      "). It is on this device only — reload this page to retry before billing.", 'danger');
    return;
  }
  closeModal("encounterModal");
  renderPatients();
  showToast("Encounter " + encounter.visitId + " opened for " + currentPatientForEncounter.fullName, "success");
  showPageAlert("Encounter " + encounter.visitId + " opened for " + currentPatientForEncounter.fullName + " (" + encounter.service + ").",
    'success', moneyOK() ? billNowButtonHtml(currentPatientForEncounter.id, encounter.visitId, '🧾 Bill patient now', 'btn-warning') : '');
}

/* =========================================================
   PATIENT PROFILE
========================================================= */
function loadProfileImaging(patientId) {
  var host = document.getElementById("tab-imaging");
  if (!host || !window.lcApiGetPatientImaging) return;
  window.lcApiGetPatientImaging(patientId).then(function(rows) {
    if (!document.getElementById("tab-imaging")) return;
    host = document.getElementById("tab-imaging");
    if (!rows || !rows.length) {
      host.innerHTML = '<div class="empty">No imaging studies for this patient yet.</div>';
      return;
    }
    var S = window.LcImagingSync;
    var role = ((window.lcGetUser && window.lcGetUser()) || {}).role || '';
    host.innerHTML = rows.map(function(st) {
      var l = S ? S.lifecycle(st) : '';
      var links = '';
      if (['radiographer', 'admin'].indexOf(role) >= 0 && st.modality !== 'US')
        links += '<a class="btn btn-sm btn-outline" href="radiographer.html?study=' + encodeURIComponent(st.id) + '">Radiographer</a> ';
      if (['radiologist', 'admin'].indexOf(role) >= 0)
        links += '<a class="btn btn-sm btn-outline" href="radiologist-console.html?study=' + encodeURIComponent(st.id) + '">Radiologist</a> ';
      // v8.9.8: sonographer opens/uploads/reports own US studies here instead of DICOM.
      if ((['sonographer', 'admin'].indexOf(role) >= 0 || dicomHiddenForUser()) && st.modality === 'US')
        links += '<a class="btn btn-sm btn-outline" href="sonographer.html?study=' + encodeURIComponent(st.id) + '">Sonographer</a> ';
      // v8.9.21 (Jacob): no DICOM button on Register Patient page; DICOM stays in sidebar + radiographer/radiologist pages.
      if (l === 'signed' || l === 'amended')
        links += '<a class="btn btn-sm btn-outline" href="results-ready.html">Signed report</a>';
      return '<div style="padding:10px 12px;border-bottom:1px solid #eee;font-size:12.5px">' +
        '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><strong>' +
        esc(st.modality || '') + ' ' + esc(st.studyDescription || 'Imaging study') + '</strong>' +
        (S ? S.badgeHtml(st) + S.countsBadge(st) : esc(st.status || '')) +
        '<span style="color:#5F5B75">' + esc(String(st.createdAt || '').slice(0, 10)) +
        (st.accessionNumber ? ' · Acc ' + esc(st.accessionNumber) : '') +
        (st.assignedToName ? ' · Claimed: ' + esc(st.assignedToName) : '') + '</span></div>' +
        (st.currentReport && st.currentReport.impression
          ? '<div style="margin-top:4px;color:#486581">' + esc(st.currentReport.impression) + '</div>' : '') +
        (links ? '<div style="margin-top:6px">' + links + '</div>' : '') +
        '</div>';
    }).join('');
  }).catch(function(err) {
    var h = document.getElementById("tab-imaging");
    if (h) h.innerHTML = '<div class="empty">Could not load imaging: ' + esc(err.message || err) + '</div>';
  });
}

function openProfile(patientId) {
  currentProfilePatient = patients.find(function(p) { return p.id === patientId; });
  if (!currentProfilePatient) return;
  // Legacy shapes: visits key, encounter keyed by id/encounterId.
  currentProfilePatient.encounters = [].concat(
    currentProfilePatient.encounters || [], currentProfilePatient.visits || []);
  currentProfilePatient.encounters.forEach(function(e) {
    if (e && !e.visitId) e.visitId = e.encounterId || e.id || '';
  });

  document.getElementById("profileSubTitle").textContent = currentProfilePatient.fullName + " · " + currentProfilePatient.id;
  document.getElementById("profileOpenEncBtn").onclick = function() {
    closeModal("profileModal");
    openEncounterModal(patientId);
  };
    document.getElementById("profileEditBtn").onclick = function() {
    closeModal("profileModal");
    openEditPatient(patientId);
  };
  var profileBillBtn = document.getElementById("profileBillBtn");
  if (profileBillBtn) {
    var latest = latestEncounter(currentProfilePatient);
    profileBillBtn.href = billingUrl(patientId, latest && latest.visitId);
    profileBillBtn.style.display = moneyOK() ? '' : 'none';
  }

  var p = currentProfilePatient;
  var totalBilled = 0;
  (p.encounters || []).forEach(function(e) {
    (e.billing || []).forEach(function(b) {
      totalBilled += (b.amount || 0);
    });
  });

  var hasLabOrders = false;
  var labOrdersList = [];
  (p.encounters || []).forEach(function(e) {
    (e.orders || []).forEach(function(o) {
      if (isLabType(o.type)) {
        hasLabOrders = true;
        labOrdersList.push({
          encounter: e,
          order: o
        });
      }
    });
  });

  var html = '<div class="profile-header">' +
    '<div class="avatar">' + esc(p.fullName.charAt(0)) + '</div>' +
    '<div>' +
    '<h2 style="font-size:20px;margin-bottom:4px">' + esc(p.fullName) + '</h2>' +
    '<div style="color:#3A3577;font-weight:600;font-size:14px">' + esc(p.id) + '</div>' +
    '<div style="font-size:13px;color:#5F5B75;margin-top:6px">' +
    esc(p.sex || "") + ' · ' + ageFromDob(p.dob) + ' · ' + esc(p.mobile || "No mobile") + ' · ' +
    'Allergies: <strong style="color:' + (p.allergies && p.allergies !== 'NKA' ? '#B3261E' : 'inherit') + '">' + esc(p.allergies || "—") + '</strong>' +
    (hasLabOrders ? ' · Lab orders (' + labOrdersList.length + ')' : '') +
    '</div></div></div>';

  html += '<div class="info-grid">' +
    '<div class="info-item"><div class="label">Date of Birth</div><div class="value">' + esc(p.dob || "—") + '</div></div>' +
    '<div class="info-item"><div class="label">Blood Group</div><div class="value">' + esc(p.bloodGroup || "Unknown") + '</div></div>' +
    '<div class="info-item"><div class="label">National ID</div><div class="value">' + esc(p.nationalId || "—") + '</div></div>' +
    '<div class="info-item"><div class="label">Email</div><div class="value">' + esc(p.email || "—") + '</div></div>' +
    '<div class="info-item"><div class="label">Address</div><div class="value">' + esc(p.address || "—") + '</div></div>' +
    '<div class="info-item"><div class="label">Emergency Contact</div><div class="value">' + esc(p.emgName || "") + ' (' + esc(p.emgRelation || "") + ') · ' + esc(p.emgMobile || "") + '</div></div>' +
    '<div class="info-item"><div class="label">Payment</div><div class="value">' + esc(p.paymentType || "—") + (p.insName ? ' · ' + esc(p.insName) : '') + '</div></div>' +
    '<div class="info-item lc-money"><div class="label">Total Billed</div><div class="value">' + formatMoney(totalBilled) + '</div></div>' +
    '</div>';

  if (p.chronic) {
    html += '<div class="alert alert-info"><strong>Chronic Conditions / Medications:</strong> ' + esc(p.chronic) + '</div>';
  }

  html += '<div class="tabs">' +
    '<div class="tab active" data-tab="encounters">Encounters (' + (p.encounters || []).length + ')</div>' +
    '<div class="tab lc-money" data-tab="billing">Billing Summary</div>' +
    '<div class="tab" data-tab="demographics">Full Demographics</div>' +
    (hasLabOrders ? '<div class="tab" data-tab="laborders">Lab Orders (' + labOrdersList.length + ')</div>' : '') +
    '<div class="tab" data-tab="imaging">Imaging</div>' +
    '</div>';

  // Encounters tab
  html += '<div class="tab-content active" id="tab-encounters">';
  if ((p.encounters || []).length === 0) {
    html += '<div class="empty">No encounters recorded yet.</div>';
  } else {
    p.encounters.slice().reverse().forEach(function(e) {
      var encTotal = 0;
      (e.billing || []).forEach(function(b) { encTotal += b.amount; });
      var isDeleted = e.status === "Deleted";
      var cardStyle = isDeleted ? 'opacity:0.55;background:#f8f8f8;' : '';
      html += '<div class="encounter-card" style="' + cardStyle + 'position:relative;" onclick="openEncounterDetail(\'' + p.id + '\', \'' + e.visitId + '\')">' +
        '<button class="btn btn-sm btn-outline" style="position:absolute;top:8px;right:8px;color:#B3261E;border-color:#B3261E;" ' +
          'onclick="event.stopPropagation(); deleteEncounterAction(\'' + p.id + '\', \'' + e.visitId + '\')" ' +
          (isDeleted ? 'disabled title="Already deleted"' : 'title="' + (isAdminUser() ? 'Delete encounter' : 'Request deletion') + '"') + '>' +
          (isDeleted ? '🗑️ Deleted' : (isAdminUser() ? '🗑️ Delete' : '📩 Request deletion')) +
        '</button>' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">' +
        '<div style="font-weight:700;font-size:14px">' + esc(e.service) + (e.consultant ? " · " + esc(e.consultant) : "") + '</div>' +
        statusBadge(e.status) +
        '</div>' +
        '<div style="font-size:12px;color:#5F5B75">' + esc(e.date) + ' · Visit ID: ' + esc(e.visitId) + '</div>' +
        '<div style="font-size:12.5px;color:#486581;margin-top:4px">' +
        (e.chiefComplaint ? "Complaint: " + esc(e.chiefComplaint) + "<br>" : "") +
        (e.orders || []).length + ' order(s)' +
        (moneyOK() ? ' · Billing: ' + formatMoney(encTotal) : '') +
        '</div></div>';
    });
  }
  html += '</div>';

  // Billing tab — one direct "Bill" button per encounter (v8.9.3), so a
  // visit with no charge lines yet can still be billed from here.
  html += '<div class="tab-content lc-money" id="tab-billing">' +
    '<table style="width:100%;margin-bottom:16px"><thead><tr><th>Date</th><th>Visit ID</th><th>Service</th><th>Items</th><th style="text-align:right">Amount</th><th></th></tr></thead><tbody>';
  var hasBilling = false;
  (p.encounters || []).forEach(function(e) {
    if (e.status === 'Deleted') return;
    var lines = e.billing || [];
    if (!lines.length) {
      html += '<tr><td>' + esc(e.date || '') + '</td><td>' + esc(e.visitId || '') + '</td><td>' + esc(e.service || '') +
        '</td><td colspan="2" style="color:#5F5B75">No charges yet</td><td style="text-align:right">' +
        billNowButtonHtml(p.id, e.visitId, '🧾 Bill') + '</td></tr>';
      return;
    }
    lines.forEach(function(b, bi) {
      hasBilling = true;
      html += '<tr><td>' + esc(e.date || '') + '</td><td>' + esc(e.visitId || '') + '</td><td>' + esc(e.service || '') +
        '</td><td>' + esc(b.item) + '</td><td style="text-align:right">' + formatMoney(b.amount) + '</td>' +
        '<td style="text-align:right">' + (bi === 0 ? billNowButtonHtml(p.id, e.visitId, '🧾 Bill') : '') + '</td></tr>';
    });
  });
  if (!hasBilling && !(p.encounters || []).length) {
    html += '<tr><td colspan="6" class="empty">No encounters to bill yet.</td></tr>';
  }
  html += '<tr class="total-row lc-money"><td colspan="4" style="text-align:right">Total Billed</td><td style="text-align:right">' + formatMoney(totalBilled) + '</td><td></td></tr>';
  html += '</tbody></table></div>';

  // Demographics tab
  html += '<div class="tab-content" id="tab-demographics"><div class="grid">' +
    '<div><label>Full Legal Name</label><div>' + esc(p.fullName) + '</div></div>' +
    '<div><label>Preferred Name</label><div>' + esc(p.preferredName || "—") + '</div></div>' +
    '<div><label>Date of Birth</label><div>' + (p.dob || "—") + '</div></div>' +
    '<div><label>Sex</label><div>' + (p.sex || "—") + '</div></div>' +
    '<div><label>Mobile</label><div>' + (p.mobile || "—") + '</div></div>' +
    '<div><label>Email</label><div>' + esc(p.email || "—") + '</div></div>' +
    '<div class="full"><label>Address</label><div>' + esc(p.address || "—") + '</div></div>' +
    '<div><label>Emergency Contact</label><div>' + esc(p.emgName || "") + ' (' + (p.emgRelation || "") + ')</div></div>' +
    '<div><label>Emergency Mobile</label><div>' + (p.emgMobile || "—") + '</div></div>' +
    '<div class="full"><label>Allergies</label><div style="color:' + (p.allergies && p.allergies !== 'NKA' ? '#B3261E' : 'inherit') + '">' + esc(p.allergies || "—") + '</div></div>' +
    '<div class="full"><label>Chronic Conditions</label><div>' + esc(p.chronic || "—") + '</div></div>' +
    '<div><label>Blood Group</label><div>' + (p.bloodGroup || "Unknown") + '</div></div>' +
    '<div><label>Payment Type</label><div>' + (p.paymentType || "—") + '</div></div>' +
    '<div><label>Insurance</label><div>' + (esc(p.insName) || "—") + (p.insNumber ? " (" + esc(p.insNumber) + ")" : "") + '</div></div>' +
    '</div></div>';

  // Lab Orders tab
  if (hasLabOrders) {
    html += '<div class="tab-content" id="tab-laborders">';
    var labHtml = '';
    (p.encounters || []).forEach(function(e) {
      var labs = (e.orders || []).filter(function(o) { 
        return isLabType(o.type); 
      });
      if (labs.length) {
        var visitId = e.visitId || e.encounterId || e.id || '';
        var hasValidated = labs.some(function(o) {
          return ['Validated', 'Delivered'].indexOf(o.resultStatus) >= 0 ||
            ['Validated', 'Delivered', 'Completed'].indexOf(o.status) >= 0;
        });
        labHtml += '<div style="font-weight:600;font-size:12px;margin:10px 0 4px;padding:6px 10px;background:#eef7fd;border-radius:4px;color:var(--lc-blue);">' +
          esc(e.date || '') + ' · ' + esc(visitId) +
          ' <span style="font-weight:400;color:#5F5B75;font-size:11px;">' + esc(e.service || '') + '</span>' +
          (hasValidated && visitId
            ? ' <a class="btn btn-sm btn-outline" style="float:right" href="results-ready.html?patientId=' +
              encodeURIComponent(p.id) + '&visitId=' + encodeURIComponent(visitId) +
              '">Print validated results</a>'
            : '') +
          '</div>';
        labs.forEach(function(o) {
          var statusText = o.status || 'Pending';
          var statusClass = statusText === 'Completed' || statusText === 'Validated' ? 'badge-success' : 
                           statusText === 'Pending' ? 'badge-warning' : 'badge-info';
          labHtml += '<div style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;border-bottom:1px solid #eee;font-size:12px;">' +
            '<div><strong>' + esc(o.item) + '</strong>' +
            (o.priority ? ' <span style="font-size:10px;color:var(--lc-muted);">(' + o.priority + ')</span>' : '') +
            '</div>' +
            '<div><span class="badge ' + statusClass + '">' + statusText + '</span>' +
            (o.result ? ' <span style="color:var(--lc-muted);font-size:11px;">' + esc(o.result) + '</span>' : '') +
            '</div></div>';
        });
      }
    });
    html += (labHtml || '<div class="empty">No lab orders found.</div>') + '</div>';
  }

  html += '<div class="tab-content" id="tab-imaging"><div class="empty">Loading imaging studies…</div></div>';

  document.getElementById("profileBody").innerHTML = html;
  loadProfileImaging(p.id);

  // Tab switching
  document.querySelectorAll("#profileBody .tab").forEach(function(tab) {
    tab.addEventListener("click", function() {
      document.querySelectorAll("#profileBody .tab").forEach(function(t) { t.classList.remove("active"); });
      document.querySelectorAll("#profileBody .tab-content").forEach(function(c) { c.classList.remove("active"); });
      tab.classList.add("active");
      var tabId = "tab-" + tab.dataset.tab;
      var content = document.getElementById(tabId);
      if (content) content.classList.add("active");
    });
  });

  document.getElementById("profileModal").classList.add("show");
}

/* =========================================================
   PRINT PATIENT REPORT
========================================================= */
/* =========================================================
   ENCOUNTER DELETION
   Single source of truth: the backend /api/deletion-requests.
   Per ISO 15189: no hard-delete. Original data is retained,
   and every decision is recorded with actor + timestamp.
   ========================================================= */

function currentActorName() {
  var u = window.lcGetUser && window.lcGetUser();
  return (u && u.name) || "Unknown";
}

function isAdminUser() {
  var u = window.lcGetUser && window.lcGetUser();
  return !!(u && u.id === "admin");
}

/**
 * Delete-button handler. Branches by role but always routes through
 * the backend.
 *   - Receptionist / non-admin → create a pending request
 *   - Admin → create + immediately approve (backend still records
 *             both the "created" and "approved" audit events so the
 *             trail is complete)
 */
function deleteEncounterAction(patientId, visitId) {
  var p = patients.find(function (x) { return x.id === patientId; });
  if (!p) return;
  var e = (p.encounters || []).find(function (x) { return x.visitId === visitId; });
  if (!e) return;
  if (e.status === "Deleted") {
    showToast("This encounter is already deleted", "info");
    return;
  }
  if (isAdminUser()) {
    openAdminDeleteModal(patientId, visitId);
  } else {
    openRequestDeletionModal(patientId, visitId);
  }
}

/* ---- Admin path: create + auto-approve ---- */
function openAdminDeleteModal(patientId, visitId) {
  document.getElementById("adminDeleteSubTitle").textContent = visitId;
  document.getElementById("adminDeleteReason").value = "";
  document.getElementById("adminDeleteAlert").innerHTML = "";
  var modal = document.getElementById("adminDeleteEncounterModal");
  modal.dataset.patientId = patientId;
  modal.dataset.visitId = visitId;
  modal.classList.add("show");
}

async function confirmAdminDelete() {
  var modal = document.getElementById("adminDeleteEncounterModal");
  var patientId = modal.dataset.patientId;
  var visitId = modal.dataset.visitId;
  var reason = document.getElementById("adminDeleteReason").value.trim();
  var alertEl = document.getElementById("adminDeleteAlert");

  if (!reason) {
    alertEl.innerHTML = '<div class="alert alert-danger">Please enter a reason.</div>';
    return;
  }

  var p = patients.find(function (x) { return x.id === patientId; });
  var enc = p && (p.encounters || []).find(function (x) { return x.visitId === visitId; });
  var apiBase = (window.LABCORE_API_BASE || "");
  var baseUrl = (apiBase.endsWith("/api") ? apiBase : apiBase.replace(/\/+$/, "") + "/api");
  var headers = {
    
    "Content-Type": "application/json"
  };

  try {
    // 1. Create the request
    var createRes = await fetch(baseUrl + "/deletion-requests", {
      method: "POST",
      headers: headers,
      body: JSON.stringify({
        entityType: "encounter",
        entityId: visitId,
        requestType: "Delete patient encounter",
        reason: reason,
        patientId: patientId,
        patientName: p ? p.fullName : null,
        visitId: visitId,
        department: enc && enc.department ? enc.department : "Consultation",
        priority: "normal",
        payload: {
          encounterId: visitId,
          service: enc ? enc.service : null,
          date: enc ? enc.date : null
        }
      })
    });

    var createData = await createRes.json().catch(function () { return {}; });
    if (!createRes.ok) {
      throw new Error(createData.message || createData.error || ("HTTP " + createRes.status));
    }
    var requestId = createData.id;

    // 2. Immediately approve it (admin authority)
    var approveRes = await fetch(baseUrl + "/deletion-requests/" + encodeURIComponent(requestId) + "/approve", {
      method: "POST",
      headers: headers,
      body: JSON.stringify({ note: reason })
    });
    var approveData = await approveRes.json().catch(function () { return {}; });
    if (!approveRes.ok) {
      throw new Error(approveData.message || approveData.error || ("HTTP " + approveRes.status));
    }

    closeModal("adminDeleteEncounterModal");
    showToast("Encounter " + visitId + " deleted (soft-delete, audited)", "success");

    // Reload from backend so the local view reflects the server truth
    if (typeof refreshPatientsFromServer === "function") {
      await refreshPatientsFromServer();
    } else {
      // Fallback: re-read local cache after the server call completed
      patients = window.lcMemPatients();
      renderPatients();
    }
  } catch (err) {
    alertEl.innerHTML =
      '<div class="alert alert-danger">Deletion failed: ' + esc(err.message || "unknown error") + '</div>';
  }
}

/* ---- Receptionist path: create only ---- */
function openRequestDeletionModal(patientId, visitId) {
  document.getElementById("requestDeletionSubTitle").textContent = visitId;
  document.getElementById("requestDeletionReason").value = "";
  document.getElementById("requestDeletionAlert").innerHTML = "";
  var modal = document.getElementById("requestDeletionModal");
  modal.dataset.patientId = patientId;
  modal.dataset.visitId = visitId;
  modal.classList.add("show");
}

async function submitDeletionRequest() {
  var modal = document.getElementById("requestDeletionModal");
  var patientId = modal.dataset.patientId;
  var visitId = modal.dataset.visitId;
  var reason = document.getElementById("requestDeletionReason").value.trim();

  if (!reason) {
    document.getElementById("requestDeletionAlert").innerHTML =
      '<div class="alert alert-danger">Please enter a reason.</div>';
    return;
  }

  var p = patients.find(function (x) { return x.id === patientId; });
  var enc = p && (p.encounters || []).find(function (e) { return e.visitId === visitId; });

  var apiBase = (window.LABCORE_API_BASE || "");
  var url = (apiBase.endsWith("/api") ? apiBase : apiBase.replace(/\/+$/, "") + "/api") + "/deletion-requests";

  try {
    var res = await fetch(url, {
      method: "POST",
      headers: {
        
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        entityType: "encounter",
        entityId: visitId,
        requestType: "Delete patient encounter",
        reason: reason,
        patientId: patientId,
        patientName: p ? p.fullName : null,
        visitId: visitId,
        department: enc && enc.department ? enc.department : "Consultation",
        priority: "normal",
        payload: {
          encounterId: visitId,
          service: enc ? enc.service : null,
          date: enc ? enc.date : null
        }
      })
    });
    var data = await res.json().catch(function () { return {}; });

    if (res.status === 409 && data.error === "already_pending") {
      document.getElementById("requestDeletionAlert").innerHTML =
        '<div class="alert alert-warning">A deletion request for this encounter is already pending.</div>';
      return;
    }
    if (!res.ok) {
      throw new Error(data.message || data.error || ("HTTP " + res.status));
    }

    closeModal("requestDeletionModal");
    showToast("Deletion request submitted to admin for review", "success");
    refreshDeletionRequestsBanner();
  } catch (err) {
    document.getElementById("requestDeletionAlert").innerHTML =
      '<div class="alert alert-danger">Could not submit request: ' + esc(err.message || "unknown error") + '</div>';
  }
}

/* ---- Admin banner (uses backend only) ---- */
async function refreshDeletionRequestsBanner() {
  var banner = document.getElementById("deletionRequestsBanner");
  if (!banner) return;
  if (!isAdminUser()) { banner.style.display = "none"; return; }

  try {
    var apiBase = (window.LABCORE_API_BASE || "");
    var url = (apiBase.endsWith("/api") ? apiBase : apiBase.replace(/\/+$/, "") + "/api")
      + "/deletion-requests?status=pending";
    var res = await fetch(url, {
      headers: {}
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    var pending = await res.json();
    if (!Array.isArray(pending) || !pending.length) {
      banner.style.display = "none";
      return;
    }
    document.getElementById("deletionRequestsText").textContent =
      pending.length + " pending encounter deletion request" + (pending.length === 1 ? "" : "s");
    banner.style.display = "block";
    window._pendingDeletionRequests = pending;
  } catch (e) {
    banner.style.display = "none";
  }
}

function openDeletionRequestsModal() {
  var body = document.getElementById("deletionRequestsBody");
  var list = window._pendingDeletionRequests || [];
  if (!list.length) {
    body.innerHTML = '<div style="color:#888;padding:12px">No pending requests.</div>';
  } else {
    body.innerHTML = list.map(function (r) {
      return '<div style="padding:10px 0;border-bottom:1px solid #eee">' +
        '<strong>' + esc(r.patientName || r.patientId || '') + '</strong> · ' + esc(r.visitId || r.entityId || '') +
        '<div style="font-size:12px;color:#666;margin:4px 0">' + esc(r.reason || '') + '</div>' +
        '<button class="btn btn-sm btn-success" onclick="reviewDeletionRequest(\'' + esc(r.id) + '\',\'approve\')">Approve</button> ' +
        '<button class="btn btn-sm btn-outline" onclick="reviewDeletionRequest(\'' + esc(r.id) + '\',\'reject\')">Reject</button>' +
        '</div>';
    }).join('');
  }
  document.getElementById("deletionRequestsModal").classList.add("show");
}

async function reviewDeletionRequest(id, action) {
  var apiBase = (window.LABCORE_API_BASE || "");
  var base = (apiBase.endsWith("/api") ? apiBase : apiBase.replace(/\/+$/, "") + "/api");
  try {
    var res = await fetch(base + "/deletion-requests/" + encodeURIComponent(id) + "/" + action, {
      method: "POST",
      headers: {  "Content-Type": "application/json" },
      body: JSON.stringify({ note: action })
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    showToast(action === "approve" ? "Request approved" : "Request rejected", "success");
    closeModal("deletionRequestsModal");
    await refreshDeletionRequestsBanner();
    if (typeof refreshPatientsFromServer === "function") await refreshPatientsFromServer();
  } catch (e) {
    showToast("Could not update request", "error");
  }
}

function openEditPatient(patientId) {
  var p = patients.find(function(x) { return x.id === patientId; });
  if (!p) { showToast("Patient not found", "error"); return; }

  document.getElementById("editPatientSubTitle").textContent =
    p.fullName + " · " + p.id;
  document.getElementById("editPatientAlert").innerHTML = "";

  document.getElementById("ep_fullName").value      = p.fullName || "";
  document.getElementById("ep_preferredName").value = p.preferredName || "";
  document.getElementById("ep_dob").value           = p.dob || "";
  document.getElementById("ep_age").value           = p.dob ? ageFromDob(p.dob) : "";
  // Prefill age mode from existing DOB
  var ageMode = document.getElementById("ep_ageMode");
  var ageInput = document.getElementById("ep_ageInput");
  var ageUnitEl = document.getElementById("ep_ageUnit");
  if (p.ageValue != null && p.ageUnit) {
    ageInput.value = p.ageValue;
    if (ageUnitEl) ageUnitEl.value = p.ageUnit;
    ageMode.value = "age";
  } else if (p.dob) {
    ageMode.value = "dob";
  } else {
    ageMode.value = "age";
    ageInput.value = "";
  }
  toggleAgeMode("ep");
  document.getElementById("ep_sex").value           = p.sex || "";
  document.getElementById("ep_nationalId").value    = p.nationalId || "";
  document.getElementById("ep_mobile").value        = p.mobile || "";
  document.getElementById("ep_email").value         = p.email || "";
  document.getElementById("ep_whatsappOptIn").checked = !!p.whatsappOptIn;
  document.getElementById("ep_emailOptIn").checked    = !!p.emailOptIn;
  document.getElementById("ep_address").value       = p.address || "";
  document.getElementById("ep_emgName").value       = p.emgName || "";
  document.getElementById("ep_emgRelation").value   = p.emgRelation || "";
  document.getElementById("ep_emgMobile").value     = p.emgMobile || "";
  document.getElementById("ep_altPhone").value      = p.altPhone || "";
  document.getElementById("ep_allergies").value     = p.allergies || "";
  document.getElementById("ep_chronic").value       = p.chronic || "";
  document.getElementById("ep_bloodGroup").value    = p.bloodGroup || "";
  document.getElementById("ep_paymentType").value   = p.paymentType || "Self-Pay";
  document.getElementById("ep_insName").value       = p.insName || "";
  document.getElementById("ep_insNumber").value     = p.insNumber || "";

  document.getElementById("editPatientModal").dataset.patientId = patientId;
  document.getElementById("editPatientModal").classList.add("show");
  refreshEditOptIns(patientId);
  setTimeout(function() {
    document.getElementById("ep_fullName").focus();
  }, 200);
}

async function savePatientEdits() {
  var modal = document.getElementById("editPatientModal");
  var patientId = modal.dataset.patientId;
  var p = patients.find(function(x) { return x.id === patientId; });
  if (!p) { showToast("Patient not found", "error"); return; }

  var fullName = document.getElementById("ep_fullName").value.trim();
  var dob      = document.getElementById("ep_dob").value;
  var sex      = document.getElementById("ep_sex").value;
  var mobile   = document.getElementById("ep_mobile").value.trim();

  var alertEl = document.getElementById("editPatientAlert");
  if (!fullName) { alertEl.innerHTML = '<div class="alert alert-danger">Full Legal Name is required.</div>'; return; }
  if (!dob)      { alertEl.innerHTML = '<div class="alert alert-danger">Date of Birth is required.</div>'; return; }
  if (!sex)      { alertEl.innerHTML = '<div class="alert alert-danger">Sex is required.</div>'; return; }
  if (!mobile)   { alertEl.innerHTML = '<div class="alert alert-danger">Mobile Number is required.</div>'; return; }
  if (document.getElementById("ep_emailOptIn").checked &&
      !looksLikeEmailAddress(document.getElementById("ep_email").value)) {
    alertEl.innerHTML = '<div class="alert alert-danger">Email notifications are ticked — enter a valid email address, or untick it.</div>';
    document.getElementById("ep_email").focus();
    return;
  }

  var before = {
    fullName: p.fullName, preferredName: p.preferredName, dob: p.dob, ageValue: p.ageValue, ageUnit: p.ageUnit, sex: p.sex,
    nationalId: p.nationalId, mobile: p.mobile, email: p.email, address: p.address,
    whatsappOptIn: !!p.whatsappOptIn, emailOptIn: !!p.emailOptIn,
    emgName: p.emgName, emgRelation: p.emgRelation, emgMobile: p.emgMobile, altPhone: p.altPhone,
    allergies: p.allergies, chronic: p.chronic, bloodGroup: p.bloodGroup,
    paymentType: p.paymentType, insName: p.insName, insNumber: p.insNumber
  };

  p.fullName      = fullName;
  p.preferredName = document.getElementById("ep_preferredName").value.trim();
  var epAge = patientAgeFields('ep');
  p.dob = epAge.dob; p.ageValue = epAge.ageValue; p.ageUnit = epAge.ageUnit; p.dobEstimated = epAge.ageValue != null;
  p.sex           = sex;
  p.nationalId    = document.getElementById("ep_nationalId").value.trim();
  p.mobile        = mobile;
  p.email         = document.getElementById("ep_email").value.trim();
  p.whatsappOptIn = document.getElementById("ep_whatsappOptIn").checked;
  p.emailOptIn    = document.getElementById("ep_emailOptIn").checked;
  p.address       = document.getElementById("ep_address").value.trim();
  p.emgName       = document.getElementById("ep_emgName").value.trim();
  p.emgRelation   = document.getElementById("ep_emgRelation").value;
  p.emgMobile     = document.getElementById("ep_emgMobile").value.trim();
  p.altPhone      = document.getElementById("ep_altPhone").value.trim();
  p.allergies     = document.getElementById("ep_allergies").value.trim();
  p.chronic       = document.getElementById("ep_chronic").value.trim();
  p.bloodGroup    = document.getElementById("ep_bloodGroup").value;
  p.paymentType   = document.getElementById("ep_paymentType").value;
  p.insName       = document.getElementById("ep_insName").value.trim();
  p.insNumber     = document.getElementById("ep_insNumber").value.trim();

  var savedEdit = saveToStorage(p);
  syncOptInsAfterSave(p, {
    whatsapp: true,
    email: !!(p.emailOptIn || before.emailOptIn || p.email)
  }, savedEdit);
  try { await savedEdit; } catch (e) {
    renderPatients();
    showPageAlert("Patient " + p.id + " changes were NOT saved on the server (" + e.message +
      "). They are on this device only — reload this page to retry.", 'danger');
    return;
  }

  if (window.lcAudit) {
    window.lcAudit('patient.updated', {
      entity: 'patient',
      entityId: p.id,
      patientName: p.fullName,
      before: before,
      after: {
        fullName: p.fullName, preferredName: p.preferredName, dob: p.dob, ageValue: p.ageValue, ageUnit: p.ageUnit, sex: p.sex,
        nationalId: p.nationalId, mobile: p.mobile, email: p.email, address: p.address,
        whatsappOptIn: p.whatsappOptIn, emailOptIn: p.emailOptIn,
        emgName: p.emgName, emgRelation: p.emgRelation, emgMobile: p.emgMobile, altPhone: p.altPhone,
        allergies: p.allergies, chronic: p.chronic, bloodGroup: p.bloodGroup,
        paymentType: p.paymentType, insName: p.insName, insNumber: p.insNumber
      },
      note: 'Patient demographics updated'
    });
  }

  closeModal("editPatientModal");
  renderPatients();
  showToast("Patient " + p.id + " updated", "success");
  showPageAlert("Patient " + p.id + " updated successfully.");
}
function printPatientReport() {
  if (!currentProfilePatient) {
    showToast('No patient selected', 'warning');
    return;
  }
  var p = currentProfilePatient;
  var printWindow = window.open('', '_blank', 'width=800,height=600');
  if (!printWindow) {
    showToast('Please allow popups for printing', 'warning');
    return;
  }

  var encountersHtml = '';
  (p.encounters || []).forEach(function(e) {
    encountersHtml +=
      '<div style="border-bottom:1px solid #ddd;padding:8px 0;">' +
      '<strong>' + e.date + ' · ' + e.service + '</strong>' +
      (e.consultant ? ' · ' + e.consultant : '') +
      '<span style="float:right;">' + e.status + '</span>' +
      '<div style="font-size:12px;color:#666;">' + (e.chiefComplaint || 'No complaint') + '</div>' +
      '<div style="font-size:11px;color:#888;">Orders: ' + (e.orders || []).length +
      (moneyOK() ? ' · Billing: ' + formatMoney((e.billing || []).reduce(function(s,b) { return s + b.amount; }, 0)) : '') + '</div>' +
      '</div>';
  });

  var doc = printWindow.document;
  doc.open();
  while (doc.firstChild) doc.removeChild(doc.firstChild);

  var htmlEl = doc.createElement('html');
  var head = doc.createElement('head');
  var title = doc.createElement('title');
  title.textContent = 'Patient Report - ' + (p.fullName || '');
  head.appendChild(title);
  var style = doc.createElement('style');
  style.textContent =
    'body{font-family:Arial,sans-serif;padding:20px;color:#1a1a2e;}' +
    'h1{color:#2A2656;border-bottom:2px solid #2A2656;padding-bottom:10px;}' +
    '.info{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;background:#F8F7FB;padding:15px;border-radius:6px;margin:10px 0;}' +
    '.info .label{font-size:9px;text-transform:uppercase;color:#888;}.info .value{font-weight:600;}' +
    '.section{margin:15px 0;}.section h3{color:#3A3577;margin-bottom:8px;}' +
    '@media print{body{padding:10px;}}';
  head.appendChild(style);

  var body = doc.createElement('body');
  var h1 = doc.createElement('h1');
  body.appendChild(lcFacilityLetterhead(doc));
  h1.textContent = 'Patient Report';
  body.appendChild(h1);
  var gen = doc.createElement('div');
  gen.setAttribute('style', 'font-size:12px;color:#888;');
  gen.textContent = 'Generated: ' + new Date().toLocaleString();
  body.appendChild(gen);

  var info = doc.createElement('div');
  info.className = 'info';
  function addInfo(label, value) {
    var cell = doc.createElement('div');
    var lb = doc.createElement('div');
    lb.className = 'label';
    lb.textContent = label;
    var val = doc.createElement('div');
    val.className = 'value';
    val.textContent = value == null || value === '' ? '-' : String(value);
    cell.appendChild(lb);
    cell.appendChild(val);
    info.appendChild(cell);
  }
  addInfo('Name', p.fullName);
  addInfo('Patient ID', p.id);
  addInfo('DOB / Age', (p.dob || '-') + ' (' + ageFromDob(p.dob) + ')');
  addInfo('Sex', p.sex || '-');
  addInfo('Mobile', p.mobile || '-');
  addInfo('Blood Group', p.bloodGroup || 'Unknown');
  addInfo('Allergies', p.allergies || 'NKA');
  addInfo('Payment', p.paymentType || '-');
  addInfo('Encounters', (p.encounters || []).length);
  body.appendChild(info);

  var section = doc.createElement('div');
  section.className = 'section';
  var sh = doc.createElement('h3');
  sh.textContent = 'Encounters (' + (p.encounters || []).length + ')';
  section.appendChild(sh);
  var wrap = doc.createElement('div');
  wrap.innerHTML = encountersHtml || '<div style="color:#888;">No encounters recorded.</div>';
  section.appendChild(wrap);
  body.appendChild(section);

  var foot = doc.createElement('div');
  foot.setAttribute('style', 'margin-top:20px;font-size:10px;color:#888;border-top:1px solid #ddd;padding-top:10px;');
  foot.textContent = (window.lcFacilityName ? window.lcFacilityName() : 'Diagnostic Centre') + ((window.lcSettings && window.lcSettings.locationLine && window.lcSettings.locationLine()) ? ' — ' + window.lcSettings.locationLine() : '');
  body.appendChild(foot);

  htmlEl.appendChild(head);
  htmlEl.appendChild(body);
  doc.appendChild(htmlEl);
  setTimeout(function() { printWindow.print(); }, 400);
}


/* v8.9.32: save the patient profile report as PDF / Word.
   One patient, facility-branded; saving is not delivery. */
function savePatientReport(kind) {
  if (!currentProfilePatient) {
    showToast('No patient selected', 'warning');
    return;
  }
  if (!window.lcReportSave) {
    showToast('Save is not available yet. Refresh and try again.', 'error');
    return;
  }
  var p = currentProfilePatient;
  var facility = window.lcFacilityName ? window.lcFacilityName() : 'Diagnostic Centre';
  var rows = [
    ['Name', p.fullName], ['Patient ID', p.id],
    ['DOB / Age', (p.dob || '-') + ' (' + ageFromDob(p.dob) + ')'],
    ['Sex', p.sex || '-'], ['Mobile', p.mobile || '-'],
    ['Blood Group', p.bloodGroup || 'Unknown'],
    ['Allergies', p.allergies || 'NKA'],
    ['Payment', p.paymentType || '-'],
    ['Encounters', (p.encounters || []).length]
  ];
  /* v8.9.33: identical layout to printPatientReport, so Save as
     PDF/Word look exactly like printing the patient report. */
  var encHtml = (p.encounters || []).map(function (e) {
    return '<div style="border-bottom:1px solid #ddd;padding:8px 0;">' +
      '<strong>' + esc(e.date || '') + ' · ' + esc(e.service || '') + '</strong>' +
      (e.consultant ? ' · ' + esc(e.consultant) : '') +
      '<span style="float:right;">' + esc(e.status || '') + '</span>' +
      '<div style="font-size:12px;color:#666;">' + esc(e.chiefComplaint || 'No complaint') + '</div>' +
      '<div style="font-size:11px;color:#888;">Orders: ' + (e.orders || []).length + '</div></div>';
  }).join('') || '<div style="color:#888;">No encounters recorded.</div>';
  var infoHtml = rows.map(function (r) {
    return '<div><div class="label">' + esc(r[0]) + '</div>' +
      '<div class="value">' + esc(r[1] == null ? '-' : r[1]) + '</div></div>';
  }).join('');
  var st0 = (window.lcSettings && window.lcSettings.get) ? window.lcSettings.get() : {};
  var logoHtml = st0.logoDataUrl
    ? '<img src="' + esc(st0.logoDataUrl) + '" alt="" style="max-height:54px;max-width:120px;object-fit:contain;">'
    : '';
  var contactLine = [st0.addressLine1, st0.city, st0.phonePrimary, st0.email]
    .filter(Boolean).join('  ·  ');
  var html = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Patient Report</title>' +
    '<style>@page{size:A4 portrait;margin:14mm 14mm 16mm 14mm;' +
    '@bottom-center{content:"Page " counter(page) " of " counter(pages);font-size:9px;color:#7d8a95;}}' +
    'body{font-family:Arial,sans-serif;color:#1a1a2e;font-size:11px;line-height:1.45;margin:0;background:#fff;}' +
    '*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact;}' +
    '.letterhead{display:flex;align-items:center;gap:14px;padding-bottom:10px;border-bottom:3px solid #2A2656;}' +
    '.letterhead h1{font-size:20px;color:#2A2656;margin:0;}' +
    '.lh-contact{font-size:10px;color:#5F6B7A;margin-top:2px;}' +
    'h2{color:#2A2656;border-bottom:2px solid #2A2656;padding-bottom:10px;font-size:16px;}' +
    '.info{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;background:#F8F7FB;padding:15px;border-radius:6px;margin:10px 0;}' +
    '.info .label{font-size:9px;text-transform:uppercase;color:#888;}' +
    '.info .value{font-weight:600;font-size:11px;}' +
    '.section{margin:15px 0;}.section h3{color:#3A3577;margin-bottom:8px;font-size:13px;}' +
    '.foot{margin-top:20px;font-size:10px;color:#888;border-top:1px solid #ddd;padding-top:10px;}' +
    '</style></head><body>' +
    '<div class="letterhead">' + logoHtml + '<div><h1>' + esc(facility) + '</h1>' +
    (contactLine ? '<div class="lh-contact">' + esc(contactLine) + '</div>' : '') +
    '</div></div>' +
    '<h2>Patient Report</h2>' +
    '<div style="font-size:12px;color:#888;">Generated: ' + esc(new Date().toLocaleString()) + '</div>' +
    '<div class="info">' + infoHtml + '</div>' +
    '<div class="section"><h3>Encounters (' + (p.encounters || []).length + ')</h3>' + encHtml + '</div>' +
    '<div class="foot">' + esc(facility) +
    ((window.lcSettings && window.lcSettings.locationLine && window.lcSettings.locationLine())
      ? ' — ' + esc(window.lcSettings.locationLine()) : '') + '</div>' +
    '</body></html>';
  var st = (window.lcSettings && window.lcSettings.get) ? window.lcSettings.get() : {};
  var name = [st.facilityShort || facility, p.id || 'patient',
    new Date().toISOString().slice(0, 10).replace(/-/g, ''), 'Patient-Report'].join('_');
  if (kind === 'word') window.lcReportSave.saveWord(html, name);
  else window.lcReportSave.savePdf(html, name);
  if (window.lcAudit) {
    window.lcAudit(kind === 'word' ? 'report.saved_word' : 'report.saved_pdf', {
      entity: 'patient', entityId: p.id, patientId: p.id,
      note: 'Patient profile report saved as ' + (kind === 'word' ? 'Word' : 'PDF')
    });
  }
}

// v8.8 white-label letterhead from facility settings (name/short/logo/
// address/contact); neutral fallback when unset.
function lcFacilityLetterhead(doc) {
  var wrap = doc.createElement('div');
  wrap.setAttribute('style', 'display:flex;gap:12px;align-items:center;margin-bottom:6px;');
  var st = (window.lcSettings && window.lcSettings.get) ? window.lcSettings.get() : {};
  if (st.logoDataUrl) {
    var img = doc.createElement('img');
    img.src = st.logoDataUrl; img.alt = '';
    img.setAttribute('style', 'height:52px;width:auto;object-fit:contain;');
    wrap.appendChild(img);
  }
  var lines = doc.createElement('div');
  var name = doc.createElement('div');
  name.setAttribute('style', 'font-size:18px;font-weight:800;');
  name.textContent = (window.lcFacilityName ? window.lcFacilityName() : 'Diagnostic Centre') +
    (st.facilityShort ? ' (' + st.facilityShort + ')' : '');
  lines.appendChild(name);
  var addr = [st.addressLine1, st.addressLine2, st.city, st.region, st.country].filter(Boolean).join(', ');
  var contact = [st.phonePrimary, st.phoneSecondary, st.email, st.website].filter(Boolean).join(' · ');
  [addr, contact].forEach(function (t) {
    if (!t) return;
    var d = doc.createElement('div');
    d.setAttribute('style', 'font-size:11px;color:#555;');
    d.textContent = t; lines.appendChild(d);
  });
  wrap.appendChild(lines);
  return wrap;
}

function openEncounterDetail(patientId, visitId) {
  var patient = patients.find(function(p) { return p.id === patientId; });
  var encounter = patient.encounters.find(function(e) { return e.visitId === visitId; });
  if (!encounter) return;

  document.getElementById("encDetailSubTitle").textContent = patient.fullName + " · " + visitId + " · " + encounter.date;

  var total = 0;
  (encounter.billing || []).forEach(function(b) { total += b.amount; });

  var html = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px">' +
    '<div><h3 style="font-size:18px;margin-bottom:4px">' + encounter.service + (encounter.consultant ? " — " + encounter.consultant : "") + '</h3>' +
    '<div style="font-size:13px;color:#5F5B75">' +
    (encounter.department ? encounter.department + " · " : "") +
    'Priority: ' + (encounter.priority || "Routine") + ' · ' +
    'Created: ' + new Date(encounter.createdAt).toLocaleString() +
    (encounter.closedAt ? " · Closed: " + new Date(encounter.closedAt).toLocaleString() : "") +
    '</div></div>' +
    statusBadge(encounter.status) +
    '</div>';

  if (encounter.chiefComplaint) {
    html += '<div class="info-item" style="margin-bottom:14px"><div class="label">Chief Complaint</div><div class="value">' + esc(encounter.chiefComplaint) + '</div></div>';
  }

  if (encounter.clinicalNotes) {
    html += '<div class="section-title">Clinical Notes</div><div style="background:#f6f7f5;border:1px solid #DAD8E3;border-radius:6px;padding:12px;margin-bottom:16px;font-size:13.5px">' + esc(encounter.clinicalNotes) + '</div>';
  }

  html += '<div class="section-title">Orders & Results</div>';
  if ((encounter.orders || []).length === 0) {
    html += '<div class="empty" style="padding:20px">No orders placed during this encounter.</div>';
  } else {
    html += '<table style="width:100%;margin-bottom:20px"><thead><tr><th>Type</th><th>Item</th><th>Status</th><th>Result / Notes</th></tr></thead><tbody>';
    encounter.orders.forEach(function(o) {
      html += '<tr><td>' + o.type + '</td><td>' + esc(o.item) + '</td><td>' + statusBadge(o.status) + '</td><td>' + (esc(o.result) || (o.qty ? "Qty: " + o.qty : "—")) + '</td></tr>';
    });
    html += '</tbody></table>';
  }

  html += '<div class="lc-money"><div class="section-title">Billing for this Encounter</div><table style="width:100%"><thead><tr><th>Item</th><th style="text-align:right">Amount</th></tr></thead><tbody>';
  if ((encounter.billing || []).length === 0) {
    html += '<tr><td colspan="2" class="empty">No charges recorded.</td></tr>';
  } else {
    encounter.billing.forEach(function(b) {
      html += '<tr><td>' + esc(b.item) + '</td><td style="text-align:right">' + formatMoney(b.amount) + '</td></tr>';
    });
  }
  html += '<tr class="total-row"><td style="text-align:right">Encounter Total</td><td style="text-align:right">' + formatMoney(total) + '</td></tr>';
  html += '</tbody></table></div>';

  document.getElementById("encounterDetailBody").innerHTML = html;
  document.getElementById("encounterDetailModal").classList.add("show");
    var delBtn = document.getElementById("encDetailDeleteBtn");
  var encIsDeleted = encounter.status === "Deleted";
  delBtn.textContent = encIsDeleted ? "🗑️ Deleted" : (isAdminUser() ? "🗑️ Delete Encounter" : "📩 Request Deletion");
  delBtn.disabled = encIsDeleted;
  delBtn.onclick = function () {
    closeModal("encounterDetailModal");
    deleteEncounterAction(patientId, visitId);
  };
}

function printEncounterReport() {
  var content = document.getElementById('encounterDetailBody');
  if (!content) return;
  var printWindow = window.open('', '_blank', 'width=800,height=600');
  if (!printWindow) {
    showToast('Please allow popups for printing', 'warning');
    return;
  }
  var titleEl = document.getElementById('encDetailSubTitle');
  var title = titleEl ? titleEl.textContent : 'Encounter Report';
  var doc = printWindow.document;
  doc.open();
  while (doc.firstChild) doc.removeChild(doc.firstChild);
  var htmlEl = doc.createElement('html');
  var head = doc.createElement('head');
  var t = doc.createElement('title');
  t.textContent = title;
  head.appendChild(t);
  var style = doc.createElement('style');
  style.textContent =
    'body{font-family:Arial,sans-serif;padding:20px;color:#1a1a2e;}' +
    'h1{color:#2A2656;border-bottom:2px solid #2A2656;padding-bottom:10px;}' +
    '.section-title{font-size:13px;font-weight:700;color:#3A3577;border-bottom:1px solid #ddd;padding-bottom:6px;margin:10px 0;text-transform:uppercase;}' +
    'table{width:100%;border-collapse:collapse;font-size:12px;}' +
    'th{background:#f5f7f9;text-align:left;padding:8px;border-bottom:1px solid #ddd;}' +
    'td{padding:8px;border-bottom:1px solid #eee;}' +
    '.badge{display:inline-block;padding:2px 8px;border-radius:10px;font-size:10px;font-weight:700;}' +
    '.total-row{font-weight:700;background:#f0f7ff;}@media print{body{padding:10px;}}';
  head.appendChild(style);
  var body = doc.createElement('body');
  var h1 = doc.createElement('h1');
  body.appendChild(lcFacilityLetterhead(doc));
  h1.textContent = 'Encounter Report';
  body.appendChild(h1);
  var meta = doc.createElement('div');
  meta.setAttribute('style', 'font-size:12px;color:#888;');
  meta.textContent = title + ' - Generated: ' + new Date().toLocaleString();
  body.appendChild(meta);
  body.appendChild(doc.createElement('hr'));
  body.appendChild(content.cloneNode(true));
  var foot = doc.createElement('div');
  foot.setAttribute('style', 'margin-top:20px;font-size:10px;color:#888;border-top:1px solid #ddd;padding-top:10px;');
  foot.textContent = (window.lcFacilityName ? window.lcFacilityName() : 'Diagnostic Centre') + ((window.lcSettings && window.lcSettings.locationLine && window.lcSettings.locationLine()) ? ' — ' + window.lcSettings.locationLine() : '');
  body.appendChild(foot);
  htmlEl.appendChild(head);
  htmlEl.appendChild(body);
  doc.appendChild(htmlEl);
  setTimeout(function() { printWindow.print(); }, 400);
}

/* =========================================================
   BILLING
========================================================= */
function openBilling(patientId) {
  var p = patients.find(function(x) { return x.id === patientId; });
  if (!p) return;

  document.getElementById("billingSubTitle").textContent = p.fullName + " · " + p.id;

  var totalBilled = 0;
  (p.encounters || []).forEach(function(e) {
    (e.billing || []).forEach(function(b) {
      totalBilled += b.amount;
    });
  });

  var html = '<div class="alert alert-info">Complete billing history for this patient. Click any Visit ID to see the clinical detail of that encounter.</div>' +
    '<table style="width:100%"><thead><tr><th>Date</th><th>Visit ID</th><th>Service</th><th>Item</th><th style="text-align:right">Amount</th></tr></thead><tbody>';
  var hasBilling = false;
  (p.encounters || []).forEach(function(e) {
    (e.billing || []).forEach(function(b) {
      hasBilling = true;
      html += '<tr><td>' + e.date + '</td><td><a href="#" onclick="closeModal(\'billingModal\'); openEncounterDetail(\'' + p.id + '\',\'' + e.visitId + '\'); return false;" style="color:#3A3577">' + e.visitId + '</a></td><td>' + e.service + '</td><td>' + esc(b.item) + '</td><td style="text-align:right">' + formatMoney(b.amount) + '</td></tr>';
    });
  });
  if (!hasBilling) {
    html += '<tr><td colspan="5" class="empty">No billing records yet.</td></tr>';
  }
  html += '<tr class="total-row"><td colspan="4" style="text-align:right">Total Billed to Date</td><td style="text-align:right">' + formatMoney(totalBilled) + '</td></tr>';
  html += '</tbody></table>';
  document.getElementById("billingBody").innerHTML = html;
  document.getElementById("billingModal").classList.add("show");
}

function lcShownPatients() {
  return Array.isArray(window.__lcFilteredPatients)
    ? window.__lcFilteredPatients
    : patients.filter(function (p) { return p.status !== 'merged'; });
}
function exportBillingData(event) {
  if (!currentProfilePatient) {
    showToast('No patient selected', 'warning');
    return;
  }
  var p = currentProfilePatient;
  var data = [];
  (p.encounters || []).forEach(function(e) {
    (e.billing || []).forEach(function(b) {
      data.push({
        'Date': e.date,
        'Visit ID': e.visitId,
        'Service': e.service,
        'Item': b.item,
        'Amount': b.amount
      });
    });
  });
  if (!data.length) {
    showToast('No billing data to export', 'warning');
    return;
  }
  window.lcExportMenu(event, function () {
    return { title: 'Patient Billing', sheetName: 'Billing',
      filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') + '_Billing_' + p.id + '_' + new Date().toISOString().slice(0,10),
      subtitle: 'Patient: ' + (p.fullName || '') + ' (' + p.id + ')',
      rows: data };
  });
}

/* =========================================================
   EXPORT PATIENT LIST
========================================================= */
function exportPatientList(event) {
  var data = lcShownPatients().map(function(p) {
    var totalBilled = 0;
    (p.encounters || []).forEach(function(e) {
      (e.billing || []).forEach(function(b) {
        totalBilled += b.amount;
      });
    });
    return {
      'Patient ID': p.id,
      'Name': p.fullName,
      'DOB': p.dob || '—',
      'Age': ageFromDob(p.dob),
      'Sex': p.sex || '—',
      'Mobile': p.mobile || '—',
      'Email': p.email || '—',
      'Blood Group': p.bloodGroup || 'Unknown',
      'Allergies': p.allergies || 'NKA',
      'Payment Type': p.paymentType || '—',
      'Insurance': p.insName || '—',
      'Encounters': (p.encounters || []).length,
      'Total Billed': totalBilled
    };
  });
  window.lcExportMenu(event, function () {
    return { title: 'Patients', sheetName: 'Patients',
      filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') + '_Patients_' + new Date().toISOString().slice(0,10),
      subtitle: 'Patients matching the current list filters',
      rows: data };
  });
}

function exportPatientsWithTests(event) {
  var data = [];
  lcShownPatients().forEach(function (p) {
    (p.encounters || []).forEach(function (e) {
      var orders = (e.orders || []).filter(function (o) { return isLabType(o.type) || isImagingType(o.type) || !o.type; });
      if (!orders.length) {
        data.push({
          'Patient ID': p.id, 'Name': p.fullName, 'Sex': p.sex || '', 'Mobile': p.mobile || '',
          'Visit ID': e.visitId, 'Date': e.date || '', 'Service': e.service || '',
          'Test / Exam': '(none)', 'Type': '', 'Status': e.status || '', 'Referring Doctor': e.referringDoctorName || ''
        });
        return;
      }
      orders.forEach(function (o) {
        data.push({
          'Patient ID': p.id,
          'Name': p.fullName,
          'Sex': p.sex || '',
          'Mobile': p.mobile || '',
          'Visit ID': e.visitId,
          'Date': e.date || (o.orderedAt || '').slice(0, 10),
          'Service': e.service || o.type || '',
          'Test / Exam': o.item || o.name || '',
          'Type': o.type || '',
          'Status': o.resultStatus || o.status || '',
          'Referring Doctor': e.referringDoctorName || e.consultant || ''
        });
      });
    });
  });
  if (!data.length) { showToast('No requested tests to export', 'warning'); return; }
  window.lcExportMenu(event, function () {
    return { title: 'Patients and Requested Tests', sheetName: 'Requested tests',
      filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') + '_Patients_Requested_Tests_' + new Date().toISOString().slice(0,10),
      subtitle: 'Patients matching the current list filters',
      rows: data };
  });
}

function exportPatientsWithReports(event) {
  window.lcExportMenu(event, async function () {
  var shownIds = {};
  lcShownPatients().forEach(function (p) { shownIds[p.id] = true; });
  var data = [];
  lcShownPatients().forEach(function (p) {
    (p.encounters || []).forEach(function (e) {
      (e.orders || []).forEach(function (o) {
        if (o.type && !isLabType(o.type)) return;
        var ready = o.resultStatus === 'Validated' || o.status === 'Validated' || o.status === 'Completed';
        if (!ready) return;
        data.push({
          'Category': 'Lab',
          'Patient ID': p.id,
          'Name': p.fullName,
          'Sex': p.sex || '',
          'Mobile': p.mobile || '',
          'Visit ID': e.visitId,
          'Date': (o.validatedAt || e.date || '').toString().slice(0, 10),
          'Test / Exam': o.item || '',
          'Result / Report': o.result || o.value || '',
          'Unit': o.unit || '',
          'Flag': o.flag || '',
          'Status': o.resultStatus || o.status || '',
          'Reported by': o.validatedByDisplay || o.validatedBy || '',
          'Reported at': o.validatedAt || ''
        });
      });
    });
  });

  try {
    var studies = await window.lcApiFetch('/imaging/studies/all');
    (Array.isArray(studies) ? studies : []).filter(function (s) { return shownIds[s.patientId]; }).forEach(function (s) {
      var st = s.status || '';
      if (['Reported', 'Verified', 'Released', 'Amended'].indexOf(st) < 0) return;
      var mod = (s.modality || '').toUpperCase();
      var category = mod === 'US' ? 'Scan' : 'X-ray';
      var report = [s.findings, s.impression, s.reportText].filter(Boolean).join(' | ');
      data.push({
        'Category': category,
        'Patient ID': s.patientId || '',
        'Name': s.patientName || '',
        'Sex': s.sex || '',
        'Mobile': s.mobile || '',
        'Visit ID': s.visitId || '',
        'Date': (s.verifiedAt || s.reportedAt || s.createdAt || '').toString().slice(0, 10),
        'Test / Exam': ((s.modality || '') + ' — ' + (s.studyDescription || 'Imaging')).trim(),
        'Result / Report': report || st,
        'Unit': '',
        'Flag': '',
        'Status': st,
        'Reported by': s.verifiedByName || s.reportedByName || '',
        'Reported at': s.verifiedAt || s.reportedAt || ''
      });
    });
  } catch (e) { console.warn('imaging export skipped', e); }

  if (!data.length) { showToast('No lab, scan or x-ray reports to export', 'warning'); return null; }
  return { title: 'Patients and Reports', sheetName: 'Reports',
    filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') + '_Patients_Reports_' + new Date().toISOString().slice(0,10),
    subtitle: 'Patients matching the current list filters',
    rows: data };
  });
}

/* =========================================================
   STATISTICS
========================================================= */
function showPatientStatistics() {
  var modal = document.getElementById('statsModal');
  document.getElementById('statsSubTitle').textContent = 'Demographic and activity overview · ' + new Date().toLocaleDateString();
  
  var total = patients.length;
  var male = 0, female = 0, other = 0;
  var active = 0, totalEncounters = 0, totalOrders = 0;
  var bloodGroups = {};
  var paymentTypes = {};
  
  patients.forEach(function(p) {
    if (p.sex === "Male") male++;
    else if (p.sex === "Female") female++;
    else other++;
    
    if (p.encounters && p.encounters.length > 0) {
      active++;
      totalEncounters += p.encounters.length;
      p.encounters.forEach(function(e) {
        (e.orders || []).forEach(function(o) {
          if (isLabType(o.type)) totalOrders++;
        });
      });
    }
    
    var bg = p.bloodGroup || 'Unknown';
    bloodGroups[bg] = (bloodGroups[bg] || 0) + 1;
    
    var pt = p.paymentType || 'Unknown';
    paymentTypes[pt] = (paymentTypes[pt] || 0) + 1;
  });
  
  var html = '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:16px;">' +
    '<div class="dashboard-card"><div class="label">Total Patients</div><div class="number" style="font-size:20px;">' + total + '</div></div>' +
    '<div class="dashboard-card"><div class="label">Active Patients</div><div class="number" style="font-size:20px;color:var(--lc-green);">' + active + '</div></div>' +
    '<div class="dashboard-card"><div class="label">Total Encounters</div><div class="number" style="font-size:20px;color:var(--lc-blue);">' + totalEncounters + '</div></div>' +
    '<div class="dashboard-card"><div class="label">Lab Orders</div><div class="number" style="font-size:20px;color:var(--lc-warning);">' + totalOrders + '</div></div>' +
    '</div>' +
    '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;">' +
    '<div style="background:#F8F7FB;padding:14px;border-radius:6px;"><h4 style="font-size:12px;margin-bottom:8px;">Gender Distribution</h4>' +
    '<div style="font-size:14px;">👨 Male: ' + male + ' (' + Math.round(male/total*100) + '%)</div>' +
    '<div style="font-size:14px;">👩 Female: ' + female + ' (' + Math.round(female/total*100) + '%)</div>' +
    (other > 0 ? '<div style="font-size:14px;">Other: ' + other + '</div>' : '') + '</div>' +
    '<div style="background:#F8F7FB;padding:14px;border-radius:6px;"><h4 style="font-size:12px;margin-bottom:8px;">Blood Groups</h4>';
  Object.keys(bloodGroups).forEach(function(bg) {
    html += '<div style="font-size:13px;">' + bg + ': ' + bloodGroups[bg] + '</div>';
  });
  html += '</div><div style="background:#F8F7FB;padding:14px;border-radius:6px;"><h4 style="font-size:12px;margin-bottom:8px;">Payment Types</h4>';
  Object.keys(paymentTypes).forEach(function(pt) {
    html += '<div style="font-size:13px;">' + pt + ': ' + paymentTypes[pt] + '</div>';
  });
  html += '</div></div>';
  
  document.getElementById('statsBody').innerHTML = html;
  modal.classList.add("show");
}

function exportStatistics(event) {
  var shown = lcShownPatients();
  var rows = [['Total patients shown', shown.length]];
  var sexes = {}, blood = {}, pay = {}, encounters = 0, labOrders = 0;
  shown.forEach(function (p) {
    sexes[p.sex || 'Unknown'] = (sexes[p.sex || 'Unknown'] || 0) + 1;
    blood[p.bloodGroup || 'Unknown'] = (blood[p.bloodGroup || 'Unknown'] || 0) + 1;
    pay[p.paymentType || 'Unknown'] = (pay[p.paymentType || 'Unknown'] || 0) + 1;
    encounters += (p.encounters || []).length;
    (p.encounters || []).forEach(function (e) {
      (e.orders || []).forEach(function (o) { if (isLabType(o.type)) labOrders++; });
    });
  });
  rows.push(['Encounters', encounters], ['Lab orders', labOrders]);
  [['Sex', sexes], ['Blood group', blood], ['Payment type', pay]].forEach(function (pair) {
    Object.keys(pair[1]).sort().forEach(function (k) {
      rows.push([pair[0] + ': ' + k, pair[1][k]]);
    });
  });
  window.lcExportMenu(event, function () {
    return { title: 'Patient Statistics', sheetName: 'Statistics',
      filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') + '_Patient-Statistics_' + new Date().toISOString().slice(0,10),
      subtitle: 'Patients matching the current list filters',
      columns: ['Metric', 'Count'], rows: rows };
  });
}

/* =========================================================
   MODAL HELPERS
========================================================= */
function openModal(id) {
  var el = document.getElementById(id);
  if (el) el.classList.add("show");
}
function closeModal(id) {
  var el = document.getElementById(id);
  if (el) el.classList.remove("show");
}

function updateClock() {
  var el = document.getElementById("clock");
  if (el) {
    el.textContent = new Date().toLocaleTimeString("en-GH", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
}
setInterval(updateClock, 1000);
updateClock();

/* =========================================================
   MODAL CLICK OUTSIDE
========================================================= */
document.querySelectorAll('.modal-bg').forEach(function(bg) {
  bg.addEventListener("click", function(e) {
    if (e.target === bg) bg.classList.remove("show");
  });
});

/* =========================================================
   KEYBOARD SHORTCUTS
========================================================= */
document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') {
    document.querySelectorAll('.modal-bg.show').forEach(function(m) { m.classList.remove('show'); });
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
    e.preventDefault();
    var input = document.getElementById('searchInput');
    if (input) input.focus();
  }
});

/* =========================================================
   INIT
========================================================= */
renderPatients();
updateDashboardStats();
refreshDeletionRequestsBanner();
// Load server prices first so a fresh browser shows real prices (and the
// imaging catalogue built from them) without visiting Price Management.
if (window.lcEnsurePricesLoaded) {
  window.lcEnsurePricesLoaded().then(function () { loadImagingCatalogue(); });
} else {
  loadImagingCatalogue();
}

console.log('👥 LabCore Patient Management loaded');
console.log('📊 ' + patients.length + ' patients loaded');



/* =========================================================
   UNIFIED PROCEDURE SEARCH (lab + imaging, with prices)
========================================================= */
var selectedProcedures = { np: [], enc: [] };

function moneyFmt(n) {
  return (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function getProcedurePrice(item) {
  if (item.type === 'lab') {
    if (window.lcGetPanelPrice && item.kind === 'panel') return window.lcGetPanelPrice(item.name, 0) || 0;
    if (window.lcGetTestPrice) return window.lcGetTestPrice(item.name, 0) || 0;
    if (window.lcGetLabTestPrice) return window.lcGetLabTestPrice(item.name, 0) || 0;
  } else {
    if (window.lcGetImagingPrice) return window.lcGetImagingPrice(item.name, 0) || 0;
  }
  return 0;
}

async function searchProcedures(prefix) {
  // Fresh browser: prices may not be cached yet — fetch before showing GHS 0.00.
  if (window.lcEnsurePricesLoaded) { try { await window.lcEnsurePricesLoaded(); } catch (e) {} }
  var input = document.getElementById(prefix + '_procedureInput');
  var list = document.getElementById(prefix + '_procedureSuggestions');
  if (!input || !list) return;
  var q = input.value.trim().toLowerCase();
  if (q.length < 1) { list.classList.remove('show'); return; }

  var results = [];

  // Lab tests / panels
  (labCatalogue || []).forEach(function (item) {
    var name = (item.name || '').toLowerCase();
    var code = (item.code || '').toLowerCase();
    var label = (item.label || '').toLowerCase();
    if (name.indexOf(q) >= 0 || code.indexOf(q) >= 0 || label.indexOf(q) >= 0) {
      results.push({ name: item.name, type: 'lab', kind: item.kind || 'test', label: item.label || item.name });
    }
  });

  // Imaging
  (RADIOGRAPHER_EXAMS || []).forEach(function (name) {
    if (String(name).toLowerCase().indexOf(q) >= 0) {
      results.push({ name: name, type: 'radiographer', kind: 'exam', label: name });
    }
  });
  (SONOGRAPHER_EXAMS || []).forEach(function (name) {
    if (String(name).toLowerCase().indexOf(q) >= 0) {
      results.push({ name: name, type: 'sonographer', kind: 'exam', label: name });
    }
  });

  results = results.slice(0, 12);
  if (!results.length) {
    list.innerHTML = '<div class="autocomplete-item" style="color:#888;font-style:italic">No match</div>';
  } else {
    list.innerHTML = results.map(function (r, i) {
      var price = getProcedurePrice(r);
      var badge = r.type === 'lab' ? 'LAB' : (r.type === 'sonographer' ? 'SCAN' : 'X-RAY');
      var color = r.type === 'lab' ? '#23714c' : (r.type === 'sonographer' ? '#6b46c1' : '#b7791f');
      return '<div class="autocomplete-item" data-idx="' + i + '" onclick="addProcedureFromSearch(\'' + prefix + '\', ' + i + ')">' +
        '<span style="font-size:10px;background:' + color + ';color:#fff;padding:1px 5px;border-radius:3px;margin-right:6px">' + badge + '</span>' +
        esc(r.label) +
        (moneyOK() ? '<span style="float:right;font-weight:600">GHS ' + moneyFmt(price) + '</span>' : '') + '</div>';
    }).join('');
    // stash results for click
    list._results = results;
  }
  list.classList.add('show');
}

async function addProcedureFromSearch(prefix, idx) {
  if (window.lcEnsurePricesLoaded) { try { await window.lcEnsurePricesLoaded(); } catch (e) {} }
  var list = document.getElementById(prefix + '_procedureSuggestions');
  var results = list._results || [];
  var item = results[idx];
  if (!item) return;
  item.price = getProcedurePrice(item);
  var requirePrice = !(window.lcSettings && window.lcSettings.get && window.lcSettings.get().requirePrice === false);
  if (requirePrice && (!item.price || Number(item.price) <= 0)) {
    if (window.lcToast) window.lcToast('Cannot add "' + item.name + '" — no price set. Add a price in Price Management first.', 'warning');
    else alert('Cannot add "' + item.name + '" — no price set. Add a price in Price Management first.');
    return;
  }
  if (!selectedProcedures[prefix]) selectedProcedures[prefix] = [];
  var exists = selectedProcedures[prefix].some(function (p) { return p.name.toLowerCase() === item.name.toLowerCase() && p.type === item.type; });
  if (!exists) selectedProcedures[prefix].push(item);
  document.getElementById(prefix + '_procedureInput').value = '';
  list.classList.remove('show');
  renderProcedureChips(prefix);
  syncProceduresToLegacy(prefix);
}

function removeProcedure(prefix, index) {
  selectedProcedures[prefix].splice(index, 1);
  renderProcedureChips(prefix);
  syncProceduresToLegacy(prefix);
}

function renderProcedureChips(prefix) {
  var wrap = document.getElementById(prefix + '_procedureChips');
  var totalEl = document.getElementById(prefix + '_procedureTotal');
  if (!wrap) return;
  var list = selectedProcedures[prefix] || [];
  var total = 0;
  wrap.innerHTML = list.map(function (p, i) {
    total += Number(p.price) || 0;
    var badge = p.type === 'lab' ? 'Lab' : (p.type === 'sonographer' ? 'Scan' : 'X-ray');
    return '<span class="lab-chip">' + esc(p.name) + ' <small>(' + badge + (moneyOK() ? ' · GHS ' + moneyFmt(p.price) : '') + ')</small> <button type="button" onclick="removeProcedure(\'' + prefix + '\', ' + i + ')">✕</button></span>';
  }).join('');
  if (totalEl) totalEl.textContent = 'Total: GHS ' + moneyFmt(total);
  if (prefix === 'np' || prefix === 'enc') updateRequestProgress(prefix);
}

function syncProceduresToLegacy(prefix) {
  // Keep the old arrays in sync so existing save logic works
  selectedLabTests[prefix] = (selectedProcedures[prefix] || []).filter(function (p) { return p.type === 'lab'; }).map(function (p) { return p.name; });
  selectedImagingExams[prefix] = (selectedProcedures[prefix] || []).filter(function (p) { return p.type !== 'lab'; }).map(function (p) { return p.name; });
  // Set service automatically
  var types = {};
  (selectedProcedures[prefix] || []).forEach(function (p) { types[p.type] = true; });
  var keys = Object.keys(types);
  if (keys.length === 1) {
    selectedService = keys[0] === 'lab' ? 'Laboratory' : (keys[0] === 'sonographer' ? 'Sonographer' : 'Radiographer');
  } else if (keys.length > 1) {
    selectedService = 'Mixed';
  } else {
    selectedService = null;
  }
}

/* =========================================================
   REFERRING DOCTORS (for commission tracking)
========================================================= */
// Referring doctors live on the server (shared by every computer);
// localStorage is only a cache + the pre-v6 import source.
var referringDoctorsCache = null;
function loadReferringDoctors() {
  if (referringDoctorsCache) return referringDoctorsCache;
  try { return JSON.parse(localStorage.getItem('labcore_referring_doctors') || '[]'); }
  catch (e) { return []; }
}
function saveReferringDoctors(list) {
  referringDoctorsCache = list;
  try { localStorage.setItem('labcore_referring_doctors', JSON.stringify(list)); } catch (e) {}
}
async function syncReferringDoctors() {
  if (!window.lcApiFetch || !window.lcGetToken || !window.lcGetToken()) return;
  try {
    var local = [];
    try { local = JSON.parse(localStorage.getItem('labcore_referring_doctors') || '[]'); } catch (e) {}
    if (local.length && !localStorage.getItem('labcore_doctors_imported_v6')) {
      var imported = await window.lcApiFetch('/referring-doctors/import', {
        method: 'POST', body: JSON.stringify({ doctors: local })
      });
      localStorage.setItem('labcore_doctors_imported_v6', '1');
      if (imported && Array.isArray(imported.doctors)) { saveReferringDoctors(imported.doctors); return; }
    }
    var doctors = await window.lcApiFetch('/referring-doctors');
    if (Array.isArray(doctors)) saveReferringDoctors(doctors);
  } catch (e) { /* offline: keep the local cache */ }
}
document.addEventListener('DOMContentLoaded', function () { syncReferringDoctors(); });
function searchReferringDoctors(prefix) {
  var q = (document.getElementById(prefix + '_referringDoctor').value || '').toLowerCase().trim();
  var box = document.getElementById(prefix + '_doctorSuggestions');
  if (!q) { box.style.display = 'none'; return; }
  var list = loadReferringDoctors().filter(function (d) {
    return (d.name || '').toLowerCase().indexOf(q) >= 0 || (d.phone || '').indexOf(q) >= 0;
  }).slice(0, 8);
  if (!list.length) {
    box.innerHTML = '<div style="padding:8px 10px;color:#888">No match. <a href="#" onclick="openReferringDoctorsModal(); return false;">Add doctor</a></div>';
  } else {
    box.innerHTML = list.map(function (d) {
      return '<div style="padding:8px 10px;cursor:pointer;border-bottom:1px solid #eee" onclick="selectReferringDoctor(\'' + prefix + '\', \'' + d.id + '\')">' +
        '<strong>' + (d.name || '') + '</strong><br><span style="font-size:12px;color:#666">' + (d.phone || '') + (d.location ? ' · ' + d.location : '') + '</span></div>';
    }).join('');
  }
  box.style.display = 'block';
}
function selectReferringDoctor(prefix, id) {
  var d = loadReferringDoctors().find(function (x) { return x.id === id; });
  if (!d) return;
  document.getElementById(prefix + '_referringDoctor').value = d.name + ' · ' + (d.phone || '');
  document.getElementById(prefix + '_referringDoctorId').value = d.id;

  document.getElementById(prefix + '_doctorSuggestions').style.display = 'none';
}
function openReferringDoctorsModal() {
  document.getElementById('referringDoctorsModal').classList.add('show');
  renderReferringDoctorsList();
}
function renderReferringDoctorsList() {
  var list = loadReferringDoctors();
  var el = document.getElementById('rd_list');
  if (!list.length) { el.innerHTML = '<div style="color:#888">No doctors yet</div>'; return; }
  el.innerHTML = list.map(function (d) {
    return '<div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #eee;gap:8px">' +
      '<div style="flex:1;min-width:0"><strong>' + (d.name || '') + '</strong><br><span style="font-size:12px;color:#666">' + (d.phone || '') + '</span></div>' +
      '<div style="display:flex;align-items:center;gap:6px">' +
        '<input type="text" value="' + String(d.location || '').replace(/"/g, '&quot;') + '" placeholder="Location" ' +
          'style="width:170px;padding:4px 6px" onchange="updateDoctorLocation(\'' + d.id + '\', this.value)" title="Doctor location">' +
        '<button class="btn btn-outline btn-sm" onclick="deleteReferringDoctor(\'' + d.id + '\')">Remove</button>' +
      '</div></div>';
  }).join('');
}
function updateDoctorLocation(id, value) {
  var list = loadReferringDoctors();
  var doc = list.find(function (d) { return d.id === id; });
  if (!doc) return;
  doc.location = String(value || '').trim();
  saveReferringDoctors(list);
  if (window.lcApiFetch) {
    window.lcApiFetch('/referring-doctors/' + encodeURIComponent(id), {
      method: 'PUT', body: JSON.stringify({ location: doc.location })
    }).catch(function () {});
  }
}
function openCreateInvoice() {
  selectedProcedures.inv = [];
  var n = document.getElementById('inv_name');
  if (n) n.value = '';
  var chips = document.getElementById('inv_procedureChips');
  if (chips) chips.innerHTML = '';
  var total = document.getElementById('inv_procedureTotal');
  if (total) total.textContent = 'Total: GHS 0.00';
  openModal('createInvoiceModal');
}
document.addEventListener('click', function (e) {
  if (e.target.closest('#btnCreateInvoice')) { e.preventDefault(); openCreateInvoice(); }
  if (e.target.closest('#btnInvoices')) { e.preventDefault(); renderInvoices(); openModal('invoiceModal'); }
});
function saveInvoiceFrom(prefix) {
  var nameEl = document.getElementById(prefix === 'inv' ? 'inv_name' : prefix + '_fullName');
  var name = (nameEl && nameEl.value) || (window.currentPatientForEncounter && currentPatientForEncounter.fullName) || 'Walk-in';
  var items = (selectedProcedures[prefix] || []).map(function (p) { return { name: p.name, price: p.price, type: p.type }; });
  if (!items.length) { showToast('Add at least one test before saving an invoice', 'warning'); return; }
  var total = items.reduce(function (s, i) { return s + (Number(i.price) || 0); }, 0);
  var invoices = [];
  try { invoices = JSON.parse(localStorage.getItem('lc_invoices') || '[]'); } catch (e) {}
  invoices.unshift({ id: 'INV-' + Date.now().toString(36), name: name.trim(), items: items, total: total, at: new Date().toISOString(), by: (window.lcGetUser && window.lcGetUser() || {}).name || '' });
  localStorage.setItem('lc_invoices', JSON.stringify(invoices));
  showToast('Invoice saved', 'success');
  if (prefix === 'inv') closeModal('createInvoiceModal');
}
function renderInvoices() {
  var host = document.getElementById('invoiceList');
  if (!host) return;
  var invoices = [];
  try { invoices = JSON.parse(localStorage.getItem('lc_invoices') || '[]'); } catch (e) {}
  if (!invoices.length) { host.innerHTML = '<div style="color:#888;padding:8px">No saved invoices.</div>'; return; }
  host.innerHTML = invoices.map(function (inv) {
    return '<div style="display:flex;justify-content:space-between;gap:8px;padding:8px 0;border-bottom:1px solid #eee"><div><strong>' + esc(inv.id) + '</strong> · ' + esc(inv.name) + '<div style="font-size:12px;color:#666">' + inv.items.map(function (i) { return i.name; }).join(', ') + ' · GHS ' + (inv.total || 0).toFixed(2) + '</div></div><div><button class="btn btn-sm" onclick="printInvoice(\'' + inv.id + '\')">Print</button> <button class="btn btn-sm btn-success" onclick="createPatientFromInvoice(\'' + inv.id + '\')">Create patient</button> <button class="btn btn-sm btn-outline" onclick="deleteInvoice(\'' + inv.id + '\')">Delete</button></div></div>';
  }).join('');
}
function deleteInvoice(id) {
  var invoices = [];
  try { invoices = JSON.parse(localStorage.getItem('lc_invoices') || '[]'); } catch (e) {}
  invoices = invoices.filter(function (i) { return i.id !== id; });
  localStorage.setItem('lc_invoices', JSON.stringify(invoices));
  renderInvoices();
}
function printInvoice(id) {
  var invoices = [];
  try { invoices = JSON.parse(localStorage.getItem('lc_invoices') || '[]'); } catch (e) {}
  var inv = invoices.filter(function (i) { return i.id === id; })[0];
  if (!inv || !window.lcPrint) return;
  window.lcPrint('receipt', {
    receiptNo: inv.id,
    patient: { fullName: inv.name },
    items: (inv.items || []).map(function (i) { return { description: i.name, qty: 1, amount: i.price }; }),
    payments: [],
    cashier: inv.by || ''
  });
}
function createPatientFromInvoice(id) {
  var invoices = [];
  try { invoices = JSON.parse(localStorage.getItem('lc_invoices') || '[]'); } catch (e) {}
  var inv = invoices.filter(function (i) { return i.id === id; })[0];
  if (!inv) return;
  openNewPatientModal();
  var name = document.getElementById('np_fullName');
  if (name) name.value = inv.name || '';
  selectedProcedures.np = (inv.items || []).map(function (i) { return { name: i.name, price: i.price, type: i.type || 'lab' }; });
  renderProcedureChips('np');
  syncProceduresToLegacy('np');
  closeModal('invoiceModal');
  showToast('Invoice loaded. Complete the form and create the patient.', 'info');
}
function saveReferringDoctor() {
  var name = document.getElementById('rd_name').value.trim();
  var phone = document.getElementById('rd_phone').value.trim();
  var location = document.getElementById('rd_location').value.trim();
  if (!name) { (window.lcAlert||alert)('Name is required'); return; }
  var list = loadReferringDoctors();
  var doctor = { id: 'rd-' + Date.now().toString(36), name: name, phone: phone, location: location };
  list.push(doctor);
  saveReferringDoctors(list);
  if (window.lcApiFetch) {
    window.lcApiFetch('/referring-doctors', {
      method: 'POST', body: JSON.stringify(doctor)
    }).then(function () { syncReferringDoctors(); }).catch(function () {});
  }
  document.getElementById('rd_name').value = '';
  document.getElementById('rd_phone').value = '';
  document.getElementById('rd_location').value = '';
  renderReferringDoctorsList();
}
function deleteReferringDoctor(id) {
  var list = loadReferringDoctors().filter(function (d) { return d.id !== id; });
  saveReferringDoctors(list);
  renderReferringDoctorsList();
  if (window.lcApiFetch) {
    window.lcApiFetch('/referring-doctors/' + encodeURIComponent(id), { method: 'DELETE' })
      .catch(function () {});
  }
}

/* =========================================================
   v8.9.16 — DIAGNOSTIC-REQUEST PROGRESS STEPPER
   Jacob: "In diagnostic request, can we have that progress
   bar like we do have for the result entry."
   One-scroll form stays one scroll: the stepper in the
   sticky modal head mirrors Result Entry (numbered circles,
   teal current, green tick done), fills as required
   sections are completed, underlines the section in view,
   and each step jumps to its section. Nothing is stored
   in the browser; state is read live from the form.
   Steps: Patient -> Tests / Exams -> Visit details ->
   Review & save (the real order in both request modals;
   for an existing patient the Patient step starts done).
========================================================= */
/* rq-progress-pure:start — pure step logic, unit-tested in
   labcore-backend/test/v8916-request-progress.test.js */
function computeRequestProgress(input) {
  var patientMissing = input.patientMissing || [];
  var visitMissing = input.visitMissing || [];
  var patientDone = !!input.existingPatient || patientMissing.length === 0;
  var testsDone = (input.testsCount || 0) > 0;
  /* Visit details are mostly optional (requesting doctor, priority),
     so the step only ticks once Patient + Tests are done and any
     conditional location requirement (triage / ward / bed) is met —
     it must not show done on a blank form. */
  var visitDone = patientDone && testsDone && visitMissing.length === 0;
  var ready = patientDone && testsDone && visitMissing.length === 0;

  var doneByStep = { patient: patientDone, tests: testsDone, visit: visitDone, save: false };
  var order = ['patient', 'tests', 'visit', 'save'];
  var current = 'save';
  for (var i = 0; i < order.length; i++) {
    if (!doneByStep[order[i]]) { current = order[i]; break; }
  }
  var steps = {};
  order.forEach(function (key) {
    steps[key] = doneByStep[key] ? 'done' : (key === current ? 'now' : 'upcoming');
  });

  var requiredTotal = (input.patientTotal || 0) + 1 + (input.visitTotal || 0);
  var requiredDone = (input.patientDoneCount || 0) + (testsDone ? 1 : 0) +
    (input.visitDoneCount || 0);
  var percent = ready ? 100
    : (requiredTotal > 0 ? Math.round(requiredDone / requiredTotal * 100) : 0);
  if (percent > 100) percent = 100;

  var hint;
  if (ready) {
    hint = 'Ready — check the tests and total, then ' + (input.saveLabel || 'save') + '.';
  } else if (patientMissing.length) {
    hint = 'Step 1 of 4 — Patient: still needed: ' + patientMissing.join(', ') + '.';
  } else if (!testsDone) {
    hint = 'Step 2 of 4 — add at least one test or exam.';
  } else {
    hint = 'Step 3 of 4 — Visit details: still needed: ' + visitMissing.join(', ') + '.';
  }
  return { steps: steps, current: current, percent: percent, ready: ready, hint: hint };
}
/* rq-progress-pure:end */

var rqViewing = { np: 'patient', enc: 'patient' };
var RQ_STEP_ORDER = ['patient', 'tests', 'visit', 'save'];
var RQ_STEP_LABELS = {
  patient: 'Patient', tests: 'Tests / Exams',
  visit: 'Visit details', save: 'Review and save'
};

function rqValue(id) {
  var el = document.getElementById(id);
  return el ? String(el.value || '').trim() : '';
}

/* Read the live form, mirroring exactly what save validates —
   the stepper never demands more than saving does. */
function requestProgressSnapshot(prefix) {
  var testsCount = (typeof selectedProcedures !== 'undefined' &&
    selectedProcedures[prefix]) ? selectedProcedures[prefix].length : 0;
  if (prefix === 'enc') {
    return {
      existingPatient: true, patientMissing: [], patientDoneCount: 0, patientTotal: 0,
      testsCount: testsCount, visitMissing: [], visitDoneCount: 0, visitTotal: 0,
      saveLabel: 'Create Encounter'
    };
  }
  var ageMode = rqValue('np_ageMode') || 'age';
  var ageOk;
  if (ageMode === 'dob') {
    ageOk = !!rqValue('np_dob');
  } else {
    var ageText = rqValue('np_ageInput');
    var ageNum = parseInt(ageText, 10);
    ageOk = ageText !== '' && !isNaN(ageNum) && ageNum >= 0 && ageNum <= 130;
  }
  var checks = [
    [!!rqValue('np_fullName'), 'full name'],
    [ageOk, 'age / date of birth'],
    [!!rqValue('np_sex'), 'sex'],
    [!!rqValue('np_mobile'), 'mobile number']
  ];
  var emailOptIn = document.getElementById('np_emailOptIn');
  if (emailOptIn && emailOptIn.checked) {
    var emailOk = typeof looksLikeEmailAddress === 'function'
      ? looksLikeEmailAddress(rqValue('np_email'))
      : /.+@.+\..+/.test(rqValue('np_email'));
    checks.push([emailOk, 'a valid email for notifications']);
  }
  /* Conditional location requirements, same rules as save. */
  var loc = rqValue('np_locationType');
  var visitChecks = [];
  if (loc === 'Emergency') {
    visitChecks.push([!!rqValue('np_triageLevel'), 'triage level']);
  } else if (['Ward', 'ICU', 'HDU', 'Theatre', 'DayCase'].indexOf(loc) >= 0) {
    visitChecks.push([!!rqValue('np_wardId'), 'ward / unit']);
    visitChecks.push([!!rqValue('np_bedNumber'), 'bed number']);
  }
  function missing(list) {
    return list.filter(function (c) { return !c[0]; })
      .map(function (c) { return c[1]; });
  }
  function doneCount(list) {
    return list.filter(function (c) { return c[0]; }).length;
  }
  return {
    existingPatient: false,
    patientMissing: missing(checks),
    patientDoneCount: doneCount(checks),
    patientTotal: checks.length,
    testsCount: testsCount,
    visitMissing: missing(visitChecks),
    visitDoneCount: doneCount(visitChecks),
    visitTotal: visitChecks.length,
    saveLabel: 'Create Patient & Open Encounter'
  };
}

function updateRequestProgress(prefix) {
  var host = document.getElementById(prefix + '_requestProgress');
  if (!host) return;
  var state = computeRequestProgress(requestProgressSnapshot(prefix));
  RQ_STEP_ORDER.forEach(function (key, i) {
    var btn = host.querySelector('[data-rq-step="' + key + '"]');
    if (!btn) return;
    var stepState = state.steps[key];
    btn.classList.toggle('done', stepState === 'done');
    btn.classList.toggle('now', stepState === 'now');
    btn.classList.toggle('viewing', rqViewing[prefix] === key);
    var circle = btn.querySelector('i');
    if (circle) circle.textContent = stepState === 'done' ? '✓' : String(i + 1);
    if (stepState === 'now') btn.setAttribute('aria-current', 'step');
    else btn.removeAttribute('aria-current');
    btn.setAttribute('aria-label', RQ_STEP_LABELS[key] +
      (stepState === 'done' ? ' (done)' : stepState === 'now' ? ' (current step)' : '') +
      '. Go to this section.');
  });
  var seps = host.querySelectorAll('.rq-step-sep');
  Array.prototype.forEach.call(seps, function (sep, i) {
    sep.classList.toggle('done', state.steps[RQ_STEP_ORDER[i]] === 'done');
  });
  var bar = document.getElementById(prefix + '_requestBar');
  var fill = document.getElementById(prefix + '_requestBarFill');
  if (fill) fill.style.width = state.percent + '%';
  if (bar) {
    bar.setAttribute('aria-valuenow', String(state.percent));
    bar.classList.toggle('ready', state.ready);
  }
  var hint = document.getElementById(prefix + '_requestHint');
  if (hint && hint.textContent !== state.hint) hint.textContent = state.hint;
}

/* Fresh open (new or existing patient): back to the top, stepper
   re-read from the just-reset form. */
function resetRequestProgress(prefix) {
  rqViewing[prefix] = 'patient';
  var bg = document.getElementById(prefix === 'np' ? 'newPatientModal' : 'encounterModal');
  var modal = bg ? bg.querySelector('.modal') : null;
  if (modal) modal.scrollTop = 0;
  updateRequestProgress(prefix);
}

/* Steps are jump links within the one-scroll form, never a wizard:
   tapping any step scrolls to its section and focuses its first field. */
function jumpToRequestStep(prefix, step) {
  var bg = document.getElementById(prefix === 'np' ? 'newPatientModal' : 'encounterModal');
  if (!bg) return;
  var modal = bg.querySelector('.modal');
  var smooth = !(window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  var behavior = smooth ? 'smooth' : 'auto';
  rqViewing[prefix] = step;
  if (step === 'save' && modal) {
    modal.scrollTo({ top: modal.scrollHeight, behavior: behavior });
  } else if (step === 'patient' && prefix === 'enc' && modal) {
    modal.scrollTo({ top: 0, behavior: behavior });
  } else {
    var anchor = document.getElementById(
      prefix + '_step' + step.charAt(0).toUpperCase() + step.slice(1));
    if (anchor) anchor.scrollIntoView({ behavior: behavior, block: 'start' });
  }
  updateRequestProgress(prefix);
  var focusIds = {
    np: { patient: 'np_fullName', tests: 'np_procedureInput', visit: 'np_referringDoctor', save: 'np_saveBtn' },
    enc: { patient: null, tests: 'enc_procedureInput', visit: 'enc_referringDoctor', save: 'enc_saveBtn' }
  };
  var focusId = focusIds[prefix] && focusIds[prefix][step];
  if (focusId) {
    setTimeout(function () {
      var el = document.getElementById(focusId);
      if (el) el.focus({ preventScroll: true });
    }, smooth ? 350 : 0);
  }
}

/* Live updates: typing, selecting, ticking, picking a doctor or a
   test chip anywhere in either request modal re-reads the form.
   (Chip add/remove also call updateRequestProgress via
   renderProcedureChips, since those change state programmatically.) */
function rqPrefixForEvent(e) {
  var t = e && e.target;
  if (!t || !t.closest) return null;
  if (t.closest('#newPatientModal')) return 'np';
  if (t.closest('#encounterModal')) return 'enc';
  return null;
}
['input', 'change', 'click'].forEach(function (type) {
  document.addEventListener(type, function (e) {
    var prefix = rqPrefixForEvent(e);
    if (prefix) updateRequestProgress(prefix);
  });
});

/* Scrollspy: underline the section currently under the sticky head. */
var rqScrollTicking = {};
document.addEventListener('scroll', function (e) {
  var modal = e.target;
  if (!modal || !modal.classList || !modal.classList.contains('modal')) return;
  var bg = modal.closest ? modal.closest('.modal-bg') : null;
  var prefix = bg && bg.id === 'newPatientModal' ? 'np'
    : bg && bg.id === 'encounterModal' ? 'enc' : null;
  if (!prefix || rqScrollTicking[prefix]) return;
  rqScrollTicking[prefix] = true;
  requestAnimationFrame(function () {
    rqScrollTicking[prefix] = false;
    var head = modal.querySelector('.modal-head');
    var threshold = modal.getBoundingClientRect().top +
      (head ? head.offsetHeight : 0) + 16;
    var viewing = 'patient';
    RQ_STEP_ORDER.forEach(function (key) {
      var anchor = document.getElementById(
        prefix + '_step' + key.charAt(0).toUpperCase() + key.slice(1));
      if (anchor && anchor.getBoundingClientRect().top <= threshold) viewing = key;
    });
    if (modal.scrollTop + modal.clientHeight >= modal.scrollHeight - 4) {
      viewing = 'save';
    }
    if (rqViewing[prefix] !== viewing) {
      rqViewing[prefix] = viewing;
      updateRequestProgress(prefix);
    }
  });
}, true);

updateRequestProgress('np');
updateRequestProgress('enc');
