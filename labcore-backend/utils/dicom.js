// utils/dicom.js — minimal pure-JS DICOM reader/writer (v7 bundle 3).
//
// Supported for pixel rendering: Explicit VR Little Endian
// (1.2.840.10008.1.2.1), uncompressed, single frame, MONOCHROME1/2,
// 8- or 16-bit allocated, SamplesPerPixel 1. Anything else (JPEG/JPEG-LS/
// JPEG2000/RLE transfer syntaxes, Implicit VR, Big Endian) still parses
// file-meta + dataset metadata where possible and reports
// supported=false with a plain-language reason — never a crash.
//
// buildSyntheticDicom() writes a valid Explicit VR LE file with a drawn
// test pattern; used by the demo endpoint and the tests. Synthetic only.
'use strict';

const SUPPORTED_TS = '1.2.840.10008.1.2.1'; // Explicit VR Little Endian
const IMPLICIT_VR_LE = '1.2.840.10008.1.2';

const TAGS = {
  '0002,0010': 'transferSyntaxUID',
  '0008,0016': 'sopClassUID',
  '0008,0018': 'sopInstanceUID',
  '0008,0020': 'studyDate',
  '0008,0060': 'modality',
  '0008,1030': 'studyDescription',
  '0008,103e': 'seriesDescription',
  '0010,0010': 'patientName',
  '0010,0020': 'patientId',
  '0018,0050': 'sliceThickness',
  '0020,000d': 'studyInstanceUID',
  '0020,000e': 'seriesInstanceUID',
  '0020,0011': 'seriesNumber',
  '0020,0013': 'instanceNumber',
  '0028,0002': 'samplesPerPixel',
  '0028,0004': 'photometricInterpretation',
  '0028,0010': 'rows',
  '0028,0011': 'columns',
  '0028,0030': 'pixelSpacing',
  '0028,0100': 'bitsAllocated',
  '0028,0101': 'bitsStored',
  '0028,0103': 'pixelRepresentation',
  '0028,1050': 'windowCenter',
  '0028,1051': 'windowWidth',
  '0028,1052': 'rescaleIntercept',
  '0028,1053': 'rescaleSlope',
  '7fe0,0010': 'pixelData'
};

const LONG_VRS = new Set(['OB', 'OW', 'OF', 'SQ', 'UC', 'UN', 'UR', 'UT']);

function tagKey(group, elem) {
  return group.toString(16).padStart(4, '0') + ',' + elem.toString(16).padStart(4, '0');
}

function readValue(buf, vr, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  if (vr === 'US' || vr === 'SS') {
    return length >= 2 ? (vr === 'US' ? slice.readUInt16LE(0) : slice.readInt16LE(0)) : null;
  }
  if (vr === 'UL' || vr === 'SL') {
    return length >= 4 ? (vr === 'UL' ? slice.readUInt32LE(0) : slice.readInt32LE(0)) : null;
  }
  if (vr === 'FL') return length >= 4 ? slice.readFloatLE(0) : null;
  if (vr === 'FD') return length >= 8 ? slice.readDoubleLE(0) : null;
  // String VRs (UI, LO, SH, PN, DA, DS, IS, CS, ...): trim padding.
  return slice.toString('latin1').replace(/[\0 ]+$/, '').trim();
}

function toNumber(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).split('\\')[0]);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse a DICOM buffer.
 * Returns { ok, supported, reason, transferSyntax, meta:{...},
 *           pixelData: { offset, length } | null }
 * meta values are numbers where the tag is numeric.
 */
