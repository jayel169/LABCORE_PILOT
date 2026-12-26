// utils/dicom.js — DICOM reader/writer (v7; compressed decoding v8.9.1).
//
// v8.9.1 root-cause fix: compressed datasets are still Explicit VR Little
// Endian at the dataset level — only the Pixel Data element is
// encapsulated. The old parser bailed out right after the file-meta group
// for any non-uncompressed transfer syntax, so it never read Rows/Columns
// or located the encapsulated Pixel Data, and reported the misleading
// "No pixel data element found" for perfectly valid compressed files
// (e.g. Saga/IDC NLST CT, JPEG 2000). Now the dataset is walked for every
// syntax, encapsulated fragments are located, and pixels are decoded:
//   uncompressed Explicit/Implicit VR LE, Explicit VR BE, Deflated
//   JPEG Baseline/Extended (.4.50/.51)  — jpeg-js (BSD-3)
//   JPEG Lossless (.4.57/.70)           — jpeg-lossless-decoder-js (MIT)
//   JPEG-LS (.4.80/.81)                 — CharLS WASM (BSD-3/MIT wrapper)
//   JPEG 2000 (.4.90/.91)               — OpenJPEG WASM (BSD-2/MIT wrapper)
//   RLE Lossless (.2.5)                 — built-in PackBits decoder
// Anything else reports supported=false with the real syntax name.
'use strict';

const zlib = require('zlib');

const SUPPORTED_TS = '1.2.840.10008.1.2.1'; // Explicit VR Little Endian
const IMPLICIT_VR_LE = '1.2.840.10008.1.2';

const TS_INFO = {
  '1.2.840.10008.1.2': { name: 'Implicit VR Little Endian (uncompressed)', codec: 'native' },
  '1.2.840.10008.1.2.1': { name: 'Explicit VR Little Endian (uncompressed)', codec: 'native' },
  '1.2.840.10008.1.2.1.99': { name: 'Deflated Explicit VR Little Endian', codec: 'deflated' },
  '1.2.840.10008.1.2.2': { name: 'Explicit VR Big Endian (uncompressed)', codec: 'native-be' },
  '1.2.840.10008.1.2.4.50': { name: 'JPEG Baseline (Process 1)', codec: 'jpeg' },
  '1.2.840.10008.1.2.4.51': { name: 'JPEG Extended (Process 2 & 4)', codec: 'jpeg' },
  '1.2.840.10008.1.2.4.57': { name: 'JPEG Lossless (Process 14)', codec: 'jpeg-lossless' },
  '1.2.840.10008.1.2.4.70': { name: 'JPEG Lossless (Process 14, Selection 1)', codec: 'jpeg-lossless' },
  '1.2.840.10008.1.2.4.80': { name: 'JPEG-LS Lossless', codec: 'jpeg-ls' },
  '1.2.840.10008.1.2.4.81': { name: 'JPEG-LS Near-Lossless', codec: 'jpeg-ls' },
  '1.2.840.10008.1.2.4.90': { name: 'JPEG 2000 Lossless', codec: 'jpeg2000' },
  '1.2.840.10008.1.2.4.91': { name: 'JPEG 2000', codec: 'jpeg2000' },
  '1.2.840.10008.1.2.5': { name: 'RLE Lossless', codec: 'rle' }
};
function transferSyntaxName(uid) {
  const info = TS_INFO[String(uid || '')];
  return info ? info.name : 'Transfer syntax ' + (uid || 'unknown');
}
function codecFor(uid) {
  const info = TS_INFO[String(uid || '')];
  return info ? info.codec : null;
}
const DECODER_PACKAGES = {
  jpeg: 'jpeg-js', 'jpeg-lossless': 'jpeg-lossless-decoder-js',
  'jpeg-ls': '@cornerstonejs/codec-charls', jpeg2000: '@cornerstonejs/codec-openjpeg',
  jpeg12: '@cornerstonejs/codec-libjpeg-turbo-12bit'
};
function decoderAvailable(codec) {
  const pkg = DECODER_PACKAGES[codec];
  if (!pkg) return true;
  try { require.resolve(pkg); return true; } catch (e) { return false; }
}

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
  '0028,0006': 'planarConfiguration',
  '0028,0008': 'numberOfFrames',
  '0028,0010': 'rows',
  '0028,0011': 'columns',
  '0028,0030': 'pixelSpacing',
  '0028,0100': 'bitsAllocated',
  '0028,0101': 'bitsStored',
  '0028,0102': 'highBit',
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

