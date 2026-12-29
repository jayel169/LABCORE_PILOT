/* Extracted verbatim from consultation.html inline <script> (v2, 2026-12-23).
   Loaded as a classic script at the same position, so execution order
   and global scope are unchanged. */

/* =========================================================
   DATA SOURCES
========================================================= */
let patients = JSON.parse(localStorage.getItem("hms_patients_v3") || "[]");

// Pull panels + tests from Test Configuration
let configuredPanels = [];
try {
  configuredPanels = JSON.parse(localStorage.getItem("labcore_panels") || "null") || [];
} catch (e) { configuredPanels = []; }
if (!configuredPanels.length) {
  try {
    configuredPanels = JSON.parse(localStorage.getItem("lc_panels") || "[]");
  } catch (e) { configuredPanels = []; }
}

let labCatalogue = [];

configuredPanels.forEach(p => {
  const panelName = p.name || p.code || "Panel";
  const panelCode = p.code || "";

  labCatalogue.push({
    name: panelName,
    code: panelCode,
    panel: panelName,
    kind: "panel",
    label: panelName + (panelCode ? " (" + panelCode + ")" : "") + " · Panel",
    source: "config"
  });

  (p.tests || []).forEach(t => {
    if (!t || !t.name) return;
    labCatalogue.push({
      name: t.name,
      code: t.code || "",
      panel: panelName,
      kind: "test",
      label: t.name + " · " + panelName,
      source: "config"
    });
  });
});

if (labCatalogue.length === 0) {
  const fallback = [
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
  labCatalogue = fallback.map(f => ({
    ...f,
    panel: f.name,
    label: f.name + (f.kind === "panel" ? " · Panel" : ""),
    source: "fallback"
  }));
}

// Server-seeded/configured panels must appear here too (fresh browser has
// empty localStorage); mirror patient-registration's sync.
async function syncLabCatalogueFromServer() {
  if (!window.lcApiFetch) return;
  try {
    var panels = await window.lcApiFetch('/config/panels');
    if (!Array.isArray(panels) || !panels.length) return;
    localStorage.setItem('labcore_panels', JSON.stringify(panels));
    configuredPanels = panels;
    labCatalogue = [];
    panels.forEach(function (panel) {
      var panelName = panel.name || panel.code || 'Panel';
      var panelCode = panel.code || '';
      labCatalogue.push({
        name: panelName, code: panelCode, panel: panelName, kind: 'panel',
        label: panelName + (panelCode ? ' (' + panelCode + ')' : '') + ' · Panel', source: 'config'
      });
      (panel.tests || []).forEach(function (test) {
        if (!test || !test.name) return;
        labCatalogue.push({
          name: test.name, code: test.code || '', panel: panelName, kind: 'test',
          label: test.name + ' · ' + panelName, source: 'config'
        });
      });
    });
  } catch (error) {
    console.warn('[consultation] could not sync configured panels:', error.message);
  }
}
syncLabCatalogueFromServer();

const drugCatalogue = [
  "Paracetamol 500mg", "Ibuprofen 400mg", "Amoxicillin 500mg", "Ciprofloxacin 500mg",
  "Metronidazole 400mg", "Artemether-Lumefantrine", "Amlodipine 5mg", "Lisinopril 10mg",
  "Metformin 500mg", "Omeprazole 20mg", "Cetirizine 10mg", "ORS Sachet",
  "Normal Saline 500ml", "Ringer's Lactate 500ml", "Diclofenac 50mg", "Tramadol 50mg",
  "Azithromycin 500mg", "Doxycycline 100mg", "Ceftriaxone 1g", "Gentamicin 80mg"
];

const imagingCatalogue = [
  "Chest X-Ray", "Abdominal Ultrasound", "Pelvic Ultrasound", "Obstetric Ultrasound",
  "Transvaginal Ultrasound", "Thyroid Ultrasound", "Breast Ultrasound", "Scrotal Ultrasound",
  "Skull X-Ray", "Limb X-Ray", "Spine X-Ray", "CT Scan Head", "CT Scan Abdomen",
  "MRI Brain", "MRI Spine", "Doppler Ultrasound", "Echocardiogram", "Mammogram"
];

let currentPatient = null;
let currentEncounter = null;
let isReadOnly = false;
let currentQueueView = "waiting";
let releasedImagingReports = [];
let releasedImagingReportsLoadedAt = 0;
let releasedImagingReportsRequest = null;
const RELEASED_IMAGING_CACHE_MS = 30000;

const $ = id => document.getElementById(id);

function savePatients() {
  localStorage.setItem("hms_patients_v3", JSON.stringify(patients));
}

function showAlert(msg, type = "success") {
  $("pageAlert").innerHTML = `<div class="alert alert-${type}">${msg}</div>`;
  setTimeout(() => $("pageAlert").innerHTML = "", 4500);
}

function statusBadge(status) {
  const map = {
    "Waiting": "badge-waiting",
    "In Progress": "badge-progress",
    "Completed": "badge-completed"
  };
  return `<span class="badge ${map[status] || ""}">${status}</span>`;
}

function esc(str) { return window.lcEsc ? window.lcEsc(str) : String(str || ""); }

function ageFromDob(dob) {
  if (!dob) return "—";
  const birth = new Date(dob);
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const m = today.getMonth() - birth.getMonth();
  if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) age--;
  return age + " yrs";
}

/* =========================================================
   DASHBOARD STATS
========================================================= */
function updateDashboardStats() {
  let waiting = 0, inProgress = 0, completed = 0, orders = 0;

  patients.forEach(p => {
    (p.encounters || []).forEach(e => {
      const isClinical = ["Consultation", "OPD", "Review", "ER", "Emergency"].includes(e.service);
      if (!isClinical) return;

      if (e.status === "Waiting") waiting++;
      else if (e.status === "In Progress") inProgress++;
      else if (e.status === "Completed") completed++;

      (e.orders || []).forEach(o => {
        if (["Laboratory", "Radiology", "Imaging", "Sonography"].includes(o.type)) {
          orders++;
        }
      });
    });
  });

  document.getElementById('statWaiting').textContent = waiting;
  document.getElementById('statInProgress').textContent = inProgress;
  document.getElementById('statCompleted').textContent = completed;
  document.getElementById('statOrders').textContent = orders;
}

let criticalSummaryLoading = false;
async function updateCriticalAlertStat() {
  const user = window.lcGetUser && window.lcGetUser();
  const role = user && (user.role || user.id);
  const card = document.getElementById('criticalAlertsCard');
  if (!['admin', 'doctor'].includes(role)) {
    if (card) card.hidden = true;
    return;
  }
  if (card) card.hidden = false;
  if (criticalSummaryLoading || !window.lcApiGetCriticalAlertSummary) return;
  criticalSummaryLoading = true;
  try {
    const summary = await window.lcApiGetCriticalAlertSummary();
    document.getElementById('statCritical').textContent = summary.unacknowledged;
  } catch (error) {
    document.getElementById('statCritical').textContent = '—';
    console.warn('critical alert summary unavailable', error);
  } finally {
    criticalSummaryLoading = false;
  }
}

/* =========================================================
   QUEUE VIEWS
========================================================= */
function switchQueueView(view) {
  currentQueueView = view;
  document.querySelectorAll(".queue-tab").forEach(t => t.classList.remove("active"));
  document.querySelector(`.queue-tab[data-view="${view}"]`).classList.add("active");
  renderQueue();
}

function getQueueItems() {
  const list = [];

  patients.forEach(p => {
    (p.encounters || []).forEach(e => {
      const isClinical = ["Consultation", "OPD", "Review", "ER", "Emergency"].includes(e.service);
      if (!isClinical) return;

      if (currentQueueView === "waiting") {
        if (e.status !== "Completed") list.push({ patient: p, encounter: e });
      } else {
        if (e.status === "Completed") list.push({ patient: p, encounter: e });
      }
    });

    // Ward round encounters
    if (p.admission && p.admission.status === 'Admitted') {
      (p.admission.encounters || []).forEach(e => {
        if (currentQueueView === "waiting") {
          if (e.status !== "Completed") list.push({ patient: p, encounter: e });
        }
      });
    }
  });

  list.sort((a, b) => new Date(b.encounter.createdAt || b.encounter.date) - new Date(a.encounter.createdAt || a.encounter.date));
  return list;
}

function renderQueue() {
  const list = getQueueItems();
  $("queueCount").textContent = list.length;

  if (!list.length) {
    $("queueList").innerHTML = `<div class="empty-state">${currentQueueView === "waiting" ? "No patients waiting." : "No completed consultations yet."}</div>`;
    updateDashboardStats();
    return;
  }

  $("queueList").innerHTML = list.map(item => {
    const p = item.patient;
    const e = item.encounter;
    const isActive = currentEncounter && currentEncounter.visitId === e.visitId;

    let locBadge = '';
    if (e.locationType === 'Emergency') {
      const t = e.triageLevel && window.lcGetTriageLevel ? window.lcGetTriageLevel(e.triageLevel) : null;
      locBadge = t
        ? `<span class="lc-triage-chip" style="background:${t.color};font-size:9px;padding:1px 6px;">🚨 T${t.level}</span>`
        : `<span class="lc-triage-chip" style="background:#8A869C;font-size:9px;padding:1px 6px;">🚨 ER</span>`;
    } else if (p.admission && p.admission.status === 'Admitted') {
      locBadge = `<span class="lc-triage-chip" style="background:#2B7A4B;font-size:9px;padding:1px 6px;">🏥 ${esc(p.admission.ward || 'WARD')} B${esc(p.admission.bed || '')}</span>`;
    } else if (e.locationType === 'OPD') {
      locBadge = `<span class="lc-triage-chip" style="background:#3A3577;font-size:9px;padding:1px 6px;">OPD</span>`;
    }

    return `
      <div class="queue-item ${isActive ? "active" : ""}" onclick="selectPatient('${p.id}', '${e.visitId}')">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <div class="name">${esc(p.fullName)}</div>
          ${statusBadge(e.status)}
        </div>
        <div class="meta">${esc(p.id)} · ${esc(e.date)} · ${esc(e.service)}${e.consultant ? " · " + esc(e.consultant) : ""} ${locBadge}</div>
        <div class="complaint">${esc(e.chiefComplaint || "No complaint")}</div>
      </div>
    `;
  }).join("");
  updateDashboardStats();
}

/* =========================================================
   SELECT PATIENT — WITH LOADING STATE
========================================================= */
function clearConsultLoading() {
  document.querySelectorAll('#consultLoading, .lc-loading-overlay').forEach(function (el) {
    if (el.id === 'consultLoading' || (el.parentElement && el.parentElement.id === 'consultArea')) {
      el.remove();
    }
  });
  var fixed = document.getElementById('consultLoading');
  if (fixed) fixed.remove();
}

