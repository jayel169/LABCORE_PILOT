# LabCore Security Checklist

Use this before handing the system to a lab.

## Already in the software
- Passwords hashed with bcrypt (cost 12).
- Strong password rule: 12–128 characters, upper, lower, and a number.
- JWT sessions that can be revoked.
- Helmet security headers.
- Rate limiting on the API.
- Role-based access (receptionist cannot open admin pages).
- Audit log for important actions.
- Production refuses to start without a strong JWT secret and backup settings.

## Before go-live
- [ ] Change the default admin PIN and set a strong password.
- [ ] Create individual staff accounts; do not share logins.
- [ ] Set `JWT_SECRET` to a long random string.
- [ ] Use HTTPS in front of the app.
- [ ] Enable nightly backups (`BACKUP_S3_BUCKET` or a scheduled copy of the `.db` file).
- [ ] Test a backup restore on a spare machine.
- [ ] Restrict server access to the lab network or VPN.
- [ ] Confirm patient data is not stored in the browser backup alone.

## Data protection
- Patient records stay in the facility’s database.
- Full database download is admin-only and is logged.
- There is no public “forgot password” link; resets are done by the admin or via the server script.