function readValue(buf, vr, offset, length, bigEndian) {
  const slice = buf.subarray(offset, offset + length);
  if (vr === 'US' || vr === 'SS') {
    if (length < 2) return null;
    return bigEndian
      ? (vr === 'US' ? slice.readUInt16BE(0) : slice.readInt16BE(0))
      : (vr === 'US' ? slice.readUInt16LE(0) : slice.readInt16LE(0));
  }
  if (vr === 'UL' || vr === 'SL') {
    if (length < 4) return null;
    return bigEndian
      ? (vr === 'UL' ? slice.readUInt32BE(0) : slice.readInt32BE(0))
      : (vr === 'UL' ? slice.readUInt32LE(0) : slice.readInt32LE(0));
  }
  if (vr === 'FL') return length >= 4 ? (bigEndian ? slice.readFloatBE(0) : slice.readFloatLE(0)) : null;
  if (vr === 'FD') return length >= 8 ? (bigEndian ? slice.readDoubleBE(0) : slice.readDoubleLE(0)) : null;
  return slice.toString('latin1').replace(/[\0 ]+$/, '').trim();
}

function toNumber(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).split('\\')[0]);
  return Number.isFinite(n) ? n : null;
}

// Skip an undefined-length value (sequence): items (FFFE,E000) with defined
// or undefined length, terminated by Sequence Delimitation (FFFE,E0DD).
// Returns offset just past the delimitation item, or buf.length.
function skipUndefinedLength(buf, offset, bigEndian) {
  const u16 = o => bigEndian ? buf.readUInt16BE(o) : buf.readUInt16LE(o);
  const u32 = o => bigEndian ? buf.readUInt32BE(o) : buf.readUInt32LE(o);
  let pos = offset;
  while (pos + 8 <= buf.length) {
    const group = u16(pos); const elem = u16(pos + 2);
    const length = u32(pos + 4);
    if (group === 0xfffe && elem === 0xe0dd) return pos + 8;
    if (group === 0xfffe && elem === 0xe000) {
      if (length === 0xffffffff) {
        // Undefined-length item: scan elements until Item Delimitation,
        // recursing into nested undefined-length sequences.
        pos += 8;
        while (pos + 8 <= buf.length) {
          const g2 = u16(pos); const e2 = u16(pos + 2);
          if (g2 === 0xfffe && e2 === 0xe00d) { pos += 8; break; }
          if (g2 === 0xfffe && e2 === 0xe0dd) break;
          const vr = buf.toString('latin1', pos + 4, pos + 6);
          let len; let head;
          if (/^[A-Z][A-Z]$/.test(vr) && !bigEndian) {
            if (LONG_VRS.has(vr)) { len = u32(pos + 8); head = 12; }
            else { len = u16(pos + 6); head = 8; }
          } else { len = u32(pos + 4); head = 8; }
          if (len === 0xffffffff) pos = skipUndefinedLength(buf, pos + head, bigEndian);
          else pos += head + len;
        }
      } else {
        pos += 8 + length;
      }
      continue;
    }
    break; // unexpected tag: stop rather than guess
  }
  return pos;
}

// Parse encapsulated Pixel Data value: Basic Offset Table item first,
// then fragment items, then Sequence Delimitation.
function parseEncapsulated(buf, offset, bigEndian) {
  const u16 = o => bigEndian ? buf.readUInt16BE(o) : buf.readUInt16LE(o);
  const u32 = o => bigEndian ? buf.readUInt32BE(o) : buf.readUInt32LE(o);
  const fragments = [];
  let basicOffsets = [];
  let pos = offset;
  let first = true;
  while (pos + 8 <= buf.length) {
    const group = u16(pos); const elem = u16(pos + 2);
    const length = u32(pos + 4);
    if (group === 0xfffe && elem === 0xe0dd) { pos += 8; break; }
    if (group !== 0xfffe || elem !== 0xe000 || length === 0xffffffff) break;
    const start = pos + 8;
    if (start + length > buf.length) break;
    if (first) {
      for (let i = 0; i + 4 <= length; i += 4) basicOffsets.push(u32(start + i));
      first = false;
    } else {
      fragments.push({ offset: start, length });
    }
    pos = start + length;
  }
  return { offset, length: pos - offset, encapsulated: true, fragments, basicOffsets };
}