function selectPatient(patientId, visitId) {
  clearConsultLoading();

  const consultArea = document.getElementById('consultArea');
  if (consultArea) {
    consultArea.style.position = 'relative';
    const overlay = document.createElement('div');
    overlay.className = 'lc-loading-overlay';
    overlay.id = 'consultLoading';
    overlay.innerHTML =
      '<div class="lc-loading-spinner"></div>' +
      '<div class="lc-loading-text">Loading patient data...</div>';
    consultArea.appendChild(overlay);
  }

  setTimeout(function () {
    try {
      try {
        patients = JSON.parse(localStorage.getItem('hms_patients_v3') || '[]');
      } catch (err) {}

      currentPatient = patients.find(function (p) { return p.id === patientId; });
      if (!currentPatient) {
        window.lcToast('Patient not found', 'error');
        return;
      }

      currentEncounter = (currentPatient.encounters || []).find(function (e) { return e.visitId === visitId; });
      if (!currentEncounter && currentPatient.admission) {
        currentEncounter = (currentPatient.admission.encounters || []).find(function (e) { return e.visitId === visitId; });
      }
      if (!currentEncounter) {
        window.lcToast('Encounter not found', 'error');
        return;
      }

      isReadOnly = currentEncounter.status === "Completed";

      if (!isReadOnly && currentEncounter.status === "Waiting") {
        currentEncounter.status = "In Progress";
        savePatients();
      }

      var emptyState = $("emptyState");
      var consultUI = $("consultUI");
      var readOnlyBanner = $("readOnlyBanner");
      if (emptyState) emptyState.style.display = "none";
      if (consultUI) consultUI.style.display = "flex";
      if (readOnlyBanner) readOnlyBanner.style.display = isReadOnly ? "block" : "none";

      if (consultUI) {
        var inputs = consultUI.querySelectorAll("textarea, input:not([readonly]), select");
        inputs.forEach(function (el) { el.disabled = isReadOnly; });
      }
      var btnMap = [
        ["btnAddLab", isReadOnly ? "none" : "inline-flex"],
        ["btnAddRx", isReadOnly ? "none" : "inline-flex"],
        ["btnAddRad", isReadOnly ? "none" : "inline-flex"],
        ["btnSaveNotes", isReadOnly ? "none" : "inline-flex"],
        ["btnComplete", isReadOnly ? "none" : "inline-flex"]
      ];
      btnMap.forEach(function (pair) {
        var el = $(pair[0]);
        if (el) el.style.display = pair[1];
      });

           renderPatientHeader();
      loadNotes();
      renderLabOrders();
      renderPharmacyOrders();
      renderRadiologyOrders();
      renderHistory();
      renderNursingChart();     // <<< add this
      var statusBadgeEl = $("encounterStatusBadge");
      if (statusBadgeEl) statusBadgeEl.innerHTML = statusBadge(currentEncounter.status);
      var visitIdEl = $("visitIdDisplay");
      if (visitIdEl) visitIdEl.textContent = currentEncounter.visitId;
      renderQueue();

      // Round 2 hooks
      renderModeBanner();
      renderWardRoundTab();

      window.lcToast('Patient loaded: ' + currentPatient.fullName, 'success');
    } catch (e) {
      console.error('Error loading patient:', e);
      window.lcToast('Error loading patient data', 'error');
    } finally {
      clearConsultLoading();
    }
  }, 100);
}

function renderPatientHeader() {
  const p = currentPatient;
  const e = currentEncounter;
  const allergyHtml = (p.allergies && p.allergies !== "NKA")
    ? `<div class="allergy-alert">⚠ Allergies: ${esc(p.allergies)}</div>` : "";

  $("patientHeader").innerHTML = `
    <div class="top-row">
      <div>
        <h2>${esc(p.fullName)}</h2>
        <div class="sub">${esc(p.id)} · ${esc(p.sex || "")} · ${ageFromDob(p.dob)} · ${esc(p.mobile || "")}</div>
      </div>
      <div style="text-align:right">
        <div style="font-size:13px;font-weight:600">${esc(e.service)}</div>
        <div style="font-size:11px;color:#5F5B75">${esc(e.consultant || "—")}</div>
      </div>
    </div>
    ${allergyHtml}
    <div class="info-chips">
      <span class="chip">Blood: ${esc(p.bloodGroup || "Unknown")}</span>
      <span class="chip">Payment: ${esc(p.paymentType || "—")}</span>
      ${p.chronic ? `<span class="chip">Chronic: ${esc(p.chronic.substring(0,40))}${p.chronic.length>40?"…":""}</span>` : ""}
    </div>
  `;
}

/* =========================================================
   NOTES — SOAP Format
========================================================= */
function insertNoteComment(section, text) {
  const textarea = document.getElementById('notes' + section.charAt(0).toUpperCase() + section.slice(1));
  if (textarea) {
    const current = textarea.value;
    const lines = current.split('\n');
    if (lines.length > 0 && lines[lines.length-1].trim() === '') {
      textarea.value = current + text;
    } else if (current) {
      textarea.value = current + '\n' + text;
    } else {
      textarea.value = text;
    }
    textarea.focus();
  }
}

function loadNotes() {
  if (!currentEncounter) return;
  var notes = currentEncounter.clinicalNotes || {};
  var sub = $("notesSubjective");
  var obj = $("notesObjective");
  var ass = $("notesAssessment");
  var plan = $("notesPlan");

  if (typeof notes === "string") {
    if (sub) sub.value = notes;
    if (obj) obj.value = "";
    if (ass) ass.value = "";
    if (plan) plan.value = "";
  } else {
    var subjective = notes.subjective || "";
    if (!subjective && currentEncounter.chiefComplaint) {
      subjective = currentEncounter.chiefComplaint;
    }
    if (sub) sub.value = subjective;
    if (obj) obj.value = notes.objective || "";
    if (ass) ass.value = notes.assessment || "";
    if (plan) plan.value = notes.plan || "";
  }
}

function saveNotes() {
  if (!currentEncounter || isReadOnly) return;
  currentEncounter.clinicalNotes = {
    subjective: $("notesSubjective").value.trim(),
    objective: $("notesObjective").value.trim(),
    assessment: $("notesAssessment").value.trim(),
    plan: $("notesPlan").value.trim()
  };
  currentEncounter.clinicalNotesFlat = [
    currentEncounter.clinicalNotes.subjective,
    currentEncounter.clinicalNotes.objective,
    currentEncounter.clinicalNotes.assessment,
    currentEncounter.clinicalNotes.plan
  ].filter(Boolean).join("\n\n");
  savePatients();
  window.lcToast("Clinical notes saved", "success");
  showAlert("Clinical notes saved");
}

document.addEventListener('keydown', function(e) {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    const activeTab = document.querySelector('.consult-tab.active');
    if (activeTab && activeTab.dataset.tab === 'notes') {
      e.preventDefault();
      saveNotes();
    }
  }
});

/* =========================================================
   AUTOCOMPLETE ENGINE
========================================================= */
function setupAutocomplete(inputId, listId, catalogue, onSelect) {
  const input = $(inputId);
  const list = $(listId);

  input.addEventListener("input", () => {
    const q = input.value.trim().toLowerCase();
    if (q.length < 1) {
      list.classList.remove("show");
      return;
    }
    const matches = catalogue.filter(item => {
      if (typeof item === "string") return item.toLowerCase().includes(q);
      const name = (item.name || "").toLowerCase();
      const code = (item.code || "").toLowerCase();
      const label = (item.label || "").toLowerCase();
      const panel = (item.panel || "").toLowerCase();
      return name.includes(q) || code.includes(q) || label.includes(q) || panel.includes(q);
    }).slice(0, 14);

    if (!matches.length) {
      list.innerHTML = `<div class="autocomplete-item" style="color:#5F5B75;font-style:italic">No match – you can still request “${esc(input.value)}”</div>`;
    } else {
      list.innerHTML = matches.map(item => {
        const name = typeof item === "string" ? item : item.name;
        const display = typeof item === "string" ? item : (item.label || item.name);
        const code = (item && item.code && item.kind === "panel") ? `<span class="code">${item.code}</span>` : "";
        const kindBadge = (item && item.kind === "panel")
          ? `<span class="code" style="background:#E5F1EA;color:#23714c">PANEL</span>`
          : (item && item.kind === "test" ? `<span class="code" style="background:#EFEDF4;color:#607080">TEST</span>` : "");
        return `<div class="autocomplete-item" data-value="${esc(name)}">${esc(display)} ${kindBadge}${code}</div>`;
      }).join("");
    }
    list.classList.add("show");
  });

  list.addEventListener("click", e => {
    const item = e.target.closest(".autocomplete-item");
    if (!item || !item.dataset.value) return;
    input.value = item.dataset.value;
    list.classList.remove("show");
    if (onSelect) onSelect(item.dataset.value);
  });

  document.addEventListener("click", e => {
    if (!input.contains(e.target) && !list.contains(e.target)) {
      list.classList.remove("show");
    }
  });
}

/* =========================================================
   LAB ORDERS
========================================================= */
async function addLabOrder() {
  if (window.lcEnsurePricesLoaded) { try { await window.lcEnsurePricesLoaded(); } catch (e) {} }
  if (isReadOnly) return;
  const test = $("labTestInput").value.trim();
  if (!test) { window.lcToast("Please enter a test name", "error"); return; }

  currentEncounter.orders = currentEncounter.orders || [];
  const orderNow = new Date().toISOString();
  const priority = $("labPriority").value;
  const note = $("labNote").value.trim();
  const selectedConfig = labCatalogue.find(x => x.name === test);

  const labOrder = {
    id: "LAB-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
    type: "Laboratory",
    item: test,
    code: selectedConfig?.code || "",
    kind: selectedConfig?.kind || "test",
    panelCode: selectedConfig?.kind === "panel" ? (selectedConfig.code || "") : "",
    department: selectedConfig?.department || "",
    priority,
    note,
    status: "Pending",
    orderedAt: orderNow
  };
  currentEncounter.orders.push(labOrder);

  const sharedOrders = JSON.parse(localStorage.getItem("hms_lab_orders") || "[]");
 const panels = loadPanelsForReport();
  const configPanel = selectedConfig?.kind === "panel"
    ? panels.find(p => (p.code || "").toLowerCase() === (selectedConfig.code || "").toLowerCase() || (p.name || "").toLowerCase() === test.toLowerCase())
    : null;
  const requestedTests = configPanel?.tests?.length
    ? configPanel.tests.map(t => ({
        code: t.code || "", name: t.name, department: t.department || configPanel.department || "",
        specimen: t.specimen || t.specimenType || "", status: "Awaiting Specimen",
        specimenId: null, specimenType: null, specimenReceivedDate: null, specimenReceivedTime: null
      }))
    : [{
        code: selectedConfig?.code || "", name: test, department: selectedConfig?.department || "",
        specimen: selectedConfig?.specimen || "", status: "Awaiting Specimen",
        specimenId: null, specimenType: null, specimenReceivedDate: null, specimenReceivedTime: null
      }];

  const shared = {
    orderId: "LAB-" + Date.now(), patientId: currentPatient.id,
    hospitalId: currentPatient.hospitalId || "", patientName: currentPatient.fullName,
    visitId: currentEncounter.visitId, doctor: currentEncounter.consultant || "",
    priority, note, panelName: test, panelCode: selectedConfig?.code || "",
    kind: selectedConfig?.kind || "test", department: selectedConfig?.department || "",
    orderedAt: orderNow, status: "Awaiting Specimen", tests: requestedTests
  };
  sharedOrders.push(shared);
  localStorage.setItem("hms_lab_orders", JSON.stringify(sharedOrders));

  currentEncounter.billing = currentEncounter.billing || [];
  var price = 45.00;
  if (typeof window.lcGetLabTestPrice === 'function') {
    price = window.lcGetLabTestPrice(test);
  }
  const billingLine = { item: test, amount: price };
  currentEncounter.billing.push(billingLine);

  savePatients();
  if (window.lcApiSavePatient && window.lcGetToken && window.lcGetToken()) {
    try {
      await window.lcApiSavePatient(currentPatient);
    } catch (error) {
      currentEncounter.orders = currentEncounter.orders.filter(order => order !== labOrder);
      savePatients();
      window.lcToast("Lab order could not be saved to the shared database: " + error.message, "error");
      return;
    }
  }
  $("labTestInput").value = "";
  $("labNote").value = "";
  $("labSuggestions").classList.remove("show");
  renderLabOrders();
  window.lcToast("Lab order added: " + test + " (GHS " + price.toFixed(2) + ")", "success");
} 

