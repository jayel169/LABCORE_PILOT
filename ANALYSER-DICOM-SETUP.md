# Analyser + DICOM setup (v7 bundle 3)

Lab + imaging power features: analyser result import, delta checks,
critical-result escalation, specimen rejection/recollection + chain of
custody, DICOM viewing, radiologist worklist balancing, TAT dashboard.

## Analyser integration (`analyser.html`, `/api/labpower`)

1. **Register the analyser** (admin/scientist): name, department, protocol
   `hl7` | `astm` | `csv`.
2. **Map test codes**: analyser code → LabCore panel (exact panel name) +
   analyte + unit. Example: `HB` → `Full Blood Count (FBC)` / `Hemoglobin`.
3. **Import** by pasting a message or uploading a file:
   - **HL7 ORU^R01**: specimen/accession from `OBR-3` (fallback `OBR-2`,
     `SPM-2`), results from `OBX-3/5/6` (code/value/unit), flag `OBX-8`.
   - **ASTM E1394**: specimen `O-2`, results `R-2/3/4` (`^^^CODE`, value, unit).
   - **CSV**: header row with `specimen` (or accession/sample/barcode),
     `code` (or test/analyte), `value` (or result), optional `unit`, `patient`.
4. Results are matched to the laboratory order(s) carrying that specimen ID
   and panel, auto-flagged against the panel's reference ranges
   (`LL/L/N/H/HH`), and entered as **Preliminary only**. Analyser results are
   **never auto-validated**: the existing QC gate (instrument name is set from
   the analyser) and four-eyes rule still apply at validation in Result Entry.
5. **Duplicates**: re-importing the same specimen/code/value is idempotent and
   counted as duplicate. A changed value overwrites the preliminary entry.
6. **Unmatched queue**: unmapped codes, unknown specimens, and results for
   validated/locked orders wait in the queue. Resolve by mapping the code
   (optionally saving the mapping) or ignore. Every import is audit-logged.
7. **Simulator**: generates a fictional HL7/ASTM/CSV message for a specimen on
   the worklist from the analyser's mappings — use it to train staff and to
   test mappings before connecting a real instrument. There is no live
   serial/TCP listener in this build; instruments that export files or HL7
   text are imported through the page/API. A future gateway can POST the same
   payloads to `POST /api/labpower/import` with a scientist/admin token.

## Delta checks

- Compared against the **previous validated** result for the same patient,
  panel and analyte.
- Computed on analyser import and via `POST /api/labpower/delta/check`
  (manual-entry hook); stored in `orders.delta_flag_json` and shown as a
  banner in Result Entry (entry + validation).
- Thresholds live in facility settings, editable on the Analyser page
  (admin): `deltaThresholds: { defaultPercent: 25, analytes:
  { "Hemoglobin": { "percent": 20, "absolute": 2 } } }`. A flag fires when
  either the percent or the absolute threshold is met. These are starting
  defaults — set clinically agreed limits per analyte before go-live.

## Critical-result escalation

- Levels/timers/contacts in facility settings, editable on the Analyser page
  (admin): `criticalEscalation: { minutes: [15, 30, 60], contacts:
  [{ "name": "...", "role": "doctor", "phone": "..." }, ...] }`.
  Without a contact list, escalation goes to the role pool
  doctor → scientist → admin. The first timer falls back to the existing
  `critEscalationMinutes` setting.
- A sweep runs every minute (and on Critical Follow-up page load). Each level
  sends in-app notifications and a WhatsApp template hook
  (`critical_escalation`, simulated until WhatsApp is configured).
  **Acknowledgement stops escalation.** Level, escalated-to and next
  escalation time show on Critical Follow-up. Every escalation is audited.

## Specimen rejection, recollection, custody

- Reject from Specimen Tracking or Lab Reception with a reason from the
  configured list (facility setting `specimenRejectionReasons`, defaults:
  Haemolysed, Clotted, Insufficient volume, Wrong container,
  Unlabelled/mislabelled, Leaking/broken, Too old/delayed, Contaminated,
  Wrong specimen type, Other) plus optional detail.
- Rejection creates a **linked recollection specimen** (`<original>-R…`) and a
  fresh laboratory order pointing back to the original; the original order is
  stamped with the rejection. The requesting doctor gets an in-app
  notification + WhatsApp hook (`specimen_rejected`).
- **TAT restarts** at the recollection specimen receipt; the rejected attempt
  is excluded from completed TAT and counted in the rejection report.
- **Chain of custody**: every receive/processing/reject/recollect/transfer is
  a `specimen_events` row with handler, time, `from_location → location`.
  Use "Custody transfer" in Specimen Tracking to scan a specimen into a new
  location; the timeline shows the full chain.

## DICOM (`dicom-viewer.html`, `/api/dicom`)

- Upload `.dcm` files (radiographer/sonographer/radiologist/admin),
  optionally linked to a patient and imaging study; files are stored through
  the existing imaging storage (disk or S3) and indexed in `dicom_instances`.
- **Supported for viewing** (v8.9.1): uncompressed Explicit/Implicit VR
  Little Endian, Explicit VR Big Endian, Deflated, plus compressed
  **JPEG Baseline/Extended, JPEG Lossless, JPEG-LS, JPEG 2000 and RLE
  Lossless** (encapsulated fragments decoded server-side; 12-bit JPEG via
  libjpeg-turbo). MONOCHROME1/2 and colour (shown grayscale), 8/16-bit,
  first frame of multi-frame. Other syntaxes import metadata only with the
  real syntax named in the reason.
- Viewer: canvas rendering, window/level sliders + drag, zoom, pan
  (shift/right-drag), invert, series/instance thumbnails, prior-study
  side-by-side comparison (same patient, earlier study), distance
  measurement (mm when PixelSpacing is present, otherwise px).
- **Synthetic demo**: "Add synthetic demo image" creates a fictional test
  pattern — no real patient imaging is bundled.
- Radiologist console has **Open DICOM** (deep-link to the study's instances)
  and **Claim study** buttons.

## Radiologist worklist balancing

- Queue is STAT → Urgent → Routine, oldest first, with per-radiologist
  assigned/STAT counts and reporting turnaround (median/p90) per assignee.
- Claim (self-assign) or assign/unassign from the DICOM page worklist or the
  radiologist console. Assignments are audit-logged
  (`imaging_studies.assigned_to_id/name`).

## TAT dashboard (`tat-dashboard.html`, `/api/labpower/tat`)

- **Lab TAT**: specimen received → result validated. Recollection restarts
  the clock (above); rejected attempts are reported separately.
- **Imaging TAT**: study created → report written (`reported_at`, else
  verified).
- Median + 90th percentile + mean by test/study, department, staff
  (validator/assignee) and requesting doctor; overdue open list against
  `tat_targets` (set targets in Turnaround Monitor); bottleneck alerts when a
  test's p90 exceeds its target or overdue queues build up; date filters;
  CSV export (`/api/labpower/tat.csv`).

## Roles

- Analyser registry/mappings/import/unmatched/delta: admin, scientist.
- Config (delta/escalation): admin. Rejection/custody: admin, scientist,
  receptionist, nurse. TAT: admin, scientist, billing (+receptionist view).
- DICOM view: radiographer, sonographer, radiologist, doctor, admin.
  Upload: radiographer, sonographer, radiologist, admin.
  Claim/assign: radiologist, admin.