// Walk a dataset. mode: 'explicit-le' | 'implicit-le' | 'explicit-be'
function walkDataset(buf, start, mode, meta) {
  const bigEndian = mode === 'explicit-be';
  const explicit = mode !== 'implicit-le';
  const u16 = o => bigEndian ? buf.readUInt16BE(o) : buf.readUInt16LE(o);
  const u32 = o => bigEndian ? buf.readUInt32BE(o) : buf.readUInt32LE(o);
  let pixelData = null;
  let offset = start;
  while (offset + 8 <= buf.length) {
    const group = u16(offset);
    const elem = u16(offset + 2);
    if (group === 0xfffe) break; // delimitation at dataset level
    const key = tagKey(group, elem);
    let vr = null; let length; let headerLen;
    if (explicit) {
      vr = buf.toString('latin1', offset + 4, offset + 6);
      if (!/^[A-Z][A-Z]$/.test(vr)) break;
      if (LONG_VRS.has(vr)) {
        if (offset + 12 > buf.length) break;
        length = u32(offset + 8); headerLen = 12;
      } else {
        length = u16(offset + 6); headerLen = 8;
      }
    } else {
      length = u32(offset + 4); headerLen = 8;
      vr = guessVr(key);
    }
    const valueOffset = offset + headerLen;
    if (length === 0xffffffff) {
      if (key === '7fe0,0010') {
        pixelData = parseEncapsulated(buf, valueOffset, bigEndian);
        break;
      }
      offset = skipUndefinedLength(buf, valueOffset, bigEndian);
      continue;
    }
    if (valueOffset + length > buf.length) break;
    if (key === '7fe0,0010') {
      pixelData = { offset: valueOffset, length, encapsulated: false };
      break;
    }
    const name = TAGS[key];
    if (name && vr !== 'SQ') meta[name] = readValue(buf, vr, valueOffset, length, bigEndian);
    offset = valueOffset + length;
  }
  return pixelData;
}

/**
 * Parse a DICOM buffer.
 * Returns { ok, supported, reason, transferSyntax, transferSyntaxName,
 *           codec, meta:{...}, pixelData }
 */
function parseDicom(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 132 || buf.toString('latin1', 128, 132) !== 'DICM') {
    return { ok: false, supported: false, reason: 'Not a DICOM file (DICM preamble missing)',
      transferSyntax: null, transferSyntaxName: null, codec: null, meta: {}, pixelData: null };
  }
  const meta = {};
  // File meta (group 0002) is always Explicit VR Little Endian.
  let offset = 132;
  while (offset + 8 <= buf.length) {
    const group = buf.readUInt16LE(offset);
    if (group !== 0x0002) break;
    const elem = buf.readUInt16LE(offset + 2);
    const vr = buf.toString('latin1', offset + 4, offset + 6);
    if (!/^[A-Z][A-Z]$/.test(vr)) break;
    let length; let headerLen;
    if (LONG_VRS.has(vr)) { length = buf.readUInt32LE(offset + 8); headerLen = 12; }
    else { length = buf.readUInt16LE(offset + 6); headerLen = 8; }
    const name = TAGS[tagKey(group, elem)];
    if (name && offset + headerLen + length <= buf.length) {
      meta[name] = readValue(buf, vr, offset + headerLen, length, false);
    }
    offset += headerLen + length;
  }
  const ts = String(meta.transferSyntaxUID || SUPPORTED_TS);
  const codec = codecFor(ts);
  let pixelData = null;
  let datasetBuffer = null;
  if (codec === 'deflated') {
    try {
      datasetBuffer = zlib.inflateRawSync(buf.subarray(offset),
        { maxOutputLength: 512 * 1024 * 1024 });
      pixelData = walkDataset(datasetBuffer, 0, 'explicit-le', meta);
    } catch (e) {
      return finish(meta, null, ts, 'Deflated dataset could not be inflated: ' + e.message);
    }
  } else {
    const mode = ts === IMPLICIT_VR_LE ? 'implicit-le'
      : codec === 'native-be' ? 'explicit-be' : 'explicit-le';
    pixelData = walkDataset(buf, offset, mode, meta);
  }
  const parsed = finish(meta, pixelData, ts, null);
  if (datasetBuffer) parsed.datasetBuffer = datasetBuffer;
  return parsed;
}

