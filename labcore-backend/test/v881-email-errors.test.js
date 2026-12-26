// v8.8.1: AggregateError unwrap + plain SMTP/API errors (Jacob live:
// "Test email not sent- aggregateError offline..."). Root cause: free
// Render blocks outbound SMTP 465/587 -> connect AggregateError.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const root = path.join(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v881-'));
process.env.DB_PATH = path.join(tempDir, 'v881.sqlite');
delete process.env.DATABASE_URL;
const email = require('../utils/email');

function fakeSocket(script) {
  const sock = new EventEmitter();
  sock.readyState = 'open'; sock.writable = true;
  sock.destroy = () => {};
  let step = 0;
  sock.write = (line) => {
    const reply = script[Math.min(step++, script.length - 1)];
    if (reply) setImmediate(() => sock.emit('data', Buffer.from(reply)));
    return true;
  };
  setImmediate(() => sock.emit('data', Buffer.from('220 smtp.example ESMTP\r\n')));
  return sock;
}
const cfg = { host: 'smtp.gmail.com', port: 587, secure: true,
  user: 'demo@example.com', pass: 'demo-pass', from: { address: 'demo@example.com' } };
const msg = { id: 'EM-test', email: 'to@example.com', subject: 'Hi', body: 'Hello',
  fromAddress: 'demo@example.com' };

test('AggregateError connect failure -> plain blocked-SMTP message', async () => {
  const agg = new AggregateError([
    Object.assign(new Error('connect ETIMEDOUT 142.250.1.1:587'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('connect ETIMEDOUT [2607:f8b0::1]:587'), { code: 'ETIMEDOUT' })
  ]);
  await assert.rejects(
    email.sendViaSmtp(msg, { cfg, connectImpl: () => { throw agg; } }),
    (e) => /could not reach Gmail SMTP/.test(e.message) &&
      /free Render hosting/.test(e.message) && !/AggregateError/.test(e.message));
});

test('SMTP auth 535 -> check App Password message, no secret leak', async () => {
  const script = ['250-AUTH LOGIN\r\n250 OK\r\n', '334 VXNlcm5hbWU6\r\n',
    '334 UGFzc3dvcmQ6\r\n', '535 5.7.8 Username and Password not accepted\r\n'];
  await assert.rejects(
    email.sendViaSmtp(msg, { cfg, connectImpl: () => fakeSocket(script) }),
    (e) => /App Password/.test(e.message) && !e.message.includes('demo-pass'));
});

test('SMTP success still sends', async () => {
  const script = ['250-AUTH LOGIN\r\n250 OK\r\n', '334 VXNlcm5hbWU6\r\n',
    '334 UGFzc3dvcmQ6\r\n', '235 Accepted\r\n', '250 OK\r\n', '250 OK\r\n',
    '354 Go\r\n', '250 queued as abc123\r\n'];
  const r = await email.sendViaSmtp(msg, { cfg, connectImpl: () => fakeSocket(script) });
  assert.equal(r.providerMessageId, 'abc123');
});

test('friendly mapping: DNS + API key + domain', () => {
  assert.match(email.friendlyEmailError(Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' })).message, /DNS/);
  assert.match(email.friendlyEmailError(new Error('Email API error (HTTP 401): bad key')).message, /API rejected the key/);
  assert.match(email.friendlyEmailError(new Error('Email API error (HTTP 422): domain not verified')).message, /domain verified/);
});

test('connectivity distinguishes waking vs offline; email UI api key + retry', () => {
  const conn = read('shared/labcore-connectivity.js');
  assert.match(conn, /Server waking up/);
  assert.match(conn, /navigator\.onLine/);
  const page = read('email.html');
  assert.match(page, /setApiKey/);
  assert.match(page, /Free Render hosting blocks Gmail SMTP/);
  assert.match(page, /retrying test once/);
  assert.ok(read('service-worker.js').includes('labcore-v8.8.2'));
});
