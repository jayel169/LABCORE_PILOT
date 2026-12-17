# Deploy LabCore free on Render

## What the free tier means (checked 17 Dec 2026)
- Web service: 750 free hours/month, sleeps after 15 min idle (about 1 minute to wake), no shell, no persistent disk.
- Free Postgres: 1 GB, expires 30 days after creation (14 days grace, then deleted), no backups.
- So the free tier is fine for a demo or trial, not for real patient records. Before going live, move to a paid web service and database.

## 1. Put the code on GitHub
1. Create a new **private** GitHub repository.
2. Upload the contents of this folder so that `render.yaml` and `labcore-backend/` are at the top level of the repo.
3. Do not upload `.env` or `node_modules` (`.gitignore` already excludes them).

## 2. Create the services from the blueprint
1. Sign in at render.com with GitHub.
2. New + > **Blueprint** > choose your repository > Connect.
3. Render reads `render.yaml` and creates the `labcore` web service and the `labcore-postgres` free database.
4. When it asks for the variables marked "sync: false", enter:
   - `ADMIN_EMAIL`: your email
   - `ADMIN_NAME`: your name
   - `ADMIN_PIN`: a one-time PIN of at least 4 digits
   - `PUBLIC_APP_URL`: leave blank for now (fill in step 4)
5. Click **Apply** and wait for the first deploy (about 3 to 5 minutes).

## 3. First sign-in
1. Open `https://labcore.onrender.com` (your exact URL is shown at the top of the service page).
2. Sign in with `ADMIN_EMAIL` and the PIN. The app asks you to set a strong password.
3. In Render > labcore > Environment, **delete** `ADMIN_EMAIL`, `ADMIN_NAME` and `ADMIN_PIN`, then save.
4. Set `PUBLIC_APP_URL` to your site URL (needed for payment callbacks and report links).

## 4. Keep it awake (optional)
Free services sleep. A free uptime monitor (for example UptimeRobot) pinging `https://YOUR-URL/api/health` every 10 minutes keeps it awake, but it uses your 750 hours (about one service running all month).

## 5. Scan and X-ray images (important)
The free web service wipes local files on every restart, so uploaded images would disappear. To keep them, use free S3-compatible storage such as Cloudflare R2 (10 GB free):
1. Create a bucket and an API token with read/write access.
2. In Render > Environment add:
   - `IMAGING_STORAGE` = `s3`
   - `IMAGING_S3_BUCKET` = your bucket name
   - `AWS_REGION` = `auto`
   - `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` = the token keys
   - `S3_ENDPOINT` = `https://<account-id>.r2.cloudflarestorage.com`
   - `S3_FORCE_PATH_STYLE` = `true`
3. Save. Render redeploys. Upload a test image and restart the service to confirm it survives.
The S3 backend is new code and has only been checked by syntax, not against a live bucket, so test it before relying on it.

## 6. Moving off the free database
At day 30 the free database expires. Before then either upgrade it in Render (Postgres Basic) or export your data. There are no automatic backups on free.
Once you have a bucket for backups, set `BACKUP_S3_BUCKET`, `AWS_REGION` and the keys, and set `ALLOW_NO_REMOTE_BACKUP` to `false`.

## Troubleshooting
- Deploy fails with "Production requires DATABASE_URL": the database was not linked; check the blueprint created `labcore-postgres`.
- Cannot sign in as admin after the first time: the admin is only created while the staff table is empty.
- Page loads slowly the first time: the free service is waking up.