function labDisplayStatus(o) {
  const rs = o.resultStatus || "";
  if (rs === "Validated" || o.status === "Validated" || o.status === "Completed") {
    let extra = [];
    if (o.reportSentAt) extra.push("Sent");
    if (o.doctorSeenAt) extra.push("Seen");
    return { label: "Validated" + (extra.length ? " · " + extra.join(" · ") : ""), cls: "badge-validated" };
  }
  if (rs === "Preliminary" || o.status === "Preliminary") return { label: "Preliminary", cls: "badge-progress" };
  if (rs === "Awaiting Validation" || o.status === "Awaiting Validation") return { label: "Awaiting Validation", cls: "badge-progress" };
  if (o.status === "Specimen Received" || o.status === "In Progress") return { label: o.status, cls: "badge-spec" };
  if (o.status === "Rejected") return { label: "Rejected", cls: "badge-waiting" };
  return { label: o.status || "Pending", cls: "badge-pending" };
}

function isOrderValidated(o) {
  return o.resultStatus === "Validated" || o.status === "Validated" || o.status === "Completed";
}

function renderLabOrders() {
  const orders = (currentEncounter.orders || []).filter(o => o.type === "Laboratory");
  const tbody = $("labOrdersBody");
  const bar = $("labCombinedBar");
  if (!orders.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-state">No laboratory orders yet</td></tr>`;
    if (bar) bar.style.display = "none";
    return;
  }
  tbody.innerHTML = orders.map((o, idx) => {
    const st = labDisplayStatus(o);
    const validated = isOrderValidated(o);
    let actions = "";
    if (validated) {
      actions += `<button class="btn btn-sm btn-primary" onclick="viewDoctorReport(${idx})">View Report</button> `;
      if (!o.doctorSeenAt) {
        actions += `<button class="btn btn-sm btn-outline" onclick="markOrderSeen(${idx})">Mark as seen</button> `;
      } else {
        actions += `<span class="badge badge-seen">Seen</span> `;
      }
    } else if (!isReadOnly && (o.status === "Pending" || o.status === "Awaiting Specimen")) {
      actions += `<button class="btn btn-sm btn-outline" onclick="removeOrder('Laboratory',${idx})">Remove</button>`;
    }

    let criticalBadge = '';
    if (o.results) {
      Object.values(o.results).forEach(r => {
        if (r.flag === 'LL' || r.flag === 'HH') {
          criticalBadge = `<span class="badge badge-critical" style="margin-left:4px;">🚨 Critical</span>`;
        }
      });
    }

    return `
    <tr>
      <td><strong>${esc(o.item)}</strong> ${criticalBadge}
        ${o.reportSentAt ? `<div class="lab-status-line">Sent ${new Date(o.reportSentAt).toLocaleString("en-GH")}</div>` : ""}
        ${o.doctorSeenAt ? `<div class="lab-status-line">Seen ${new Date(o.doctorSeenAt).toLocaleString("en-GH")}</div>` : ""}
      </td>
      <td>${o.priority || "Routine"}</td>
      <td><span class="badge ${st.cls}">${esc(st.label)}</span></td>
      <td>${esc(o.note) || "—"}</td>
      <td style="white-space:nowrap">${actions}</td>
    </tr>`;
  }).join("");

  const validated = orders.filter(isOrderValidated);
  if (bar) {
    if (validated.length >= 2) {
      bar.style.display = "flex";
      bar.innerHTML = `<span><strong>${validated.length}</strong> validated panel(s) ready</span>
        <button class="btn btn-sm btn-primary" onclick="viewCombinedDoctorReport()">View full report</button>`;
    } else {
      bar.style.display = "none";
    }
  }
}

function renderPharmacyOrders() {
  const orders = (currentEncounter.orders || []).filter(o => o.type === "Pharmacy");
  const tbody = $("pharmacyOrdersBody");
  if (!tbody) return;
  if (!orders.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">No prescriptions yet</td></tr>`;
    return;
  }
  tbody.innerHTML = orders.map((o, idx) => `
    <tr>
      <td><strong>${esc(o.item)}</strong></td>
      <td>${esc(o.dose) || "—"}</td>
      <td>${esc(o.qty) || "—"}</td>
      <td>${o.route || "Oral"}</td>
      <td>${statusBadge(o.status)}</td>
      <td>${isReadOnly ? "" : `<button class="btn btn-sm btn-outline" onclick="removeOrder('Pharmacy',${idx})">Remove</button>`}</td>
    </tr>
  `).join("");
}

function getLabOrderByFilteredIndex(index) {
  let count = -1;
  for (let i = 0; i < (currentEncounter.orders || []).length; i++) {
    if (currentEncounter.orders[i].type === "Laboratory") {
      count++;
      if (count === index) return currentEncounter.orders[i];
    }
  }
  return null;
}

function loadPanelsForReport() {
  try {
    return JSON.parse(localStorage.getItem("labcore_panels") || "null") ||
           JSON.parse(localStorage.getItem("lc_panels") || "[]") || [];
  } catch (e) { return []; }
}

function parametersForPanel(item) {
  const panels = loadPanelsForReport();
  const n = (item || "").toLowerCase();
  const panel = panels.find(p =>
    (p.name || "").toLowerCase() === n || (p.code || "").toLowerCase() === n
  );
  if (panel && panel.tests && panel.tests.length) {
    return panel.tests.map(t => ({ name: t.name, unit: t.unit || "" }));
  }
  return [{ name: item, unit: "" }];
}

function buildReportHtmlForOrders(orderList, titleNote) {
  const p = currentPatient;
  const e = currentEncounter;
  const age = ageFromDob(p.dob);
  let panelsHtml = orderList.map(o => {
    const params = parametersForPanel(o.item);
    const results = o.results || {};
    const rows = params.map(pr => {
      const r = results[pr.name] || {};
      if (!Object.keys(results).length && pr.name === o.item) {
        return `<tr><td>${esc(o.item)}</td><td colspan="3"><em>Validated — detail values not stored</em></td></tr>`;
      }
      const flagBadge = r.flag ? ` <span class="badge badge-validated">${esc(r.flag)}</span>` : "";
      return `<tr>
        <td>${esc(pr.name)}</td>
        <td><strong>${esc(r.value != null && r.value !== "" ? r.value : "—")}</strong>
          ${flagBadge}</td>
        <td>${esc(r.unit || pr.unit || "—")}</td>
        <td>${esc(r.refText || "—")}</td>
      </tr>`;
    }).join("");
    const extraKeys = Object.keys(results).filter(k => !params.some(pr => pr.name === k));
    const extraRows = extraKeys.map(k => {
      const r = results[k];
      return `<tr>
        <td>${esc(k)}</td>
        <td><strong>${esc(r.value || "—")}</strong>
          ${r.flag ? ` <span class="badge badge-validated">${esc(r.flag)}</span>` : ""}</td>
        <td>${esc(r.unit || "—")}</td>
        <td>${esc(r.refText || "—")}</td>
      </tr>`;
    }).join("");
    const cmt = (o.panelComment && String(o.panelComment).trim() !== '-') ? `<div style="margin-top:6px;font-size:12px;background:#F8F7FB;padding:8px 12px;border-radius:4px;"><strong>Comment:</strong> ${esc(o.panelComment)}</div>` : '';
    return `<div class="report-panel-title">${esc(o.item)}</div>
      <table>
        <thead><tr><th>Parameter</th><th>Result</th><th>Unit</th><th>Reference</th></tr></thead>
        <tbody>${rows}${extraRows}</tbody>
      </table>
      ${cmt}
      <div class="report-sig">
        <span>Validated by: ${esc(o.validatedBy || "—")}</span>
        <span>${o.validatedAt ? new Date(o.validatedAt).toLocaleString("en-GH") : "—"}</span>
      </div>
      ${o.reportSentAt ? `<div class="lab-status-line">Sent to doctor: ${new Date(o.reportSentAt).toLocaleString("en-GH")}</div>` : ""}
      ${o.doctorSeenAt ? `<div class="lab-status-line">Seen by doctor: ${esc(o.doctorSeenBy || "Doctor")} · ${new Date(o.doctorSeenAt).toLocaleString("en-GH")}</div>` : ""}`;
  }).join("");

  return `
    <h1>' + (window.lcFacilityName ? window.lcFacilityName().toUpperCase() : 'DIAGNOSTIC CENTRE') + '</h1>
    <div class="sub">Diagnostic Department · Laboratory Report · ${esc(titleNote || "Read-only")}</div>
    <div class="rline"></div>
    <div class="report-patient">
      <div><span>Patient</span>${esc(p.fullName)}</div>
      <div><span>Patient ID</span>${esc(p.id)}</div>
      <div><span>Encounter</span>${esc(e.visitId)}</div>
      <div><span>DOB / Age</span>${esc(p.dob || "—")} (${esc(age)})</div>
      <div><span>Sex</span>${esc(p.sex || "—")}</div>
      <div><span>Requesting doctor</span>${esc(e.consultant || "—")}</div>
    </div>
    ${panelsHtml}
    <p style="margin-top:16px;font-size:11px;color:#666">[LABORATORY REPORT — FOR CLINICAL USE · DO NOT EDIT]</p>`;
}

let doctorReportContext = null;

function viewImagingReport(studyId) {
  const entry = releasedImagingReports.find(function (item) { return item.study.id === studyId; });
  if (!entry || !entry.report) {
    window.lcToast('The released imaging report is unavailable. Refresh and try again.', 'error');
    return;
  }
  const study = entry.study;
  const report = entry.report;
  const modality = String(study.modality || '').toUpperCase() === 'US' ? 'Sonography' : 'Radiology';
  doctorReportContext = { mode: 'imaging', studyId: studyId };
  $('doctorReportTitle').textContent = modality + ' Report — ' + (study.studyDescription || 'Imaging study');
  $('doctorReportSub').textContent = (study.patientName || currentPatient && currentPatient.fullName || 'Patient') +
    ' · ' + (study.visitId || '') + ' · Released, read-only report';
  $('doctorReportDoc').innerHTML =
    '<h1>' + esc(modality.toUpperCase()) + ' REPORT</h1>' +
    '<div class="sub">Diagnostic Imaging · For clinical use · Read-only</div><div class="rline"></div>' +
    '<div class="report-patient"><div><span>Patient</span>' + esc(study.patientName || currentPatient && currentPatient.fullName || '—') + '</div>' +
    '<div><span>Patient ID</span>' + esc(study.patientId || currentPatient && currentPatient.id || '—') + '</div>' +
    '<div><span>Encounter</span>' + esc(study.visitId || '—') + '</div>' +
    '<div><span>Study</span>' + esc(study.studyDescription || '—') + '</div>' +
    '<div><span>Modality</span>' + esc(study.modality || '—') + '</div>' +
    '<div><span>Priority</span>' + esc(study.priority || 'Routine') + '</div></div>' +
    (report.clinicalHistory ? '<h3>Clinical History</h3><p>' + esc(report.clinicalHistory) + '</p>' : '') +
    (report.technique ? '<h3>Technique</h3><p>' + esc(report.technique) + '</p>' : '') +
    '<h3>Findings</h3><p style="white-space:pre-wrap">' + esc(report.findings || '—') + '</p>' +
    '<h3>Impression</h3><p style="white-space:pre-wrap"><strong>' + esc(report.impression || '—') + '</strong></p>' +
    (report.recommendation ? '<h3>Recommendation</h3><p style="white-space:pre-wrap">' + esc(report.recommendation) + '</p>' : '') +
    (report.criticalFlag ? '<div class="alert alert-danger"><strong>Critical finding:</strong> ' + esc(report.criticalNote || 'See report impression.') + '</div>' : '') +
    '<div class="report-sig"><span>Signed by: ' + esc(report.signedByName || report.writtenByName || '—') + '</span>' +
    '<span>' + esc(report.signedAt ? new Date(report.signedAt).toLocaleString('en-GB') : '—') + '</span></div>';
  const btn = $('btnMarkSeenFromReport');
  if (btn) btn.style.display = isImagingReportSeen(studyId) ? 'none' : 'inline-flex';
  $('doctorReportModal').classList.add('active');
}