function parseDicom(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 132 || buf.toString('latin1', 128, 132) !== 'DICM') {
    return { ok: false, supported: false, reason: 'Not a DICOM file (DICM preamble missing)',
      transferSyntax: null, meta: {}, pixelData: null };
  }
  const meta = {};
  let pixelData = null;
  let offset = 132;
  let explicit = true; // file meta (group 0002) is always Explicit VR LE

  while (offset + 8 <= buf.length) {
    const group = buf.readUInt16LE(offset);
    const elem = buf.readUInt16LE(offset + 2);
    const key = tagKey(group, elem);
    let vr = null;
    let length;
    let headerLen;
    if (explicit) {
      vr = buf.toString('latin1', offset + 4, offset + 6);
      if (!/^[A-Z][A-Z]$/.test(vr)) break; // cannot trust further parsing
      if (LONG_VRS.has(vr)) {
        if (offset + 12 > buf.length) break;
        length = buf.readUInt32LE(offset + 8);
        headerLen = 12;
      } else {
        length = buf.readUInt16LE(offset + 6);
        headerLen = 8;
      }
    } else {
      length = buf.readUInt32LE(offset + 4);
      headerLen = 8;
    }
    const valueOffset = offset + headerLen;
    if (length === 0xffffffff) {
      // Undefined length (encapsulated pixel data / sequences): stop here.
      if (key === '7fe0,0010') pixelData = { offset: valueOffset, length: buf.length - valueOffset, encapsulated: true };
      break;
    }
    if (valueOffset + length > buf.length) break; // truncated

    const name = TAGS[key];
    if (key === '7fe0,0010') {
      pixelData = { offset: valueOffset, length };
    } else if (name) {
      meta[name] = readValue(buf, vr || guessVr(key), valueOffset, length);
    }
    offset = valueOffset + length;

    // After file-meta group, switch VR mode per transfer syntax.
    if (group === 0x0002 && offset + 4 <= buf.length && buf.readUInt16LE(offset) !== 0x0002) {
      const ts = String(meta.transferSyntaxUID || '');
      if (ts === IMPLICIT_VR_LE) explicit = false;
      else if (ts !== SUPPORTED_TS) {
        // Compressed / big-endian: metadata beyond this point is not
        // safely readable with this parser. Keep what we have.
        return finish(meta, pixelData, ts,
          'Transfer syntax ' + (ts || 'unknown') + ' is not supported for viewing ' +
          '(only uncompressed Explicit VR Little Endian). Metadata was imported; ' +
          're-export from the modality/PACS as uncompressed to view pixels here.');
      }
    }
    if (key === '7fe0,0010') break; // pixel data is last for our purposes
  }
  return finish(meta, pixelData, String(meta.transferSyntaxUID || SUPPORTED_TS), null);
}

function guessVr(key) {
  // Implicit VR: only used for the handful of tags we read.
  if (['0028,0002', '0028,0010', '0028,0011', '0028,0100', '0028,0101', '0028,0103'].includes(key)) return 'US';
  return 'LO';
}

function finish(meta, pixelData, transferSyntax, unsupportedReason) {
  const m = Object.assign({}, meta);
  ['samplesPerPixel', 'rows', 'columns', 'bitsAllocated', 'bitsStored',
   'pixelRepresentation', 'seriesNumber', 'instanceNumber'].forEach(k => {
    if (m[k] != null) m[k] = toNumber(m[k]);
  });
  ['windowCenter', 'windowWidth', 'rescaleIntercept', 'rescaleSlope', 'sliceThickness'].forEach(k => {
    if (m[k] != null) m[k] = toNumber(m[k]);
  });
  if (m.pixelSpacing != null) {
    const parts = String(m.pixelSpacing).split('\\').map(Number).filter(Number.isFinite);
    m.pixelSpacing = parts.length ? parts : null;
  }
  let reason = unsupportedReason;
  if (!reason) {
    if (transferSyntax === IMPLICIT_VR_LE) {
      reason = 'Implicit VR Little Endian: metadata imported, pixel viewing needs Explicit VR Little Endian.';
    } else if (!pixelData) reason = 'No pixel data element found.';
    else if (pixelData.encapsulated) reason = 'Encapsulated (compressed) pixel data is not supported for viewing.';
    else if (!m.rows || !m.columns) reason = 'Image dimensions (Rows/Columns) missing.';
    else if (![8, 16].includes(m.bitsAllocated)) reason = 'BitsAllocated ' + m.bitsAllocated + ' is not supported (8 or 16 only).';
    else if ((m.samplesPerPixel || 1) !== 1) reason = 'Colour/multi-sample images are not supported for viewing.';
    else if (!['MONOCHROME1', 'MONOCHROME2', undefined, null, ''].includes(m.photometricInterpretation)) {
      reason = 'Photometric interpretation ' + m.photometricInterpretation + ' is not supported.';
    }
  }
  return {
    ok: true,
    supported: !reason,
    reason: reason || null,
    transferSyntax,
    meta: m,
    pixelData
  };
}

