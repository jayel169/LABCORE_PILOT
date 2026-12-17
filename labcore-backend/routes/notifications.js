// routes/notifications.js
// Stub for automatic "results are ready" WhatsApp/SMS.
// Wire a real provider (Twilio, Africa's Talking, WhatsApp Business API) in production.
const express = require('express');
const { requireAuth } = require('../middleware/auth');
const router = express.Router();

router.post('/results-ready', requireAuth, async (req, res) => {
  const { patientId, visitId, channel, recipient } = req.body || {};
  if (!patientId || !recipient) return res.status(400).json({ error: 'patientId and recipient required' });
  // TODO: call SMS/WhatsApp provider here. Message must contain NO results.
  const message = 'Your laboratory results are ready for collection or secure viewing. Please visit the lab or use the link sent separately. Do not reply to this message.';
  console.log('[notify] results-ready', { patientId, visitId, channel, recipient, message });
  // In production: await provider.send({ to: recipient, body: message });
  res.json({ ok: true, queued: true, message: 'Notification stubbed. Configure provider in settings.' });
});

module.exports = router;
