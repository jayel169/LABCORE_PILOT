// v891-dicom-compressed.test.js — compressed DICOM decoding (v8.9.1).
// Regression for Jacob's Saga NLST upload: viewer said "metadata only /
// No pixel data element found" for a valid compressed file because the
// parser bailed after the file-meta group. Now the dataset is walked,
// encapsulated fragments located, and JPEG/RLE/JPEG-Lossless/JPEG-LS/
// JPEG 2000 pixels decode. Fixtures are generated in-test (no binary
// blobs); real public samples were verified manually (see report).
const test = require('node:test');
const assert = require('node:assert/strict');
const dicom = require('../utils/dicom');
const imagingSync = require('../utils/imaging-sync');

function jpegFixture(rows, columns) {
  const jpeg = require('jpeg-js');
  const rgba = Buffer.alloc(rows * columns * 4);
  for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) {
    const i = y * columns + x;
    const v = Math.round((x / columns) * 200 + (y / rows) * 40);
    rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = 255;
  }
  return jpeg.encode({ width: columns, height: rows, data: rgba }, 92).data;
}

// DICOM RLE encode: 64-byte header + PackBits literal runs per byte-plane.
function rleFixture(values, bitsAllocated) {
  const bytesPer = bitsAllocated / 8;
  const planes = [];
  for (let b = 0; b < bytesPer; b++) {
    const shift = (bytesPer - 1 - b) * 8;
    const plane = Buffer.from(values.map(v => (v >> shift) & 0xff));
    const chunks = [];
    for (let i = 0; i < plane.length; i += 128) {
      const slice = plane.subarray(i, i + 128);
      chunks.push(Buffer.from([slice.length - 1]), slice);
    }
    planes.push(Buffer.concat(chunks));
  }
  const header = Buffer.alloc(64);
  header.writeUInt32LE(planes.length, 0);
  let offset = 64;
  planes.forEach((pl, i) => { header.writeUInt32LE(offset, 4 + i * 4); offset += pl.length; });
  return Buffer.concat([header, ...planes]);
}

test('compressed JPEG dataset is walked: dims + fragments found, pixels decode', async () => {
  const buf = dicom.buildEncapsulatedDicom({
    transferSyntax: '1.2.840.10008.1.2.4.50', bitsAllocated: 8,
    rows: 64, columns: 64, modality: 'CT',
    studyDescription: 'Chest CT NLST-like fixture'
  }, [jpegFixture(64, 64)]);
  const parsed = dicom.parseDicom(buf);
  assert.equal(parsed.transferSyntaxName, 'JPEG Baseline (Process 1)');
  assert.equal(parsed.meta.rows, 64);
  assert.equal(parsed.meta.columns, 64);
  assert.ok(parsed.pixelData.encapsulated);
  assert.equal(parsed.pixelData.fragments.length, 1);
  assert.equal(parsed.supported, true, parsed.reason);
  const pixels = await dicom.decodePixels(buf, parsed);
  assert.equal(pixels.length, 64 * 64);
  assert.ok(Math.max(...pixels) > 180, 'gradient decoded');
});

test('multi-fragment JPEG 2000-syntax file parses as supported (fragments joined)', () => {
  const jpegBytes = jpegFixture(32, 32);
  const half = Math.floor(jpegBytes.length / 2);
  const buf = dicom.buildEncapsulatedDicom({
    transferSyntax: '1.2.840.10008.1.2.4.90', bitsAllocated: 16, rows: 32, columns: 32
  }, [jpegBytes.subarray(0, half), jpegBytes.subarray(half)]);
  const parsed = dicom.parseDicom(buf);
  assert.equal(parsed.transferSyntaxName, 'JPEG 2000 Lossless');
  assert.equal(parsed.pixelData.fragments.length, 2);
  assert.equal(parsed.supported, true, parsed.reason);
});

test('RLE Lossless 16-bit decodes exact values', async () => {
  const values = Array.from({ length: 16 * 16 }, (_, i) => (i * 37) % 4096);
  const buf = dicom.buildEncapsulatedDicom({
    transferSyntax: '1.2.840.10008.1.2.5', bitsAllocated: 16, rows: 16, columns: 16
  }, [rleFixture(values, 16)]);
  const parsed = dicom.parseDicom(buf);
  assert.equal(parsed.supported, true, parsed.reason);
  const pixels = await dicom.decodePixels(buf, parsed);
  assert.deepEqual(pixels, values);
});

test('uncompressed synthetic regression still decodes', async () => {
  const buf = dicom.buildSyntheticDicom({ rows: 32, columns: 32 });
  const parsed = dicom.parseDicom(buf);
  assert.equal(parsed.supported, true);
  const pixels = await dicom.decodePixels(buf, parsed);
  assert.equal(pixels.length, 1024);
  assert.ok(Math.max(...pixels) > 3000);
});

test('unknown syntax reports honestly, not "no pixel data"', () => {
  const buf = dicom.buildEncapsulatedDicom({
    transferSyntax: '1.2.840.10008.1.2.4.201', rows: 16, columns: 16
  }, [Buffer.from([1, 2, 3, 4])]);
  const parsed = dicom.parseDicom(buf);
  assert.equal(parsed.supported, false);
  assert.match(parsed.reason, /not supported/);
  assert.ok(parsed.pixelData, 'pixel data element was located');
});

test('old v8.9 metadata-only rows heal for decodable syntaxes', () => {
  const info = imagingSync.metadataOnlyInfo({
    transfer_syntax: '1.2.840.10008.1.2.4.90', supported: 0, metadata_only: 1,
    metadata_only_reason: 'No pixel data element found.', metadata_json: '{}'
  });
  assert.equal(info.metadataOnly, false);
  assert.equal(info.compressed, true);
  const bad = imagingSync.metadataOnlyInfo({
    transfer_syntax: '1.2.840.10008.1.2.4.201', supported: 0, metadata_only: 1,
    metadata_only_reason: 'unsupported', metadata_json: '{}'
  });
  assert.equal(bad.metadataOnly, true);
});

test('service worker cache bumped', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const sw = fs.readFileSync(path.join(__dirname, '..', '..', 'service-worker.js'), 'utf8');
  assert.ok(sw.includes('labcore-v8.9.17'));
});
