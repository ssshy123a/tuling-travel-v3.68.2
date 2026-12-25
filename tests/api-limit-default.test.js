// B1-T1 / NEW-01：limit/topN 缺省值必须走 fallback（limit=20、topN=5），
// 不能被 Number(null)=0 再钳到 1（导致 /api/trips、/api/conversations 只返回 1 条，
// /api/knowledge/search 缺省只返回 1 条）。
//
// 口径（按任务说明与 docs/openapi.yaml）：
// - 缺省 limit → 20（openapi components.parameters.Limit default: 20）
// - 缺省 topN → 5（openapi /api/knowledge/search topN default: 5）
// - 显式 limit=0 / 负数 → 保持现状钳制到 1；limit=abc → fallback 默认值；超大值 → clamp 到上限
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-api-limit-'));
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

test('limit 缺省：/api/trips 与 /api/conversations 缺省等同 limit=20（不再只 1 条）', async () => {
  const uid = 8801;
  // 两个会话 + 两条已保存行程（成都 / 重庆）
  for (const msg of ['我想去成都玩3天，12月25日出发，预算5000', '我想去重庆玩2天，12月26日出发，预算3000']) {
    const plan = await api('/api/chat', { method: 'POST', body: { message: msg, userId: uid } });
    assert.equal(plan.status, 200);
    assert.ok(plan.body.conversationId, '规划应创建会话');
    const save = await api('/api/chat', { method: 'POST', body: { message: '保存行程', userId: uid, conversationId: plan.body.conversationId } });
    assert.ok(save.body.confirmation && save.body.confirmation.token, '保存应返回确认 token');
    const confirm = await api('/api/confirm', { method: 'POST', body: { token: save.body.confirmation.token, decision: 'accept', userId: uid } });
    assert.equal(confirm.status, 200);
    assert.equal(confirm.body.decision, 'accepted');
  }

  const tripsDefault = await api(`/api/trips?userId=${uid}`);
  const trips20 = await api(`/api/trips?userId=${uid}&limit=20`);
  const state = await api(`/api/state?userId=${uid}`);
  assert.equal(tripsDefault.status, 200);
  assert.equal(tripsDefault.body.trips.length, trips20.body.trips.length, '缺省 limit 应与 limit=20 条数一致');
  assert.equal(tripsDefault.body.trips.length, 2, '缺省应返回全部 2 条行程（修复前只返回 1 条）');
  assert.equal(tripsDefault.body.trips.length, state.body.trips.length, '缺省应与 /api/state.trips 口径一致');

  const convDefault = await api(`/api/conversations?userId=${uid}`);
  const conv20 = await api(`/api/conversations?userId=${uid}&limit=20`);
  assert.equal(convDefault.status, 200);
  assert.equal(convDefault.body.conversations.length, conv20.body.conversations.length, '会话缺省 limit 应与 limit=20 一致');
  assert.ok(convDefault.body.conversations.length >= 2, `会话缺省应返回 >=2 条（实际 ${convDefault.body.conversations.length}）`);
});

test('limit/topN 边界：abc→fallback、0/负数→1、超大值→上限、显式合法值保持', async () => {
  const uid = 8801;
  const cases = [
    ['abc', 2], // fallback 20 → 全部 2 条
    ['20', 2],
    ['1', 1],
    ['0', 1], // 保持现状：显式 0 钳到 1
    ['-5', 1],
    ['999999', 2], // clamp 到 max 100 → 全部 2 条
  ];
  for (const [v, want] of cases) {
    const r = await api(`/api/trips?userId=${uid}&limit=${encodeURIComponent(v)}`);
    assert.equal(r.status, 200, `limit=${v} 不应报错`);
    assert.equal(r.body.trips.length, want, `limit=${v} 条数`);
  }
  const conv0 = await api(`/api/conversations?userId=${uid}&limit=0`);
  assert.equal(conv0.status, 200);
  assert.equal(conv0.body.conversations.length, 1, 'conversations limit=0 保持钳到 1');
  const conv1 = await api(`/api/conversations?userId=${uid}&limit=1`);
  assert.equal(conv1.body.conversations.length, 1);
});

test('topN 缺省：/api/knowledge/search 缺省等同 topN=5（不再只 1 条）', async () => {
  const q = encodeURIComponent('行李');
  const d = await api(`/api/knowledge/search?q=${q}`);
  const five = await api(`/api/knowledge/search?q=${q}&topN=5`);
  const ten = await api(`/api/knowledge/search?q=${q}&topN=10`);
  assert.equal(d.status, 200);
  assert.equal(five.status, 200);
  assert.equal(d.body.results.length, five.body.results.length, '缺省 topN 应与 topN=5 条数一致');
  assert.ok(d.body.results.length > 1, `缺省 topN 不应只返回 1 条（实际 ${d.body.results.length}）`);
  assert.ok(ten.body.results.length >= five.body.results.length, 'topN=10 不应少于 topN=5');
  // 非法/边界：abc → fallback 5；0 → 钳 1；超大 → max 20
  const abc = await api(`/api/knowledge/search?q=${q}&topN=abc`);
  assert.equal(abc.status, 200);
  assert.equal(abc.body.results.length, five.body.results.length, 'topN=abc 应走 fallback 5');
  const zero = await api(`/api/knowledge/search?q=${q}&topN=0`);
  assert.equal(zero.status, 200);
  assert.equal(zero.body.results.length, 1, 'topN=0 保持钳 1');
  const huge = await api(`/api/knowledge/search?q=${q}&topN=999999`);
  assert.equal(huge.status, 200);
  assert.ok(huge.body.results.length <= 20, 'topN 超大应 clamp 到 20');
});
