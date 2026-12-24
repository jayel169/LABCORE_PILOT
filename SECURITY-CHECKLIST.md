# LabCore Security Checklist (v8)

Full guide: `SECURITY.md`. Use this before handing the system to a lab.

## Already in the software (v8)
- Bcrypt cost-12 passwords, 12+ character policy with common-password
  blocklist; temporary PINs expire in 72 hours and are destroyed on enrolment.
- TOTP MFA enforced for admins in production, recovery codes, step-up
  re-auth for sensitive admin actions.
- HttpOnly SameSite=Strict session cookie + CSRF token, 30-minute idle
  timeout, single session, revocable sessions, account lockout.
- Default-deny API auth, role matrix, server-owned payment/clinical state
  (patient saves cannot mark bills paid or fabricate validated results).
- CSP with per-request script nonce, security headers, CORS allowlist,
  rate limits, upload content sniffing, path-traversal containment.
- AES-256-GCM encrypted backups, hash-chained tamper-evident audit log,
  Security Dashboard with configuration checks and security events.
- Four-eyes result validation, second-person deletion/refund approval and
  paid-visit deletion block ON by default.
- Attack-test harness: `labcore-backend/test/security-v8.test.js`.

## Before go-live
- [ ] `NODE_ENV=production`, HTTPS reverse proxy, firewall (443 only),
      database not publicly reachable, least-privilege DB user with TLS.
- [ ] Strong unique `JWT_SECRET`, `BACKUP_ENCRYPTION_KEY` (copy kept off
      the server), `MFA_ENCRYPTION_KEY`, `AUDIT_HMAC_KEY`.
- [ ] First admin created, password + MFA enrolled, `ADMIN_*` variables
      removed, at least two admin accounts.
- [ ] Real prices and reference ranges entered (placeholders flagged in
      the go-live checklist); strict deletion rules signed off.
- [ ] Encrypted offsite backups running and a restore drill completed
      (`node labcore-backend/restore-backup.js <file> --confirm` on a copy).
- [ ] Audit chain verified (Security Dashboard or
      `npm run security:audit-verify --prefix labcore-backend`).
- [ ] Analysers/PACS on a segmented network; staff workstations lock
      automatically and use individual accounts.
- [ ] `npm ci` from the lockfile; `npm audit` reviewed; OS/Node patched.

## Data protection
- Patient records stay in the facility's database; report links are
  128-bit, PIN-gated, expiring and single-open, sent only to the contact
  on file unless an override reason is recorded.
- Full database download is admin + step-up only, encrypted and audited.
- There is no public "forgot password" link; resets are done by an admin
  or via the server script.
