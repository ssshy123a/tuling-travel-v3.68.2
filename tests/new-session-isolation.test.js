// P2：新会话不自动关联已保存行程；只有显式设为当前行程才调用。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-new-session-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.PORT = '0';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const db = require('../server/db');
const agent = require('../server/agent');
const workbench = require('../server/workbench');
const { createServer } = require('../server/index');

let server;
let base;
let tripSeq = 0;

test.before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function addTrip(userId, over = {}) {
  const now = new Date().toISOString();
  const info = db.run(
    `INSERT INTO trips (user_id, destination, date_range, start_date, end_date, days, budget, people, transport,
      preferences_json, itinerary_json, pack_items_json, weather_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'saved', ?)`,
    userId,
    over.destination || `城市${++tripSeq}`,
    over.dateRange || '',
    over.startDate || '2027-03-01',
    over.endDate || '2027-03-03',
    over.days || 3,
    over.budget || 3000,
    over.people || 2,
    over.transport || '高铁',
    JSON.stringify(over.preferences || []),
    JSON.stringify(over.itinerary || []),
    JSON.stringify(over.packItems || []),
    JSON.stringify(over.weather || { condition: '晴', tempLow: 5, tempHigh: 12, rain: false }),
    now,
  );
  return Number(info.lastInsertRowid);
}

function addConversation(userId) {
  const now = new Date().toISOString();
  return Number(db.run(
    'INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
    userId, `新会话${Date.now()}`, now, now,
  ).lastInsertRowid);
}

async function api(pathname, options = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method: options.method || 'GET',
    headers: options.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* non-json */ }
  return { status: res.status, body: json, text };
}

test('新会话：唯一/最近已保存行程不会自动成为当前行程，三块面板保持空态', async () => {
  const uid = 8301;
  const savedId = addTrip(uid, {
    destination: '成都',
    itinerary: [{ day: 1, items: [{ time: '09:00', name: '旧行程专属景点' }] }],
    packItems: ['旧行程专属物品'],
  });

  // 无 conversationId：新会话空态
  let wb = await api(`/api/workbench?userId=${uid}`);
  assert.equal(wb.status, 200);
  assert.equal(wb.body.currentTrip && wb.body.currentTrip.source, 'none');
  assert.ok(!wb.body.currentTrip || wb.body.currentTrip.tripId == null);
  assert.ok(!JSON.stringify(wb.body).includes('旧行程专属景点'));

  // 空会话（没有草稿/没有会话历史关联）：也不能自动回退到唯一行程
  const cid = addConversation(uid);
  wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.status, 200);
  assert.equal(wb.body.currentTrip && wb.body.currentTrip.source, 'none');
  assert.ok(!JSON.stringify(wb.body).includes('旧行程专属物品'), '面板不应带入已保存行程内容');

  const r = await agent.handleChat('帮我列个行李清单', uid, null, {});
  assert.equal(r.intent, 'generate_packing_list');
  assert.ok(!String(r.reply || '').includes('旧行程专属物品'), '行李清单不应读取未选中的已保存行程');
  assert.ok(!String(r.reply || '').includes('成都'), '行李清单不应带入未选中的已保存行程目的地');
  assert.ok(r.workbench.currentTrip == null || r.workbench.currentTrip.source === 'none', '聊天响应也不能偷偷关联已保存行程');

  const rem = await agent.handleChat('帮我做出发提醒', uid, r.conversationId, {});
  assert.equal(rem.intent, 'reminder');
  assert.ok(!String(rem.reply || '').includes('旧行程专属景点'));
  assert.ok(!String(rem.reply || '').includes('旧行程专属物品'));
  assert.ok(rem.workbench.currentTrip == null || rem.workbench.currentTrip.source === 'none');
});

