# LabCore User Manual

Short guide for daily use in a diagnostic centre.

## Roles
- **Receptionist** — register patients, take payments, print receipts, mark results ready.
- **Scientist** — enter and validate lab results, manage test panels.
- **Radiographer / Sonographer** — acquire images and send to radiologist.
- **Radiologist** — write and sign imaging reports (self-verifies).
- **Billing** — invoices, receipts, income report, cash-up.
- **Admin** — staff accounts, settings, backup, full access.

## Daily flow
1. Reception registers the patient and records the tests.
2. Lab or imaging receives the order.
3. Results or reports are entered and validated/signed.
4. Reception sees “Results ready” and hands over the report.
5. Billing records payment; income appears in the Income Report.
   Walk-in Mobile Money: in Billing choose "Mobile Money (record
   manually)", enter the network, payer phone, and the transaction
   reference from the confirmation SMS. Each reference works once.

## Key pages
- **Dashboard** — today’s lab activity (hospital cards are hidden for lab roles).
- **Patients** — registration and search.
- **Result Entry** — enter and validate lab results.
- **Radiographer / Sonographer / Radiologist** — imaging workflow.
- **Billing & Receipts** — charges and payments.
- **Income Report** — daily/weekly totals by service; each section can be exported.
- **Test Volume** — count of tests by day/week/month; export CSV, Word, or PDF.
- **Test Panels** — add or edit tests and prices (admin/scientist).
- **Settings** — facility name, logo, and theme colours (apply on every page).
- **Backup** — download the full database (admin only).

## Facility settings
Go to **Settings** and set the facility name, short name, logo, and colours. These appear in the sidebar and on reports.

## Backup
Admin → **Backup** → **Download full backup**. Keep a copy off the server. Restore is done by replacing the database file on the server (stop the app first).

## Support
Contact your installer for password resets, server updates, and data recovery.

## Referral laboratory tracking
1. Open **Referral Lab Tracking** from the Laboratory menu.
2. Enter the patient, test, specimen type, request date, date sent, receiving laboratory, expected TAT, and any comment.
3. The referral appears in the spreadsheet-style register. Use search, date, and status filters to find records.
4. Update the status, result-return date, and returned result/comment in the row, then select **Save**. A returned date automatically moves the referral to **Received** unless it is cancelled.
5. Expected TAT is measured from the date sent. Open referrals past their expected TAT are counted as overdue.
6. Select **Export Excel** to download the referral register.

## Investigation activity and exports
1. Open **Activity Data & Exports** from the Laboratory menu.
2. Select Today, This week, Last 7 days, This month, Last 30 days, or Custom dates.
3. Filter by Laboratory tests, Scans, or X-rays, and optionally search for a patient or investigation.
4. Run the report to retrieve laboratory orders and imaging studies for the selected period. The table includes patient ID, patient name, investigation, modality/specimen, status, and visit ID.
5. Export the same filtered dataset to **Excel (.xlsx)** or **Word (.doc)**. Choose **PDF / Print** and select Save as PDF in the browser print dialog.