/** Decode pixels to a plain Array of numbers (row-major), applying nothing. */
function extractPixels(buf, parsed) {
  if (!parsed || !parsed.supported || !parsed.pixelData) return null;
  const { rows, columns, bitsAllocated, pixelRepresentation } = parsed.meta;
  // Dimension DoS guard: header values are attacker-controlled.
  const bytesPer = bitsAllocated === 8 ? 1 : 2;
  if (!Number.isInteger(rows) || !Number.isInteger(columns) ||
      rows < 1 || columns < 1 || rows > 8192 || columns > 8192 ||
      rows * columns > 64 * 1024 * 1024 ||
      parsed.pixelData.offset + rows * columns * bytesPer > buf.length) {
    throw Object.assign(new Error('DICOM pixel dimensions exceed available data'), { status: 422 });
  }
  const count = rows * columns;
  const out = new Array(count);
  const base = parsed.pixelData.offset;
  if (bitsAllocated === 8) {
    for (let i = 0; i < count; i++) {
      const v = buf[base + i];
      out[i] = pixelRepresentation === 1 && v > 127 ? v - 256 : v;
    }
  } else {
    for (let i = 0; i < count; i++) {
      out[i] = pixelRepresentation === 1
        ? buf.readInt16LE(base + i * 2)
        : buf.readUInt16LE(base + i * 2);
    }
  }
  return out;
}

// ---------- synthetic DICOM writer (demo + tests) ----------
function element(group, elem, vr, valueBuf) {
  const head = Buffer.alloc(LONG_VRS.has(vr) ? 12 : 8);
  head.writeUInt16LE(group, 0);
  head.writeUInt16LE(elem, 2);
  head.write(vr, 4, 'latin1');
  if (LONG_VRS.has(vr)) head.writeUInt32LE(valueBuf.length, 8);
  else head.writeUInt16LE(valueBuf.length, 6);
  return Buffer.concat([head, valueBuf]);
}
function strEl(group, elem, vr, value, padChar) {
  let s = String(value);
  if (s.length % 2) s += padChar || (vr === 'UI' ? '\0' : ' ');
  return element(group, elem, vr, Buffer.from(s, 'latin1'));
}
function usEl(group, elem, value) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(value, 0);
  return element(group, elem, 'US', b);
}

let uidCounter = 0;
function demoUid(suffix) {
  uidCounter++;
  return '1.2.826.0.1.3680043.9.7433.' + Date.now() + '.' + uidCounter + (suffix ? '.' + suffix : '');
}

/**
 * Build a synthetic Explicit VR LE DICOM with a test pattern
 * (gradient + bright circle + crosshair). Fictional patient only.
 */
