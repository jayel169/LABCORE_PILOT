# Email notifications — setup guide

LabCore can email opted-in patients when:

- a **payment receipt** is created (`payment_receipt`),
- a **sample is received** (`sample_received`),
- **results are ready** — the email carries the secure, PIN-protected
  report link and instructions to use the 8-digit PIN given separately.
  **Result values and the PIN itself are never emailed**, and
- a **specimen is rejected** and a new sample is needed
  (`specimen_rejection`, triggered by the rejection workflow).

Staff manage everything from the email page: patient opt-ins, the
message queue/log with retry/cancel, and (admins only) provider
settings, message templates and test sends.

## Do we need an email account to send for real? Yes.

**Yes — live sending needs a real sending account.** LabCore cannot
send email "from nowhere": every message must go out through a mail
server or email service that accepts it from a real account, exactly
like sending from a phone or computer. You have three practical
options, from quickest to best:

| Option | Cost | Sending address | Best for |
|---|---|---|---|
| Facility Gmail + App Password (SMTP) | Free | The Gmail address itself | Getting started / low volume |
| Google Workspace (SMTP) | Paid per user | Your own domain, e.g. `results@yourlab.com.gh` | Facilities already on Workspace |
| Resend / SendGrid (API or SMTP) | Free tier, then paid | Your own domain, properly authenticated | **Recommended for live patient email** |

Until one of these is configured, LabCore stays in **simulated mode**
(below) and no patient is emailed.

## Simulated mode (default — nothing is sent)

Out of the box, and whenever no sending account is configured,
LabCore runs in **simulated mode**: messages are queued, "sent"
through a demo provider, and marked `SIMULATED` in the queue log with
the exact subject and text that would have gone out. No patient is
contacted. This is the right mode for demos, training, and checking
wording and opt-ins before going live. The page banner always shows
which mode is active, and an admin can force simulated mode in
Settings even after a real account is configured.

## Consent / opt-in (do this first)

Patients are **never** emailed until a staff member records their
opt-in on the email page (search the patient, confirm the email
address, switch to *Opt in*). Ask the patient first — e.g. at
registration: "May we email you when your results are ready?" Check
the address by reading it back; one wrong letter sends a patient's
notification to a stranger. Opting a patient out cancels any of
their queued emails immediately.

## Option 1 — Facility Gmail + App Password (quickest start)

Use a **dedicated facility account** (e.g.
`yourlab.results@gmail.com`), never a staff member's personal Gmail —
patients will see this address as the sender, and replies will land
in its inbox.

1. Create/sign in to the facility Google account.
2. Turn on **2-Step Verification**: Google Account → Security →
   2-Step Verification. App Passwords do not exist without it.
3. Create an **App Password**: go to
   <https://myaccount.google.com/apppasswords>, name it e.g.
   `LabCore`, and copy the 16-character password Google shows.
   This — **not** the account's normal password — is what LabCore
   uses. (Google shows it once; if you lose it, delete it and make
   a new one.)
4. Set the environment variables in the next section with
   `SMTP_USER` = the Gmail address and `SMTP_PASS` = that App
   Password (spaces removed), then restart/redeploy.
5. Send a test email (see "Test procedure") before opting in any
   patient.

Know the limits before relying on this live:

- **~500 recipients/day** on a consumer Gmail account (Google's
  sending limit; hitting it blocks sending for up to 24 hours). A
  busy centre can reach this.
- **The From address is the Gmail address.** `EMAIL_FROM` can add a
  display name (`Your Lab <yourlab.results@gmail.com>`), but Gmail
  rewrites the actual sender to the account address — you cannot
  send as `results@yourlab.com.gh` from a free Gmail account.
- **Spam risk is higher.** A brand-new free Gmail sending the same
  templated message to many patients looks like bulk mail to spam
  filters, and you control no SPF/DKIM/DMARC for `gmail.com`.
  Ask patients to check Spam/Junk and mark "Not spam".
- The account is a normal mailbox: anyone with its password can
  read patient replies. Guard it like a patient record, keep
  2-Step Verification on, and revoke the App Password
  (same page as step 3) if staff with access leave.

## Option 2 — Google Workspace (your own domain via Gmail)

If the facility has Google Workspace, the same SMTP setup works with
a Workspace mailbox on your own domain
(`results@yourlab.com.gh`): enable 2-Step Verification, create an
App Password as above, and use `smtp.gmail.com` with that mailbox as
`SMTP_USER`. Sending limits are higher (~2,000 recipients/day) and
the From address is your domain. Ask your Workspace admin to publish
Google's **SPF, DKIM and DMARC** DNS records for the domain (Admin
console → Apps → Google Workspace → Gmail → Authenticate email) so
messages pass authentication and land in the inbox.

## Option 3 — Resend / SendGrid (recommended for live use)

