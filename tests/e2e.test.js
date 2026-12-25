const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DB_PATH = path.join(os.tmpdir(), `tuling-e2e-${Date.now()}.db`);
process.env.DB_PATH = DB_PATH;
process.env.USE_MOCK = '1';
process.env.PORT = '0';

const db = require('../server/db');
const { createServer } = require('../server/index');

let server;
let base;
let conversationId;

test.before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB_PATH + suffix); } catch (_) { /* ignore */ }
  }
});

async function chat(message, opts = {}) {
  // opts.fresh：用全新会话，避免前面的测试把草稿留在同一个会话里，
  // 导致“缺槽位追问”这类依赖空草稿的用例被前序状态污染。
  // 新会话一旦建立就接管 conversationId，后续对话继续用这个新会话。
  const useId = opts.fresh ? null : conversationId;
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, conversationId: useId }),
  });
  const data = await res.json();
  if (data.conversationId) conversationId = data.conversationId;
  return data;
}

test('健康检查返回模式与数据库信息', async () => {
  const r = await fetch(`${base}/api/health`).then((x) => x.json());
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'local');
  assert.match(r.db, /tuling-e2e/);
});

test('规划行程：意图、工具、草稿、知识来源与落库日志', async () => {
  const r = await chat('下周末去长沙，两天，预算800，不想太早起');
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.draft.destination, '长沙');
  assert.equal(r.draft.days, 2);
  assert.ok(r.draft.itinerary.length >= 2);
  assert.ok(r.toolTrace.some((t) => t.tool === 'weather.get_forecast' && t.ok));
  assert.ok(r.toolTrace.some((t) => t.tool === 'map.search_place' && t.ok));
  assert.ok(r.toolTrace.some((t) => t.tool === 'budget.estimate' && t.ok));
  assert.ok(r.knowledgeRefs.length > 0);
  assert.match(r.reply, /Day1/);

  const row = db.get('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?', r.conversationId);
  assert.ok(row.n >= 2);
  const logs = db.get('SELECT COUNT(*) AS n FROM chat_logs WHERE conversation_id = ?', r.conversationId);
  assert.equal(logs.n, 1);
  const calls = db.get('SELECT COUNT(*) AS n FROM tool_calls WHERE conversation_id = ?', r.conversationId);
  assert.ok(calls.n >= 3);
});

test('生成行李清单会结合草稿天气与偏好', async () => {
  const r = await chat('帮我列一下要带什么');
  assert.equal(r.intent, 'generate_packing_list');
  assert.ok(r.toolTrace.some((t) => t.tool === 'packing.generate' && t.ok));
  assert.ok(r.draft.packItems.length > 0);
  assert.match(r.reply, /证件|电子|衣物/);
});

