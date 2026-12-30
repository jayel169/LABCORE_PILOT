// routes/notifications.js
// No simulated sending (Jacob: never simulate email/WhatsApp/SMS).
// This stub used to log the recipient and answer ok/queued; it now
// refuses plainly until a real provider is connected through the
// email/WhatsApp settings (which mask the channel until live).
const express = require('express');
const { requireAuth } = require('../middleware/auth');
const router = express.Router();

router.post('/results-ready', requireAuth, async (req, res) => {
  return res.status(501).json({
    error: 'notifications_not_configured',
    message: 'Automatic results-ready messages are not connected yet. ' +
      'Connect a real email/WhatsApp provider in Settings first; nothing was sent.'
  });
});

module.exports = router;