function guessVr(key) {
  if (['0028,0002', '0028,0006', '0028,0010', '0028,0011',
       '0028,0100', '0028,0101', '0028,0102', '0028,0103'].includes(key)) return 'US';
  return 'LO';
}

function finish(meta, pixelData, transferSyntax, forcedReason) {
  const m = Object.assign({}, meta);
  ['samplesPerPixel', 'rows', 'columns', 'bitsAllocated', 'bitsStored', 'highBit',
   'pixelRepresentation', 'seriesNumber', 'instanceNumber',
   'planarConfiguration', 'numberOfFrames'].forEach(k => {
    if (m[k] != null) m[k] = toNumber(m[k]);
  });
  ['windowCenter', 'windowWidth', 'rescaleIntercept', 'rescaleSlope', 'sliceThickness'].forEach(k => {
    if (m[k] != null) m[k] = toNumber(m[k]);
  });
  if (m.pixelSpacing != null) {
    const parts = String(m.pixelSpacing).split('\\').map(Number).filter(Number.isFinite);
    m.pixelSpacing = parts.length ? parts : null;
  }
  const codec = codecFor(transferSyntax);
  const name = transferSyntaxName(transferSyntax);
  let reason = forcedReason;
  if (!reason) {
    if (!codec) {
      reason = name + ' is not supported for viewing in LabCore yet. ' +
        'Metadata was imported; re-export as uncompressed, JPEG, JPEG-LS, ' +
        'JPEG 2000 or RLE to view pixels here.';
    } else if (!decoderAvailable(codec)) {
      reason = name + ' decoder package is not installed on the server.';
    } else if (!pixelData) {
      reason = 'No pixel data element found in this file (' + name + ').';
    } else if (pixelData.encapsulated && !pixelData.fragments.length) {
      reason = 'Encapsulated pixel data has no fragments (' + name + ').';
    } else if (!m.rows || !m.columns) {
      reason = 'Image dimensions (Rows/Columns) missing.';
    } else if (![8, 16].includes(m.bitsAllocated)) {
      reason = 'BitsAllocated ' + m.bitsAllocated + ' is not supported (8 or 16 only).';
    } else if (![1, 3].includes(m.samplesPerPixel || 1)) {
      reason = 'SamplesPerPixel ' + m.samplesPerPixel + ' is not supported (1 or 3 only).';
    } else if (m.photometricInterpretation &&
        !/^(MONOCHROME1|MONOCHROME2|RGB|YBR_FULL|YBR_FULL_422|YBR_PARTIAL_422|PALETTE COLOR)$/
          .test(m.photometricInterpretation)) {
      reason = 'Photometric interpretation ' + m.photometricInterpretation + ' is not supported.';
    }
  }
  return {
    ok: true,
    supported: !reason,
    reason: reason || null,
    transferSyntax,
    transferSyntaxName: name,
    codec,
    meta: m,
    pixelData
  };
}

function guardDimensions(parsed) {
  const { rows, columns } = parsed.meta;
  if (!Number.isInteger(rows) || !Number.isInteger(columns) ||
      rows < 1 || columns < 1 || rows > 16384 || columns > 16384 ||
      rows * columns > 64 * 1024 * 1024) {
    throw Object.assign(new Error('DICOM pixel dimensions exceed safe limits'), { status: 422 });
  }
  return rows * columns;
}

