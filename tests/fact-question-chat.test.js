// T02 / D2：旅行事实问句被当成 slot 更新、不改草稿也不回答
//
// 目标：
// 1) 「成都熊猫基地门票多少钱」这类事实问句：不写草稿、不返回 slot_updated；
//    走 web.answer/知识库回答（离线查不到时明确说明并给核实渠道）；
// 2) 已有草稿时问同一句：草稿 destination/days 不变；
// 3) 疑问句+事实词不落槽位；非疑问的偏好补充（「我喜欢美食」）不被误伤；
// 4) 「我想去成都玩3天」仍正常规划。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-factq-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '', 'utf8');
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
  fs.rmSync(tmp, { recursive: true, force: true });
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

async function chat(uid, message, conversationId) {
  const r = await api('/api/chat', {
    method: 'POST',
    body: { message, userId: uid, ...(conversationId ? { conversationId } : {}) },
  });
  assert.equal(r.status, 200, `chat "${message}" 应 200：${String(r.text).slice(0, 120)}`);
  return r.body;
}

const WEB_ACTIONS = new Set(['web_answered', 'web_no_answer', 'realtime_unknown']);
const FACT_Q = '成都熊猫基地门票多少钱';

test('新会话问景点门票：不写草稿、不返回 slot_updated、有回复', async () => {
  const uid = 8901;
  const r = await chat(uid, FACT_Q);
  assert.notEqual(r.action, 'slot_updated', `不应是 slot_updated，实际 action=${r.action}`);
  assert.ok(
    r.intent !== 'unknown' || WEB_ACTIONS.has(r.action),
    `intent=${r.intent} action=${r.action}（应为 web_answered/web_no_answer/realtime_unknown 或非 unknown 意图）`,
  );
  assert.ok(!/已更新行程/.test(r.reply || ''), `回复不应包含“已更新行程”：${String(r.reply).slice(0, 120)}`);
  assert.ok(String(r.reply || '').trim().length > 10, '应有实质回复');
  assert.equal(r.workbench.hasDraft, false, '不应创建/写入草稿');
  assert.equal(r.workbench.destination, null, '不应把“成都”写进草稿');

  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${r.conversationId}`);
  assert.equal(wb.status, 200);
  assert.equal(wb.body.hasDraft, false, 'GET workbench 也不应有草稿');
  assert.equal(wb.body.destination, null);
});

test('已有成都 3 天草稿时问同一句：草稿 destination/days 不变', async () => {
  const uid = 8902;
  const plan = await chat(uid, '我想去成都玩3天，预算5000');
  const cid = plan.conversationId;
  assert.equal(plan.workbench.destination, '成都');
  assert.equal(plan.workbench.days, 3);

  const r = await chat(uid, FACT_Q, cid);
  assert.notEqual(r.action, 'slot_updated', `有草稿时也不应是 slot_updated，实际 ${r.action}`);
  assert.ok(!/已更新行程/.test(r.reply || ''), `回复不应包含“已更新行程”：${String(r.reply).slice(0, 120)}`);
  assert.equal(r.workbench.destination, '成都', '草稿目的地应保持不变');
  assert.equal(r.workbench.days, 3, '草稿天数应保持不变');
  assert.equal(r.workbench.hasDraft, true);

  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.body.destination, '成都');
  assert.equal(wb.body.days, 3);
});

test('疑问句+事实词不落槽位；非疑问的偏好补充不被误伤', async () => {
  const uid = 8903;
  for (const q of ['成都有什么好吃的？', '熊猫基地开放时间是多少', '宽窄巷子值得去吗']) {
    const r = await chat(uid, q);
    assert.notEqual(r.action, 'slot_updated', `${q} 不应 slot_updated（实际 ${r.action}）`);
    assert.equal(r.workbench.hasDraft, false, `${q} 不应创建草稿（destination=${r.workbench.destination}）`);
  }
  // 非疑问句的偏好补充仍按原逻辑写入（不误判为事实问答）
  const pref = await chat(uid, '我喜欢美食');
  assert.notEqual(pref.action, 'web_answered', `“我喜欢美食”不应走 web.answer（action=${pref.action}）`);
  assert.ok(
    Array.isArray(pref.workbench.preferences) && pref.workbench.preferences.some((p) => /美食/.test(p)),
    `偏好应被写入：${JSON.stringify(pref.workbench.preferences)}`,
  );
});

test('事实问句后仍可正常规划：「我想去成都玩3天」', async () => {
  const uid = 8904;
  const ask = await chat(uid, FACT_Q);
  const plan = await chat(uid, '我想去成都玩3天', ask.conversationId);
  assert.equal(plan.intent, 'plan_trip', `intent=${plan.intent}`);
  assert.equal(plan.workbench.destination, '成都');
  assert.equal(plan.workbench.days, 3);
});
