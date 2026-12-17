// Print / download name: PatientName_PatientID_EncounterID
(function () {
  function clean(s) {
    return String(s || '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || '';
  }
  window.lcReportFileName = function (patient, visitId) {
    var name = clean(patient && (patient.fullName || patient.name)) || 'Patient';
    var id = clean(patient && patient.id) || 'ID';
    var visit = clean(visitId) || 'Visit';
    return name + '_' + id + '_' + visit + '.pdf';
  };
  window.lcSetPrintTitle = function (patient, visitId) {
    var prev = document.title;
    document.title = window.lcReportFileName(patient, visitId).replace(/\.pdf$/, '');
    return function restore() { document.title = prev; };
  };
})();
