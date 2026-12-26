# WhatsApp notifications — setup guide

LabCore can message opted-in patients on WhatsApp when:

- a **payment receipt** is created (`payment_receipt`),
- a **sample is received** (`sample_received`),
- **results are ready** (`results_ready`) — the message carries the secure,
  PIN-protected report link and instructions to use the 8-digit PIN given
  separately. **Result values and the PIN itself are never sent by WhatsApp.**
- a **signed X-ray or ultrasound (scan) report is ready** (`imaging_ready`,
  v8.8) — radiologists and sonographers use **Send via WhatsApp / Send via
  Email** on the study; the patient gets the same secure link + PIN
  instructions. **Findings and the PIN itself are never sent.** The report
  must be signed/released first; unsigned studies cannot be sent.
- a **specimen is rejected** and a new sample is needed
  (`specimen_rejection`, triggered by the rejection workflow), and
- a **critical result** needs staff attention (`critical_alert_staff`,
  sent to a staff number; the result value is not included).

Staff manage everything from **WhatsApp Messages** (`whatsapp.html`):
patient opt-ins, the message queue/log with retry/cancel, and (admins
only) provider settings, message templates and test sends.

## Simulated mode (default — nothing is sent)

Out of the box, and whenever the Meta credentials below are not
configured, LabCore runs in **simulated mode**: messages are queued,
"sent" through a demo provider, and marked `SIMULATED` in the queue log
with the exact text that would have gone out. No patient is contacted.
This is the right mode for demos, training, and checking wording and
opt-ins before going live. The page banner always shows which mode is
active, and an admin can force simulated mode in Settings even after
real credentials are configured.

## Consent / opt-in (do this first)

Patients are **never** messaged until a staff member records their
opt-in on the WhatsApp Messages page (search the patient, confirm the
Ghana mobile number, switch to *Opt in*). Ask the patient first — e.g.
at registration: "May we WhatsApp you when your results are ready?"
Opting a patient out cancels any of their queued messages immediately,
and a patient who replies **STOP** on WhatsApp is opted out
automatically (once the webhook below is connected).

## Connecting a real WhatsApp Business number (Meta Cloud API)

You need a Meta (Facebook) developer app with the WhatsApp product, a
WhatsApp Business Account (WABA), and a phone number registered to it
that is **not** already in use on the WhatsApp phone app. Meta's own
onboarding in the app dashboard walks through business verification and
number registration; allow time for verification.

When the number is registered, collect from the Meta app dashboard
(WhatsApp → API Setup):

- **Phone number ID** — the numeric ID of the sending number (not the
  number itself).
- **Access token** — use a **permanent** token from a System User with
  `whatsapp_business_messaging` permission, not the temporary 24-hour
  test token.
- **App secret** — from App Settings → Basic (used to verify webhooks).

Set these as **environment variables on the server** (never in LabCore
settings, never in a file in the project zip):

```bash
WHATSAPP_TOKEN=<permanent access token>
WHATSAPP_PHONE_NUMBER_ID=<numeric phone number id>
WHATSAPP_API_VERSION=v21.0            # optional, this is the default
WHATSAPP_SENDER_NUMBER=+233XXXXXXXXX  # optional, display only
WHATSAPP_WEBHOOK_VERIFY_TOKEN=<invent a long random string>
WHATSAPP_APP_SECRET=<meta app secret>
PUBLIC_APP_URL=https://your-labcore-domain.example   # for report links
```

Restart the server after setting them. Then, as an admin, open
**WhatsApp Messages → Settings**, confirm the banner/config summary
shows Meta configured, leave provider mode on **Auto** (or Meta), save,
and send a **test message** to your own phone before opting in any
patient. Keep `PUBLIC_APP_URL` set to the real public HTTPS address of
LabCore, otherwise results-ready links will point at `localhost` and
patients cannot open them.

Optional variables:

```bash
WHATSAPP_USE_TEMPLATE_MESSAGES=true   # see "Template approval" below
WHATSAPP_TEMPLATE_LANGUAGE=en         # template language code
WHATSAPP_SCAN_INTERVAL_MS=30000       # event-scan/worker interval
WHATSAPP_WORKER_DISABLED=true         # stop the background worker entirely
WHATSAPP_RETRY_BASE_MS=30000          # first retry delay (doubles each attempt)
```

## Webhook (delivery/read status + STOP replies)

In the Meta app dashboard (WhatsApp → Configuration → Webhook), set:

- **Callback URL:** `https://your-labcore-domain.example/api/whatsapp/webhook`
- **Verify token:** the same value as `WHATSAPP_WEBHOOK_VERIFY_TOKEN`
- Subscribe to the **messages** field.

LabCore answers Meta's verification handshake, checks the
`X-Hub-Signature-256` HMAC against `WHATSAPP_APP_SECRET` on every
callback, updates each message to delivered/read/failed, and processes
inbound STOP replies as opt-outs. The server must be reachable from the
internet over HTTPS for this to work; without the webhook, sending
still works but statuses stay at "sent".

## Template approval (important for real sends)

WhatsApp only allows free-text business messages inside a 24-hour
window after the patient last messaged you. LabCore's notifications are
business-initiated, so for real sending you should register **approved
message templates** in Meta Business Manager and set
`WHATSAPP_USE_TEMPLATE_MESSAGES=true`. Create one template per LabCore
template, using **exactly these names**, category *Utility*, language
*English*, with body placeholders `{{1}}`, `{{2}}`, … in this order:

| Meta template name      | Placeholders in order |
|-------------------------|-----------------------|
| `payment_receipt`       | patientFirstName, facilityName, amount, balance, receiptNumber, paymentMethod |
| `sample_received`       | patientFirstName, facilityName |
| `results_ready`         | patientFirstName, facilityName, link, expiresAt |
| `specimen_rejection`    | patientFirstName, facilityName, reason |
| `critical_alert_staff`  | facilityName, patientId, visitId, testName |
| `test_message`          | facilityName |

Copy the default wording from WhatsApp Messages → Settings, replacing
each `{{variable}}` with the numbered placeholder. Meta reviews each
template (usually minutes to a day); keep the wording transactional and
free of marketing language or it may be rejected or re-categorised.
Note that if you later edit a template's wording inside LabCore, the
approved Meta template does **not** change — update both, and remember
the approved text is what patients actually receive in template mode.

If `WHATSAPP_USE_TEMPLATE_MESSAGES` is not set, LabCore sends free-text
messages; Meta will reject those outside the 24-hour window and the
queue log will show the API error and retry with backoff.

## How sending works / troubleshooting

- A background worker scans receipts, specimens and report deliveries
  every 30 seconds (configurable) and queues messages for opted-in
  patients; each event queues at most once. The first scan after
  enabling only sets a watermark — historical events are never messaged.
- Failed sends retry with exponential backoff (30s, 1m, 2m, …) up to
  the max attempts in Settings, then show as **Failed** in the queue
  log where staff can retry or cancel. The provider error is shown on
  the message — it never contains your token.
- Message wording is editable by admins in Settings using the listed
  `{{variables}}` only. Result values and PINs cannot be inserted by
  design; unknown variables are stripped when sending.
- Roles: admins see settings/templates/test sends; reception and
  billing see the queue and manage opt-ins; clinical roles cannot open
  the page or API. Settings changes, opt-in changes, manual sends and
  retries are audit-logged.
- Switching notifications off in Settings stops new messages being
  queued (test messages still work for admins). Already-queued messages
  can be cancelled from the queue log.