function viewDoctorReport(index) {
  const order = getLabOrderByFilteredIndex(index);
  if (!order || !isOrderValidated(order)) {
    window.lcToast("Report not available until results are validated", "error");
    return;
  }
  doctorReportContext = { mode: "single", index };
  $("doctorReportTitle").textContent = "Laboratory Report — " + order.item;
  $("doctorReportSub").textContent = currentPatient.fullName + " · " + currentEncounter.visitId + " · Read-only";
  $("doctorReportDoc").innerHTML = buildReportHtmlForOrders([order], "Per-panel");
  const btn = $("btnMarkSeenFromReport");
  if (btn) btn.style.display = order.doctorSeenAt ? "none" : "inline-flex";
  $("doctorReportModal").classList.add("active");
}

function viewCombinedDoctorReport() {
  const orders = (currentEncounter.orders || []).filter(o => o.type === "Laboratory" && isOrderValidated(o));
  if (orders.length < 1) {
    window.lcToast("No validated reports yet", "error");
    return;
  }
  doctorReportContext = { mode: "combined" };
  $("doctorReportTitle").textContent = "Full Laboratory Report";
  $("doctorReportSub").textContent = currentPatient.fullName + " · " + currentEncounter.visitId + " · " + orders.length + " panel(s)";
  $("doctorReportDoc").innerHTML = buildReportHtmlForOrders(orders, "Combined visit report");
  const btn = $("btnMarkSeenFromReport");
  if (btn) btn.style.display = "inline-flex";
  $("doctorReportModal").classList.add("active");
}

function closeDoctorReport() {
  $("doctorReportModal").classList.remove("active");
  doctorReportContext = null;
}

function pushDoctorAudit(order, event, note) {
  order.auditTrail = order.auditTrail || [];
  order.auditTrail.push({
    event,
    by: (window.lcCurrentUserName && window.lcCurrentUserName()) || (window.lcGetUser && window.lcGetUser() && window.lcGetUser().name) || "Doctor",
    at: new Date().toISOString(),
    note: note || ""
  });
}

function markOrderSeen(index) {
  const order = getLabOrderByFilteredIndex(index);
  if (!order || !isOrderValidated(order)) return;
  order.doctorSeenAt = new Date().toISOString();
  order.doctorSeenBy = (window.lcCurrentUserName && window.lcCurrentUserName()) || (window.lcGetUser && window.lcGetUser() && window.lcGetUser().name) || "Doctor";
  pushDoctorAudit(order, "Report marked as seen by doctor", order.item);
  savePatients();
  renderLabOrders();
  window.lcToast("Marked as seen: " + order.item, "success");
}

function markOrderSeenFromReport() {
  if (!doctorReportContext) return;
  if (doctorReportContext.mode === 'imaging') {
    if (markImagingReportSeen(doctorReportContext.studyId)) {
      const btn = $('btnMarkSeenFromReport');
      if (btn) btn.style.display = 'none';
      window.lcToast('Imaging report marked as reviewed.', 'success');
    }
  } else if (doctorReportContext.mode === "single") {
    markOrderSeen(doctorReportContext.index);
    const order = getLabOrderByFilteredIndex(doctorReportContext.index);
    if (order) {
      $("doctorReportDoc").innerHTML = buildReportHtmlForOrders([order], "Per-panel");
      const btn = $("btnMarkSeenFromReport");
      if (btn) btn.style.display = "none";
    }
  } else {
    const orders = (currentEncounter.orders || []).filter(o => o.type === "Laboratory" && isOrderValidated(o));
    orders.forEach(o => {
      if (!o.doctorSeenAt) {
        o.doctorSeenAt = new Date().toISOString();
        o.doctorSeenBy = (window.lcCurrentUserName && window.lcCurrentUserName()) || (window.lcGetUser && window.lcGetUser() && window.lcGetUser().name) || "Doctor";
        pushDoctorAudit(o, "Report marked as seen by doctor", o.item);
      }
    });
    savePatients();
    renderLabOrders();
    $("doctorReportDoc").innerHTML = buildReportHtmlForOrders(orders, "Combined visit report");
    const btn = $("btnMarkSeenFromReport");
    if (btn) btn.style.display = "none";
    window.lcToast("All validated reports marked as seen", "success");
  }
}

/* =========================================================
   PHARMACY
========================================================= */
async function addPharmacyOrder() {
  if (isReadOnly) return;
  const drug = $("rxDrugInput").value.trim();
  if (!drug) { window.lcToast("Please enter drug name", "error"); return; }

  currentEncounter.orders = currentEncounter.orders || [];
  currentEncounter.orders.push({
    type: "Pharmacy",
    item: drug,
    dose: $("rxDose").value.trim(),
    qty: $("rxQty").value.trim(),
    route: $("rxRoute").value,
    status: "Pending",
    orderedAt: new Date().toISOString()
  });

  savePatients();
  if (window.lcApiSavePatient && window.lcGetToken && window.lcGetToken()) {
    try {
      await window.lcApiSavePatient(currentPatient);
    } catch (error) {
      window.lcToast("Pharmacy order could not be saved to the server: " + error.message, "error");
      return;
    }
  }
  $("rxDrugInput").value = "";
  $("rxDose").value = "";
  $("rxQty").value = "";
  $("rxSuggestions").classList.remove("show");
  renderPharmacyOrders();
  window.lcToast("Prescription added: " + drug + " (GHS " + price.toFixed(2) + ")", "success");
}

/* =========================================================
   RADIOLOGY
========================================================= */
function isUltrasoundExam(name) {
  return /ultrasound|sonograph|doppler|echo|obstetric|transvaginal|scrotal/i.test(String(name || ""));
}

async function addRadiologyOrder() {
  if (window.lcEnsurePricesLoaded) { try { await window.lcEnsurePricesLoaded(); } catch (e) {} }
  if (isReadOnly) return;
  const test = $("radTestInput").value.trim();
  if (!test) { window.lcToast("Please enter investigation", "error"); return; }

  currentEncounter.orders = currentEncounter.orders || [];
  currentEncounter.orders.push({
    type: isUltrasoundExam(test) ? "Sonography" : "Radiology",
    item: test,
    priority: $("radPriority").value,
    note: $("radNote").value.trim(),
    status: "Pending",
    orderedAt: new Date().toISOString()
  });

  currentEncounter.billing = currentEncounter.billing || [];
  var price = window.lcGetImagingPrice ? window.lcGetImagingPrice(test, 0) : 0;
  var billingLine = { item: test, amount: price };
  if (price <= 0) billingLine.needsPricing = true;
  currentEncounter.billing.push(billingLine);

  savePatients();
  if (window.lcApiSavePatient && window.lcGetToken && window.lcGetToken()) {
    try {
      await window.lcApiSavePatient(currentPatient);
    } catch (error) {
      window.lcToast("Imaging request could not be saved to the server: " + error.message, "error");
      return;
    }
  }
  $("radTestInput").value = "";
  $("radNote").value = "";
  $("radSuggestions").classList.remove("show");
  renderRadiologyOrders();
  window.lcToast("Imaging request added: " + test + " (GHS " + price.toFixed(2) + ")", "success");
}
function isImagingOrder(o) {
  return o && (o.type === "Radiology" || o.type === "Imaging" || o.type === "Sonography");
}

function renderRadiologyOrders() {
  const orders = (currentEncounter.orders || []).filter(isImagingOrder);
  const tbody = $("radOrdersBody");
  const reportsHost = $("releasedImagingReports");
  if (reportsHost) reportsHost.innerHTML = "";
  if (!orders.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-state">No imaging requests yet</td></tr>`;
  } else {
    tbody.innerHTML = orders.map((o, idx) => `
      <tr>
        <td>${esc(o.item)}${o.type === "Sonography" ? ' <span class="badge">Sonography</span>' : ' <span class="badge">Radiology</span>'}</td>
        <td>${esc(o.priority || "Routine")}</td>
        <td>${statusBadge(o.status)}</td>
        <td>${esc(o.note) || "—"}</td>
        <td>${isReadOnly ? "" : `<button class="btn btn-sm btn-outline" onclick="removeOrder('Imaging',${idx})">Remove</button>`}</td>
      </tr>
    `).join("");
  }
  renderReleasedImagingReports();
}

function removeOrder(type, indexInFiltered) {
  if (isReadOnly) return;
  let count = -1;
  for (let i = 0; i < (currentEncounter.orders || []).length; i++) {
    var match = type === "Imaging"
      ? isImagingOrder(currentEncounter.orders[i])
      : currentEncounter.orders[i].type === type;
    if (match) {
      count++;
      if (count === indexInFiltered) {
        currentEncounter.orders.splice(i, 1);
        break;
      }
    }
  }
  savePatients();
  if (type === "Laboratory") renderLabOrders();
  if (type === "Pharmacy") renderPharmacyOrders();
  if (type === "Radiology" || type === "Imaging" || type === "Sonography") renderRadiologyOrders();
  window.lcToast("Order removed", "info");
}

/* =========================================================
   HISTORY
========================================================= */
function renderHistory() {
  const previous = (currentPatient.encounters || [])
    .filter(e => e.visitId !== currentEncounter.visitId)
    .reverse();

  if (!previous.length) {
    $("historyContent").innerHTML = `<div class="empty-state">No previous encounters.</div>`;
    return;
  }
  $("historyContent").innerHTML = previous.map(e => `
    <div style="border:1px solid #DAD8E3;border-radius:8px;padding:14px;margin-bottom:12px">
      <div style="display:flex;justify-content:space-between">
        <strong>${esc(e.date)} · ${esc(e.service)}${e.consultant ? " · " + esc(e.consultant) : ""}</strong>
        ${statusBadge(e.status)}
      </div>
      <div style="font-size:12px;color:#5F5B75;margin-top:4px">${esc(e.visitId)}</div>
      ${e.chiefComplaint ? `<div style="margin-top:6px;font-size:13px"><strong>Complaint:</strong> ${esc(e.chiefComplaint)}</div>` : ""}
      ${(e.orders || []).length ? `<div style="margin-top:6px;font-size:12px;color:#486581">${e.orders.length} order(s)</div>` : ""}
      ${e.clinicalNotes ? `<div style="margin-top:4px;font-size:11px;color:#5F5B75">${esc(e.clinicalNotes).substring(0,80)}${e.clinicalNotes.length>80?"…":""}</div>` : ""}
    </div>
  `).join("");
}

/* =========================================================
   COMPLETE
========================================================= */
function completeEncounter() {
  if (!currentEncounter || isReadOnly) return;
  if (!confirm("Mark this encounter as Completed?")) return;
  saveNotes();
  currentEncounter.status = "Completed";
  currentEncounter.closedAt = new Date().toISOString();
  savePatients();
  window.lcToast("Encounter " + currentEncounter.visitId + " completed", "success");
  currentPatient = null;
  currentEncounter = null;
  $("consultUI").style.display = "none";
  $("emptyState").style.display = "flex";
  renderQueue();
}

