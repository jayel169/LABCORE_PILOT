// labcore-backend/storage/imaging.js
// ============================================================
// LabCore — Imaging storage abstraction
//
// One interface, two backends:
//   - 'disk' (default) → files written to labcore-backend/storage/imaging/
//   - 's3'   (optional) → files written to an S3-compatible bucket
//
// Set IMAGING_STORAGE=disk or IMAGING_STORAGE=s3 in the environment.
// Disk is the default and requires no configuration.
//
// Design notes:
//   - Every file gets an opaque storage_key generated here, never from
//     user input. This prevents path traversal.
//   - Every write returns a SHA-256 checksum; the caller stores it in
//     imaging_files.sha256. Files can be re-verified on download.
//   - Read is streaming (not buffered) so multi-hundred-MB studies
//     don't exhaust RAM.
//   - Path is <root>/<studyId>/<fileId>.<ext>. Study ID is a UUID, so
//     one study's folder is one browsable unit on disk.
//
// v2.0 changelog:
//   - Added Word document MIME types so externally prepared signed
//     reports (DOC / DOCX) can be attached to a study via the
//     Sonographer/Radiologist workbench.
//   - Extended the extension-map so .doc/.docx fall back correctly
//     when the client sends an unhelpful filename.
//   - Everything else is unchanged — the file is still an opaque
//     byte store; category (image vs report) is decided by the route
//     handler in routes/imaging.js, not here.
// ============================================================

'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const BACKEND = (process.env.IMAGING_STORAGE || 'disk').toLowerCase();

// Disk root — configurable so ops can move it to another volume.
const DISK_ROOT = process.env.IMAGING_DISK_ROOT
  ? path.resolve(process.env.IMAGING_DISK_ROOT)
  : path.join(__dirname, '..', 'storage', 'imaging');

// Allowed MIME types. Anything else is rejected at upload.
// Adding DICOM later is one line.
const ALLOWED_MIME = new Set([
  // Images
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'image/bmp', 'image/tiff',
  // Video (ultrasound clips, cine loops)
  'video/mp4', 'video/webm', 'video/quicktime',
  // Documents
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  // Future: DICOM single-frame / multi-frame
  'application/dicom'
]);

// Max file size per file. 500 MB — big enough for a multi-frame ultrasound
// or a single CT slice set, small enough to fail fast on mis-uploads.
const MAX_BYTES = 500 * 1024 * 1024;

// ---- helpers ------------------------------------------------

function assertAllowed(mimeType) {
  if (!ALLOWED_MIME.has(String(mimeType || '').toLowerCase())) {
    throw Object.assign(new Error('Unsupported file type: ' + mimeType), { status: 415 });
  }
}

function safeExt(originalName, mimeType) {
  const ext = path.extname(String(originalName || '')).toLowerCase();
  if (ext && /^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  // Fall back to a known extension for the MIME.
  const map = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/bmp': '.bmp',
    'image/tiff': '.tif',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
    'application/pdf': '.pdf',
    'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/dicom': '.dcm'
  };
  return map[String(mimeType || '').toLowerCase()] || '.bin';
}

