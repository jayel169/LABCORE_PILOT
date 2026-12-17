# UI refresh + simplified result flow

1. shared/labcore-polish.css (new, linked last on all pages except index): rounder cards, layered shadows, gradient buttons,
   focus rings, sticky table headers, pill badges, blurred modals, animated page entrance, nicer sidebar active state.
   Remove the <link> from a page to revert it.
2. result-entry.html: Enter -> Review -> Validate -> Final pipeline; side queues Awaiting specimen / Rejected / Amended / All.
   One click from worklist to the test. One forward button per step. Reject (reason) is only at Validate; Amend is on Final
   and sends the test back through Review. "Continue automatically" checkbox carries you to the next step/test.
3. labcore-backend/routes/encounters.js: 'Awaiting Results' may now go straight to 'Preliminary' (was Draft-only).
4. Bug fixed: typing the analyser then clicking Save/Send used to swallow the first click.

## Round 2 changes

**Result entry**
- New "By patient" view: click a patient, see all their tests in a rail, type, save, and it opens the next test automatically (Alt+Left/Right switches tests).
- Keyboard-first: Enter moves to the next field, Ctrl+Enter saves/sends. Comment is optional.
- "My queue" toggle, STAT/urgent/oldest sorting.
- Four-eyes validation (Settings > Workflow > Four-eyes): the person who entered a result cannot validate it. Enforced by the server (403 four_eyes_required), not only the UI.
- Result-ready notification to the requesting doctor when a result is validated.

**Server**
- routes/encounters.js: Awaiting Results -> Preliminary allowed; four-eyes check; ready notification.
- routes/backup.js (new): /api/backup/status and /download (admin).
- critical-alerts.js: configurable escalation minutes; background sweep every 2 min (server.js).
- Settings keys added: fourEyes, critEscalationMinutes. Deploy backend and frontend together.

**New pages**: requests.html (was a dead link), lab-workload.html (turnaround, pending, busiest tests). Backup page rewritten (real database download). Login restyled.

**Not built**: SMS/WhatsApp sending (needs a gateway account), dark mode.

## Fixes to errors already in the original
- settings.html: now loads shared/labcore-ids.js (ID format previews were failing on `lcIds.DEFAULT_FORMATS`).
- shared/labcore-pricing.js: `lcResolvePrice` / `lcEnsurePricesLoaded` sat outside the module's closing `})();`, so `ensureLoaded` was undefined and the Income Report threw. Closing bracket moved to the end of the file.

- Chart.js and SheetJS are now bundled in shared/vendor/ instead of loaded from a CDN (reports and 8 other pages), so they work offline.

- Small screens: menu button no longer covers page headers (<=960px); Result Entry window compacted on phones (<=600px). Checked at 820 and 390 px wide.

- All 43 pages checked at 390 px (phone) and 820 px (tablet): no page scrolls sideways. Fixed menu button / notification bell overlapping headers on Pharmacy, Sonographer, Lab Reception, Test Configuration, Patient Management. Fixed selected-tab text colour that my polish stylesheet had made invisible on Template Manager.

- Result Entry buttons now say what happens: Submit for review, Submit for validation, Validate & lock. Worklist: Type results / Review & submit / Validate. After submitting, the same test now carries straight on to its next step by default (setting 'After saving' can switch to the patient's next test, or close).
- Submitting with every result blank is blocked; submitting with some blank asks for confirmation (Save draft still allows partial saves).

- Sidebar logo: the logo uploaded in Settings now replaces the flask icon in the sidebar on every page (updates when saved; falls back to the icon if removed).
- Sidebar collapse (desktop only, wider than 960 px): chevron button in the sidebar header, or Ctrl+B. The menu slides away, the page widens, a small menu button stays top-left to bring it back. Remembered per browser. Phones/tablets keep the slide-over menu unchanged.

## Front desk dashboard and automatic specimen tracking
- Receptionist Dashboard (dashboard.html) now shows lab and scan work only: counters (registered today, waiting for lab, being tested, awaiting validation, scans in progress, ready to hand over), a "Ready for print or sending" list with a Print / send button, a "Needs your attention" box (rejected specimens to recollect), and a live activity feed in plain sentences ("Jacob validated Ama's FBC result for ...", "Kofi completed the X-Ray scan for ..."). Refreshes every 20 s. Ward, triage and census content is hidden for this role.
- New server route GET /api/activity/overview (admin, scientist, receptionist, nurse).
- Specimen Tracking now follows Result Entry automatically (labcore-backend/utils/specimen-sync.js): first result saved -> processing; every test on the specimen validated -> completed; a validated result amended -> back to processing; report printed or secure link created -> dispatched. Manual buttons remain for exceptions (e.g. reject). Rejected/dispatched specimens are never moved by results. Each change is appended to the specimen history as "Auto: ...".
- Receptionist can now open Specimen Tracking, Results Ready and Turnaround Monitor (they were in the menu but missing from the role's page list).

## Receptionist: bills and payments
- Front desk dashboard has a "Bills and payments" section with Today / This week / This month: total billed, money received, unpaid on those bills, and total owed to the centre (all dates); billed split by Laboratory / Scans / Other; money received by method (cash, card, transfer...); bank transfers and insurance claims waiting to be confirmed; last 7 days of money received; outstanding bills (oldest first, with a Take payment button that opens that bill); recent payments.
- New server route GET /api/activity/money (admin, billing, receptionist). Money received comes from the payments ledger, so it matches receipts. Billed amounts use the prices set in Price Management; items with no price are counted and flagged.
- billing.html?visit=<visit id> opens that bill directly.
- The Settings > Workflow switch "Receptionist handles payments" is now ON by default (it was off). If an admin has already saved Settings, the saved choice stays, so check that switch. When off, the dashboard shows a short note instead of the money section.

## Receptionist: Results Ready, read-only report window and print options
- `results-ready.html` rebuilt: finished lab and scan results from the server, tabs (Waiting / Already given out / All), search, date range, Read and Print-or-send buttons. Opens straight to a patient from the dashboard (`?open=<visit>`).
- New `shared/labcore-report-centre.js`: one read-only report window with the same print options lab staff have (Standard or Cumulative report, choice of tests, print style), Print, Print with secure QR, Send by WhatsApp / email / Telegram (PIN shown to relay separately), and "Tell patient it is ready" (no results in the message).
- Opening or reading a report never creates a link. A secure link is created only when someone presses Print with secure QR or a Send button. Printing and sending are written to the audit log.
- Diagnostic Reports: "View Report" now opens this window instead of creating a secure link. Receptionists can open that page and see finished scans.
- Backend: `GET /api/activity/results`, `GET /api/activity/scan/:id` (verified scans only, read-only).
- Limits: secure links cover lab results only (the public viewer does not serve scans); scans can be read and printed.

## Referral tracking and activity exports (2026-12-09)
- Added persistent referral_tests storage for external laboratory referrals, with status, expected TAT, result-return date/result, comments, patient linkage, and audit events.
- Added Referral Lab Tracking spreadsheet-style register with filters, inline status/result updates, overdue indicators, and XLSX export.
- Added Activity Data & Exports with daily/weekly/monthly/custom date ranges across laboratory orders and imaging studies (including X-rays), plus XLSX, Word-compatible DOC, and print-to-PDF output.
- Added role-aware navigation entries and additive SQLite/PostgreSQL schema integration.
