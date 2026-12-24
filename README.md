# LabCore Pilot

Diagnostic centre software: patient registration, lab orders and results,
specimens, QC, imaging, billing and receipts, appointments, pharmacy,
stock, referrals, audit log, backups and reporting.

Node/Express backend (`labcore-backend/`) serving the HTML frontend in this
folder. SQLite for local development, PostgreSQL for production
(`DATABASE_URL`).

## Quick start (local)

```bash
cd labcore-backend
npm install
cp .env.example .env   # fill in JWT_SECRET and ADMIN_* for the first admin
npm start              # from the project root: npm start
```

Open http://localhost:4000, sign in with the admin PIN, and set a password.
See `INSTALL-GUIDE.md` and `DEPLOYMENT.md` for production setup.

## Starter catalogue (fresh installs)

On a fresh database the server automatically seeds a starter catalogue so
the centre is usable immediately:

- 21 lab panels (FBC, Malaria Panel, Malaria RDT, LFT, RFT, Lipid Profile,
  glucose, HbA1c, urinalysis, HIV/HBsAg/HCV/syphilis screening, Widal,
  blood group, CRP, ESR, pregnancy test, Stool R/E, H. pylori) with
  specimen/container details
- 27 imaging exams (X-ray, CT, MRI, mammography, fluoroscopy, ultrasound
  including Abdominopelvic Ultrasound)
- 41 units, service prices, and lab/imaging prices

> ⚠️ **Lab and imaging prices are PLACEHOLDER round-number defaults in GHS.**
> They exist only so billing works out of the box. Review and set your real
> prices in **Price Management** before go-live. Individual analytes are
> priced through their panel and do not count as missing prices; only
> price one separately (Price Management → "Analytes (optional)") if you
> deliberately sell it on its own.
>
> Reference ranges are only seeded where the codebase already defined them
> (FBC 0–12 months and Malaria). Enter adult ranges and ranges for the
> other panels in **Test Panels** before relying on result flagging.

Seeding only fills empty tables: a configured centre's panels, prices,
units and imaging exams are never overwritten. To start completely blank
instead, set `DISABLE_DEFAULT_CATALOGUE_SEED=true`. A factory reset
re-seeds the starter catalogue (see `CLEAN-START.md`).

## Payments

Billing accepts Cash, Card terminal, bank transfer (pending until
reconciled), insurance claims, Paystack online checkout, and **manual
Mobile Money recording** for walk-in payments already sent to the
centre's MoMo number. Manual MoMo requires the network
(MTN / Telecel / AirtelTigo), payer phone, and the transaction
reference from the confirmation SMS; each reference can be recorded
only once. Partial payments are supported for every method, receipts
show the method and reference, and Cash-up / Income separate Mobile
Money from Cash and Card.

## Offline use

All JavaScript libraries and fonts are bundled locally
(`shared/vendor/`, `shared/fonts/`); pages make no CDN requests, so the
app works without internet. Vendored library licences are in
`shared/vendor/licenses/`.

## Tests

```bash
npm test           # backend test suite (from the project root)
npm run test:payment   # payment-rule smoke test against a running server
```

## Notes

- One active login per staff account (phone **or** PC).
- Never commit `.env`, database files, `imaging-files/`, `uploads/` or
  `backups/` — `.gitignore` already excludes them. Patient imaging files
  must never be included in code archives.

## Deletion rules and ID numbers

Settings → **Deletion rules** controls what may be deleted, enforced by
the server: validated results cannot be deleted by default (correct by
amendment instead), with optional second-administrator approval, a
minimum deletion-reason length, second-person approval, and protection
for visits with a payment recorded. Blocked deletions are explained in
Admin Requests and written to the audit log.

Patient, visit and order numbers are generated in the browser; if two
computers pick the same number, the server renumbers the newcomer to the
next free number and the browser warns staff to reprint any label or
receipt. A stale browser copy cannot resurrect deleted records or drop
validated work.
