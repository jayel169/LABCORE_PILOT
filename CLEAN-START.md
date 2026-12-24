# LabCore — clean start

## 1. Browser (every PC / phone that used the pilot)

Open `clear-browser-data.html` in the app, click **Clear all LabCore local data**, or in DevTools → Application → Local Storage → clear keys starting with `labcore_`, `lc_`, `hms_`.

## 2. Server database (admin)

While signed in as admin:

```http
POST /api/backup/factory-reset
Content-Type: application/json

{ "confirm": "DELETE ALL DATA" }
```

This deletes patients, encounters, orders, prices, panels, units, receipts, imaging studies, stock, settings, and sessions. **Staff accounts and the audit log are kept** (the reset itself is written to the audit log). Then sign in again on each device.

Immediately after the wipe, the **starter catalogue is re-seeded** (21 lab
panels, 27 imaging exams, units, and placeholder GHS prices), so the centre
is usable straight away — unless `DISABLE_DEFAULT_CATALOGUE_SEED=true` is
set, in which case it stays completely blank.

## 3. Reconfigure after wipe

1. Settings → facility name, logo, phones
2. Price management → **review the placeholder lab/imaging prices and set real ones**
3. Test configuration → check panels; enter adult reference ranges (only
   FBC infant and Malaria ranges are seeded)
4. Staff accounts → add receptionists, scientists, etc.

## 4. Single session

Only one active login per staff account (phone **or** PC, not both). Signing in on a second device ends the first session.
