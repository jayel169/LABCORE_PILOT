# Deploy LabCore on a $6 VPS (line by line)

One lab, one server. About $6/month (Hetzner CX22, DigitalOcean Basic, or Contabo).

## 1. Buy the server
- Ubuntu 24.04
- 2 GB RAM (1 GB works but 2 GB is safer)
- Note the IP address and root password (or SSH key)

## 2. Connect
```bash
ssh root@YOUR_SERVER_IP
```

## 3. Basic setup
```bash
apt update && apt upgrade -y
apt install -y nodejs npm git ufw
# Node 18+ is required. If Ubuntu gives an old Node:
# curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
# apt install -y nodejs

ufw allow OpenSSH
ufw allow 80
ufw allow 443
ufw --force enable
```

## 4. Upload LabCore
On your computer, from the folder that contains the zip:
```bash
scp LabCore-sale-ready.zip root@YOUR_SERVER_IP:/root/
```
On the server:
```bash
apt install -y unzip
cd /opt
unzip /root/LabCore-sale-ready.zip
# If the zip created a labcore folder:
cd /opt/labcore/labcore-backend
# Or if files are directly in /opt:
# cd /opt/labcore-backend
npm install
```

## 5. Configure
```bash
cp .env.example .env
nano .env
```
Set at least:
```
NODE_ENV=production
PORT=4000
JWT_SECRET=paste-a-long-random-string-here-at-least-32-chars
JWT_EXPIRES_IN=12h
DB_PATH=./db/labcore.db
PUBLIC_APP_URL=https://your-domain.com
```
For a simple first install, leave `DATABASE_URL` empty (uses SQLite).  
Generate a secret with: `openssl rand -base64 32`

## 6. Create admin
```bash
npm run bootstrap-admin
```
Write down the email and one-time PIN.

## 7. Run it (keeps running after you log out)
```bash
npm install -g pm2
pm2 start server.js --name labcore
pm2 save
pm2 startup
# Run the command it prints, then:
pm2 save
```

## 8. HTTPS with Caddy (free certificate)
```bash
apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list
apt update && apt install -y caddy

nano /etc/caddy/Caddyfile
```
Put this (replace the domain):
```
your-domain.com {
    reverse_proxy localhost:4000
}
```
Then:
```bash
systemctl reload caddy
```
Point your domain’s A record to the server IP. HTTPS starts automatically.

## 9. First login
Open `https://your-domain.com`, sign in with the admin PIN, set a strong password, then:
- Settings → facility name and logo
- Staff Accounts → create receptionist, scientist, etc.
- Test Panels → add prices (or use pre-loaded panels)

## 10. Daily backup (simple)
```bash
mkdir -p /root/backups
crontab -e
```
Add this line (backs up every night at 2am):
```
0 2 * * * cp /opt/labcore/labcore-backend/db/labcore.db /root/backups/labcore-$(date +\%F).db
```
Copy `/root/backups` somewhere else once a week (your laptop or another disk).

## 11. Useful commands
```bash
pm2 status          # is it running?
pm2 logs labcore    # see errors
pm2 restart labcore # after you change code
```

## Cost summary
- VPS: ~$6/month
- Domain: ~$12/year
- HTTPS: free (Caddy)
- Backups: free if you copy the file yourself

Done. One lab, one server, HTTPS, nightly backup.
