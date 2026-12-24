# LabCore Pilot — Security Guide (v8)

LabCore holds patient results and money records. No software is
literally "unhackable" — v8 is defence in depth: strong authentication,
least-privilege roles, server-owned money and clinical state, encrypted
backups, a tamper-evident audit log, and attack tests that prove the
known holes are closed. This guide is the operator half of that defence.
Follow it and the realistic attack paths shrink to a stolen unlocked
workstation or a tricked staff member — both manageable with training.

## 1. Secure deployment (production)

1. **HTTPS only.** Put LabCore behind a reverse proxy (Caddy or nginx)
   with a real TLS certificate. Never expose the Node port directly.
   Set `PUBLIC_APP_URL=https://…`, `NODE_ENV=production`, and
   `TRUST_PROXY=1` (only when the proxy is the sole path in).
2. **Firewall.** Allow inbound 443 only. The database port must never
   be reachable from the internet or the general office LAN.
3. **Database.** PostgreSQL in production (SQLite is development
   only; the server refuses to start otherwise). Create a dedicated
   least-privilege user (no superuser, no other databases), require
   TLS (`sslmode=require`, set `PGSSL_CA_FILE` to verify the cert).
4. **Secrets in environment only.** `JWT_SECRET` (64 hex chars),
   `BACKUP_ENCRYPTION_KEY`, `MFA_ENCRYPTION_KEY`, `AUDIT_HMAC_KEY`,
   Paystack/WhatsApp keys. Generate with
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
   Production refuses to start with a weak/missing JWT secret or
   unencrypted backups (unless you explicitly set
   `ALLOW_UNENCRYPTED_BACKUP=true` — don't).
5. **First admin, then remove the bootstrap variables.** Set
   `ADMIN_EMAIL/ADMIN_NAME/ADMIN_PIN` (PIN 8+ digits) only for the
   first start on an empty database. Sign in, set a strong password,
   enrol MFA, then delete all three variables and restart.
6. **Two administrators minimum.** Deletion and refund second-person
   rules are ON by default in v8; a single admin cannot approve their
   own requests. Both admins must enrol MFA (required in production).
7. **Updates.** Keep the OS, Node (≥20 LTS) and dependencies patched.
   Run `npm ci` (lockfile-pinned) and `npm audit` in your pipeline;
   review Dependabot-style alerts monthly.
8. **Network segmentation.** Analysers and PACS/modality devices on a
   separate VLAN with no internet route; they talk to LabCore (or a
   gateway) only. Staff workstations: screen lock ≤5 minutes, disk
   encryption, no shared Windows accounts.
9. **Docker (if used).** Run as a non-root user, read-only root
   filesystem with writable volumes only for data/uploads/backups,
   no `--privileged`, no Docker socket mount, resource limits set,
   image pinned by digest and rebuilt for base-image patches.

## 2. Accounts and access

- Passwords: 12+ characters with upper/lower/digit, common-password
  blocklist; bcrypt cost 12. Temporary PINs are 6–12 digits, expire
  in 72 hours, and are destroyed once the password is set.
- MFA (TOTP + 8 single-use recovery codes) is available to everyone
  under **Account Security**. By default it is enforced for admins in
  production; set `REQUIRE_ADMIN_MFA=false` to make the authenticator
  optional for admins (password-only sign-in, no forced enrolment, no
  code demand even if previously enrolled — the owner's choice in
  v8.4.1). An admin can turn their own authenticator off with just
  their password, and back on voluntarily. Store recovery codes
  offline (sealed envelope in the safe).
- Forgotten admin login (v8.4.1 one-time recovery): set
  `ADMIN_RECOVERY_EMAIL`, `ADMIN_RECOVERY_PIN` (8+ digits) and
  `ADMIN_RECOVERY_CONFIRM=RESET` in the server environment and
  restart. The matching active admin is reset to temporary-PIN
  sign-in (password + authenticator cleared, sessions revoked,
  account unlocked, audit-logged). Sign in, set a new password, then
  **remove all three variables immediately** — while they remain set,
  every restart re-applies the reset. The Security Dashboard shows a
  critical warning until they are removed.
- Sessions: HttpOnly + SameSite=Strict cookie, CSRF double-submit
  token, 30-minute idle timeout, 12-hour absolute limit, one active
  session per user. Admins can list/revoke sessions and unlock
  accounts in **Security Dashboard**.
- Sensitive actions (creating an admin, resetting another admin's
  PIN, backup download, factory reset) require step-up re-auth
  (password or MFA within the last 10 minutes).
- Role rules that matter: only admins change prices, delete
  panels/units, deactivate QC controls, or approve deletions/refunds;
  four-eyes result validation, second-person deletion/refund approval
  and the paid-visit deletion block are ON unless an admin explicitly
  turns them off in Settings (audited — think twice).
- Receptionist/billing no longer reach pharmacy; billing/scientist no
  longer reach imaging files; money fields are stripped server-side
  for clinical and money-hidden roles.

## 3. Backups and restore

- Backups are AES-256-GCM encrypted when `BACKUP_ENCRYPTION_KEY` is
  set (required in production), written `0600` in `0700` folders,
  with an imaging manifest and SHA-256 checksum. Keep the key **off
  the server** — without it the backups are unrecoverable, by design.
- Keep at least one offsite copy (S3-compatible bucket with
  least-privilege keys: put/get/list on the backup prefix only,
  versioning + object lock if available).
- **Restore drill, quarterly:** stop a test instance, run
  `node labcore-backend/restore-backup.js <file> --confirm` with the
  key set, start it, sign in, check patient counts and run
  `node labcore-backend/verify-audit.js`. A backup never restored is
  a hope, not a backup.
- Factory reset takes an automatic pre-reset backup and refuses to
  run in production if that backup fails.

## 4. Audit and monitoring

- Every sensitive action is written to a SHA-256 hash-chained audit
  log (HMAC-keyed if `AUDIT_HMAC_KEY` is set). Verify in **Security
  Dashboard → Verify audit chain** or `npm run security:audit-verify`.
  A broken chain means someone edited history — investigate before
  trusting the log. (Rows written before v8 are "legacy" and are not
  part of the chain.)
- Security Dashboard shows failed logins, lockouts, privilege
  changes, deletions, refunds, exports and backup events, plus a
  production configuration checklist. Review it weekly; investigate
  lockouts and after-hours exports.
- Client-side UI events can no longer forge server audit entries;
  they are stored under a `client.*` prefix.

## 5. Patient report links

- Delivery links use 128-bit random IDs, an 8-digit PIN (bcrypt
  hashed, shown once), expiry, open limits and per-link lockout after
  10 wrong PINs. Links snapshot the validated orders at issue time;
  reissuing revokes earlier links for the same visit/channel.
- Staff can only send a link to the phone/email on the patient record
  unless they record an override reason (audited). WhatsApp messages
  never contain result values or the PIN.

## 6. Webhooks and integrations

- Paystack and WhatsApp webhooks verify HMAC signatures and fail
  closed when their secrets are unset. Keep `PUBLIC_APP_URL` exact.
- Analyser imports land as Preliminary results only — QC gate and
  four-eyes validation still apply; the simulator is disabled in
  production. Treat any device that can POST imports as trusted
  infrastructure and segment it (see §1.8).

## 7. Known residual risks (honest list)

- Legacy inline `onclick` handlers require CSP
  `script-src-attr 'unsafe-inline'` (script blocks themselves are
  nonce-only, and stored-XSS sinks are escaped; the session cookie is
  HttpOnly so script cannot steal it). Removing this needs a frontend
  refactor.
- Doctor/nurse/pharmacist roles still see patient billing amounts
  (unchanged from v6/v7) — a policy decision for the facility.
- DICOM compressed transfer syntaxes are metadata-only; live
  PACS/analyser/WhatsApp need facility details and their own network
  controls.
- Rate limiting and audit-chain serialisation are per-instance;
  run a single app instance (or accept the documented limits) until
  a shared store is added.
- A staff member with legitimate access can still misuse it — the
  controls make that visible (audit, second-person rules), not
  impossible. Train, supervise, and review the dashboard.

## 8. Incident response checklist

1. Contain: revoke sessions (Security Dashboard), disable suspect
   accounts, take the app off the public internet if actively abused.
2. Preserve: copy the database, audit log and proxy logs before
   changing anything; run audit verification and note the result.
3. Rotate: `JWT_SECRET` (signs everyone out), backup/MFA/audit keys
   as appropriate, Paystack/WhatsApp secrets, S3 keys.
4. Assess: which patients/records were accessed or changed (audit
   log + security events); involve management and, where required,
   the data-protection authority and affected patients.
5. Recover: restore from a known-good encrypted backup if integrity
   is in doubt; re-issue report links; force password resets.
6. Learn: write down what happened and which control failed; fix and
   re-test before reopening access.

## Reporting a vulnerability

Tell the LabCore maintainer directly with steps to reproduce. Do not
test against a live facility system or real patient data.