A transactional email service is built for exactly this: an app
sending notifications from your own domain, with deliverability
tooling and per-message logs.

1. Create an account at Resend (<https://resend.com>) or SendGrid
   (<https://sendgrid.com>). Both have a free tier that covers a
   small centre's daily volume.
2. **Verify your domain**: the service gives you DNS records to add
   at your domain registrar/host — typically:
   - **SPF** — authorises the service to send for your domain,
   - **DKIM** — cryptographic signature proving the mail is yours,
   - **DMARC** — tells receivers what to do with mail that fails
     SPF/DKIM (start with `p=none` and tighten later).
   Add all three exactly as shown and wait for the service to show
   the domain as verified. This is the single biggest factor in
   patient emails reaching the inbox instead of Spam.
3. Create an **API key** in the service dashboard (sending permission
   only) and set it as an environment variable (next section):
   Resend is used through its API (`EMAIL_PROVIDER=api` +
   `EMAIL_API_KEY`); SendGrid is used through its SMTP relay
   (`EMAIL_PROVIDER=smtp`, host `smtp.sendgrid.net`, user `apikey`,
   password = the API key).
4. Set `EMAIL_FROM` to an address on the verified domain, e.g.
   `Your Lab <results@yourlab.com.gh>`. Sending from an unverified
   domain/address will be rejected or spam-foldered.
5. Send a test email before opting in any patient.

You need a domain you control for this option. If the facility has
no domain yet, registering one (and pointing `PUBLIC_APP_URL` at it
too) is worthwhile before go-live; Gmail (Option 1) is the stopgap
until then.

## Environment variables (server-side only)

Set these as **environment variables on the server** — never in
LabCore settings, never in a file in the project zip, never committed
to Git. On Render: service → **Environment** → add each variable →
save (Render redeploys/restarts automatically).

Gmail / Workspace via SMTP:

```bash
EMAIL_PROVIDER=smtp
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=yourlab.results@gmail.com
SMTP_PASS=<16-character App Password, spaces removed>
EMAIL_FROM=Your Lab <yourlab.results@gmail.com>
PUBLIC_APP_URL=https://your-labcore-domain.example   # for report links
```

Notes:

- `SMTP_PORT=587` with `SMTP_SECURE=false` means "connect, then
  upgrade with STARTTLS" — this is correct for Gmail. (Port 465 uses
  `SMTP_SECURE=true`; do not mix 587 with `true`.)
- `EMAIL_FROM` should match `SMTP_USER` for Gmail (see limits
  above); for Workspace/API sending it must be on your verified
  domain.
- Keep `PUBLIC_APP_URL` set to the real public HTTPS address of
  LabCore, otherwise results-ready links will point at `localhost`
  and patients cannot open them.

Resend via API (instead of the `SMTP_*` lines):

```bash
EMAIL_PROVIDER=api
EMAIL_API_KEY=<Resend API key>
EMAIL_FROM=Your Lab <results@yourlab.com.gh>
PUBLIC_APP_URL=https://your-labcore-domain.example
```

`EMAIL_PROVIDER` accepts exactly `simulated`, `smtp` or `api`. If it
is unset, LabCore auto-detects: a configured API key wins, then
configured SMTP, otherwise simulated. If the chosen provider's
variables are incomplete, LabCore fails closed to simulated mode and
the admin settings page names the missing variables.

SendGrid is used through its SMTP relay instead of the API: set
`EMAIL_PROVIDER=smtp`, `SMTP_HOST=smtp.sendgrid.net`,
`SMTP_PORT=587`, `SMTP_SECURE=false`, `SMTP_USER=apikey` (the literal
word `apikey`) and `SMTP_PASS=<SendGrid API key>`, with `EMAIL_FROM`
on your verified domain.

Optional variables:

```bash
EMAIL_SCAN_INTERVAL_MS=30000     # event-scan/worker interval
EMAIL_WORKER_DISABLED=true       # stop the background worker entirely
EMAIL_RETRY_BASE_MS=30000        # first retry delay (doubles each attempt)
```

**Secrets rule:** `SMTP_PASS` and the API keys are passwords. They
live only in the server environment. Never paste them into LabCore
settings, a chat, an email, a screenshot, or the project zip; never
commit a `.env` file containing them. If one leaks, revoke it
(App Password page / service dashboard) and issue a new one — that
takes a minute and does not affect patients. LabCore itself never
stores, displays, or logs these values; the settings page only shows
whether a provider is configured.

## Test procedure (before opting in any patient)

1. Set the environment variables and restart/redeploy the server.
2. Sign in as an **admin**, open the email page, and check the
   banner/config summary: it should show the real provider
   (`smtp` or `api`), **not** simulated. If it still says
   simulated, the variables are missing or invalid — check spelling
   and that the service actually restarted.
3. Leave provider mode on **Auto** (or `smtp`/`api` to match the
   configured provider) in Settings and save.
4. Send a **test email to your own address** from the page. Confirm
   it arrives, the From name/address look right, and it is not in
   Spam. If it lands in Spam, mark "Not spam" and re-check
   SPF/DKIM/DMARC before going live.
5. Opt in a **demo/test patient** using your own email address,
   create a report delivery for them, and confirm the
   results-ready email arrives with a working link that asks for
   the PIN. Then opt the test patient out.
6. Only then start recording real patient opt-ins.

## What is (and is not) in patient emails

- The results-ready email contains the secure report **link** and
  instructions to enter the **8-digit PIN given separately** by the
  facility. **The PIN itself is never emailed** — if the mailbox is
  compromised or the address was mistyped, the link alone does not
  open the report.
- **Result values, diagnoses and report contents are never put in
  the email body.** Template variables are whitelisted in code, so
  even an edited template asking for `{{resultValue}}` or `{{pin}}`
  renders empty. Do not work around this by typing results into a
  template or a manual message.
- **PDF attachment is off by default (`attachPdfReport` in Settings)
  and should stay off.** (In this version there is no server-side
  report renderer yet, so even switching it on sends the secure link
  only and records the attachment as `not_available` with a warning —
  nothing is faked.) Attaching the report PDF would email the actual results to
  an address that may be mistyped, shared with family, or sitting
  unencrypted in a mailbox forever — it defeats the PIN-protected
  link entirely. Only an admin can enable it; treat enabling it as
  a clinical-governance decision, get it documented, and never
  enable it just because a patient asks — resend the secure link
  instead.
- Email is not encrypted end-to-end and copies live in the sending
  account, the patient's mailbox, and backups of both. Keep
  messages to notifications ("your results are ready"), which is
  what the templates do.

## How sending works / troubleshooting

- A background worker scans receipts, specimens and report
  deliveries every 30 seconds (configurable) and queues emails for
  opted-in patients; each event queues at most once. The first scan
  after enabling only sets a watermark — historical events are never
  emailed.
- Failed sends retry with exponential backoff (30s, 1m, 2m, …) up
  to the max attempts in Settings, then show as **Failed** in the
  queue log where staff can retry or cancel. The provider error is
  shown on the message — it never contains your password/API key.
- Message wording is editable by admins in Settings using the
  listed `{{variables}}` only. Result values and PINs cannot be
  inserted by design; unknown variables are stripped when sending.
- Roles: admins see settings/templates/test sends; reception and
  billing see the queue and manage opt-ins; clinical roles cannot
  open the page or API. Settings changes, opt-in changes, manual
  sends and retries are audit-logged.
- Switching notifications off in Settings stops new emails being
  queued (test emails still work for admins). Already-queued emails
  can be cancelled from the queue log.

Common problems:

- **Still simulated after setting variables** — variable names are
  misspelled, the values were added to the wrong Render service, or
  the service did not restart. Check the banner as admin; it names
  the active provider and warns about incomplete configuration.
- **`535` / "Username and Password not accepted" / auth failed
  (Gmail)** — you used the account password instead of an App
  Password, 2-Step Verification is off, the App Password was revoked
  (changing the Google password revokes App Passwords), or
  `SMTP_USER` is not the full address. Create a fresh App Password
  at <https://myaccount.google.com/apppasswords> and update
  `SMTP_PASS`. Do not "fix" this by enabling less-secure-app access;
  Google no longer offers it.
- **Connection timeout / TLS errors** — wrong port/secure pairing
  (587 + `SMTP_SECURE=false`, or 465 + `true`), or the host blocks
  outbound SMTP (some free tiers do). If SMTP is blocked, switch to
  the Resend/SendGrid API, which uses normal HTTPS.
- **Emails arrive in Spam** — authenticate the domain (SPF/DKIM/
  DMARC), send from an address on that domain, keep subject/body
  wording transactional (no marketing language, no ALL CAPS, few
  links), and ask patients to mark "Not spam". A new Gmail account
  has no sending reputation; volume spikes make this worse.
- **"Daily sending limit exceeded" (Gmail)** — consumer Gmail caps
  at ~500 recipients/day. Wait for the reset, and move to Workspace
  or Resend/SendGrid before it bites during a busy day.
- **API key rejected (Resend/SendGrid)** — key revoked, copied with
  stray spaces, or `EMAIL_FROM` is not on a verified domain. Check
  the service dashboard's domain status and logs; the queue log
  shows the provider's error message.
- **Results link does not open for patients** — `PUBLIC_APP_URL`
  is unset/`localhost`, or the link expired / was already opened
  (links are single-open). Fix the variable, then reissue the
  delivery; never email the PIN as a workaround.
- **Patient says no email** — check the queue log first (queued,
  simulated, failed, or cancelled by opt-out?), then the address on
  the opt-in record character by character, then their Spam folder.
  Simulated means the provider was never configured — see above.