test('新会话按新行程规划，不受同目的地唯一/最近已保存行程影响', async () => {
  const uid = 8302;
  const savedId = addTrip(uid, {
    destination: '成都',
    itinerary: [{ day: 1, items: [{ time: '09:00', name: '旧行程专属景点' }] }],
    packItems: ['旧行程专属物品'],
  });

  const r = await agent.handleChat('我想去成都玩3天，2027年3月1日出发', uid, null, {});
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.draft && r.draft.destination, '成都');
  assert.equal(r.workbench.currentTrip && r.workbench.currentTrip.source, 'draft');
  assert.ok(r.workbench.currentTrip.tripId == null, '新规划不应挂在已保存行程上');
  assert.ok(!r.draft.savedTripId, '新规划草稿不应携带已保存行程归属');
  assert.ok(!JSON.stringify(r.workbench).includes('旧行程专属景点'));
});

test('显式 PUT /api/current-trip 后才显示已保存行程，刷新/新会话保持', async () => {
  const uid = 8303;
  const savedId = addTrip(uid, {
    destination: '成都',
    itinerary: [{ day: 1, items: [{ time: '09:00', name: '显式选择的景点' }] }],
    packItems: ['显式选择的行李'],
    selected: true,
  });

  let wb = await api(`/api/workbench?userId=${uid}`);
  assert.equal(wb.body.currentTrip.source, 'none');

  const put = await api('/api/current-trip', { method: 'PUT', body: { userId: uid, tripId: savedId } });
  assert.equal(put.status, 200);
  assert.equal(put.body.currentTripId, savedId);

  const rem = await agent.handleChat('帮我做出发提醒', uid, null, {});
  assert.equal(rem.intent, 'reminder');
  assert.match(String(rem.reply || ''), /成都/, '显式选择后行前提醒工具应读取该行程');

  wb = await api(`/api/workbench?userId=${uid}`);
  assert.equal(wb.body.currentTrip.source, 'selected_trip');
  assert.equal(wb.body.currentTrip.tripId, savedId);
  assert.equal(wb.body.currentTrip.destination, '成都');
  assert.ok(JSON.stringify(wb.body.currentTrip).includes('显式选择的行李'), '显式选择后行李应跟随该行程');
  assert.equal(wb.body.currentTrip.reminder && wb.body.currentTrip.reminder.packCount, 1, '显式选择后行前提醒应跟随该行程');

  // 刷新（再次请求）仍保持；新会话也不会自动丢掉显式选择
  let again = await api(`/api/workbench?userId=${uid}`);
  assert.equal(again.body.currentTrip.source, 'selected_trip');
  assert.equal(again.body.currentTrip.tripId, savedId);
  const cid = addConversation(uid);
  wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.body.currentTrip.source, 'selected_trip');
  assert.equal(wb.body.currentTrip.tripId, savedId);
});

test('已有会话草稿隔离：新会话不读取其他会话草稿或已保存行程', async () => {
  const uid = 8304;
  addTrip(uid, { destination: '成都' });

  const a = await agent.handleChat('我想去西安玩3天，2027年3月1日出发', uid, null, {});
  assert.equal(a.workbench.currentTrip.source, 'draft');
  const cidA = a.conversationId;

  const b = await agent.handleChat('我想去上海玩2天，2027年4月1日出发', uid, null, {});
  assert.equal(b.workbench.currentTrip.source, 'draft');
  const cidB = b.conversationId;
  assert.notEqual(cidA, cidB);

  const wbA = await api(`/api/workbench?userId=${uid}&conversationId=${cidA}`);
  assert.equal(wbA.body.currentTrip.source, 'draft');
  assert.equal(wbA.body.currentTrip.destination, '西安');
  const wbB = await api(`/api/workbench?userId=${uid}&conversationId=${cidB}`);
  assert.equal(wbB.body.currentTrip.source, 'draft');
  assert.equal(wbB.body.currentTrip.destination, '上海');

  const empty = await api(`/api/workbench?userId=${uid}`);
  assert.equal(empty.body.currentTrip.source, 'none');
  assert.ok(!JSON.stringify(empty.body).includes('西安'));
  assert.ok(!JSON.stringify(empty.body).includes('上海'));
});