function sha256FileOnDisk(absPath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(absPath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// ---- disk backend ------------------------------------------

const disk = {
  async put(studyId, fileId, originalName, mimeType, tmpPath) {
    assertAllowed(mimeType);
    const stat = await fsp.stat(tmpPath);
    if (stat.size > MAX_BYTES) {
      throw Object.assign(new Error('File exceeds maximum size'), { status: 413 });
    }
    const dir = path.join(DISK_ROOT, studyId);
    await fsp.mkdir(dir, { recursive: true });
    const key = path.join(studyId, fileId + safeExt(originalName, mimeType));
    const absPath = path.join(DISK_ROOT, key);
    await fsp.rename(tmpPath, absPath);
    const sha256 = await sha256FileOnDisk(absPath);
    return { storageKey: key, sizeBytes: stat.size, sha256 };
  },

  async getStream(storageKey, range) {
    const absPath = path.join(DISK_ROOT, storageKey);
    // Path containment check — storage_key must resolve inside DISK_ROOT.
    if (!path.resolve(absPath).startsWith(path.resolve(DISK_ROOT) + path.sep)) {
      throw Object.assign(new Error('Invalid storage key'), { status: 400 });
    }
    const stat = await fsp.stat(absPath);
    const start = range && range.start != null ? range.start : 0;
    const end = range && range.end != null ? range.end : stat.size - 1;
    const stream = fs.createReadStream(absPath, { start, end });
    return {
      stream,
      size: stat.size,
      start,
      end,
      total: stat.size
    };
  },

  async delete(storageKey) {
    const absPath = path.join(DISK_ROOT, storageKey);
    if (!path.resolve(absPath).startsWith(path.resolve(DISK_ROOT) + path.sep)) {
      throw Object.assign(new Error('Invalid storage key'), { status: 400 });
    }
    try { await fsp.unlink(absPath); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  },

  async verify(storageKey, expectedSha256) {
    const absPath = path.join(DISK_ROOT, storageKey);
    const actual = await sha256FileOnDisk(absPath);
    return { ok: actual === String(expectedSha256 || '').toLowerCase(), actual };
  }
};

// ---- S3 backend (AWS S3, Cloudflare R2, Backblaze B2, MinIO...) ---------
// Set IMAGING_STORAGE=s3, IMAGING_S3_BUCKET (falls back to BACKUP_S3_BUCKET),
// AWS_REGION ("auto" for R2), AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and,
// for non-AWS providers, S3_ENDPOINT (+ S3_FORCE_PATH_STYLE=true if required).

let s3Client = null;
function s3Setup() {
  const { S3Client } = require('@aws-sdk/client-s3');
  const bucket = process.env.IMAGING_S3_BUCKET || process.env.BACKUP_S3_BUCKET;
  if (!bucket) throw Object.assign(new Error('IMAGING_S3_BUCKET is not configured'), { status: 500 });
  if (!s3Client) {
    const opts = { region: process.env.AWS_REGION || 'auto' };
    if (process.env.S3_ENDPOINT) {
      opts.endpoint = process.env.S3_ENDPOINT;
      opts.forcePathStyle = String(process.env.S3_FORCE_PATH_STYLE).toLowerCase() === 'true';
    }
    s3Client = new S3Client(opts);
  }
  const prefix = (process.env.IMAGING_S3_PREFIX || 'imaging').replace(/^\/+|\/+$/g, '');
  return { client: s3Client, bucket, keyFor: (k) => prefix + '/' + String(k).replace(/\\/g, '/') };
}

function assertSafeKey(storageKey) {
  if (!/^[A-Za-z0-9._-]+[\\/][A-Za-z0-9._-]+$/.test(String(storageKey)) || String(storageKey).includes('..')) {
    throw Object.assign(new Error('Invalid storage key'), { status: 400 });
  }
}

async function streamToHash(stream) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

const s3 = {
  async put(studyId, fileId, originalName, mimeType, tmpPath) {
    assertAllowed(mimeType);
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    const { client, bucket, keyFor } = s3Setup();
    const stat = await fsp.stat(tmpPath);
    if (stat.size > MAX_BYTES) {
      throw Object.assign(new Error('File exceeds maximum size'), { status: 413 });
    }
    const sha256 = await sha256FileOnDisk(tmpPath);
    const key = studyId + '/' + fileId + safeExt(originalName, mimeType);
    await client.send(new PutObjectCommand({
      Bucket: bucket, Key: keyFor(key), Body: fs.createReadStream(tmpPath),
      ContentLength: stat.size, ContentType: mimeType
    }));
    await fsp.unlink(tmpPath).catch(() => {});
    return { storageKey: key, sizeBytes: stat.size, sha256 };
  },

  async getStream(storageKey, range) {
    assertSafeKey(storageKey);
    const { GetObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
    const { client, bucket, keyFor } = s3Setup();
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: keyFor(storageKey) }));
    const total = Number(head.ContentLength);
    const start = range && range.start != null ? range.start : 0;
    const end = range && range.end != null ? range.end : total - 1;
    const obj = await client.send(new GetObjectCommand({
      Bucket: bucket, Key: keyFor(storageKey), Range: 'bytes=' + start + '-' + end
    }));
    return { stream: obj.Body, size: total, start, end, total };
  },

  async delete(storageKey) {
    assertSafeKey(storageKey);
    const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
    const { client, bucket, keyFor } = s3Setup();
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: keyFor(storageKey) }));
  },

  async verify(storageKey, expectedSha256) {
    assertSafeKey(storageKey);
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const { client, bucket, keyFor } = s3Setup();
    const obj = await client.send(new GetObjectCommand({ Bucket: bucket, Key: keyFor(storageKey) }));
    const actual = await streamToHash(obj.Body);
    return { ok: actual === String(expectedSha256 || '').toLowerCase(), actual };
  }
};

// ---- public interface --------------------------------------

const backend = BACKEND === 's3' ? s3 : disk;

module.exports = {
  backend: BACKEND,
  allowedMime: Array.from(ALLOWED_MIME),
  maxBytes: MAX_BYTES,
  put: backend.put,
  getStream: backend.getStream,
  delete: backend.delete,
  verify: backend.verify
};