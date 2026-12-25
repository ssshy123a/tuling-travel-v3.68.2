// T01 / D1：保存成功后工作台进度回退 0/7
//
// 回归目标：
// 1) 规划 → 行李 → 提醒 → 保存 accept 后，GET /api/workbench?conversationId 的
//    completed 不得低于保存前，saved 阶段必须 done=true，重复 GET（模拟刷新）稳定；
// 2) 保存后聊天响应里的 workbench 与 GET 的 completed / saved 阶段一致；
// 3) 无已保存行程且删除草稿时，工作台仍为空态且不报错。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-save-progress-'));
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

function savedStage(wb) {
  return (wb.stages || []).find((s) => s.key === 'saved');
}

async function chat(uid, message, conversationId) {
  const r = await api('/api/chat', {
    method: 'POST',
    body: { message, userId: uid, ...(conversationId ? { conversationId } : {}) },
  });
  assert.equal(r.status, 200, `chat "${message}" 应 200：${String(r.text).slice(0, 120)}`);
  return r.body;
}

async function prepareDraft(uid) {
  let r = await chat(uid, '去成都玩3天，2027年1月10日出发，预算5000');
  const cid = r.conversationId;
  assert.ok(cid, '应有 conversationId');
  await chat(uid, '帮我列个行李清单', cid);
  await chat(uid, '帮我做出发提醒', cid);
  return cid;
}

async function saveAccept(uid, cid) {
  const r = await chat(uid, '保存行程', cid);
  const token = r.confirmation && r.confirmation.token;
  assert.ok(token, '保存行程应返回确认 token');
  const confirm = await api('/api/confirm', { method: 'POST', body: { token, userId: uid, decision: 'accept' } });
  assert.equal(confirm.status, 200, `confirm 应 200：${String(confirm.text).slice(0, 120)}`);
  return confirm.body;
}

test('保存确认后 GET /api/workbench 不回退：completed 不降、saved.done=true、重复 GET 稳定', async () => {
  const uid = 8801;
  const cid = await prepareDraft(uid);

  const before = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(before.status, 200);
  assert.ok(before.body.completed >= 5, `保存前应至少 5/7，实际 ${before.body.completed}`);
  assert.equal(savedStage(before.body).done, false, '保存前 saved 阶段应未完成');

  await saveAccept(uid, cid);

  const after = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(after.status, 200);
  assert.ok(
    after.body.completed >= before.body.completed,
    `保存后工作台不能回退：before=${before.body.completed} after=${after.body.completed}`,
  );
  assert.equal(savedStage(after.body).done, true, '保存后 saved 阶段应为 done');
  assert.equal(after.body.hasDraft, false, '无草稿口径保持不变');
  assert.deepEqual(after.body.itinerary, [], '无草稿时行程表口径保持不变（已保存行程在左侧行程卡）');
  assert.equal(after.body.currentTrip.source, 'session_trip');

  // 模拟刷新：同参数再 GET，进度与 saved 状态不倒退
  const again = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(again.status, 200);
  assert.equal(again.body.completed, after.body.completed, '再次 GET（模拟刷新）进度不应倒退');
  assert.equal(savedStage(again.body).done, true, '再次 GET 后 saved 阶段仍应 done');
});

test('保存后聊天响应 workbench 与 GET 的 completed/saved 一致（闲聊与查行程）', async () => {
  const uid = 8802;
  const cid = await prepareDraft(uid);
  await saveAccept(uid, cid);

  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.status, 200);
  assert.ok(wb.body.completed >= 5, `保存后 GET 应至少 5/7，实际 ${wb.body.completed}`);
  assert.equal(savedStage(wb.body).done, true);

  for (const message of ['你好', '我的行程还在吗']) {
    const r = await chat(uid, message, cid);
    assert.ok(r.workbench, `${message} 响应应带 workbench`);
    assert.equal(
      r.workbench.completed,
      wb.body.completed,
      `${message}：聊天响应 completed=${r.workbench.completed} 应与 GET ${wb.body.completed} 一致`,
    );
    assert.equal(
      savedStage(r.workbench).done,
      savedStage(wb.body).done,
      `${message}：聊天响应 saved.done 应与 GET 一致`,
    );
  }
});

test('无已保存行程且删除草稿：工作台保持空态且不报错', async () => {
  const uid = 8803;
  const r1 = await chat(uid, '去成都玩3天');
  const cid = r1.conversationId;
  assert.ok(cid);
  const del = await chat(uid, '删除草稿', cid);
  assert.equal(del.action, 'draft_deleted');

  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.status, 200);
  assert.equal(wb.body.hasDraft, false);
  assert.equal(wb.body.completed, 0, `空态 completed 应为 0，实际 ${wb.body.completed}`);
  assert.ok((wb.body.stages || []).every((s) => s.done === false), '空态所有阶段应未完成');

  const after = await chat(uid, '你好', cid);
  assert.equal(after.workbench.completed, 0, '空态下聊天响应 workbench 也应为 0/7');
});
