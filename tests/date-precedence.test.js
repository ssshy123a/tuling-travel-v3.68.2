// T04 / BE-1：旧草稿 explicitEnd/spanDays 覆盖新天数，「本轮更新」与最终状态矛盾
//
// 回归目标：
// 1) 旧草稿（下周末 2 天）后说「我想去成都玩3天，12月25日出发…」→ 成都 3 天、12-25~12-27、itinerary 3 天；
// 2) 已有 5 天草稿后说「去成都玩4天，2027年1月10日出发」→ 4 天、2027-01-10~01-13、lastChange 含「天数 5 → 4」；
// 3) lastChange.changed 必须与最终 draft 自洽（写 “天数 A → B” 则 draft.days===B 等）；
// 4) 同一时刻 GET /api/workbench 与聊天响应 workbench 的 days/lastChange 一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-date-prec-'));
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

/** lastChange.changed 与最终 workbench 字段自洽（防“日志写 5→4、draft 仍 5 天”） */
function assertLastChangeConsistent(wb) {
  const changed = (wb.lastChange && wb.lastChange.changed) || [];
  for (const c of changed) {
    let m;
    if ((m = /^天数\s+\S+\s+→\s+(\d+)$/.exec(c))) {
      assert.equal(Number(wb.days), Number(m[1]), `lastChange「${c}」与 workbench.days=${wb.days} 不一致`);
    } else if ((m = /^目的地\s+\S+\s+→\s+(\S+)$/.exec(c))) {
      assert.equal(wb.destination, m[1], `lastChange「${c}」与 workbench.destination=${wb.destination} 不一致`);
    } else if ((m = /^(?:出发日期|日期)\s+\S+\s+→\s+(\d{4}-\d{2}-\d{2})$/.exec(c))) {
      assert.equal(wb.startDate, m[1], `lastChange「${c}」与 workbench.startDate=${wb.startDate} 不一致`);
    } else if ((m = /^预算\s+\S+\s+→\s+(\d+)$/.exec(c))) {
      assert.equal(Number(wb.budget), Number(m[1]), `lastChange「${c}」与 workbench.budget=${wb.budget} 不一致`);
    }
  }
}

test('E3 场景：长沙 2 天旧草稿 → 说成都玩3天 → 天数/日期/行程表都按 3 天', async () => {
  const uid = 9001;
  const first = await chat(uid, '下周末去长沙，两天');
  const cid = first.conversationId;
  assert.equal(first.workbench.days, 2);
  assert.equal(first.workbench.destination, '长沙');

  const r = await chat(uid, '我想去成都玩3天，12月25日出发，预算5000，喜欢美食', cid);
  const wb = r.workbench;
  assert.equal(wb.destination, '成都');
  assert.equal(wb.days, 3, `days=${wb.days}`);
  assert.equal(wb.startDate, '2026-12-25');
  assert.equal(wb.endDate, '2026-12-27', `endDate=${wb.endDate}`);
  assert.equal((wb.itinerary || []).length, 3, `itinerary 天数=${(wb.itinerary || []).length}`);
  const changed = (wb.lastChange && wb.lastChange.changed) || [];
  const isFresh = Boolean(wb.lastChange && wb.lastChange.fresh === true);
  assert.ok(isFresh || changed.length === 0,
    `P5 新开题应标记 fresh 或清空 changed，不能沿用旧 diff：lastChange=${JSON.stringify(wb.lastChange || null)}`);
  assert.ok(!changed.some((c) => /^天数\s+2\s+→\s+3$/.test(c)), `不应含旧天数 diff：${JSON.stringify(changed)}`);
  assert.ok(!changed.some((c) => /^目的地\s+长沙\s+→\s+成都$/.test(c)), `不应含旧目的地 diff：${JSON.stringify(changed)}`);
  assertLastChangeConsistent(wb);

  // GET 与聊天响应一致
  const got = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.days, wb.days);
  assert.equal(got.body.endDate, wb.endDate);
  assert.equal(
    JSON.stringify((got.body.lastChange && got.body.lastChange.changed) || []),
    JSON.stringify(changed),
    'GET 与聊天响应 lastChange.changed 应一致',
  );
});

test('5→4 场景：已有 5 天草稿后说去成都玩4天 → days=4、endDate=2027-01-13、lastChange 写 5 → 4', async () => {
  const uid = 9002;
  const first = await chat(uid, '下周去成都玩5天');
  const cid = first.conversationId;
  assert.equal(first.workbench.days, 5, `setup days=${first.workbench.days}`);

  const r = await chat(uid, '去成都玩4天，2027年1月10日出发', cid);
  const wb = r.workbench;
  assert.equal(wb.days, 4, `days=${wb.days}`);
  assert.equal(wb.startDate, '2027-01-10');
  assert.equal(wb.endDate, '2027-01-13', `endDate=${wb.endDate}`);
  const changed = (wb.lastChange && wb.lastChange.changed) || [];
  assert.ok(changed.some((c) => /^天数\s+5\s+→\s+4$/.test(c)), `lastChange=${JSON.stringify(changed)}`);
  assertLastChangeConsistent(wb);
  assert.equal((wb.itinerary || []).length, 4, `itinerary 天数=${(wb.itinerary || []).length}`);

  // 同一时刻 GET 与聊天响应一致
  const got = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.days, 4);
  assert.equal(got.body.endDate, '2027-01-13');
  assert.equal(
    JSON.stringify((got.body.lastChange && got.body.lastChange.changed) || []),
    JSON.stringify(changed),
  );
});

test('明确双端日期仍优先，不被天数覆盖（回归）', async () => {
  const uid = 9003;
  const r = await chat(uid, '12月25日到12月27日去成都，预算5000');
  assert.equal(r.workbench.days, 3);
  assert.equal(r.workbench.startDate, '2026-12-25');
  assert.equal(r.workbench.endDate, '2026-12-27');
  assertLastChangeConsistent(r.workbench);
});
