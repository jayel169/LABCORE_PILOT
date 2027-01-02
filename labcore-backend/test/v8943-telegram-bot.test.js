// v8.9.43 — private Telegram tracking bot. Mocked Telegram API,
// fictional data only. No patient identifiers may ever be sent.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

function setEnv(vars) {
  for (const k of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_ALLOWED_CHAT_IDS',
    'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_ALERTS_ENABLED',
    'TELEGRAM_DAILY_SUMMARY_TIME', 'TELEGRAM_ALERT_CATEGORIES']) {
    if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k];
  }
}
setEnv({});
const tg = require('../utils/telegram');

let sent = [];
function mockFetch() {
  sent = [];
  tg._test.setFetch(async (url, opts) => {
    sent.push({ url: String(url), body: JSON.parse(opts.body) });
    return { ok: true, status: 200 };
  });
}
const TOKEN = '123456789:AAE-FAKE-TEST-TOKEN-ONLY-0000000000';

test('disabled safely without token; notify/command paths do not throw', async () => {
  setEnv({}); tg._test.reset(); mockFetch();
  assert.equal(tg.isEnabled(), false);
  assert.equal(tg.status().enabled, false);
  assert.equal((await tg.notify('hello')).sent, false);
  const out = await tg.handleUpdate({ message: { chat: { id: 111 }, text: '/status' } }, '');
  assert.equal(out.status, 503);
  assert.equal(sent.length, 0);
});

test('allowlist: unknown chat gets generic refusal, no data; allowed gets reply', async () => {
  setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_CHAT_IDS: '111', TELEGRAM_WEBHOOK_SECRET: 's3cret-test' });
  tg._test.reset(); mockFetch();
  const bad = await tg.handleUpdate({ message: { chat: { id: 999 }, text: '/today' } }, 's3cret-test');
  assert.equal(bad.body.refused, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.text, 'This bot is private.');
  const wrongSecret = await tg.handleUpdate({ message: { chat: { id: 111 }, text: '/help' } }, 'wrong');
  assert.equal(wrongSecret.status, 401);
  const ok = await tg.handleUpdate({ message: { chat: { id: 111 }, text: '/help' } }, 's3cret-test');
  assert.equal(ok.status, 200);
  assert.match(sent[sent.length - 1].body.text, /\/status/);
  assert.ok(!JSON.stringify(sent).includes('s3cret-test'));
});

test('alerts: classify audit events, scrub patient identifiers, dedupe', async () => {
  setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_CHAT_IDS: '111' });
  tg._test.reset(); mockFetch();
  const row = { event: 'staff.created', by_name: 'Demo Admin', role: 'admin', staff_id: 'STF-1', patient_name: 'Demo Patient PAT-DEMO-99' };
  const alert = tg.classifyAudit(row);
  assert.ok(alert && !alert.text.includes('PAT-DEMO-99') && !alert.text.includes('Demo Patient'));
  assert.equal(tg.classifyAudit({ event: 'result.validated', by_name: 'X' }), null);
  // login failures alert only at threshold
  for (let i = 0; i < 4; i++) {
    assert.equal(tg.classifyAudit({ event: 'session.login_failed', staff_id: 'STF-9', by_name: 'Demo' }), null);
  }
  assert.ok(tg.classifyAudit({ event: 'session.login_failed', staff_id: 'STF-9', by_name: 'Demo' }));
  const r1 = await tg.notify('Test alert for Demo Patient PAT-DEMO-99 phone 0244000000', { category: 'security', dedupeKey: 'k1' });
  assert.equal(r1.sent, true);
  const r2 = await tg.notify('Test alert again', { category: 'security', dedupeKey: 'k1' });
  assert.equal(r2.sent, false); // deduped
  const all = JSON.stringify(sent);
  assert.ok(!all.includes('PAT-DEMO-99') && !all.includes('0244000000'));
  assert.ok(!all.includes(TOKEN.split(':')[1]) || sent.every(s => !s.body.text.includes(TOKEN)));
});

test('alerts disabled flag keeps commands working, stops push', async () => {
  setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_CHAT_IDS: '111', TELEGRAM_ALERTS_ENABLED: 'false' });
  tg._test.reset(); mockFetch();
  assert.equal((await tg.notify('push')).sent, false);
  const reply = await tg.commandReply('/help');
  assert.match(reply, /read-only/);
});

test('commands are read-only aggregates; status/help/errors shapes', async () => {
  setEnv({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_CHAT_IDS: '111' });
  tg._test.reset(); mockFetch();
  assert.match(await tg.commandReply('/errors'), /No server errors/);
  await tg.notifyError('Boom for PAT-DEMO-99 demo@example.com');
  const errs = await tg.commandReply('/errors');
  assert.ok(!errs.includes('PAT-DEMO-99') && !errs.includes('demo@example.com'));
  assert.match(await tg.commandReply('/bogus'), /Unknown command/);
  const st = tg.status();
  assert.equal(st.enabled, true);
  assert.equal(st.allowedChats, 1);
  assert.ok(!JSON.stringify(st).includes(TOKEN));
});

test('static wiring: webhook public+secret, audit hook, blueprint placeholders, version', () => {
  const server = read('labcore-backend/server.js');
  assert.match(server, /telegram\\\/webhook/);
  assert.match(server, /x-telegram-bot-api-secret-token/);
  assert.match(server, /\/api\/telegram\/status/);
  assert.match(read('labcore-backend/utils/audit.js'), /notifyAuditEvent/);
  const yaml = read('render.yaml');
  for (const k of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_ALLOWED_CHAT_IDS', 'TELEGRAM_WEBHOOK_SECRET']) {
    assert.match(yaml, new RegExp('- key: ' + k + '\\n\\s+sync: false'));
  }
  assert.match(yaml, /plan: 0\.5c-512mb/);
  assert.match(yaml, /plan: 0\.1c-256mb/);
  assert.match(yaml, /sizeGB: 10/);
  assert.ok(read('service-worker.js').includes('labcore-v8.9.51'));
  assert.ok(read('dashboard.html').includes("What's new in v8.9.51"));
  assert.equal(JSON.parse(read('package.json')).version, '8.9.51');
  setEnv({});
});
