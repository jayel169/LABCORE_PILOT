# LabCore QA Checklist

Run these before delivery.

## Login and roles
- [ ] Admin can log in and see all menus.
- [ ] Receptionist sees patients, billing, results ready — not staff accounts or backup.
- [ ] Scientist sees result entry and test panels.
- [ ] Radiologist can sign a report and it becomes Verified without a doctor step.

## Lab flow
- [ ] Register a patient and order a test.
- [ ] Enter and validate a result.
- [ ] Result appears in reports and income if billed.

## Imaging flow
- [ ] Radiographer uploads images and sends to radiologist.
- [ ] Radiologist signs and releases; status is Verified.
- [ ] Critical flag on a report creates a critical alert.

## Money
- [ ] Billing a lab, X-ray, or sono item appears in the Income Report.
- [ ] Walk-in amount appears in the correct service and on the daily graph.
- [ ] Export Summary, by Service, Daily Detail, and Commissions work.

## Settings and navigation
- [ ] Facility name and logo from Settings show in the sidebar on every page.
- [ ] Test Volume, Sample Rejection, Daily Summary, and Lab Quality all show the sidebar.
- [ ] Hospital cards (wards, triage) are hidden for lab and reception roles.

## Backup
- [ ] Admin can download a full backup from the Backup page.
- [ ] File opens or restores on a test machine.
