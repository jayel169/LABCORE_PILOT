# Deploy LabCore online with cloud storage

Always online. Database in the cloud. Backups in cloud storage.

## Recommended stack
| Piece | Service | Approx. cost |
|-------|---------|--------------|
| App + Postgres | Render | ~$14/month (Starter web + basic Postgres) |
| Backups | Backblaze B2 or AWS S3 | ~$1–5/month |
| Domain + HTTPS | Your domain + Render | Domain ~$12/year; HTTPS free |
| **Total** | | **About $15–20/month** |

Alternative: DigitalOcean App Platform or a Droplet + Managed Postgres + Spaces. Same idea.

## 1. Create the online app (Render)
1. Push the LabCore folder to a private GitHub repo (or use Render’s upload if available).
2. In Render, create a new **Blueprint** and point it at `render.yaml`, or create manually:
   - **Web Service**: Node, build `npm ci --prefix labcore-backend`, start `npm start --prefix labcore-backend`
   - **PostgreSQL**: basic plan, same region as the web service
3. Set environment variables on the web service:
   - `NODE_ENV=production`
   - `DATABASE_URL` = the Postgres connection string (Render fills this if you link the database)
   - `JWT_SECRET` = long random string (Render can generate)
   - `JWT_EXPIRES_IN=12h`
   - `CORS_ORIGIN=https://your-domain.com`
   - `PUBLIC_APP_URL=https://your-domain.com`
   - `PGSSL=require`
4. Deploy. Note the URL Render gives you (e.g. `https://labcore.onrender.com`).

## 2. Cloud storage for backups
Create a bucket on Backblaze B2, AWS S3, or Wasabi.

Set these on the Render web service:
```
BACKUP_S3_BUCKET=your-bucket-name
BACKUP_S3_PREFIX=labcore-production
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=your-key
AWS_SECRET_ACCESS_KEY=your-secret
```
For Backblaze B2 also set:
```
S3_ENDPOINT=https://s3.us-west-000.backblazeb2.com
S3_FORCE_PATH_STYLE=true
```
(Use the endpoint Backblaze shows for your bucket.)

Production will not start without these backup variables. The app uploads a nightly snapshot to the bucket.

## 3. Domain and HTTPS
1. In your domain registrar, add a CNAME for `lab` (or `app`) pointing to the Render hostname.
2. In Render, add the custom domain. Render provides HTTPS automatically.
3. Update `CORS_ORIGIN` and `PUBLIC_APP_URL` to `https://lab.your-domain.com`.

## 4. First login
1. Open the site.
2. Run bootstrap once (Render shell or one-off job):
   ```
   npm run bootstrap-admin --prefix labcore-backend
   ```
3. Sign in with the PIN, set a strong password.
4. Settings → facility name and logo.
5. Staff Accounts → create users.
6. Test Panels → set prices.

## 5. Confirm backups
- Wait for the first nightly run, or trigger a manual backup from the Backup page (admin).
- Check the bucket; you should see a new file under the prefix.
- Download it once and confirm it is not empty.

## 6. What “online + cloud storage” gives you
- The lab opens the site from any browser; no local server to maintain.
- Patient data lives in managed Postgres.
- A copy is written to cloud storage every night.
- If the app host fails, you restore from the latest cloud backup onto a new database.

## Cost reminder
- Render Starter + Postgres: ~$14/month
- Cloud storage: ~$1–5/month
- Domain: ~$12/year
- Total: roughly $15–20/month for one always-online lab

Do not use the free Render tier for real patient data; it sleeps and has no persistent disk.
