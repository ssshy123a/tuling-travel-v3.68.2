// B2-T3 / O6 + O2：/api/messages 空结果、toMessageText 收敛形态、会话 DELETE 幂等、
// limit/topN 缺省口径的行为契约（锁定当前实现，不改行为）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-api-msg-'));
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
  return { status: res.status, body: json, text };
}
const chat = (message, userId, extra = {}) => api('/api/chat', { method: 'POST', body: { message, userId, ...extra } });

test('/api/messages：会话不存在/非本人返回 200 空数组；缺 conversationId 400；本人有消息', async () => {
  const uid = 9101;
  const hello = await chat('你好', uid);
  assert.equal(hello.status, 200);
  const cid = hello.body.conversationId;

  const own = await api(`/api/messages?conversationId=${cid}&userId=${uid}`);
  assert.equal(own.status, 200);
  assert.equal(own.body.conversation && own.body.conversation.id, cid);
  assert.ok(Array.isArray(own.body.messages) && own.body.messages.length >= 1);

  const missing = await api(`/api/messages?conversationId=999999&userId=${uid}`);
  assert.equal(missing.status, 200);
  assert.deepEqual(
    { conversation: missing.body.conversation, messages: missing.body.messages },
    { conversation: null, messages: [] },
    '不存在的会话应 200 {conversation:null,messages:[]}',
  );

  const other = await api(`/api/messages?conversationId=${cid}&userId=9102`);
  assert.equal(other.status, 200);
  assert.deepEqual(
    { conversation: other.body.conversation, messages: other.body.messages },
    { conversation: null, messages: [] },
    '非本人会话应 200 {conversation:null,messages:[]}，不泄漏消息',
  );
  assert.doesNotMatch(other.text, /你好|用户/);

  const noCid = await api('/api/messages');
  assert.equal(noCid.status, 400);
  assert.match(noCid.text, /conversationId 不能为空/);
});

test('toMessageText 收敛形态：string/number/boolean/数组/对象（text|content|message|value）/空值', async () => {
  const uid = 9103;
  const okCases = [
    ['字符串', '你好'],
    ['数字', 123],
    ['布尔', true],
    ['单元素数组', ['你好']],
    ['多元素数组', ['你好', '成都']],
    ['数字数组', [1, 2, 3]],
    ['对象 text', { text: '你好' }],
    ['对象 content', { content: '你好' }],
    ['对象 message', { message: '你好' }],
    ['对象 value', { value: '你好' }],
  ];
  for (const [label, message] of okCases) {
    const r = await chat(message, uid);
    assert.equal(r.status, 200, `${label} 应 200，实际 ${r.status} ${r.text.slice(0, 120)}`);
    assert.equal(typeof r.body.reply, 'string');
    assert.ok(r.body.reply.length > 0, `${label} 应有回复`);
    assert.doesNotMatch(r.text, /SQLITE_|Unknown named parameter|cannot be bound/i);
  }

  const emptyCases = [
    ['空数组', []],
    ['空对象', { a: 1 }],
    ['非字符串 text', { text: 123 }],
    ['null', null],
  ];
  for (const [label, message] of emptyCases) {
    const r = await chat(message, uid);
    assert.equal(r.status, 400, `${label} 应 400，实际 ${r.status} ${r.text.slice(0, 120)}`);
    assert.match(r.text, /message 不能为空/, `${label} 文案`);
  }
  // 省略 message 字段
  const omitted = await api('/api/chat', { method: 'POST', body: { userId: uid } });
  assert.equal(omitted.status, 400);
  assert.match(omitted.text, /message 不能为空/);
});

test('DELETE /api/conversations/{id}：首次 deleted:true、重复/不存在/非本人 deleted:false（200 幂等不 500）', async () => {
  const uid = 9104;
  const hello = await chat('你好', uid);
  const cid = hello.body.conversationId;

  const first = await api(`/api/conversations/${cid}?userId=${uid}`, { method: 'DELETE' });
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.equal(first.body.deleted, true);
  assert.equal(first.body.id, cid);

  const second = await api(`/api/conversations/${cid}?userId=${uid}`, { method: 'DELETE' });
  assert.equal(second.status, 200);
  assert.equal(second.body.ok, true);
  assert.equal(second.body.deleted, false);
  assert.equal(second.body.id, cid);

  const missing = await api('/api/conversations/999999?userId=' + uid, { method: 'DELETE' });
  assert.equal(missing.status, 200);
  assert.equal(missing.body.ok, true);
  assert.equal(missing.body.deleted, false);
  assert.equal(missing.body.id, 999999);

  // 非本人删除应 deleted:false 且不删除原会话（owner 仍可读）
  const owner = 9105;
  const own = await chat('你好', owner);
  const ownCid = own.body.conversationId;
  const byOther = await api(`/api/conversations/${ownCid}?userId=9999`, { method: 'DELETE' });
  assert.equal(byOther.status, 200);
  assert.equal(byOther.body.deleted, false);
  const still = await api(`/api/conversations/${ownCid}?userId=${owner}`);
  assert.equal(still.status, 200);
  assert.equal(still.body.ok, true);
  assert.equal(still.body.conversation.id, ownCid);

  // 已删除会话再读（conversations/{id}）为 404
  const gone = await api(`/api/conversations/${cid}?userId=${uid}`);
  assert.equal(gone.status, 404);
});

test('缺省 limit/topN 口径：/api/trips、/api/conversations 缺省=limit 20，/api/knowledge/search 缺省=topN 5', async () => {
  const uid = 9106;
  for (const msg of ['我想去成都玩3天，12月25日出发', '我想去重庆玩2天，12月26日出发']) {
    const p = await chat(msg, uid);
    assert.equal(p.status, 200);
    const s = await chat('保存行程', uid, { conversationId: p.body.conversationId });
    const token = s.body && s.body.confirmation && s.body.confirmation.token;
    assert.ok(token);
    const c = await api('/api/confirm', { method: 'POST', body: { token, decision: 'accept', userId: uid } });
    assert.equal(c.status, 200);
  }
  const tripsDefault = await api(`/api/trips?userId=${uid}`);
  const trips20 = await api(`/api/trips?userId=${uid}&limit=20`);
  assert.equal(tripsDefault.status, 200);
  assert.equal(tripsDefault.body.trips.length, trips20.body.trips.length, 'trips 缺省应与 limit=20 一致');
  assert.equal(tripsDefault.body.trips.length, 2);

  const convDefault = await api(`/api/conversations?userId=${uid}`);
  const conv20 = await api(`/api/conversations?userId=${uid}&limit=20`);
  assert.equal(convDefault.status, 200);
  assert.equal(convDefault.body.conversations.length, conv20.body.conversations.length, 'conversations 缺省应与 limit=20 一致');
  assert.ok(convDefault.body.conversations.length >= 2);

  const kbDefault = await api(`/api/knowledge/search?q=${encodeURIComponent('行李')}`);
  const kb5 = await api(`/api/knowledge/search?q=${encodeURIComponent('行李')}&topN=5`);
  assert.equal(kbDefault.status, 200);
  assert.equal(kbDefault.body.results.length, kb5.body.results.length, 'knowledge 缺省 topN 应与 topN=5 一致');
  assert.ok(kbDefault.body.results.length > 1);
});