// First-frame encoded bitstream from encapsulated fragments.
function firstFrameBitstream(buf, parsed) {
  const pd = parsed.pixelData;
  const frames = parsed.meta.numberOfFrames || 1;
  let frags = pd.fragments;
  if (frames > 1 && pd.basicOffsets && pd.basicOffsets.length >= 2) {
    // Basic offsets are relative to the first fragment item tag.
    const base = pd.fragments[0].offset - 8;
    const end = base + pd.basicOffsets[1];
    frags = pd.fragments.filter(f => (f.offset - 8) < end);
  } else if (frames > 1 && pd.fragments.length >= frames) {
    frags = [pd.fragments[0]];
  }
  let data = Buffer.concat(frags.map(f => buf.subarray(f.offset, f.offset + f.length)));
  // Trim DICOM even-length padding after JPEG/JPEG-LS/JPEG 2000 EOI (FFD9).
  if (['jpeg', 'jpeg-lossless', 'jpeg-ls', 'jpeg2000'].includes(parsed.codec)) {
    for (let i = data.length - 2; i >= 0; i--) {
      if (data[i] === 0xff && data[i + 1] === 0xd9) { data = data.subarray(0, i + 2); break; }
    }
  }
  return data;
}

function signExtend(values, parsed) {
  const bits = parsed.meta.bitsStored || parsed.meta.bitsAllocated || 16;
  if (parsed.meta.pixelRepresentation !== 1 || bits >= 32) return values;
  const sign = 1 << (bits - 1);
  const mod = 1 << bits;
  for (let i = 0; i < values.length; i++) {
    let v = values[i] & (mod - 1);
    if (v & sign) v -= mod;
    values[i] = v;
  }
  return values;
}

// Colour -> grayscale (luminance) for the monochrome canvas viewer.
// arrangement: 'interleaved' (RGBRGB...) or 'planar' (RRR...GGG...BBB...)
function toGrayscale(values, count, arrangement) {
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    let r; let g; let b;
    if (arrangement === 'planar') {
      r = values[i]; g = values[count + i]; b = values[2 * count + i];
    } else {
      r = values[i * 3]; g = values[i * 3 + 1]; b = values[i * 3 + 2];
    }
    out[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  }
  return out;
}

function decodeNative(buf, parsed) {
  const count = guardDimensions(parsed);
  const { bitsAllocated, samplesPerPixel, planarConfiguration } = parsed.meta;
  const spp = samplesPerPixel || 1;
  const src = parsed.datasetBuffer || buf;
  const bytesPer = bitsAllocated === 8 ? 1 : 2;
  const total = count * spp;
  if (parsed.pixelData.offset + total * bytesPer > src.length) {
    throw Object.assign(new Error('DICOM pixel data is truncated'), { status: 422 });
  }
  const bigEndian = parsed.codec === 'native-be';
  const values = new Array(total);
  const base = parsed.pixelData.offset;
  for (let i = 0; i < total; i++) {
    values[i] = bytesPer === 1 ? src[base + i]
      : bigEndian ? src.readUInt16BE(base + i * 2) : src.readUInt16LE(base + i * 2);
  }
  if (spp === 3) return toGrayscale(values, count, planarConfiguration === 1 ? 'planar' : 'interleaved');
  return signExtend(values, parsed);
}

// DICOM RLE: 64-byte header of segment offsets, then PackBits segments,
// one per byte-plane (MSB plane first for 16-bit).
function decodeRle(data, parsed) {
  const count = guardDimensions(parsed);
  const spp = parsed.meta.samplesPerPixel || 1;
  const bytesPer = parsed.meta.bitsAllocated === 8 ? 1 : 2;
  const segments = spp * bytesPer;
  if (data.length < 64) throw Object.assign(new Error('RLE pixel data too short'), { status: 422 });
  const offsets = [];
  for (let i = 0; i < segments; i++) offsets.push(data.readUInt32LE(4 + i * 4));
  const planes = [];
  for (let s = 0; s < segments; s++) {
    const start = offsets[s];
    const end = s + 1 < segments ? offsets[s + 1] : data.length;
    const plane = new Uint8Array(count);
    let src = start; let dst = 0;
    while (src < end && dst < count) {
      const n = data[src++];
      if (n <= 127) {
        const run = n + 1;
        for (let i = 0; i < run && src < end && dst < count; i++) plane[dst++] = data[src++];
      } else if (n >= 129) {
        const run = 257 - n;
        const v = data[src++];
        for (let i = 0; i < run && dst < count; i++) plane[dst++] = v;
      } // 128 = no-op
    }
    planes.push(plane);
  }
  const values = new Array(count * spp);
  for (let sample = 0; sample < spp; sample++) {
    for (let i = 0; i < count; i++) {
      let v = 0;
      for (let b = 0; b < bytesPer; b++) {
        v = (v << 8) | planes[sample * bytesPer + b][i];
      }
      // Colour planes are sample-major; store planar for toGrayscale.
      values[sample * count + i] = v;
    }
  }
  if (spp === 3) return toGrayscale(values, count, 'planar');
  return signExtend(values, parsed);
}

