/* LabCore imaging sync (v8.9) — one lifecycle + one gallery across the
   DICOM viewer, radiographer, radiologist, sonographer and dashboard.
   Defensive by design: it reads the unified v8.9 payload when the server
   sends it (lifecycle / gallery / counts / priors / report state) and
   falls back to the pre-v8.9 endpoints (imaging files + /dicom/instances)
   when it does not, so pages stay truthful against either backend. */
(function () {
  'use strict';
  if (window.LcImagingSync) return;

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function first() {
    for (var i = 0; i < arguments.length; i++) {
      var v = arguments[i];
      if (v !== null && v !== undefined && String(v).trim() !== '') return v;
    }
    return '';
  }
  function asArray(v) {
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') {
      var keys = ['items', 'studies', 'data', 'results', 'gallery', 'instances', 'measurements', 'priors'];
      for (var i = 0; i < keys.length; i++) if (Array.isArray(v[keys[i]])) return v[keys[i]];
    }
    return [];
  }
  function user() {
    if (window.lcGetUser) { try { return window.lcGetUser() || {}; } catch (e) {} }
    try { return JSON.parse(localStorage.getItem('labcore_current_user') || '{}') || {}; }
    catch (e) { return {}; }
  }
  function role() { var u = user(); return String(u.role || u.id || '').toLowerCase(); }

  /* ---------- lifecycle ----------
     Canonical: requested → acquired → submitted → reporting → signed
     (amended = signed again after a correction), plus cancelled.
     Legacy server statuses map onto it; an explicit lifecycle field
     from the server always wins. */
  var LABELS = {
    requested: 'Requested', acquired: 'Acquired', submitted: 'Submitted',
    reporting: 'Reporting', signed: 'Signed', amended: 'Amended',
    cancelled: 'Cancelled', unknown: '—'
  };
  var LEGACY = {
    'requested': 'requested', 'pending': 'requested', 'new': 'requested',
    'in progress': 'requested', 'in-progress': 'requested', 'imaging': 'requested',
    'acquired': 'acquired',
    'with radiologist': 'submitted', 'submitted': 'submitted', 'sent': 'submitted',
    'reporting': 'reporting', 'reported': 'reporting', 'report draft': 'reporting',
    'draft': 'reporting', 'awaiting verification': 'reporting',
    'signed': 'signed', 'verified': 'signed', 'released': 'signed',
    'completed': 'signed', 'final': 'signed',
    'amended': 'amended', 'cancelled': 'cancelled', 'canceled': 'cancelled'
  };
  function normKey(v) { return String(v || '').trim().toLowerCase().replace(/[_-]+/g, ' '); }

  function currentReport(study, reports) {
    var list = asArray(reports);
    if (!list.length && study) list = asArray(study.reports);
    var cur = null;
    list.forEach(function (r) { if (r && r.isCurrent) cur = r; });
    if (!cur && study && study.report && typeof study.report === 'object') cur = study.report;
    if (!cur && study && study.currentReport) cur = study.currentReport;
    return cur || list[0] || null;
  }
  function reportState(study, reports) {
    var s = study || {};
    var rsObj = (s.reportState && typeof s.reportState === 'object') ? s.reportState : null;
    var explicit = normKey(first(rsObj && rsObj.state,
      typeof s.reportState === 'string' ? s.reportState : '', s.reportStatus,
      s.report && s.report.state, s.report && s.report.status,
      s.currentReport && s.currentReport.state));
    if (explicit) {
      if (/amend/.test(explicit)) return 'amended';
      if (/sign|release|verif|final/.test(explicit)) return 'signed';
      if (/draft/.test(explicit)) return 'reporting';
      if (/none|not|await/.test(explicit)) return 'none';
    }
    var r = currentReport(s, reports);
    if (r && (r.signedAt || r.signed_at)) {
      return (r.amendedReason || r.amended_reason || Number(r.version) > 1 && r.amendedAt)
        ? 'amended' : 'signed';
    }
    if (r && (r.findings || r.impression || r.richText)) return 'reporting';
    if (s.verifiedAt || s.signedAt) return 'signed';
    return 'none';
  }
  function lifecycle(study, reports) {
    var s = study || {};
    var explicit = normKey(first(s.lifecycle, s.lifecycleStatus, s.statusLifecycle,
      s.workflowStatus, s.stage));
    if (explicit && LEGACY[explicit]) {
      // A signed report that was later amended reads Amended even if the
      // lifecycle field only says signed.
      if (LEGACY[explicit] === 'signed' && reportState(s, reports) === 'amended') return 'amended';
      return LEGACY[explicit];
    }
    var mapped = LEGACY[normKey(s.status)] || 'unknown';
    var rs = reportState(s, reports);
    if (mapped === 'cancelled') return 'cancelled';
    if (rs === 'amended') return 'amended';
    if (rs === 'signed' && mapped !== 'requested' && mapped !== 'acquired') return 'signed';
    // Draft saved while the study still says "With Radiologist" = reporting.
    if (mapped === 'submitted' && (rs === 'reporting' || assignedId(s))) return 'reporting';
    if (mapped === 'requested') {
      var c = s.counts || {};
      if (Number(c.images || s.imageCount || 0) > 0) return 'acquired';
    }
    return mapped;
  }
  function lifecycleLabel(study, reports) {
    if (typeof study === 'string') return LABELS[LEGACY[normKey(study)] || 'unknown'] || study;
    return LABELS[lifecycle(study, reports)] || '—';
  }
  function badgeHtml(study, reports) {
    var lc = typeof study === 'string'
      ? (LEGACY[normKey(study)] || 'unknown') : lifecycle(study, reports);
    return '<span class="lc-badge lc-badge--status lc-status--' + esc(lc) + '">' +
      esc(LABELS[lc] || lc) + '</span>';
  }
  function counts(studies) {
    var c = { all: 0, requested: 0, acquired: 0, submitted: 0, reporting: 0,
              signed: 0, amended: 0, cancelled: 0, unknown: 0 };
    asArray(studies).forEach(function (s) { c.all++; c[lifecycle(s)]++; });
    c.signedTotal = c.signed + c.amended;
    c.awaitingReport = c.submitted + c.reporting;
    return c;
  }
  function isFinal(study, reports) {
    var lc = lifecycle(study, reports);
    return lc === 'signed' || lc === 'amended';
  }
  function canAcquire(study) {
    var lc = lifecycle(study);
    return lc === 'requested' || lc === 'acquired';
  }

  /* ---------- unified gallery ----------
     Item: { key, kind:'image'|'dicom'|'document'|'video', id, fileId,
     instanceId, studyId, filename, mimeType, url, thumbUrl, downloadUrl,
     metadataOnly, reason, supported, seriesUid, seriesDescription,
     instanceNumber, modality, sizeBytes, uploadedAt, caption, raw } */
  function absUrl(u) {
    if (!u) return '';
    u = String(u);
    if (/^(https?:|blob:|data:)/i.test(u) || u.charAt(0) === '/') return u;
    var base = window.LABCORE_API_BASE || (window.location.origin + '/api');
    return base.replace(/\/$/, '') + '/' + u.replace(/^\.?\//, '');
  }
  function pickUrl(item) {
    var urls = item.urls || item.links || {};
    return {
      url: absUrl(first(item.url, item.previewUrl, item.fullUrl, item.viewUrl,
        urls.preview, urls.full, urls.view, urls.file)),
      thumbUrl: absUrl(first(item.thumbUrl, item.thumbnailUrl, item.thumbnail,
        urls.thumbnail, urls.thumb, urls.preview)),
      downloadUrl: absUrl(first(item.downloadUrl, urls.download, item.fileUrl, urls.file))
    };
  }
  function isDicomName(name, mime) {
    return /dicom/i.test(String(mime || '')) || /\.dcm$/i.test(String(name || ''));
  }
  function normalizeItem(raw, studyId, hintKind) {
    if (!raw || typeof raw !== 'object') return null;
    var meta = (raw.metadata && typeof raw.metadata === 'object') ? raw.metadata : {};
    var series = (raw.series && typeof raw.series === 'object') ? raw.series : {};
    var isInstance = raw.source === 'dicom_instance' || hintKind === 'dicom' ||
      raw.kind === 'dicom' || !!(raw.sopUid || series.sopUid);
    var instanceId = first(raw.instanceId, raw.dicomInstanceId,
      isInstance ? raw.id : '');
    var fileId = first(raw.fileId, raw.imagingFileId,
      (!instanceId && (hintKind === 'image' || hintKind === 'document' || raw.filename)) ? raw.id : '');
    var mime = first(raw.mimeType, raw.mime, raw.contentType, meta.mimeType);
    var filename = first(raw.filename, raw.originalName, raw.name, raw.label,
      instanceId ? ('DICOM #' + (raw.instanceNumber || 1)) : '');
    var kind = normKey(first(raw.kind, raw.type, raw.mediaType)).replace(/ /g, '-');
    if (kind === 'dicom-file') kind = 'dicom';
    if (kind === 'photo' || kind === 'jpeg' || kind === 'jpg' || kind === 'png') kind = 'image';
    if (kind !== 'image' && kind !== 'dicom' && kind !== 'document' && kind !== 'video') {
      if (instanceId || isDicomName(filename, mime)) kind = 'dicom';
      else if (raw.category === 'report' || /pdf|msword|wordprocessing/.test(String(mime)) ||
               /\.(pdf|docx?)$/i.test(String(filename))) kind = 'document';
      else if (/^video\//.test(String(mime)) || /\.(mp4|mov|webm)$/i.test(String(filename))) kind = 'video';
      else kind = 'image';
    }
    var metadataOnly = raw.metadataOnly === true || raw.metadata_only === true ||
      raw.supported === false || meta.metadataOnly === true;
    var urls = pickUrl(raw);
    var sid = first(raw.studyId, raw.study_id, studyId);
    if (kind === 'image' && fileId && sid && !urls.url && window.lcApiGetImagingFileUrl) {
      urls.url = window.lcApiGetImagingFileUrl(sid, fileId);
      urls.downloadUrl = urls.downloadUrl || urls.url;
    }
    return {
      key: kind + ':' + (instanceId || fileId || raw.id || filename),
      kind: kind,
      id: instanceId || fileId || raw.id || '',
      fileId: fileId || '', instanceId: instanceId || '',
      studyId: sid || '',
      filename: filename || (kind === 'dicom' ? 'DICOM instance' : 'Image'),
      mimeType: mime || (kind === 'dicom' ? 'application/dicom' : ''),
      url: urls.url, thumbUrl: urls.thumbUrl, downloadUrl: urls.downloadUrl,
      metadataOnly: !!metadataOnly,
      supported: raw.supported !== undefined ? !!raw.supported : !metadataOnly,
      reason: first(raw.metadataOnlyReason, raw.reason, raw.unsupportedReason,
        meta.unsupportedReason, meta.reason),
      seriesUid: first(raw.seriesUid, series.seriesUid, raw.seriesInstanceUID, meta.seriesInstanceUID),
      studyUid: first(raw.studyUid, series.studyUid, meta.studyInstanceUID),
      sopUid: first(raw.sopUid, series.sopUid, meta.sopInstanceUID),
      seriesDescription: first(raw.seriesDescription, series.seriesDescription, meta.seriesDescription),
      instanceNumber: raw.instanceNumber != null ? raw.instanceNumber
        : (series.instanceNumber != null ? series.instanceNumber : (meta.instanceNumber || null)),
      source: raw.source || (instanceId ? 'dicom_instance' : 'imaging_file'),
      pixelUrl: absUrl(first(raw.pixelUrl, raw.urls && raw.urls.pixels)),
      uploadedByName: first(raw.uploadedByName, raw.uploadedBy),
      modality: first(raw.modality, meta.modality),
      rows: raw.rows != null ? raw.rows : meta.rows,
      columns: raw.columns != null ? raw.columns : meta.columns,
      sizeBytes: raw.sizeBytes != null ? raw.sizeBytes : raw.fileSize,
      uploadedAt: first(raw.uploadedAt, raw.createdAt, raw.acquiredAt),
      caption: first(raw.caption, raw.seriesDescription),
      category: raw.category || (kind === 'document' ? 'report' : 'image'),
      raw: raw
    };
  }
  function galleryFrom(detail, studyId) {
    var d = detail || {};
    var study = d.study || d;
    var sid = studyId || (study && study.id) || '';
    var seen = {}, out = [];
    function add(list, hint) {
      asArray(list).forEach(function (raw) {
        var item = normalizeItem(raw, sid, hint);
        if (!item) return;
        // A DICOM instance and its imaging-file twin are one gallery item.
        var dedupe = item.instanceId ? 'dcm:' + item.instanceId
          : (item.fileId ? 'file:' + item.fileId : item.key);
        if (seen[dedupe]) {
          var prev = seen[dedupe];
          if (!prev.url && item.url) prev.url = item.url;
          if (!prev.thumbUrl && item.thumbUrl) prev.thumbUrl = item.thumbUrl;
          if (item.instanceId && !prev.instanceId) prev.instanceId = item.instanceId;
          return;
        }
        seen[dedupe] = item;
        out.push(item);
      });
    }
    add(d.gallery || study.gallery || d.media || study.media || d.images || study.images);
    add(d.dicomInstances || d.dicom || d.instances || study.dicomInstances ||
        study.dicom || study.instances, 'dicom');
    add(d.files || study.files);
    out.sort(function (a, b) {
      var sa = String(a.seriesDescription || a.seriesUid || ''), sb = String(b.seriesDescription || b.seriesUid || '');
      if (sa !== sb) return sa.localeCompare(sb);
      var na = Number(a.instanceNumber) || 0, nb = Number(b.instanceNumber) || 0;
      if (na !== nb) return na - nb;
      return String(a.uploadedAt || '').localeCompare(String(b.uploadedAt || ''));
    });
    return out;
  }
  function imageGallery(detail, studyId) {
    return galleryFrom(detail, studyId).filter(function (g) { return g.kind !== 'document'; });
  }
  /* Detail + DICOM fallback merge. Never throws: a failed DICOM lookup
     leaves the imaging-file gallery standing and says so via .dicomError. */
  function fetchGallery(detail, studyId) {
    var gallery = imageGallery(detail, studyId);
    var hasDicom = gallery.some(function (g) { return g.kind === 'dicom' && g.instanceId; });
    var declared = galleryCounts(detail, gallery);
    if (hasDicom || !studyId || !window.lcApiFetch) {
      return Promise.resolve({ gallery: gallery, dicomError: '' });
    }
    if (declared.dicom === 0 && declared.declared) {
      return Promise.resolve({ gallery: gallery, dicomError: '' });
    }
    return window.lcApiFetch('/dicom/instances?studyId=' + encodeURIComponent(studyId))
      .then(function (rows) {
        var merged = galleryFrom({ files: gallery.map(function (g) { return g.raw; }),
                                   dicomInstances: asArray(rows) }, studyId)
          .filter(function (g) { return g.kind !== 'document'; });
        return { gallery: merged, dicomError: '' };
      })
      .catch(function (err) {
        return { gallery: gallery, dicomError: (err && err.message) || 'DICOM lookup failed' };
      });
  }
  function galleryCounts(source, gallery) {
    var s = (source && (source.study || source)) || {};
    var c = s.counts || s.imageCounts || (source && source.counts) || {};
    var declaredTotal = first(s.imageCount, c.images, s.galleryCount, s.mediaCount, c.gallery);
    var declaredDicom = first(s.dicomCount, s.dicomInstanceCount, c.dicom, c.dicomInstances);
    var declaredFiles = first(s.fileCount, s.photoCount, c.imageFiles, c.photos, c.jpeg, c.png);
    var g = gallery || [];
    return {
      declared: declaredTotal !== '' || declaredDicom !== '' || declaredFiles !== '',
      total: declaredTotal !== '' ? Number(declaredTotal) : g.length,
      dicom: declaredDicom !== '' ? Number(declaredDicom)
        : g.filter(function (x) { return x.kind === 'dicom'; }).length,
      files: declaredFiles !== '' ? Number(declaredFiles)
        : g.filter(function (x) { return x.kind !== 'dicom'; }).length
    };
  }
  function imageCount(study, gallery) {
    if (Array.isArray(gallery)) {
      return gallery.filter(function (g) {
        return g && (g.kind === 'image' || g.kind === 'dicom');
      }).length;
    }
    var c = galleryCounts(study, []);
    return c.declared ? Number(c.total || 0) : null;
  }
  function hasNoImage(study, gallery) {
    var lc = lifecycle(study);
    if (['acquired', 'submitted', 'reporting', 'signed', 'amended'].indexOf(lc) < 0) return false;
    return imageCount(study, gallery) === 0;
  }
  function noImageBadge(study, gallery) {
    if (!hasNoImage(study, gallery)) return '';
    return '<span class="lc-badge lc-badge--no-image" data-no-image-badge="1" ' +
      'title="No image or DICOM is attached to this study">⚠ No image attached</span>';
  }
  function noImageBanner(study, gallery, message) {
    if (!hasNoImage(study, gallery)) return '';
    return '<div class="lc-no-image-banner" data-no-image-banner="1" role="alert">' +
      '<strong>⚠ No image attached</strong><span>' +
      esc(message || 'This study has no image or DICOM attached. Images are optional, but check before continuing.') +
      '</span></div>';
  }
  function confirmNoImage(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var old = document.getElementById('lcNoImageConfirm');
      if (old) old.remove();
      var wrap = document.createElement('div');
      wrap.id = 'lcNoImageConfirm';
      wrap.className = 'lc-no-image-overlay';
      wrap.innerHTML =
        '<div class="lc-no-image-dialog" role="alertdialog" aria-modal="true" aria-labelledby="lcNoImageTitle">' +
        '<h3 id="lcNoImageTitle">⚠ No image attached</h3>' +
        '<p>' + esc(opts.message || 'No image or DICOM is attached to this study. Images are optional. You can upload/request an image first, or continue without one.') + '</p>' +
        '<label class="lc-no-image-reason">Reason (optional)' +
        '<input type="text" id="lcNoImageReason" maxlength="300" placeholder="e.g. Image on film / machine export unavailable"></label>' +
        '<div class="lc-no-image-actions">' +
        (opts.uploadLabel ? '<button type="button" class="lc-btn" data-no-image-upload>' + esc(opts.uploadLabel) + '</button>' : '') +
        '<button type="button" class="lc-btn" data-no-image-cancel>Cancel</button>' +
        '<button type="button" class="lc-btn lc-btn--primary" data-no-image-continue>' +
        esc(opts.continueLabel || 'Continue without image') + '</button></div></div>';
      document.body.appendChild(wrap);
      function done(value) { wrap.remove(); resolve(value); }
      wrap.querySelector('[data-no-image-cancel]').addEventListener('click', function () { done(null); });
      wrap.querySelector('[data-no-image-continue]').addEventListener('click', function () {
        done({ acknowledged: true,
          reason: (wrap.querySelector('#lcNoImageReason').value || '').trim() });
      });
      var up = wrap.querySelector('[data-no-image-upload]');
      if (up) up.addEventListener('click', function () {
        done(null);
        if (opts.onUpload) opts.onUpload();
      });
      wrap.addEventListener('click', function (e) { if (e.target === wrap) done(null); });
      var cont = wrap.querySelector('[data-no-image-continue]');
      if (cont) cont.focus();
    });
  }
  function countsBadge(study) {
    var c = galleryCounts(study, []);
    if (!c.declared) return '';
    var bits = [];
    if (c.files) bits.push(c.files + ' image' + (c.files === 1 ? '' : 's'));
    if (c.dicom) bits.push(c.dicom + ' DICOM');
    if (!bits.length && c.total) bits.push(c.total + ' image' + (c.total === 1 ? '' : 's'));
    if (bits.length) {
      return '<span class="lc-badge lc-badge--routine" title="Images on this study">' + esc(bits.join(' · ')) + '</span>';
    }
    return hasNoImage(study) ? noImageBadge(study)
      : '<span class="lc-badge lc-badge--routine" title="No images yet">No images</span>';
  }
  function kindBadge(item) {
    if (!item) return '';
    if (item.kind === 'dicom') {
      return item.metadataOnly
        ? '<span class="lc-badge lc-badge--safety-part" title="' +
          esc(item.reason || 'Compressed DICOM — metadata only, pixels cannot be viewed') +
          '">DICOM · metadata only</span>'
        : '<span class="lc-badge lc-status--submitted">DICOM</span>';
    }
    if (item.kind === 'video') return '<span class="lc-badge lc-badge--routine">Video</span>';
    if (item.kind === 'document') return '<span class="lc-badge lc-badge--routine">Document</span>';
    return '<span class="lc-badge lc-badge--routine">' +
      esc(/png/i.test(item.mimeType + item.filename) ? 'PNG' : 'JPEG') + '</span>';
  }
  function priorsFrom(detail, studyId) {
    var d = detail || {}, study = d.study || d;
    var list = asArray(d.priors || d.priorStudies || d.previousStudies ||
      study.priors || study.priorStudies || study.previousStudies);
    return list.filter(function (p) { return p && String(p.id || p.studyId) !== String(studyId || ''); });
  }
  function fetchPriors(detail, study) {
    var embedded = priorsFrom(detail, study && study.id);
    if (embedded.length || !study || !study.patientId || !window.lcApiGetPatientImaging) {
      return Promise.resolve(embedded);
    }
    return window.lcApiGetPatientImaging(study.patientId)
      .then(function (rows) {
        return asArray(rows).filter(function (r) { return String(r.id) !== String(study.id); });
      })
      .catch(function () { return []; });
  }
  function dicomLink(studyId, instanceId) {
    var q = [];
    if (studyId) q.push('studyId=' + encodeURIComponent(studyId));
    if (instanceId) q.push('instanceId=' + encodeURIComponent(instanceId));
    return 'dicom-viewer.html' + (q.length ? '?' + q.join('&') : '');
  }

  /* ---------- measurements (per DICOM instance) ---------- */
  function measurementsPath(instanceId) {
    return '/dicom/instances/' + encodeURIComponent(instanceId) + '/measurements';
  }
  function normalizeMeasurement(m) {
    if (!m || typeof m !== 'object') return null;
    var geom = (m.geometry && typeof m.geometry === 'object') ? m.geometry : {};
    var pts = m.points || geom.points || m.coordinates || [];
    if (!pts.length && (m.start || m.end)) pts = [m.start, m.end];
    if (!pts.length && m.x1 != null) {
      pts = [{ x: m.x1, y: m.y1 }, { x: m.x2, y: m.y2 }];
    }
    return {
      id: m.id || m.measurementId || '',
      label: first(m.label, m.name, 'Distance'),
      type: first(m.type, m.kind, 'distance'),
      value: m.value != null ? Number(m.value)
        : (m.distanceMm != null ? Number(m.distanceMm)
        : (m.lengthMm != null ? Number(m.lengthMm) : null)),
      unit: first(m.unit, 'mm'),
      points: pts.map(function (p) {
        return { x: Number(p && (p.x != null ? p.x : p.col)),
                 y: Number(p && (p.y != null ? p.y : p.row)) };
      }).filter(function (p) { return isFinite(p.x) && isFinite(p.y); }),
      text: first(m.text, geom.text),
      geometry: geom,
      authorId: m.authorId || null,
      createdByName: first(m.createdByName, m.authorName, m.createdBy, m.measuredByName),
      createdAt: first(m.createdAt, m.measuredAt),
      raw: m
    };
  }
  function getMeasurements(instanceId) {
    return window.lcApiFetch(measurementsPath(instanceId)).then(function (data) {
      return asArray(data).map(normalizeMeasurement).filter(Boolean);
    });
  }
  function saveMeasurement(instanceId, m) {
    var pts = (m.points || []).map(function (p) {
      return { x: p.x, y: p.y, col: p.x, row: p.y };
    });
    return window.lcApiFetch(measurementsPath(instanceId), {
      method: 'POST',
      body: JSON.stringify({
        label: m.label || 'Distance', type: m.type || 'distance', kind: m.type || 'distance',
        value: m.value, distanceMm: m.unit === 'mm' ? m.value : undefined,
        lengthMm: m.unit === 'mm' ? m.value : undefined, unit: m.unit || 'mm',
        points: pts, geometry: { points: pts, text: m.text || undefined },
        text: m.text || undefined, start: pts[0] || null, end: pts[1] || null,
        pixelSpacing: m.pixelSpacing || undefined
      })
    }).then(function (data) {
      return normalizeMeasurement((data && (data.measurement || data)) || {}) ||
        normalizeMeasurement(Object.assign({}, m, { id: (data && data.id) || '' }));
    });
  }
  function updateMeasurement(instanceId, measurementId, m) {
    var pts = (m.points || []).map(function (p) { return { x: p.x, y: p.y }; });
    return window.lcApiFetch(measurementsPath(instanceId) + '/' +
      encodeURIComponent(measurementId), {
      method: 'PUT',
      body: JSON.stringify({ label: m.label, kind: m.type || m.kind, type: m.type || m.kind,
        value: m.value, unit: m.unit, points: pts,
        geometry: { points: pts, text: m.text || undefined }, text: m.text || undefined })
    }).then(function (data) { return normalizeMeasurement(data || {}); });
  }
  function deleteMeasurement(instanceId, measurementId) {
    return window.lcApiFetch(measurementsPath(instanceId) + '/' +
      encodeURIComponent(measurementId), { method: 'DELETE' });
  }

  /* ---------- claim / assign ---------- */
  function claimStudy(studyId) {
    return window.lcApiFetch('/dicom/studies/' + encodeURIComponent(studyId) + '/claim',
      { method: 'POST', body: '{}' });
  }
  function assignStudy(studyId, staffId) {
    return window.lcApiFetch('/dicom/studies/' + encodeURIComponent(studyId) + '/assign',
      { method: 'POST', body: JSON.stringify({ staffId: staffId || null }) });
  }
  function assignedName(s) {
    return first(s && s.assignedToName, s && s.assignedName,
      s && s.claimedByName, s && s.reportingByName);
  }
  function assignedId(s) {
    return first(s && s.assignedToId, s && s.assignedId, s && s.claimedById);
  }

  /* ---------- DICOM upload linked to a study (progress + honest errors) ---------- */
  function uploadDicom(studyId, file, onProgress) {
    return new Promise(function (resolve, reject) {
      if (!navigator.onLine) {
        var off = new Error('You are offline — the file was not uploaded. Reconnect and retry.');
        off.offline = true; return reject(off);
      }
      var xhr = new XMLHttpRequest();
      xhr.open('POST', (window.LABCORE_API_BASE || '/api') + '/dicom/upload');
      xhr.setRequestHeader('x-csrf-token', window.lcCsrfToken ? window.lcCsrfToken() : '');
      xhr.withCredentials = true;
      if (onProgress && xhr.upload) {
        xhr.upload.onprogress = function (e) {
          if (e.lengthComputable) onProgress(e.loaded / e.total);
        };
      }
      xhr.onload = function () {
        var data = null;
        try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300) return resolve(data);
        var err = new Error((data && (data.message || data.error)) || ('HTTP ' + xhr.status));
        err.status = xhr.status; err.data = data;
        reject(err);
      };
      xhr.onerror = function () {
        var err = new Error('Network error — the file was not saved. Check the connection and retry.');
        err.offline = true; reject(err);
      };
      var form = new FormData();
      form.append('file', file);
      if (studyId) form.append('studyId', studyId);
      xhr.send(form);
    });
  }
  function isDicomFile(file) {
    return !!file && (/\.dcm$/i.test(file.name || '') ||
      /dicom/i.test(file.type || ''));
  }

  /* ---------- auto-refresh: poll while visible + on focus/online ---------- */
  function autoRefresh(fn, ms) {
    var running = false, stopped = false;
    function run() {
      if (stopped || running || document.hidden) return;
      running = true;
      var done = function () { running = false; };
      try {
        var p = fn();
        if (p && p.then) p.then(done, done); else done();
      } catch (e) { done(); }
    }
    var timer = setInterval(run, ms || 30000);
    function onVis() { if (!document.hidden) run(); }
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', run);
    window.addEventListener('online', run);
    return function stop() {
      stopped = true; clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', run);
      window.removeEventListener('online', run);
    };
  }
  /* Signature of everything a background refresh could change, so pages
     only re-render (and never wipe typing) when something really moved. */
  function detailSignature(detail, gallery) {
    var d = detail || {}, s = d.study || d;
    var r = currentReport(s, d.reports);
    return [lifecycle(s, d.reports), s.status || '', s.updatedAt || '',
      assignedId(s), (gallery || []).map(function (g) { return g.key; }).join(','),
      r ? [r.id || '', r.version || '', r.signedAt || '', r.writtenAt || ''].join(':') : ''
    ].join('|');
  }

  window.LcImagingSync = {
    esc: esc, first: first, asArray: asArray, role: role, user: user,
    LABELS: LABELS, lifecycle: lifecycle, lifecycleLabel: lifecycleLabel,
    badgeHtml: badgeHtml, counts: counts, isFinal: isFinal, canAcquire: canAcquire,
    reportState: reportState, currentReport: currentReport,
    galleryFrom: galleryFrom, imageGallery: imageGallery, fetchGallery: fetchGallery,
    galleryCounts: galleryCounts, countsBadge: countsBadge, kindBadge: kindBadge,
    imageCount: imageCount, hasNoImage: hasNoImage, noImageBadge: noImageBadge,
    noImageBanner: noImageBanner, confirmNoImage: confirmNoImage,
    normalizeItem: normalizeItem, priorsFrom: priorsFrom, fetchPriors: fetchPriors,
    dicomLink: dicomLink, absUrl: absUrl,
    getMeasurements: getMeasurements, saveMeasurement: saveMeasurement,
    deleteMeasurement: deleteMeasurement, updateMeasurement: updateMeasurement,
    normalizeMeasurement: normalizeMeasurement,
    claimStudy: claimStudy, assignStudy: assignStudy,
    assignedName: assignedName, assignedId: assignedId,
    uploadDicom: uploadDicom, isDicomFile: isDicomFile,
    autoRefresh: autoRefresh, detailSignature: detailSignature
  };
  // Convenience alias used by older page code paths.
  if (window.LcImaging && !window.LcImaging.lifecycle) {
    window.LcImaging.lifecycle = lifecycle;
    window.LcImaging.lifecycleLabel = lifecycleLabel;
  }
})();
