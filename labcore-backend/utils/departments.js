// utils/departments.js — v8.9.16 (Jacob points 2 + 3).
// One canonical department classifier shared by Price Management,
// billing lines, Income Report, Admin Reports and analytics, so a
// price/exam/bill line lands in the SAME department everywhere.
//
// Canonical departments: Laboratory, Radiography (X-ray/CT/MRI/
// mammography/fluoroscopy), Sonography (ultrasound), Pharmacy, plus
// any facility-configured department name carried on the line itself
// (kept verbatim, title-cased). Imaging that cannot be classified
// from modality/code/name is NOT guessed into Radiography any more:
// it returns null and callers flag it "Needs sorting" for an admin or
// receptionist to place. Historical bills are never rewritten — this
// only classifies at read/report time or stamps catalogue rows.
'use strict';

const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

const SONO_NAME = /ultrasound|sonograph|echocardiogram|echocardiograph|doppler|transvaginal|transrectal|obstetric scan|pelvic scan|abdominal scan|scrotal scan|\bscan\b.*\b(pelvis|abdomen|obstetric|pregnancy)\b/;
const RAD_NAME = /x-?ray|radiograph|\bct\b|computed tomography|\bmri\b|magnetic resonance|mammogram|mammograph|fluoroscop|\bpet\b|barium|\bivp\b|angiograph|dexa|bone densitometry/;
const LAB_NAME = /full blood|fbc|complete blood|cbc|liver function|lft|renal function|rft|kidney function|malaria|hiv|hbsag|hcv|hepatitis|glucose|urinalysis|urine|stool|widal|h\.? ?pylori|hba1c|electrolyte|creatinine|urea|esr|lipid|cholesterol|triglyceride|albumin|bilirubin|\bast\b|\balt\b|\balp\b|\bggt\b|sodium|potassium|chloride|bicarbonate|calcium|phosphate|magnesium|thyroid|\btft\b|\btsh\b|\bpsa\b|\bcea\b|\bafp\b|\bcrp\b|prothrombin|aptt|\binr\b|d-?dimer|blood film|blood group|\brdt\b|culture|\bmcs\b|microscopy|semen|pregnancy test|blood count|haemoglobin|hemoglobin|platelet|wbc|differential|serology|antigen|antibody|haematolog|hematolog|microbiolog|biochem|histopath|cytolog/;

const RAD_MODALITIES = ['XR', 'CT', 'MRI', 'MG', 'FL', 'PET', 'DX', 'CR', 'RF', 'XA', 'NM'];
const SONO_MODALITIES = ['US'];

/** Normalise a free-text department label to its canonical name.
 *  Unknown facility departments are kept (title-cased), never dropped. */
function canonicalDepartment(value) {
  const v = norm(value);
  if (!v) return null;
  if (['laboratory', 'lab', 'labtests', 'lab tests'].includes(v)) return 'Laboratory';
  if (['radiography', 'radiology', 'rad', 'x-ray', 'xray', 'x ray'].includes(v)) return 'Radiography';
  if (['sonography', 'sono', 'ultrasound', 'ultrasonography'].includes(v)) return 'Sonography';
  if (v === 'pharmacy') return 'Pharmacy';
  if (v === 'imaging') return null; // umbrella term, not a department
  if (['administration', 'admin', 'services', 'service', 'consultation'].includes(v)) return 'Administration';
  return String(value).trim().replace(/\s+/g, ' ')
    .replace(/\w\S*/g, w => w.charAt(0).toUpperCase() + w.slice(1));
}

/**
 * Department for an imaging exam/price entry, or null when genuinely
 * ambiguous (caller flags Needs sorting instead of guessing).
 * entry: { modality, category, code, name, department }
 */
function imagingDepartment(key, entry) {
  const e = entry || {};
  const explicit = canonicalDepartment(e.department);
  if (explicit === 'Radiography' || explicit === 'Sonography') return explicit;
  const modality = String(e.modality || '').trim().toUpperCase();
  if (SONO_MODALITIES.includes(modality)) return 'Sonography';
  if (RAD_MODALITIES.includes(modality)) return 'Radiography';
  const sub = norm(e.category || e.subCategory);
  if (sub === 'us' || sub === 'ultrasound' || sub === 'sonography') return 'Sonography';
  if (['xr', 'ct', 'mri', 'mg', 'fl', 'x-ray', 'xray', 'radiography', 'radiology'].includes(sub)) {
    return 'Radiography';
  }
  const code = String(e.code || '').trim().toUpperCase();
  if (code.startsWith('US-') || code.startsWith('US_')) return 'Sonography';
  if (/^(XR|CT|MRI|MG|FL)[-_]/.test(code)) return 'Radiography';
  const name = norm(e.name || key);
  if (SONO_NAME.test(name)) return 'Sonography';
  if (RAD_NAME.test(name)) return 'Radiography';
  return null; // ambiguous legacy row — Needs sorting
}