/* =========================================================
   EXPORT ENCOUNTER TO PDF
========================================================= */
function exportEncounterToPDF() {
  if (!currentPatient || !currentEncounter) {
    window.lcToast('No encounter selected', 'warning');
    return;
  }
  const element = document.getElementById('consultArea');
  if (!element) {
    window.lcToast('Content not found', 'error');
    return;
  }
  window.lcToast('Generating PDF...', 'info');
  const emptyState = document.getElementById('emptyState');
  if (emptyState.style.display !== 'none') {
    window.lcToast('Please select a patient first', 'warning');
    return;
  }
  html2pdf()
    .set({
      margin: 10,
      filename: `Encounter_${currentEncounter.visitId}_${new Date().toISOString().slice(0,10)}.pdf`,
      image: { type: 'jpeg', quality: 0.98 },
      html2canvas: { scale: 2, useCORS: true, scrollY: 0 },
      jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }
    })
    .from(element)
    .save()
    .then(() => { window.lcToast('PDF exported successfully', 'success'); })
    .catch((err) => {
      console.error('PDF export error:', err);
      window.lcToast('Error exporting PDF', 'error');
    });
}

/* =========================================================
   STATISTICS
========================================================= */
function showConsultationStats() {
  const modal = document.getElementById('statsModal');
  document.getElementById('statsModalSub').textContent = 'Consultation Activity · ' + new Date().toLocaleDateString();

  let totalEncounters = 0, totalOrders = 0, completedEncounters = 0;
  let serviceCounts = {};
  let doctorCounts = {};

  patients.forEach(p => {
    (p.encounters || []).forEach(e => {
      const isClinical = ["Consultation", "OPD", "Review", "ER", "Emergency"].includes(e.service);
      if (!isClinical) return;
      totalEncounters++;
      if (e.status === "Completed") completedEncounters++;
      serviceCounts[e.service] = (serviceCounts[e.service] || 0) + 1;
      if (e.consultant) doctorCounts[e.consultant] = (doctorCounts[e.consultant] || 0) + 1;
      (e.orders || []).forEach(o => {
        if (["Laboratory", "Radiology", "Imaging", "Sonography"].includes(o.type)) totalOrders++;
      });
    });
  });

  let html = `
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:16px;">
      <div class="dashboard-card"><div class="label">Total Encounters</div><div class="number" style="font-size:20px;">${totalEncounters}</div></div>
      <div class="dashboard-card"><div class="label">Completed</div><div class="number" style="font-size:20px;color:var(--lc-green);">${completedEncounters}</div></div>
      <div class="dashboard-card"><div class="label">Diagnostic Orders</div><div class="number" style="font-size:20px;color:var(--lc-blue);">${totalOrders}</div></div>
    </div>
  `;

  html += `<h4 style="font-size:13px;margin-bottom:8px;">By Service Type</h4>
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:16px;">`;
  Object.entries(serviceCounts).sort((a,b) => b[1] - a[1]).forEach(([service, count]) => {
    html += `<div style="background:#F8F7FB;padding:8px 12px;border-radius:6px;font-size:12px;"><strong>${service}</strong> ${count}</div>`;
  });
  html += `</div>`;

  if (Object.keys(doctorCounts).length) {
    html += `<h4 style="font-size:13px;margin-bottom:8px;">By Doctor</h4>
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;">`;
    Object.entries(doctorCounts).sort((a,b) => b[1] - a[1]).forEach(([doctor, count]) => {
      html += `<div style="background:#F8F7FB;padding:8px 12px;border-radius:6px;font-size:12px;"><strong>${doctor}</strong> ${count}</div>`;
    });
    html += `</div>`;
  }

  document.getElementById('statsContent').innerHTML = html;
  modal.classList.add('active');
}

function exportConsultationStats(event) {
  let totalEncounters = 0, totalOrders = 0, completedEncounters = 0;
  let serviceCounts = {}, doctorCounts = {};
  patients.forEach(p => {
    (p.encounters || []).forEach(e => {
      const isClinical = ["Consultation", "OPD", "Review", "ER", "Emergency"].includes(e.service);
      if (!isClinical) return;
      totalEncounters++;
      if (e.status === "Completed") completedEncounters++;
      serviceCounts[e.service] = (serviceCounts[e.service] || 0) + 1;
      if (e.consultant) doctorCounts[e.consultant] = (doctorCounts[e.consultant] || 0) + 1;
      (e.orders || []).forEach(o => {
        if (["Laboratory", "Radiology", "Imaging", "Sonography"].includes(o.type)) totalOrders++;
      });
    });
  });
  const rows = [['Total encounters', totalEncounters],
    ['Completed encounters', completedEncounters],
    ['Diagnostic orders', totalOrders]];
  Object.entries(serviceCounts).sort((a, b) => b[1] - a[1])
    .forEach(([k, v]) => rows.push(['Service: ' + k, v]));
  Object.entries(doctorCounts).sort((a, b) => b[1] - a[1])
    .forEach(([k, v]) => rows.push(['Doctor: ' + k, v]));
  window.lcExportMenu(event, function () {
    return { title: 'Consultation Statistics', sheetName: 'Statistics',
      filename: (window.lcFacilitySlug?window.lcFacilitySlug():'diagnostic-centre') +
        '_Consultation-Statistics_' + new Date().toISOString().slice(0, 10),
      columns: ['Metric', 'Count'], rows: rows };
  });
}

/* =========================================================
   TABS + INIT
========================================================= */
document.querySelectorAll(".consult-tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".consult-tab").forEach(t => t.classList.remove("active"));
    document.querySelectorAll(".tab-pane").forEach(p => p.style.display = "none");
    tab.classList.add("active");
    var pane = $("pane-" + tab.dataset.tab);
    if (pane) pane.style.display = "block";

    if (tab.dataset.tab === 'ward') {
      renderWardRoundTab();
    }
  });
});

setupAutocomplete("labTestInput", "labSuggestions", labCatalogue);
setupAutocomplete("rxDrugInput", "rxSuggestions", drugCatalogue);
setupAutocomplete("radTestInput", "radSuggestions", imagingCatalogue);