test('保存前不写库，确认后才写入', async () => {
  const before = db.get('SELECT COUNT(*) AS n FROM trips').n;
  const r = await chat('就按这个保存');
  assert.equal(r.intent, 'save_trip');
  assert.equal(r.needConfirm, true);
  assert.ok(r.confirmation.token.startsWith('cfm_'));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM trips').n, before);

  const confirmed = await fetch(`${base}/api/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: r.confirmation.token }),
  }).then((x) => x.json());
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.decision, 'accepted');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM trips').n, before + 1);
  assert.ok(confirmed.trip.id > 0);
});

test('保存后仍可基于最近行程做雨天调整', async () => {
  const r = await chat('下午下雨，岳麓山还去吗');
  assert.equal(r.intent, 'adjust_trip');
  assert.match(r.reply, /室内|降雨|雨天/);
});

test('反馈更新长期记忆', async () => {
  const r = await chat('这次行程太赶了，下次轻松点');
  assert.equal(r.intent, 'feedback');
  assert.ok(r.memory.preferences.includes('偏好轻松行程'));
});

test('天气查询走实时工具或明确标注估计来源', async () => {
  const r = await chat('长沙周末下雨吗');
  assert.equal(r.intent, 'query_weather');
  assert.match(r.reply, /天气/);
  assert.match(r.reply, /实时天气|气候估计/);
});

test('缺槽位追问后，补充目的地可继续规划', async () => {
  // 用独立会话：本用例验证的是“空草稿时先追问、补充后继续”，
  // 若沿用前面的会话，草稿里已有目的地就不会追问了。
  // 另外要暂时清掉已保存的行程——否则系统会把它当成上下文，
  // 认为“用户已经有行程了”，也不会追问（这是 v3.16 的正确行为）。
  // 清完立刻备份并在用例结束时恢复，避免影响后面的日历导出用例。
  const backup = db.all('SELECT * FROM trips WHERE user_id = 1');
  db.run('DELETE FROM trips WHERE user_id = 1');
  try {
    const ask = await chat('帮我规划一下', { fresh: true });
    assert.equal(ask.intent, 'plan_trip');
    assert.equal(ask.needClarify, true);
    const follow = await chat('长沙');
    assert.equal(follow.intent, 'plan_trip');
    assert.equal(follow.needClarify, true, '只补了目的地，还缺天数 → 继续追问（D11/Q1=A）');
    const days = await chat('3天');
    assert.equal(days.draft.destination, '长沙');
    assert.equal(days.workbench.days, 3);
  } finally {
    for (const t of backup) {
      db.run(
        `INSERT INTO trips (id, user_id, destination, date_range, start_date, end_date, days, budget,
          transport, preferences_json, itinerary_json, pack_items_json, weather_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        t.id, t.user_id, t.destination, t.date_range, t.start_date, t.end_date, t.days, t.budget,
        t.transport, t.preferences_json, t.itinerary_json, t.pack_items_json, t.weather_json, t.created_at,
      );
    }
  }
});

test('票务类请求不误触发规划，而是明确的超出范围', async () => {
  // 「帮我订一张票」不是规划，也不是「没听懂」——是听懂了但做不到
  const r = await chat('帮我订一张明天去长沙的票');
  assert.equal(r.intent, 'out_of_scope');
  assert.equal(r.action, 'out_of_scope');
});

test('SSE 流式接口返回 meta / delta / done 事件', async () => {
  const res = await fetch(`${base}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '你好' }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /event: meta/);
  assert.match(text, /event: delta/);
  assert.match(text, /event: done/);
  assert.match(text, /"intent":"chitchat"/);
});

test('状态接口、知识检索与日历导出可用', async () => {
  const state = await fetch(`${base}/api/state`).then((x) => x.json());
  assert.ok(state.trips.length >= 1);
  assert.ok(state.stats.messages > 0);
  assert.ok(state.knowledge.total >= 30);

  const kb = await fetch(`${base}/api/knowledge/search?q=${encodeURIComponent('长沙下雨')}&city=${encodeURIComponent('长沙')}`).then((x) => x.json());
  assert.ok(kb.results.length > 0);

  const tripId = state.trips[0].id;
  const cal = await fetch(`${base}/api/trips/${tripId}/calendar.ics`);
  assert.equal(cal.status, 200);
  const ics = await cal.text();
  assert.match(ics, /BEGIN:VCALENDAR/);
});

test('演示重置会清空用户数据但保留知识库', async () => {
  const r = await fetch(`${base}/api/demo/reset`, { method: 'POST' }).then((x) => x.json());
  assert.equal(r.ok, true);
  const state = await fetch(`${base}/api/state`).then((x) => x.json());
  assert.equal(state.trips.length, 0);
  assert.equal(state.memory.preferences.length, 0);
  assert.ok(state.knowledge.total >= 30);

  const stale = await fetch(`${base}/api/messages?conversationId=999999`);
  assert.equal(stale.status, 200);
  const staleBody = await stale.json();
  assert.equal(staleBody.messages.length, 0);
});