function decodeJpeg(data, parsed) {
  const count = guardDimensions(parsed);
  const jpeg = require('jpeg-js');
  const img = jpeg.decode(data, { useTArray: true, formatAsRGBA: false });
  if (!img || !img.data) throw new Error('JPEG decode failed');
  const spp = parsed.meta.samplesPerPixel || 1;
  if (img.width !== parsed.meta.columns || img.height !== parsed.meta.rows) {
    // Trust the bitstream dimensions over a mismatched header.
    parsed.meta.columns = img.width; parsed.meta.rows = img.height;
  }
  const comps = img.data.length / (img.width * img.height);
  if (comps >= 3) return toGrayscale(Array.from(img.data), img.width * img.height, 'interleaved');
  return signExtend(Array.from(img.data.slice(0, count)), parsed);
}

function decodeJpegLossless(data, parsed) {
  const count = guardDimensions(parsed);
  const { Decoder } = require('jpeg-lossless-decoder-js');
  const out = new Decoder().decompress(
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  const spp = parsed.meta.samplesPerPixel || 1;
  const bytesPer = (parsed.meta.bitsStored || parsed.meta.bitsAllocated) > 8 ? 2 : 1;
  let values;
  if (bytesPer === 2) {
    const u16 = new Uint16Array(out);
    values = Array.from(u16);
  } else {
    values = Array.from(new Uint8Array(out));
  }
  if (spp === 3) return toGrayscale(values, count, 'interleaved');
  return signExtend(values.slice(0, count), parsed);
}

const wasmCache = {};
async function loadWasmCodec(codec) {
  if (!wasmCache[codec]) {
    const pkg = DECODER_PACKAGES[codec];
    const factory = require(pkg);
    const init = typeof factory === 'function' ? factory : factory.default;
    wasmCache[codec] = Promise.resolve()
      .then(() => (typeof init === 'function' ? init() : init))
      .then(mod => mod && mod.default ? mod.default : mod);
  }
  return wasmCache[codec];
}

async function decodeWasm(codec, data, parsed) {
  const count = guardDimensions(parsed);
  const mod = await loadWasmCodec(codec);
  const DecoderClass = codec === 'jpeg2000' ? mod.J2KDecoder
    : codec === 'jpeg12' ? mod.JPEGDecoder : mod.JpegLSDecoder;
  if (!DecoderClass) throw new Error(codec + ' decoder unavailable');
  const decoder = new DecoderClass();
  try {
    const encoded = decoder.getEncodedBuffer(data.length);
    encoded.set(data);
    decoder.decode();
    const info = decoder.getFrameInfo();
    const decoded = decoder.getDecodedBuffer();
    const spp = parsed.meta.samplesPerPixel || 1;
    const bits = (info && (info.bitsPerSample || info.bitsAllocated)) ||
      parsed.meta.bitsStored || parsed.meta.bitsAllocated;
    let values;
    if (bits > 8 || decoded.BYTES_PER_ELEMENT === 2) {
      values = Array.from(decoded instanceof Uint16Array || decoded instanceof Int16Array
        ? decoded
        : new Uint16Array(decoded.buffer, decoded.byteOffset,
            Math.floor(decoded.byteLength / 2)));
    } else {
      values = Array.from(new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength));
    }
    if (info && info.width && info.height) {
      parsed.meta.columns = info.width; parsed.meta.rows = info.height;
    }
    const px = parsed.meta.rows * parsed.meta.columns;
    if (spp === 3 || values.length >= px * 3) {
      const interleave = codec === 'jpeg-ls' && decoder.getInterleaveMode
        ? decoder.getInterleaveMode() : 1;
      // CharLS interleave: 0=none(planar) 1=line 2=sample; OpenJPEG: interleaved.
      return toGrayscale(values, px, interleave === 0 ? 'planar' : 'interleaved');
    }
    return signExtend(values.slice(0, px), parsed);
  } finally {
    if (decoder.delete) decoder.delete();
  }
}