/** Department that owns a price entry (null = imaging needs sorting). */
function priceDepartment(category, key, entry) {
  if (category === 'labTests') return 'Laboratory';
  if (category === 'imaging') return imagingDepartment(key, entry);
  if (category === 'pharmacy') return 'Pharmacy';
  const explicit = canonicalDepartment(entry && entry.department);
  return explicit || 'Administration';
}

/**
 * Department for one billing line. Explicit line.department wins,
 * then category/order type, then item-name classification, then the
 * encounter service. Returns a department name for EVERY line so
 * report totals always reconcile; genuinely unclassifiable lines are
 * 'Needs sorting' (visible, flagged) rather than a hidden Other.
 */
function lineDepartment(line, encounter, orderType) {
  const l = line || {};
  const explicit = canonicalDepartment(l.department || l.dept);
  const cat = norm(l.category || l.type || l.service);
  const key = String(l.chargeKey || '');
  const item = norm(l.item);

  if (explicit && explicit !== 'Administration') return explicit;
  if (cat === 'labtests' || cat === 'laboratory' || cat === 'lab') return 'Laboratory';
  if (cat === 'sonography' || cat === 'sono' || cat === 'ultrasound') return 'Sonography';
  if (cat === 'radiography' || cat === 'radiology' || cat === 'rad' || cat === 'x-ray' || cat === 'xray') {
    return SONO_NAME.test(item) ? 'Sonography' : 'Radiography';
  }
  if (cat === 'imaging') {
    return imagingDepartment(l.item, l) || 'Needs sorting';
  }
  if (cat === 'pharmacy' || cat === 'rx' || cat === 'medication') return 'Pharmacy';
  if (cat && !['services', 'service', 'consultation', 'consult'].includes(cat)) {
    // A facility category on the line is its department (e.g.
    // Haematology, Microbiology) — keep it, don't collapse to Other.
    return canonicalDepartment(l.category || l.type) || 'Needs sorting';
  }

  const ot = String(orderType || '');
  if (ot === 'Laboratory') return 'Laboratory';
  if (ot === 'Sonography') return 'Sonography';
  if (ot === 'Radiology' || ot === 'Imaging') {
    return imagingDepartment(l.item, l) || 'Needs sorting';
  }
  if (ot === 'Pharmacy') return 'Pharmacy';
  if (key.startsWith('imaging-encounter:') || key.startsWith('imaging-study:')) {
    const svc = norm(encounter && encounter.service);
    if (svc === 'sonographer') return 'Sonography';
    if (svc === 'radiographer' || svc === 'radiologist') return 'Radiography';
    return imagingDepartment(l.item, l) || 'Needs sorting';
  }
  if (SONO_NAME.test(item)) return 'Sonography';
  if (RAD_NAME.test(item)) return 'Radiography';
  if (LAB_NAME.test(item)) return 'Laboratory';
  const svc = norm(encounter && encounter.service);
  if (svc === 'laboratory') return 'Laboratory';
  if (svc === 'radiographer' || svc === 'radiologist') return 'Radiography';
  if (svc === 'sonographer') return 'Sonography';
  if (svc === 'pharmacy') return 'Pharmacy';
  if (explicit) return explicit;
  if (key.startsWith('service:') || key.startsWith('dispense')) return 'Administration';
  return 'Needs sorting';
}

/** Commission service bucket for a department (other = no commission). */
function serviceBucket(department) {
  if (department === 'Laboratory') return 'lab';
  if (department === 'Radiography') return 'rad';
  if (department === 'Sonography') return 'sono';
  return 'other';
}

module.exports = {
  canonicalDepartment, imagingDepartment, priceDepartment,
  lineDepartment, serviceBucket, SONO_NAME, RAD_NAME, LAB_NAME
};
