# LabCore Install Guide

One install = one facility. Do not share one database between companies.

## Requirements
- Node.js 18 or newer
- Windows, macOS, or Linux
- Optional: PostgreSQL if you set `DATABASE_URL` (recommended for production)

## Steps
1. Unzip the LabCore folder.
2. Open a terminal in `labcore-backend`.
3. Run:
   ```
   npm install
   npm run admin:bootstrap
   npm start
   ```
4. Open the printed URL (usually http://localhost:4000) and sign in with the admin PIN.
5. Set a strong password (12+ characters, upper, lower, number).
6. Go to **Settings** and enter the facility name and logo.
7. Go to **Staff Accounts** and create the other users.
8. A starter catalogue (21 lab panels, 27 imaging exams, units) is seeded
   automatically on first start. Go to **Price Management** and replace the
   **placeholder GHS prices** with your real prices before go-live, and add
   adult reference ranges in **Test Panels**.

## Production notes
- Set `NODE_ENV=production`.
- Use PostgreSQL (`DATABASE_URL`) — SQLite is for local use only.
- Set a long `JWT_SECRET` (32+ characters).
- Set `BACKUP_S3_BUCKET` and AWS variables for nightly backups.
- Put the app behind HTTPS (nginx, Caddy, or a host that provides TLS).
- Do not expose the server directly to the internet without a firewall.

## One company per install
Each customer gets their own folder, database, and admin. There is no shared multi-tenant login. This keeps patient data separate.