function updateClock() {
  var c = $("clock");
  if (c) c.textContent = new Date().toLocaleTimeString("en-GH", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
setInterval(updateClock, 1000);
updateClock();

renderQueue();
updateCriticalAlertStat();
setInterval(renderQueue, 30000);
setInterval(updateCriticalAlertStat, 30000);

const drm = document.getElementById("doctorReportModal");
if (drm) drm.addEventListener("click", e => { if (e.target.id === "doctorReportModal") closeDoctorReport(); });

/* =========================================================
   DIAGNOSTIC RESULTS — laboratory and released imaging
========================================================= */
function encounterHasUnseenLabResults(enc) {
  if (!enc || !enc.orders) return false;
  return enc.orders.some(function(o) {
    if (o.type !== 'Laboratory') return false;
    var st = (o.resultStatus || o.status || '').toLowerCase();
    var validated = st === 'validated' || st === 'completed';
    if (!validated) return false;
    return !o.doctorSeenAt;
  });
}

function getSeenImagingStudyIds() {
  try {
    const user = window.lcGetUser && window.lcGetUser();
    const userKey = user && (user.id || user.name) || 'current-user';
    const stored = JSON.parse(localStorage.getItem('labcore_imaging_seen_v1') || '{}');
    return Array.isArray(stored[userKey]) ? stored[userKey] : [];
  } catch (error) {
    console.warn('Could not read imaging report review state:', error);
    return [];
  }
}

function isImagingReportSeen(studyId) {
  return getSeenImagingStudyIds().indexOf(studyId) >= 0;
}

function markImagingReportSeen(studyId) {
  if (!studyId) return;
  const user = window.lcGetUser && window.lcGetUser();
  const userKey = user && (user.id || user.name) || 'current-user';
  let stored = {};
  try {
    stored = JSON.parse(localStorage.getItem('labcore_imaging_seen_v1') || '{}');
  } catch (error) {
    console.warn('Could not read imaging report review state:', error);
  }
  stored[userKey] = Array.isArray(stored[userKey]) ? stored[userKey] : [];
  if (stored[userKey].indexOf(studyId) < 0) stored[userKey].push(studyId);
  try {
    localStorage.setItem('labcore_imaging_seen_v1', JSON.stringify(stored));
  } catch (error) {
    console.error('Could not save imaging report review state:', error);
    window.lcToast('The report was opened, but its review status could not be saved on this device.', 'warning');
    return false;
  }
  renderQueue();
  return true;
}

async function ensureReleasedImagingReports(forceRefresh) {
  const now = Date.now();
  if (!forceRefresh && releasedImagingReportsLoadedAt && now - releasedImagingReportsLoadedAt < RELEASED_IMAGING_CACHE_MS) {
    return releasedImagingReports;
  }
  if (releasedImagingReportsRequest) return releasedImagingReportsRequest;
  if (!window.lcApiGetImagingStudies || !window.lcApiGetImagingStudy) {
    throw new Error('Imaging report access is unavailable in this session.');
  }
  releasedImagingReportsRequest = (async function () {
    const studyLists = await Promise.all([
      window.lcApiGetImagingStudies({ status: 'Released' }),
      window.lcApiGetImagingStudies({ status: 'Verified' })
    ]);
    const studies = studyLists[0].concat(studyLists[1]);
    const clinicalVisits = new Set();
    patients.forEach(function (patient) {
      (patient.encounters || []).forEach(function (encounter) {
        if (['Consultation', 'OPD', 'Review', 'ER', 'Emergency'].indexOf(encounter.service) >= 0) {
          clinicalVisits.add(patient.id + '|' + encounter.visitId);
        }
      });
    });
    const relevantStudies = studies.filter(function (study) {
      return clinicalVisits.has(study.patientId + '|' + study.visitId);
    });
    const reports = [];
    for (let i = 0; i < relevantStudies.length; i += 8) {
      const batch = await Promise.all(relevantStudies.slice(i, i + 8).map(async function (summary) {
        const detail = await window.lcApiGetImagingStudy(summary.id);
        if (!detail || !detail.study) return null;
        const currentReport = (detail.reports || []).find(function (report) {
          return report.isCurrent;
        });
        if (!currentReport) return null;
        return { study: detail.study, report: currentReport };
      }));
      reports.push.apply(reports, batch);
    }
    releasedImagingReports = reports.filter(Boolean);
    releasedImagingReportsLoadedAt = Date.now();
    return releasedImagingReports;
  })();
  try {
    return await releasedImagingReportsRequest;
  } finally {
    releasedImagingReportsRequest = null;
  }
}

function renderReleasedImagingReports() {
  const host = $('releasedImagingReports');
  if (!host || !currentEncounter || !currentPatient) return;
  host.onclick = function (event) {
    const button = event.target.closest('[data-imaging-study-id]');
    if (button) viewImagingReport(button.dataset.imagingStudyId);
  };
  host.innerHTML = '<div class="section-title">Released Imaging Reports</div><div class="empty-state">Loading released imaging reports…</div>';
  ensureReleasedImagingReports().then(function (entries) {
    if (!host.isConnected || !currentEncounter || !currentPatient) return;
    const matches = entries.filter(function (entry) {
      return entry.study.patientId === currentPatient.id &&
        entry.study.visitId === currentEncounter.visitId;
    });
    if (!matches.length) {
      host.innerHTML = '<div class="section-title">Released Imaging Reports</div><div class="empty-state">No released radiology or sonography reports for this encounter.</div>';
      return;
    }
    host.innerHTML = '<div class="section-title">Released Imaging Reports (' + matches.length + ')</div>' +
      matches.map(function (entry) {
        const study = entry.study;
        const report = entry.report;
        const seen = isImagingReportSeen(study.id);
        const service = String(study.modality || '').toUpperCase() === 'US' ? 'Sonography' : 'Radiology';
        return '<article style="border:1px solid #D5DCE4;border-radius:7px;padding:12px 14px;margin-bottom:8px;background:#fff">' +
          '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap">' +
          '<div><strong>' + esc(study.studyDescription || study.bodyPart || 'Imaging study') + '</strong> ' +
          '<span class="badge badge-validated">' + service + ' · Released</span>' +
          '<div style="font-size:11px;color:#5F5B75;margin-top:3px">Signed by ' + esc(report.signedByName || report.writtenByName || '—') +
          (report.signedAt ? ' · ' + esc(new Date(report.signedAt).toLocaleString('en-GB')) : '') + '</div></div>' +
          '<div style="display:flex;gap:6px;align-items:center">' +
          '<button class="btn btn-sm btn-primary" type="button" data-imaging-study-id="' + esc(study.id) + '">View Report</button>' +
          (seen ? '<span class="badge badge-seen">Reviewed</span>' : '') +
          '</div></div></article>';
      }).join('');
  }).catch(function (error) {
    console.error('Could not load released imaging reports:', error);
    host.innerHTML = '<div class="section-title">Released Imaging Reports</div><div class="alert alert-warning">Imaging reports could not be loaded: ' + esc(error.message || 'backend request failed') + '</div>';
  });
}

function buildDiagnosticsReadyItems(patientList, imagingEntries) {
  const items = [];
  (patientList || []).forEach(function (patient) {
    (patient.encounters || []).forEach(function (encounter) {
      if (['Consultation', 'OPD', 'Review', 'ER', 'Emergency'].indexOf(encounter.service) < 0) return;
      const labCount = (encounter.orders || []).filter(function (order) {
        return order.type === 'Laboratory' && !order.doctorSeenAt &&
          ['validated', 'completed'].indexOf((order.resultStatus || order.status || '').toLowerCase()) >= 0;
      }).length;
      const imaging = (imagingEntries || []).filter(function (entry) {
        return entry.study.patientId === patient.id && entry.study.visitId === encounter.visitId &&
          !isImagingReportSeen(entry.study.id);
      });
      if (labCount || imaging.length) {
        items.push({ patient: patient, encounter: encounter, labCount: labCount, imaging: imaging });
      }
    });
  });
  return items;
}

function renderDiagnosticsReadyItems(list, items, imagingError) {
  const count = document.getElementById('queueCount');
  if (count) count.textContent = String(items.length);
  const warning = imagingError
    ? '<div class="alert alert-warning">Imaging availability could not be checked: ' +
      esc(imagingError) + '</div>'
    : '';
  if (!items.length) {
    list.innerHTML = warning + '<div class="empty-state" style="padding:24px">' +
      (imagingError
        ? 'No validated laboratory reports to show while imaging is unavailable.'
        : 'No new validated laboratory or released imaging reports.') +
      '</div>';
    return;
  }
  list.innerHTML = warning + items.map(function (item) {
    const patient = item.patient;
    const encounter = item.encounter;
    const categories = [];
    if (item.labCount) categories.push(item.labCount + ' laboratory report(s)');
    if (item.imaging.length) {
      const ultrasoundCount = item.imaging.filter(function (entry) {
        return String(entry.study.modality || '').toUpperCase() === 'US';
      }).length;
      const radiologyCount = item.imaging.length - ultrasoundCount;
      if (radiologyCount) categories.push(radiologyCount + ' radiology report(s)');
      if (ultrasoundCount) categories.push(ultrasoundCount + ' sonography report(s)');
    }
    const firstTab = item.labCount ? 'lab' : 'radiology';
    return '<div class="queue-item" data-diagnostic-patient-id="' + esc(patient.id) +
      '" data-diagnostic-visit-id="' + esc(encounter.visitId) + '" data-diagnostic-tab="' + firstTab + '">' +
      '<div class="name">' + esc(patient.fullName || 'Patient') + '</div>' +
      '<div class="meta">' + esc(encounter.visitId || '') + ' · ' + esc(encounter.service || '') +
      (encounter.consultant ? ' · ' + esc(encounter.consultant) : '') + '</div>' +
      '<div class="complaint">' + esc(categories.join(' · ')) + '</div>' +
      '<span class="badge badge-validated">Diagnostics ready</span></div>';
  }).join('');
}

(function patchConsultationQueue() {
  var origSwitch = window.switchQueueView;
  var origRender = window.renderQueue;

  if (typeof origSwitch === 'function') {
    window.switchQueueView = function(view) {
      window._queueView = view;
      if (typeof origSwitch === 'function') origSwitch(view);
      document.querySelectorAll('.queue-tab').forEach(function(t) {
        t.classList.toggle('active', t.getAttribute('data-view') === view);
      });
      if (typeof window.renderQueue === 'function') window.renderQueue();
    };
  }

  if (typeof origRender === 'function') {
    window.renderQueue = function() {
      var view = window._queueView || 'waiting';
      if (view !== 'diagnosticsready') {
        return origRender.apply(this, arguments);
      }
      var list = document.querySelector('.queue-list');
      if (!list) return origRender.apply(this, arguments);
      list.onclick = function (event) {
        const item = event.target.closest('[data-diagnostic-patient-id]');
        if (item) openEncounterFromDiagnosticsReady(
          item.dataset.diagnosticPatientId,
          item.dataset.diagnosticVisitId,
          item.dataset.diagnosticTab
        );
      };

      var pts = JSON.parse(localStorage.getItem('hms_patients_v3') || '[]');
      list.innerHTML = '<div class="empty-state" style="padding:24px">Checking laboratory and imaging reports…</div>';
      ensureReleasedImagingReports().then(function (imagingEntries) {
        renderDiagnosticsReadyItems(list, buildDiagnosticsReadyItems(pts, imagingEntries));
      }).catch(function (error) {
        console.error('Could not load diagnostics-ready queue:', error);
        renderDiagnosticsReadyItems(list, buildDiagnosticsReadyItems(pts, []), error.message || 'Backend request failed');
      });
    };
  }
})();

function openEncounterFromDiagnosticsReady(patientId, visitId, tab) {
  if (typeof selectPatient === 'function') {
    selectPatient(patientId, visitId);
    setTimeout(function () {
      const target = document.querySelector('.consult-tab[data-tab="' + tab + '"]');
      if (target) target.click();
    }, 180);
    return;
  }
}

/* =========================================================
   ROUND 2 — MODE BANNER, WARD ROUND, ADMIT, DISCHARGE
========================================================= */
function detectConsultMode() {
  if (!currentEncounter) return 'opd';
  if (currentPatient && currentPatient.admission && currentPatient.admission.status === 'Admitted') {
    return 'ward';
  }
  if (currentEncounter.locationType === 'Emergency') return 'emergency';
  return 'opd';
}

function renderModeBanner() {
  var banner = document.getElementById('modeBanner');
  if (!banner || !currentEncounter) return;

  var mode = detectConsultMode();
  banner.className = 'lc-mode-banner ' + mode;
  banner.style.display = 'flex';

  if (mode === 'emergency') {
    var t = currentEncounter.triageLevel;
    var tl = t && window.lcGetTriageLevel ? window.lcGetTriageLevel(t) : null;
    var triageChip = tl
      ? '<span class="lc-triage-chip" style="background:' + tl.color + '">TRIAGE ' + tl.level + ' · ' + tl.label + '</span>'
      : '<span class="lc-triage-chip" style="background:#8A869C">NO TRIAGE</span>';
    banner.innerHTML =
      '<span class="lc-mode-label">🚨 EMERGENCY</span>' +
      triageChip +
      (currentEncounter.triageNote ? '<span style="font-weight:400">' + esc(currentEncounter.triageNote) + '</span>' : '') +
      '<span class="lc-mode-detail">Arrived ' +
        new Date(currentEncounter.createdAt || currentEncounter.date).toLocaleString() +
      '</span>';
  } else if (mode === 'ward') {
    var adm = currentPatient.admission;
    var days = Math.max(1, Math.ceil((Date.now() - new Date(adm.admittedAt).getTime()) / 86400000));
    banner.innerHTML =
      '<span class="lc-mode-label">🏥 WARD — DAY ' + days + '</span>' +
      '<span style="font-weight:400">' + esc(adm.ward || '—') +
        ' · Bed ' + esc(adm.bed || '—') +
        (adm.attendingDoctor ? ' · ' + esc(adm.attendingDoctor) : '') +
      '</span>' +
      '<span class="lc-mode-detail">Admitted ' +
        new Date(adm.admittedAt).toLocaleDateString() +
      '</span>';
  } else {
    banner.innerHTML =
      '<span class="lc-mode-label">🏥 OPD CONSULTATION</span>' +
      '<span style="font-weight:400">' + esc(currentEncounter.service || 'OPD') + '</span>' +
      '<span class="lc-mode-detail">' +
        (currentEncounter.consultant ? esc(currentEncounter.consultant) + ' · ' : '') +
        new Date(currentEncounter.createdAt || currentEncounter.date).toLocaleDateString() +
      '</span>';
  }
}

function renderWardRoundTab() {
  var tab = document.getElementById('wardRoundTab');
  var content = document.getElementById('wardRoundContent');
  if (!tab || !content) return;

  var mode = detectConsultMode();
  if (mode !== 'ward') {
    tab.style.display = 'none';
    return;
  }

  tab.style.display = 'block';

  var adm = currentPatient.admission;
  var html = '';

  html += '<div class="lc-admission-details">';
  html += adCell('Admission ID', adm.admissionId);
  html += adCell('Ward', adm.ward || '—');
  html += adCell('Bed', adm.bed || '—');
  html += adCell('Admitted', new Date(adm.admittedAt).toLocaleString());
  html += adCell('Admitting Doctor', adm.admittedBy || '—');
  html += adCell('Attending', adm.attendingDoctor || '—');
  html += adCell('Primary Nurse', adm.primaryNurse || '—');
  html += adCell('Admission Diagnosis', adm.admissionDiagnosis || '—');
  html += adCell('Expected Stay', adm.expectedStay || '—');
  html += '</div>';

  var vitals = adm.vitals || [];
  var latest = vitals.length ? vitals[vitals.length - 1] : null;
  html += '<div class="lc-section-mini-title">Latest Vitals</div>';
  if (!latest) {
    html += '<div style="font-size:12px;color:#5F5B75;padding:10px 0">No vitals recorded yet. Nurse charts will appear here.</div>';
  } else {
    html += '<div class="lc-vitals-strip">';
    html += vitalBox('BP', (latest.bpSys || '—') + '/' + (latest.bpDia || '—'), latest.bpSys > 140 || latest.bpDia > 90 ? 'abnormal' : (latest.bpSys < 90 ? 'abnormal' : ''));
    html += vitalBox('HR', latest.hr || '—', latest.hr > 110 || latest.hr < 50 ? 'abnormal' : (latest.hr > 100 ? 'warn' : ''));
    html += vitalBox('Temp', latest.temp ? latest.temp + '°C' : '—', latest.temp > 38 ? 'abnormal' : (latest.temp > 37.5 ? 'warn' : ''));
    html += vitalBox('RR', latest.rr || '—', latest.rr > 24 || latest.rr < 10 ? 'abnormal' : '');
    html += vitalBox('SpO2', latest.spo2 ? latest.spo2 + '%' : '—', latest.spo2 < 92 ? 'abnormal' : (latest.spo2 < 95 ? 'warn' : ''));
    html += vitalBox('Pain', latest.pain != null ? latest.pain + '/10' : '—', latest.pain >= 7 ? 'abnormal' : (latest.pain >= 4 ? 'warn' : ''));
    html += '</div>';
    html += '<div style="font-size:11px;color:#5F5B75;margin-bottom:14px">Recorded ' +
      new Date(latest.at).toLocaleString() + ' by ' + esc(latest.by) + '</div>';
  }

  var meds = (adm.medications || []).filter(function (m) { return m.status === 'Active'; });
  html += '<div class="lc-section-mini-title">Active Medications (' + meds.length + ')</div>';
  if (!meds.length) {
    html += '<div style="font-size:12px;color:#5F5B75;padding:10px 0">No active medications.</div>';
  } else {
    html += '<div class="lc-meds-list">';
    meds.forEach(function (m) {
      html += '<div class="lc-med-row">' +
        '<span class="lc-med-drug">' + esc(m.drug) + '</span>' +
        '<span class="lc-med-dose">' + esc(m.dose) + ' · ' + esc(m.frequency) + ' · ' + esc(m.route) + '</span>' +
        '<span class="lc-med-status" style="color:' + (m.administered.length ? '#2B7A4B' : '#9A6200') + '">' +
          m.administered.length + ' dose(s) given' +
        '</span>' +
      '</div>';
    });
    html += '</div>';
  }

  var wrEncounters = (adm.encounters || []).filter(function (e) { return e.type === 'Ward Round'; });
  html += '<div class="lc-section-mini-title">Ward Round History (' + wrEncounters.length + ')</div>';
  if (!wrEncounters.length) {
    html += '<div style="font-size:12px;color:#5F5B75;padding:10px 0">First ward round for this admission.</div>';
  } else {
    wrEncounters.slice().reverse().forEach(function (e) {
      html += '<div style="border:1px solid var(--lc-border);border-radius:6px;padding:10px 12px;margin-bottom:8px;font-size:12px">' +
        '<strong>' + new Date(e.createdAt).toLocaleString() + '</strong>' +
        (e.consultant ? ' · ' + esc(e.consultant) : '') +
        (e.chiefComplaint ? '<div style="margin-top:4px">' + esc(e.chiefComplaint) + '</div>' : '') +
      '</div>';
    });
  }

  content.innerHTML = html;
}

function adCell(label, value) {
  return '<div class="lc-ad-cell"><span class="lc-ad-label">' + esc(label) + '</span>' +
    '<span class="lc-ad-value">' + esc(value) + '</span></div>';
}
function vitalBox(label, value, cls) {
  return '<div class="lc-vital-box">' +
    '<div class="lc-vital-label">' + esc(label) + '</div>' +
    '<div class="lc-vital-value ' + (cls || '') + '">' + esc(value) + '</div>' +
  '</div>';
}

/* =========================================================
   ADMIT / DISCHARGE / WARD ROUND ACTIONS
========================================================= */
function openAdmitModal() {
  if (!currentPatient) return;
  if (currentPatient.admission && currentPatient.admission.status === 'Admitted') {
    window.lcToast('Patient is already admitted', 'info');
    return;
  }
  var sel = document.getElementById('admitWardId');
  var wards = (window.lcWardCatalogue && window.lcWardCatalogue.wards) || [];
  sel.innerHTML = '<option value="">Select ward…</option>' +
    wards.map(function (w) {
      return '<option value="' + w.id + '">' + w.name + ' (' + w.beds + ' beds)</option>';
    }).join('');

  document.getElementById('admitAttending').value =
    currentEncounter && currentEncounter.consultant ? currentEncounter.consultant : '';

  document.getElementById('lcAdmitModal').classList.add('active');
}

function confirmAdmit() {
  if (!currentPatient) return;
  var wardId = document.getElementById('admitWardId').value;
  var bed = document.getElementById('admitBedNumber').value.trim();
  if (!wardId) { window.lcToast('Select a ward', 'error'); return; }
  if (!bed) { window.lcToast('Enter a bed number', 'error'); return; }

  var ward = (window.lcWardCatalogue.wards.find(function (w) { return w.id === wardId; })) || null;

  var res = window.lcAdmit(currentPatient.id, {
    ward: ward ? ward.name : '',
    wardId: wardId,
    bed: bed,
    locationType: 'Ward',
    triageLevel: currentEncounter ? currentEncounter.triageLevel : null,
    triageNote: currentEncounter ? currentEncounter.triageNote : '',
    diagnosis: document.getElementById('admitDiagnosis').value.trim(),
    attendingDoctor: document.getElementById('admitAttending').value.trim(),
    primaryNurse: document.getElementById('admitPrimaryNurse').value.trim(),
    expectedStay: document.getElementById('admitExpectedStay').value
  });

  if (!res.ok) {
    window.lcToast('Admission failed: ' + res.error, 'error');
    return;
  }

  var fresh = JSON.parse(localStorage.getItem('hms_patients_v3') || '[]');
  currentPatient = fresh.find(function (p) { return p.id === currentPatient.id; });

  closeLcModal('lcAdmitModal');
  window.lcToast('Patient admitted to ' + (ward ? ward.name : '') + ' · Bed ' + bed, 'success');

  renderModeBanner();
  renderWardRoundTab();
  renderQueue();
}

function openDischargeModal() {
  if (!currentPatient || !currentPatient.admission) return;
  if (currentPatient.admission.status !== 'Admitted') {
    window.lcToast('Patient is not currently admitted', 'info');
    return;
  }
  document.getElementById('dischDiagnosis').value = currentPatient.admission.admissionDiagnosis || '';
  document.getElementById('dischSummary').value = '';
  document.getElementById('dischMeds').value = '';
  document.getElementById('dischFollowUpDate').value = '';
  document.getElementById('dischFollowUpNotes').value = '';
  document.getElementById('lcDischargeModal').classList.add('active');
}

function confirmDischarge() {
  if (!currentPatient) return;
  var dx = document.getElementById('dischDiagnosis').value.trim();
  if (!dx) { window.lcToast('Final diagnosis is required', 'error'); return; }

  var res = window.lcDischarge(currentPatient.id, {
    diagnosis: dx,
    summary: document.getElementById('dischSummary').value.trim(),
    medications: document.getElementById('dischMeds').value.trim(),
    followUpDate: document.getElementById('dischFollowUpDate').value || null,
    followUpNotes: document.getElementById('dischFollowUpNotes').value.trim()
  });

  if (!res.ok) {
    window.lcToast('Discharge failed: ' + res.error, 'error');
    return;
  }

  var fresh = JSON.parse(localStorage.getItem('hms_patients_v3') || '[]');
  currentPatient = fresh.find(function (p) { return p.id === currentPatient.id; });

  closeLcModal('lcDischargeModal');
  window.lcToast('Patient discharged', 'success');

  renderModeBanner();
  renderWardRoundTab();
  renderQueue();
}

function startWardRound() {
  if (!currentPatient || !currentPatient.admission) return;
  if (currentPatient.admission.status !== 'Admitted') {
    window.lcToast('Patient is not admitted', 'error');
    return;
  }

  var res = window.lcCreateWardRound(currentPatient.id, {
    chiefComplaint: currentEncounter ? currentEncounter.chiefComplaint : ''
  });
  if (!res.ok) {
    window.lcToast('Could not start ward round: ' + res.error, 'error');
    return;
  }

  var fresh = JSON.parse(localStorage.getItem('hms_patients_v3') || '[]');
  currentPatient = fresh.find(function (p) { return p.id === currentPatient.id; });

  var wr = currentPatient.admission.encounters.find(function (e) { return e.visitId === res.visitId; });
  if (wr) {
    currentEncounter = wr;
    window.lcToast('Ward round started for ' + currentPatient.fullName, 'success');
    loadNotes();
    renderModeBanner();
    renderWardRoundTab();
  }
}

function closeLcModal(id) {
  var el = document.getElementById(id);
  if (el) el.classList.remove('active');
}

document.addEventListener('click', function (e) {
  if (e.target.classList.contains('lc-modal-overlay')) {
    e.target.classList.remove('active');
  }
});

/* =========================================================
   PATCH: hook into selectPatient to render footer action buttons
========================================================= */
(function patchSelectPatientForMode() {
  var orig = window.selectPatient;
  if (typeof orig !== 'function') return;
  window.selectPatient = function () {
    orig.apply(this, arguments);
    setTimeout(function () {
      renderModeBanner();
      renderWardRoundTab();

      var footer = document.getElementById('footerActions');
      if (!footer) return;
      if (isReadOnly) return;

      footer.querySelectorAll('.lc-admit-action, .lc-discharge-action').forEach(function (el) { el.remove(); });

      var mode = detectConsultMode();

      if (mode === 'opd' || mode === 'emergency') {
        if (!currentPatient.admission || currentPatient.admission.status !== 'Admitted') {
          var admitBtn = document.createElement('button');
          admitBtn.className = 'btn lc-admit-btn lc-admit-action';
          admitBtn.textContent = '🏥 Admit to Ward';
          admitBtn.onclick = openAdmitModal;
          footer.insertBefore(admitBtn, footer.firstChild);
        }
      }
      if (mode === 'ward') {
        var wrBtn = document.createElement('button');
        wrBtn.className = 'btn lc-discharge-action';
        wrBtn.style.background = '#3A3577';
        wrBtn.style.color = '#fff';
        wrBtn.style.borderColor = '#3A3577';
        wrBtn.textContent = '📝 Start Ward Round';
        wrBtn.onclick = startWardRound;

        var dischBtn = document.createElement('button');
        dischBtn.className = 'btn lc-discharge-btn lc-discharge-action';
        dischBtn.textContent = '✅ Discharge Patient';
        dischBtn.onclick = openDischargeModal;

        footer.insertBefore(dischBtn, footer.firstChild);
        footer.insertBefore(wrBtn, footer.firstChild);
      }
    }, 200);
  };
})();
/* =========================================================
   NURSING CHART — read-only view for the doctor
   Shows vitals, meds, MAR, fluids, notes, care plans, SBAR.
   Works for admitted AND non-admitted (OPD / ER) patients.
========================================================= */
function renderNursingChart() {
  var container = document.getElementById('nursingChartContent');
  if (!container || !currentPatient) return;

  var p = currentPatient;
  var adm = p.admission && p.admission.status === 'Admitted' ? p.admission : null;
  var enc = currentEncounter;

  // Read from the same containers the nursing engine writes to.
  // For admitted patients: admission node. For OPD/ER: the encounter node.
  var vits = adm ? (adm.vitals || []) : (enc && enc.vitals ? enc.vitals : []);
  var meds = adm ? (adm.medications || []) : [];
  var fluids = adm ? (adm.fluidBalance || []) : (enc && enc.fluidBalance ? enc.fluidBalance : []);
  var notes = adm ? (adm.nursingNotes || []) : (enc && enc.nursingNotes ? enc.nursingNotes : []);
  var plans = adm ? (adm.carePlans || []) : (enc && enc.carePlans ? enc.carePlans : []);
  var sbars = adm ? (adm.handovers || []) : (p.handovers || []);

  var html = '';

  // ---------- banner ----------
  html += '<div class="alert alert-info" style="margin-bottom:14px">' +
    '📋 Nursing chart is <strong>read-only</strong> here. ' +
    (adm
      ? 'Admitted to <strong>' + esc(adm.ward || '—') + '</strong>, bed <strong>' + esc(adm.bed || '—') + '</strong>.'
      : 'Outpatient / emergency encounter.') +
    '</div>';

  // ---------- vitals ----------
  html += '<div class="section-title">Vitals History (' + vits.length + ')</div>';
  if (!vits.length) {
    html += '<div class="empty-state">No vitals recorded by nursing yet.</div>';
  } else {
    var recent = vits.slice().reverse().slice(0, 12);
    html += '<table class="order-table">' +
      '<thead><tr><th>When</th><th>BP</th><th>HR</th><th>Temp</th><th>RR</th><th>SpO₂</th><th>Pain</th><th>By</th><th>Notes</th></tr></thead><tbody>';
    recent.forEach(function (v) {
      var bpCls = (v.bpSys > 140 || v.bpDia > 90 || v.bpSys < 90) ? 'style="color:#B3261E;font-weight:700"' : '';
      var hrCls = (v.hr > 110 || v.hr < 50) ? 'style="color:#B3261E;font-weight:700"' : (v.hr > 100 ? 'style="color:#9A6200;font-weight:600"' : '');
      var tCls  = (v.temp > 38) ? 'style="color:#B3261E;font-weight:700"' : (v.temp > 37.5 ? 'style="color:#9A6200;font-weight:600"' : '');
      var oCls  = (v.spo2 && v.spo2 < 92) ? 'style="color:#B3261E;font-weight:700"' : (v.spo2 && v.spo2 < 95 ? 'style="color:#9A6200;font-weight:600"' : '');
      var pnCls = (v.pain >= 7) ? 'style="color:#B3261E;font-weight:700"' : (v.pain >= 4 ? 'style="color:#9A6200;font-weight:600"' : '');
      html += '<tr>' +
        '<td style="font-size:11px">' + new Date(v.at).toLocaleString() + '</td>' +
        '<td ' + bpCls + '>' + (v.bpSys || '—') + '/' + (v.bpDia || '—') + '</td>' +
        '<td ' + hrCls + '>' + (v.hr || '—') + '</td>' +
        '<td ' + tCls + '>' + (v.temp ? v.temp + '°C' : '—') + '</td>' +
        '<td>' + (v.rr || '—') + '</td>' +
        '<td ' + oCls + '>' + (v.spo2 ? v.spo2 + '%' : '—') + '</td>' +
        '<td ' + pnCls + '>' + (v.pain != null ? v.pain + '/10' : '—') + '</td>' +
        '<td style="font-size:11px">' + esc(v.by || '—') + '</td>' +
        '<td style="font-size:11px">' + esc(v.notes || '') + '</td>' +
        '</tr>';
    });
    html += '</tbody></table>';
    if (vits.length > 12) html += '<div style="font-size:11px;color:#5F5B75;margin-top:6px">Showing 12 most recent of ' + vits.length + '. Full history in Nursing Station.</div>';
  }

  // ---------- medications / MAR ----------
  if (adm) {
    html += '<div class="section-title" style="margin-top:18px">Medications &amp; MAR (' + meds.length + ')</div>';
    if (!meds.length) {
      html += '<div class="empty-state">No medications charted.</div>';
    } else {
      html += '<table class="order-table"><thead><tr><th>Drug</th><th>Dose</th><th>Frequency</th><th>Route</th><th>Started</th><th>Doses given</th><th>Last given</th><th>Status</th></tr></thead><tbody>';
      meds.forEach(function (m) {
        var given = (m.administered || []).length;
        var last = given ? (m.administered[m.administered.length - 1].at) : null;
        html += '<tr>' +
          '<td><strong>' + esc(m.drug) + '</strong></td>' +
          '<td>' + esc(m.dose || '—') + '</td>' +
          '<td>' + esc(m.frequency || '—') + '</td>' +
          '<td>' + esc(m.route || '—') + '</td>' +
          '<td style="font-size:11px">' + (m.prescribedAt ? new Date(m.prescribedAt).toLocaleDateString() : '—') + '</td>' +
          '<td><strong>' + given + '</strong></td>' +
          '<td style="font-size:11px">' + (last ? new Date(last).toLocaleString() : '—') + '</td>' +
          '<td>' + (m.status === 'Active'
            ? '<span class="badge badge-progress">Active</span>'
            : '<span class="badge badge-pending">' + esc(m.status) + '</span>') + '</td>' +
          '</tr>';
      });
      html += '</tbody></table>';
    }
  }

  // ---------- fluid balance ----------
  if (adm || fluids.length) {
    html += '<div class="section-title" style="margin-top:18px">Fluid Balance (' + fluids.length + ')</div>';
    if (!fluids.length) {
      html += '<div class="empty-state">No fluid entries charted.</div>';
    } else {
      var since = new Date(); since.setHours(0, 0, 0, 0);
      var intake = 0, output = 0;
      fluids.forEach(function (f) {
        if (new Date(f.at).getTime() < since.getTime()) return;
        if (f.type === 'Intake') intake += Number(f.amount) || 0;
        else output += Number(f.amount) || 0;
      });
      html += '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:10px">' +
        '<div style="background:#E5F1EA;border-radius:6px;padding:10px 12px"><div style="font-size:10px;color:#5F5B75;text-transform:uppercase">Intake today</div><div style="font-size:18px;font-weight:700;color:#2B7A4B">' + intake + ' mL</div></div>' +
        '<div style="background:#fde8e8;border-radius:6px;padding:10px 12px"><div style="font-size:10px;color:#5F5B75;text-transform:uppercase">Output today</div><div style="font-size:18px;font-weight:700;color:#B3261E">' + output + ' mL</div></div>' +
        '<div style="background:#E4EFF7;border-radius:6px;padding:10px 12px"><div style="font-size:10px;color:#5F5B75;text-transform:uppercase">Balance</div><div style="font-size:18px;font-weight:700;color:#3A3577">' + (intake - output >= 0 ? '+' : '') + (intake - output) + ' mL</div></div>' +
      '</div>';
      var recent = fluids.slice().reverse().slice(0, 10);
      html += '<table class="order-table"><thead><tr><th>When</th><th>Type</th><th>Amount</th><th>Description</th><th>By</th></tr></thead><tbody>';
      recent.forEach(function (f) {
        var color = f.type === 'Intake' ? '#2B7A4B' : '#B3261E';
        html += '<tr>' +
          '<td style="font-size:11px">' + new Date(f.at).toLocaleString() + '</td>' +
          '<td><span style="color:' + color + ';font-weight:700">' + esc(f.type) + '</span></td>' +
          '<td><strong>' + f.amount + ' mL</strong></td>' +
          '<td>' + esc(f.description || '') + '</td>' +
          '<td style="font-size:11px">' + esc(f.by || '') + '</td>' +
          '</tr>';
      });
      html += '</tbody></table>';
    }
  }

  // ---------- nursing notes ----------
  html += '<div class="section-title" style="margin-top:18px">Nursing Notes (' + notes.length + ')</div>';
  if (!notes.length) {
    html += '<div class="empty-state">No nursing notes recorded.</div>';
  } else {
    notes.slice().reverse().forEach(function (n) {
      html += '<div style="border:1px solid #DAD8E3;border-radius:6px;padding:10px 12px;margin-bottom:8px">' +
        '<div style="font-size:11px;color:#3A3577;font-weight:700">' + esc(n.category || 'General') + '</div>' +
        '<div style="margin-top:4px;font-size:13px">' + esc(n.text) + '</div>' +
        '<div style="font-size:10px;color:#5F5B75;margin-top:4px">' + new Date(n.at).toLocaleString() + ' · ' + esc(n.by || '') + '</div>' +
      '</div>';
    });
  }

  // ---------- care plans ----------
  html += '<div class="section-title" style="margin-top:18px">Care Plans (' + plans.length + ')</div>';
  if (!plans.length) {
    html += '<div class="empty-state">No care plans active.</div>';
  } else {
    plans.forEach(function (cp) {
      var resolved = cp.status === 'Resolved';
      html += '<div style="border:1px solid #DAD8E3;border-radius:8px;padding:12px 14px;margin-bottom:10px;' + (resolved ? 'opacity:.6;background:#f8faf8' : '') + '">' +
        '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">' +
          '<div><div style="font-weight:700;font-size:13px">' + esc(cp.diagnosis) + (resolved ? ' ✅' : '') + '</div>' +
          (cp.relatedTo ? '<div style="font-size:11px;color:#5F5B75">Related to: ' + esc(cp.relatedTo) + '</div>' : '') + '</div>' +
          '<div style="font-size:10px;color:#5F5B75;white-space:nowrap">' + new Date(cp.createdAt).toLocaleDateString() + ' · ' + esc(cp.createdBy) + '</div>' +
        '</div>' +
        (cp.goal ? '<div style="margin-top:6px;font-size:12px"><strong>Goal:</strong> ' + esc(cp.goal) + '</div>' : '') +
        (cp.interventions && cp.interventions.length
          ? '<ul style="margin:6px 0 0 18px;font-size:12px">' + cp.interventions.map(function (i) { return '<li>' + esc(i) + '</li>'; }).join('') + '</ul>'
          : '') +
        (cp.evaluations && cp.evaluations.length
          ? '<div style="margin-top:8px;padding-top:6px;border-top:1px dashed #ddd;font-size:11px;color:#444">' +
            cp.evaluations.map(function (ev) { return '<div>' + new Date(ev.at).toLocaleString() + ' — ' + esc(ev.by) + ': ' + esc(ev.text) + '</div>'; }).join('') +
            '</div>'
          : '') +
        (resolved
          ? '<div style="margin-top:8px;font-size:11px;color:#2B7A4B">Resolved ' + new Date(cp.resolvedAt).toLocaleString() + ' — ' + esc(cp.resolvedBy) + (cp.resolvedReason ? ' · ' + esc(cp.resolvedReason) : '') + '</div>'
          : '') +
      '</div>';
    });
  }

  // ---------- SBAR handovers ----------
  html += '<div class="section-title" style="margin-top:18px">Handovers — SBAR (' + sbars.length + ')</div>';
  if (!sbars.length) {
    html += '<div class="empty-state">No handover notes.</div>';
  } else {
    sbars.slice().reverse().forEach(function (h) {
      html += '<div style="border:1px solid #DAD8E3;border-radius:8px;padding:12px 14px;margin-bottom:10px">' +
        '<div style="font-size:11px;color:#5F5B75;margin-bottom:6px">' + new Date(h.at).toLocaleString() + ' · ' + esc(h.by) + '</div>' +
        '<div style="font-size:12px;line-height:1.6">' +
          (h.situation ? '<div><strong>S:</strong> ' + esc(h.situation) + '</div>' : '') +
          (h.background ? '<div><strong>B:</strong> ' + esc(h.background) + '</div>' : '') +
          (h.assessment ? '<div><strong>A:</strong> ' + esc(h.assessment) + '</div>' : '') +
          (h.recommendation ? '<div><strong>R:</strong> ' + esc(h.recommendation) + '</div>' : '') +
        '</div>' +
      '</div>';
    });
  }

  container.innerHTML = html;
}

// Wire the tab into selectPatient + the tab click handler
(function patchForNursingTab() {
  var _selectPatient = window.selectPatient;
  if (typeof _selectPatient === 'function') {
    window.selectPatient = function () {
      _selectPatient.apply(this, arguments);
      setTimeout(function () {
        var tab = document.getElementById('nursingTab');
        if (tab) tab.style.display = ''; // always visible (works for OPD too)
        renderNursingChart();
      }, 200);
    };
  }
})();

// Hook into tab clicks
document.querySelectorAll('.consult-tab').forEach(function (tab) {
  tab.addEventListener('click', function () {
    if (tab.dataset.tab === 'nursing') renderNursingChart();
  });
});

// Make renderNursingChart globally available (e.g. from Ward Round tab buttons)
window.renderNursingChart = renderNursingChart;
console.log('🩺 LabCore Consultation Workspace loaded');
console.log('🏥 Round 2 — Ward mode patches loaded');
