/* v8.8: send a signed X-ray/scan report like lab results — secure
   link + 8-digit PIN shown once to staff; WhatsApp/email message carries
   the link and PIN instructions only, never findings, never the PIN.
   Queued by the WhatsApp/email event scan for opted-in patients
   (masked as in progress until an admin marks the channel live). */
(function () {
  'use strict';
  window.lcSendImagingReport = async function (study, channel) {
    if (!study || !study.id) { alert('Open a study first.'); return; }
    if (['Reported', 'Verified', 'Released', 'Amended'].indexOf(study.status) < 0) {
      alert('This report must be signed and released before it can be sent to the patient.');
      return;
    }
    var label = channel === 'email' ? 'email address' : 'WhatsApp number';
    var prefill = channel === 'email'
      ? (study.patientEmail || study.email || '')
      : (study.patientMobile || study.mobile || study.patientPhone || '');
    var recipient = window.prompt(
      'Send this signed ' + (study.studyDescription || 'imaging') + ' report via ' +
      (channel === 'email' ? 'email' : 'WhatsApp') + '.\nPatient ' + label + ' (must match the record, or you will be asked why):',
      prefill);
    if (!recipient || !recipient.trim()) return;
    recipient = recipient.trim();
    try {
      var delivery = await window.lcApiCreateDelivery({
        channel: channel,
        reportType: 'imaging',
        studyId: study.id,
        reportRef: study.accessionNumber || study.id,
        patientId: study.patientId,
        visitId: study.visitId,
        recipient: recipient,
        recipientName: study.patientName || ''
      });
      var link = window.location.origin + delivery.viewerUrl;
      var msg = 'Secure link created for ' + (channel === 'email' ? 'email' : 'WhatsApp') + '.\n\n' +
        'PIN (shown once — give it to the patient separately, it is NOT in the message): ' + delivery.pin + '\n\n' +
        'Link: ' + link + '\nExpires: ' + new Date(delivery.expiresAt).toLocaleString() + '\n\n' +
        'The ' + (channel === 'email' ? 'email' : 'WhatsApp message') + ' is queued automatically for opted-in patients ' +
        '(if the channel is still in progress it will not send yet — check the ' +
        (channel === 'email' ? 'Email' : 'WhatsApp') + ' page queue).';
      if (navigator.clipboard) { try { await navigator.clipboard.writeText(delivery.pin); msg += '\n\nPIN copied to clipboard.'; } catch (e) {} }
      alert(msg);
    } catch (err) {
      var data = err && err.data;
      if (data && data.error === 'recipient_not_on_file') {
        var reason = window.prompt('That ' + label + ' is not on the patient record. Why is it being used? (10+ characters, audit-logged)');
        if (!reason || reason.trim().length < 10) return;
        try {
          var d2 = await window.lcApiCreateDelivery({
            channel: channel, reportType: 'imaging', studyId: study.id,
            reportRef: study.accessionNumber || study.id, patientId: study.patientId,
            visitId: study.visitId, recipient: recipient, recipientName: study.patientName || '',
            recipientOverrideReason: reason.trim()
          });
          alert('Secure link created.\n\nPIN (shown once, give separately): ' + d2.pin +
            '\nLink: ' + window.location.origin + d2.viewerUrl);
        } catch (e2) { alert((e2 && e2.message) || 'Could not create the secure link.'); }
        return;
      }
      alert((data && data.message) || (err && err.message) || 'Could not create the secure link.');
    }
  };
})();
