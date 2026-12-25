// B5-T1 / B4-T1-D1：一次新会话聊天只创建一条 conversations 记录；复用已有会话不新增。
// 隔离临时数据库 + 端口 3107，不触碰正式 server/data/app.db。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-conversation-dedup-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.PORT = '3107';
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const db = require('../server/db');
const { createServer } = require('../server/index');

// 环境变量按任务要求设 PORT=3107；HTTP 监听使用系统分配的临时端口，
// 避免与 coverage-gaps.test.js 的「测试前 3107 必须空闲」在 node --test 并行文件间冲突。
let server;
let base;

test.before(async () => {
  db.open();
  server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch (_) { /* ignore */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function api(pathname, opts = {}) {
  const res = await fetch(base + pathname, {
    method: opts.method || 'GET',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { /* ignore */ }
  return { status: res.status, body, text };
}

async function conversations(userId, query = 'limit=100') {
  const r = await api(`/api/conversations?userId=${userId}&${query}`);
  assert.equal(r.status, 200);
  return r.body;
}

test('B5-T1 新建会话首次聊天只创建 1 条且 id 与响应一致；同会话再发/显式复用均不新增', async () => {
  const uid = 1;
  const first = await api('/api/chat', { method: 'POST', body: { message: 'hello', userId: uid } });
  assert.equal(first.status, 200, first.text);
  const cid = first.body.conversationId;
  assert.ok(Number.isInteger(Number(cid)) && Number(cid) > 0, '响应应带正整数 conversationId');

  const list1 = await conversations(uid);
  assert.equal(list1.conversations.length, 1, `首次聊天后应只有 1 条会话，实际 ${list1.conversations.length}`);
  assert.equal(list1.conversations[0].id, cid, '列表 id 应等于响应 conversationId');
  assert.equal(list1.hasMore, false);

  // 同一会话再发一条：仍只有 1 条，消息都在同一 id 下
  const second = await api('/api/chat', {
    method: 'POST', body: { message: '再帮我看看', userId: uid, conversationId: cid },
  });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.body.conversationId, cid, '已有会话应复用原 conversationId');
  const list2 = await conversations(uid);
  assert.equal(list2.conversations.length, 1, '同会话第二轮不应新增会话');
  const detail = await api(`/api/conversations/${cid}?userId=${uid}`);
  assert.equal(detail.status, 200, detail.text);
  assert.ok(Array.isArray(detail.body.messages) && detail.body.messages.length >= 2, '两轮消息应在同一会话下');
  assert.ok(detail.body.messages.every((m) => m && typeof m.content === 'string'), '消息结构正常');

  // 已有 conversationId 直接发送：不新增
  const third = await api('/api/chat', {
    method: 'POST', body: { message: '继续', userId: uid, conversationId: cid },
  });
  assert.equal(third.status, 200, third.text);
  assert.equal(third.body.conversationId, cid);
  const list3 = await conversations(uid);
  assert.equal(list3.conversations.length, 1, '显式传已有 conversationId 不应新增会话');
});

test('B5-T1 连续新建 21 个会话只多 21 条，响应 id 与列表一致且默认分页仍 20', async () => {
  const uid = 102;
  const ids = [];
  for (let i = 0; i < 21; i++) {
    const r = await api('/api/chat', { method: 'POST', body: { message: `批量消息${i}`, userId: uid } });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.body.conversationId, `第 ${i} 次应返回 conversationId`);
    ids.push(Number(r.body.conversationId));
  }
  assert.equal(new Set(ids).size, 21, '21 次新建应产生 21 个不同会话 id');

  const page = await conversations(uid, 'limit=20&offset=0');
  assert.equal(page.conversations.length, 20, '默认首屏仍应为 20 条');
  assert.equal(page.hasMore, true, '21 条时首屏应提示还有更多');
  const all = await conversations(uid, 'limit=100&offset=0');
  assert.equal(all.conversations.length, 21, `连续新建 21 个应只多 21 条，实际 ${all.conversations.length}`);
  const listIds = new Set(all.conversations.map((c) => Number(c.id)));
  assert.deepEqual([...listIds].sort((a, b) => a - b), [...ids].sort((a, b) => a - b), '响应 id 集合应与列表一致');
});