/**
 * Decode pixels to a plain Array of numbers (row-major grayscale).
 * Async because JPEG 2000 / JPEG-LS use WASM decoders.
 */
async function decodePixels(buf, parsed) {
  if (!parsed || !parsed.supported || !parsed.pixelData) return null;
  const codec = parsed.codec;
  if (codec === 'native' || codec === 'native-be' || codec === 'deflated') {
    return decodeNative(buf, parsed);
  }
  const data = firstFrameBitstream(buf, parsed);
  if (codec === 'rle') return decodeRle(data, parsed);
  if (codec === 'jpeg') {
    // JPEG Extended 12-bit: jpeg-js only handles 8-bit; use libjpeg-turbo.
    if ((parsed.meta.bitsStored || 8) > 8) return decodeWasm('jpeg12', data, parsed);
    return decodeJpeg(data, parsed);
  }
  if (codec === 'jpeg-lossless') return decodeJpegLossless(data, parsed);
  if (codec === 'jpeg-ls' || codec === 'jpeg2000') return decodeWasm(codec, data, parsed);
  throw Object.assign(new Error('No decoder for ' + parsed.transferSyntaxName), { status: 422 });
}

/** Synchronous decode for uncompressed/RLE/JPEG; throws for WASM codecs. */
function extractPixels(buf, parsed) {
  if (!parsed || !parsed.supported || !parsed.pixelData) return null;
  if (parsed.codec === 'jpeg-ls' || parsed.codec === 'jpeg2000' ||
      (parsed.codec === 'jpeg' && (parsed.meta.bitsStored || 8) > 8)) {
    throw Object.assign(
      new Error(parsed.transferSyntaxName + ' needs async decodePixels()'), { status: 422 });
  }
  const codec = parsed.codec;
  if (codec === 'native' || codec === 'native-be' || codec === 'deflated') {
    return decodeNative(buf, parsed);
  }
  const data = firstFrameBitstream(buf, parsed);
  if (codec === 'rle') return decodeRle(data, parsed);
  if (codec === 'jpeg') {
    // JPEG Extended 12-bit: jpeg-js only handles 8-bit; use libjpeg-turbo.
    if ((parsed.meta.bitsStored || 8) > 8) return decodeWasm('jpeg12', data, parsed);
    return decodeJpeg(data, parsed);
  }
  if (codec === 'jpeg-lossless') return decodeJpegLossless(data, parsed);
  return null;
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

// Build an encapsulated (compressed-syntax) DICOM around encoded fragments.
// Used by tests to fixture JPEG/RLE files without binary blobs in the repo.
function buildEncapsulatedDicom(opts, fragments) {
  opts = opts || {};
  const base = buildSyntheticDicom(Object.assign({}, opts, {
    transferSyntax: opts.transferSyntax || '1.2.840.10008.1.2.4.50'
  }));
  // Replace the trailing native Pixel Data element (last element written).
  const marker = Buffer.from([0xe0, 0x7f, 0x10, 0x00]);
  const at = base.lastIndexOf(marker);
  const head = base.subarray(0, at);
  const item = data => {
    const h = Buffer.alloc(8);
    h.writeUInt16LE(0xfffe, 0); h.writeUInt16LE(0xe000, 2);
    const padded = data.length % 2 ? Buffer.concat([data, Buffer.from([0])]) : data;
    h.writeUInt32LE(padded.length, 4);
    return Buffer.concat([h, padded]);
  };
  const delim = Buffer.alloc(8);
  delim.writeUInt16LE(0xfffe, 0); delim.writeUInt16LE(0xe0dd, 2);
  const elHead = Buffer.alloc(12);
  elHead.writeUInt16LE(0x7fe0, 0); elHead.writeUInt16LE(0x0010, 2);
  elHead.write('OB', 4, 'latin1'); elHead.writeUInt32LE(0xffffffff, 8);
  return Buffer.concat([head, elHead, item(Buffer.alloc(0)),
    ...fragments.map(item), delim]);
}

module.exports = { parseDicom, extractPixels, decodePixels, buildSyntheticDicom,
  buildEncapsulatedDicom, transferSyntaxName, codecFor, decoderAvailable,
  SUPPORTED_TS, TS_INFO };
