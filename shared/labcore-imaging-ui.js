/* LabCore imaging UI helpers (v6) — shared by radiographer, radiologist and
   sonographer pages. Pure presentation helpers: no API calls, no external assets.
   Field accessors deliberately accept several aliases so the UI lights up when
   the backend starts sending accession / safety-checklist / requesting-doctor
   fields, and degrades gracefully (shows "not recorded") while they are absent. */
(function () {
  'use strict';

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function first() {
    for (var i = 0; i < arguments.length; i++) {
      var v = arguments[i];
      if (v !== null && v !== undefined && String(v).trim() !== '') return v;
    }
    return '';
  }
  function fmtTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function fmtDate(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  }
  function ageYears(dob) {
    if (!dob) return null;
    var b = new Date(dob), t = new Date();
    if (isNaN(b.getTime())) return null;
    var a = t.getFullYear() - b.getFullYear();
    var m = t.getMonth() - b.getMonth();
    if (m < 0 || (m === 0 && t.getDate() < b.getDate())) a--;
    return a;
  }
  function ageSex(s) {
    if (!s) return '';
    var a = ageYears(s.dob || s.patientDob || s.dateOfBirth);
    var parts = [];
    if (a !== null) parts.push(a + ' yrs');
    if (s.sex || s.patientSex || s.gender) parts.push(s.sex || s.patientSex || s.gender);
    return parts.join(' · ');
  }
  function initials(name) {
    var p = String(name || '?').replace(/[^A-Za-z ]/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (!p.length) return '?';
    return (p[0][0] + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase();
  }
  function waitLabel(iso) {
    if (!iso) return '';
    var ms = Date.now() - new Date(iso).getTime();
    if (isNaN(ms) || ms < 0) return '';
    var min = Math.floor(ms / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return min + ' min waiting';
    var h = Math.floor(min / 60);
    if (h < 24) return h + 'h ' + (min % 60) + 'm waiting';
    return Math.floor(h / 24) + 'd waiting';
  }

  /* ---- tolerant field accessors (assumed backend aliases, see v6 UI report) ---- */
  function accession(s) {
    if (!s) return '';
    return first(s.accessionNumber, s.accession, s.accessionNo, s.studyAccessionNumber);
  }
  function requestingDoctor(s) {
    if (!s) return '';
    var d = first(s.requestingDoctor, s.requestingDoctorName, s.referringDoctor,
      s.referringDoctorName, s.requestedBy, s.requestedByName, s.consultant, s.consultantName);
    if (d && typeof d === 'object') d = first(d.name, d.fullName);
    return d;
  }
  function indication(s) {
    if (!s) return '';
    return first(s.clinicalIndication, s.indication, s.clinicalHistory, s.chiefComplaint, s.note, s.reason);
  }
  function priority(s) {
    var p = String((s && s.priority) || 'Routine').trim();
    if (/^stat$/i.test(p)) return 'STAT';
    if (/urgent|high/i.test(p)) return 'Urgent';
    return 'Routine';
  }
  function priorityRank(s) { return { STAT: 0, Urgent: 1, Routine: 2 }[priority(s)]; }

  /* Safety checklist: accepts
       s.safetyChecklist / s.safety_checklist / s.safety  (object or JSON string)
       flat fields: pregnancyChecked/pregnancyStatus, identityConfirmed,
       metalRemoved, allergiesChecked, consentObtained, shieldingUsed, ...
     Returns { recorded:bool, items:[{key,label,state:'yes'|'no'|'na'|'unknown',detail}],
               complete:bool, checkedBy, checkedAt, pregnancy } */
  // Backend checklist shape (PUT /imaging/studies/:id/safety-checklist):
  //   { pregnancyStatus, lastMenstrualPeriod, metalImplants, contrastAllergy,
  //     kidneyIssues, shieldingUsed, identityConfirmed, examConfirmed,
  //     pregnancyRiskAcknowledged, notes }
  // plus study-level safetyCheckedAt / safetyCheckedByName /
  // safetyOverrideReason / safetyRequired. Legacy aliases still accepted.
  var SAFETY_ITEMS = [
    { key: 'identityConfirmed', label: 'Patient identity confirmed (name + ID)', aliases: ['identityConfirmed', 'identityChecked', 'idConfirmed', 'patientIdentityConfirmed'] },
    { key: 'pregnancyChecked', label: 'Pregnancy status checked', aliases: ['pregnancyStatus', 'pregnancyChecked', 'pregnancyScreened', 'pregnancyAsked'] },
    { key: 'examConfirmed', label: 'Exam confirmed', aliases: ['examConfirmed', 'consentObtained', 'consentGiven', 'explainedProcedure'] },
    { key: 'metalRemoved', label: 'Metal / implants checked', aliases: ['metalImplants', 'metalRemoved', 'metalChecked', 'jewelleryRemoved'] },
    { key: 'allergiesChecked', label: 'Contrast allergy checked', aliases: ['contrastAllergy', 'allergiesChecked', 'allergyChecked', 'contrastAllergyChecked'] },
    { key: 'shieldingUsed', label: 'Radiation shielding used where needed', aliases: ['shieldingUsed', 'shielding', 'leadShielding'] }
  ];
  function truthyState(v) {
    if (v === true || v === 1) return 'yes';
    if (v === false || v === 0) return 'no';
    if (typeof v === 'string') {
      var t = v.trim().toLowerCase();
      if (['yes', 'true', 'done', 'checked', 'confirmed', 'complete', 'completed'].indexOf(t) >= 0) return 'yes';
      if (['no', 'false', 'not done', 'pending'].indexOf(t) >= 0) return 'no';
      if (['n/a', 'na', 'not applicable'].indexOf(t) >= 0) return 'na';
      if (t) return 'yes'; // any recorded free-text answer counts as recorded
    }
    return 'unknown';
  }
  function safety(s) {
    var empty = { recorded: false, items: [], complete: false, required: false, overrideReason: '', checkedBy: '', checkedAt: '', pregnancy: '' };
    if (!s) return empty;
    var box = s.safetyChecklist || s.safety_checklist || s.safety || s.safetyChecks || null;
    if (typeof box === 'string') { try { box = JSON.parse(box); } catch (e) { box = null; } }
    var src = {};
    if (box && typeof box === 'object') Object.keys(box).forEach(function (k) { src[k] = box[k]; });
    Object.keys(s).forEach(function (k) { if (!(k in src)) src[k] = s[k]; });
    var items = SAFETY_ITEMS.map(function (def) {
      var raw;
      for (var i = 0; i < def.aliases.length; i++) {
        if (src[def.aliases[i]] !== undefined && src[def.aliases[i]] !== null && src[def.aliases[i]] !== '') { raw = src[def.aliases[i]]; break; }
      }
      return { key: def.key, label: def.label, state: truthyState(raw), detail: typeof raw === 'string' ? raw : '' };
    });
    var pregnancy = first(src.pregnancyStatus, src.pregnancy, box && box.pregnancyStatus);
    var overrideReason = first(s.safetyOverrideReason, box && box.overrideReason);
    var checkedAt = first(box && (box.checkedAt || box.completedAt), s.safetyCheckedAt);
    // A backend-recorded checklist (checked-at stamp or emergency override)
    // is complete by definition: the server validated identity/exam/
    // pregnancy/acknowledgement before storing it. Optional items such as
    // shielding=false must not flip a recorded checklist to "incomplete".
    var backendRecorded = !!checkedAt || !!overrideReason;
    var recorded = backendRecorded || items.some(function (i) { return i.state !== 'unknown'; }) || !!pregnancy ||
      !!(box && (box.completedBy || box.checkedBy));
    var required = s.safetyRequired !== undefined && s.safetyRequired !== null
      ? !!s.safetyRequired
      : ['XR', 'CT', 'MRI', 'MG', 'FL'].indexOf(String(s.modality || '').toUpperCase()) >= 0;
    return {
      recorded: recorded,
      items: items,
      complete: backendRecorded || (recorded && items.every(function (i) { return i.state === 'yes' || i.state === 'na'; })),
      required: required,
      overrideReason: overrideReason,
      checkedBy: first(box && (box.checkedByName || box.checkedBy || box.completedByName || box.completedBy), s.safetyCheckedByName, s.safetyCheckedBy),
      checkedAt: checkedAt,
      pregnancy: pregnancy
    };
  }

  /* ---- badge HTML (classes styled in labcore-imaging.css) ---- */
  function priorityBadge(s) {
    var p = priority(s);
    if (p === 'Routine') return '<span class="lc-badge lc-badge--routine">Routine</span>';
    return '<span class="lc-badge lc-badge--' + p.toLowerCase() + '">' + (p === 'STAT' ? '● STAT' : '▲ Urgent') + '</span>';
  }
  function paymentBadge(s) {
    if (!s || s.paymentOk === undefined || s.paymentOk === null) {
      if (s && (s.paymentStatus || s.paid !== undefined)) {
        var paid = s.paid === true || /paid|settled/i.test(String(s.paymentStatus || ''));
        return paid ? '<span class="lc-badge lc-badge--paid">Paid</span>'
                    : '<span class="lc-badge lc-badge--unpaid">Unpaid</span>';
      }
      return '';
    }
    return s.paymentOk
      ? '<span class="lc-badge lc-badge--paid">Paid</span>'
      : '<span class="lc-badge lc-badge--unpaid">Unpaid' +
        (s.balance != null && Number(s.balance) > 0 ? ' · GHS ' + Number(s.balance).toFixed(2) : '') + '</span>';
  }
  function safetyBadge(s) {
    var sf = safety(s);
    if (!sf.required && !sf.recorded) return '';
    if (sf.overrideReason) return '<span class="lc-badge lc-badge--safety-part" title="Emergency override: ' + esc(sf.overrideReason) + '">Safety: emergency override</span>';
    if (!sf.recorded) return '<span class="lc-badge lc-badge--safety-none" title="No safety checklist recorded yet">Safety: not recorded</span>';
    if (sf.complete) return '<span class="lc-badge lc-badge--safety-ok">✓ Safety checked</span>';
    return '<span class="lc-badge lc-badge--safety-part">Safety: incomplete</span>';
  }
  // v8.9: one lifecycle vocabulary everywhere. Accepts a status string
  // or a whole study (explicit lifecycle field wins via LcImagingSync).
  function statusBadge(status, label) {
    var S = window.LcImagingSync;
    if (S && status && typeof status === 'object') return S.badgeHtml(status);
    if (S && !label) return S.badgeHtml(String(status || ''));
    var key = String(status || '').toLowerCase().replace(/[^a-z]+/g, '-');
    return '<span class="lc-badge lc-badge--status lc-status--' + esc(key) + '">' + esc(label || status || '—') + '</span>';
  }
  function modalityChip(s) {
    var m = String((s && s.modality) || '').toUpperCase();
    return m ? '<span class="lc-modality" title="Modality">' + esc(m) + '</span>' : '';
  }

  window.LcImaging = {
    esc: esc, first: first, fmtTime: fmtTime, fmtDate: fmtDate, ageYears: ageYears,
    ageSex: ageSex, initials: initials, waitLabel: waitLabel,
    accession: accession, requestingDoctor: requestingDoctor, indication: indication,
    priority: priority, priorityRank: priorityRank, safety: safety, SAFETY_ITEMS: SAFETY_ITEMS,
    priorityBadge: priorityBadge, paymentBadge: paymentBadge, safetyBadge: safetyBadge,
    statusBadge: statusBadge, modalityChip: modalityChip
  };
})();