function buildSyntheticDicom(opts) {
  opts = opts || {};
  const rows = opts.rows || 128;
  const columns = opts.columns || 128;
  const bitsAllocated = opts.bitsAllocated || 16;
  const studyUID = opts.studyInstanceUID || demoUid('1');
  const seriesUID = opts.seriesInstanceUID || demoUid('2');
  const sopUID = opts.sopInstanceUID || demoUid('3');
  const transferSyntax = opts.transferSyntax || SUPPORTED_TS;

  const maxVal = bitsAllocated === 8 ? 255 : 4095;
  const pixels = Buffer.alloc(rows * columns * (bitsAllocated / 8));
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      let v = Math.round((x / columns) * maxVal * 0.55 + (y / rows) * maxVal * 0.2);
      const dx = x - columns / 2;
      const dy = y - rows / 2;
      if (Math.sqrt(dx * dx + dy * dy) < Math.min(rows, columns) * 0.28) v = Math.round(maxVal * 0.92);
      if (x === Math.floor(columns / 2) || y === Math.floor(rows / 2)) v = maxVal;
      const i = y * columns + x;
      if (bitsAllocated === 8) pixels[i] = Math.min(255, v);
      else pixels.writeUInt16LE(Math.min(65535, v), i * 2);
    }
  }

  const metaElements = Buffer.concat([
    strEl(0x0002, 0x0001, 'OB', '\x00\x01'),
    strEl(0x0002, 0x0002, 'UI', '1.2.840.10008.5.1.4.1.1.2'), // CT Image Storage (demo)
    strEl(0x0002, 0x0003, 'UI', sopUID),
    strEl(0x0002, 0x0010, 'UI', transferSyntax),
    strEl(0x0002, 0x0012, 'UI', '1.2.826.0.1.3680043.9.7433')
  ]);
  const metaLength = Buffer.alloc(4);
  metaLength.writeUInt32LE(metaElements.length, 0);

  const dataset = Buffer.concat([
    strEl(0x0008, 0x0016, 'UI', '1.2.840.10008.5.1.4.1.1.2'),
    strEl(0x0008, 0x0018, 'UI', sopUID),
    strEl(0x0008, 0x0020, 'DA', opts.studyDate || '20261224'),
    strEl(0x0008, 0x0060, 'CS', opts.modality || 'CT'),
    strEl(0x0008, 0x1030, 'LO', opts.studyDescription || 'Synthetic demo study'),
    strEl(0x0008, 0x103e, 'LO', opts.seriesDescription || 'Synthetic demo series'),
    strEl(0x0010, 0x0010, 'PN', opts.patientName || 'Demo^Patient'),
    strEl(0x0010, 0x0020, 'LO', opts.patientId || 'DEMO-PATIENT'),
    strEl(0x0020, 0x000d, 'UI', studyUID),
    strEl(0x0020, 0x000e, 'UI', seriesUID),
    strEl(0x0020, 0x0011, 'IS', String(opts.seriesNumber || 1)),
    strEl(0x0020, 0x0013, 'IS', String(opts.instanceNumber || 1)),
    usEl(0x0028, 0x0002, 1),
    strEl(0x0028, 0x0004, 'CS', opts.photometricInterpretation || 'MONOCHROME2'),
    usEl(0x0028, 0x0010, rows),
    usEl(0x0028, 0x0011, columns),
    strEl(0x0028, 0x0030, 'DS', opts.pixelSpacing || '0.5\\0.5'),
    usEl(0x0028, 0x0100, bitsAllocated),
    usEl(0x0028, 0x0101, bitsAllocated === 8 ? 8 : 12),
    usEl(0x0028, 0x0102, bitsAllocated === 8 ? 7 : 11),
    usEl(0x0028, 0x0103, 0),
    strEl(0x0028, 0x1050, 'DS', String(opts.windowCenter != null ? opts.windowCenter : Math.round(maxVal / 2))),
    strEl(0x0028, 0x1051, 'DS', String(opts.windowWidth != null ? opts.windowWidth : maxVal)),
    element(0x7fe0, 0x0010, bitsAllocated === 8 ? 'OB' : 'OW', pixels)
  ]);

  const preamble = Buffer.alloc(132, 0);
  preamble.write('DICM', 128, 'latin1');
  return Buffer.concat([
    preamble,
    element(0x0002, 0x0000, 'UL', metaLength),
    metaElements,
    dataset
  ]);
}

module.exports = { parseDicom, extractPixels, buildSyntheticDicom, SUPPORTED_TS };
