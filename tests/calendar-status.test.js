// B2-T1 / NEW-02：GET /api/trips/{id}/calendar.ics 对不存在/他人行程返回 404（默认口径，避免泄露存在性），
// 本人行程仍 200 text/calendar；非法格式/空 id 保持 4xx 且不 500/不吐堆栈。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-cal-status-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const db = require('../server/db');
const { createServer } = require('../server/index');

let server;
let base;

test.before(async () => {
  db.open();
  server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((r) => server.close(r));
  try { db.close(); } catch (_) { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

async function api(pathname, opts = {}) {
  const res = await fetch(base + pathname, {
    method: opts.method || 'GET',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* ignore */ }
  return { status: res.status, body: json, text, contentType: res.headers.get('content-type') || '' };
}

async function createTrip(userId, msg) {
  const plan = await api('/api/chat', { method: 'POST', body: { message: msg, userId } });
  assert.equal(plan.status, 200);
  const cid = plan.body.conversationId;
  const save = await api('/api/chat', { method: 'POST', body: { message: '保存行程', userId, conversationId: cid } });
  const token = save.body && save.body.confirmation && save.body.confirmation.token;
  assert.ok(token, '保存应返回确认 token');
  const conf = await api('/api/confirm', { method: 'POST', body: { token, decision: 'accept', userId } });
  assert.equal(conf.status, 200);
  assert.equal(conf.body.decision, 'accepted');
  return conf.body.trip.id;
}

let ownerTripId;

test('本人有效行程：GET calendar.ics → 200 text/calendar + BEGIN:VCALENDAR（回归不变）', async () => {
  ownerTripId = await createTrip(9901, '我想去成都玩3天，12月25日出发，预算5000');
  const r = await api(`/api/trips/${ownerTripId}/calendar.ics?userId=9901`);
  assert.equal(r.status, 200);
  assert.match(r.contentType, /text\/calendar/);
  assert.match(r.text, /BEGIN:VCALENDAR/);
  assert.match(r.text, /END:VCALENDAR/);
});

test('不存在的行程 id：GET calendar.ics → 404（不 400/500/不吐堆栈）', async () => {
  const r = await api('/api/trips/999999/calendar.ics?userId=9901');
  assert.equal(r.status, 404, `应 404，实际 ${r.status} body=${r.text.slice(0, 160)}`);
  assert.equal(r.body && r.body.ok, false);
  assert.ok(r.body && typeof r.body.error === 'string' && r.body.error.length > 0);
  assert.doesNotMatch(r.text, /BEGIN:VCALENDAR|at\s+\w+\s+\(|SQLITE_|Unknown named parameter/i);
});

test('他人的行程 id：GET calendar.ics → 404（默认口径，不泄露内容/存在性）', async () => {
  const r = await api(`/api/trips/${ownerTripId}/calendar.ics?userId=9902`);
  assert.equal(r.status, 404, `他人行程应 404（默认口径），实际 ${r.status} body=${r.text.slice(0, 160)}`);
  assert.equal(r.body && r.body.ok, false);
  assert.doesNotMatch(r.text, /BEGIN:VCALENDAR|成都|SQLITE_|at\s+\w+\s+\(/);
});

test('非法格式/空 id：4xx（不 500、不吐堆栈），且既有会话日历/行程详情语义不变', async () => {
  for (const p of ['/api/trips/abc/calendar.ics?userId=9901', '/api/trips//calendar.ics?userId=9901']) {
    const r = await api(p);
    assert.ok(r.status >= 400 && r.status < 500, `${p} 应 4xx，实际 ${r.status}`);
    assert.doesNotMatch(r.text, /at\s+\w+\s+\(|SQLITE_|BEGIN:VCALENDAR/i);
  }
  // 既有语义回归：不存在的行程详情仍 404；他人/不存在会话日历仍 403
  const detail = await api('/api/trips/999999?userId=9901');
  assert.equal(detail.status, 404);
  const convCal = await api('/api/conversations/999999/calendar.ics?userId=9901');
  assert.equal(convCal.status, 403);
});
