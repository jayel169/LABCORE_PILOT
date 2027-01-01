// v8.9.44: weak temporary PINs refused (server + UI mirror).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateTemporaryPin } = require('../utils/temporary-pin');
const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('weak temporary PINs rejected, random accepted', () => {
  for (const weak of ['12345', '123456', '654321', '111111', '000000',
    '246810', '135790', '121212', '112233', '445566', '123123',
    '87654321', '123321', 'abcdef', '12345a', '']) {
    assert.ok(validateTemporaryPin(weak), weak + ' rejected');
  }
  assert.equal(validateTemporaryPin('123456').error, 'weak_temporary_pin');
  assert.match(validateTemporaryPin('123456').message, /too easy to guess/);
  assert.match(validateTemporaryPin('12345').message, /6-12 digits/);
  for (const ok of ['583941', '73928146', '481739205']) {
    assert.equal(validateTemporaryPin(ok), null, ok + ' accepted');
  }
});

test('staff create/reset enforce server-side; UI says 6-12 random', () => {
  const staff = read('labcore-backend/routes/staff.js');
  assert.equal((staff.match(/validateTemporaryPin\(/g) || []).length, 2);
  assert.match(staff, /pin_expires_at=\?/);
  assert.match(staff, /72 \* 3600 \* 1000/);
  assert.match(staff, /UPDATE sessions SET revoked=1 WHERE staff_id=\?/);
  const ui = read('staff-accounts.html');
  assert.doesNotMatch(ui, /placeholder="4\+ digits"/);
  assert.match(ui, /Random 6-12 digits/);
  assert.match(ui, /temporaryPinProblem/);
  assert.doesNotMatch(ui, /p1\.length < 4/);
});
