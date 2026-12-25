// 静态断言保留说明（分类：迁移清单）：保护 EXTRA_COLUMNS.users 含 current_trip_id；真实旧库补列行为已由本文件迁移测试验证，静态仅守住清单本身。
// 回归：当前行程选择持久化到服务端 users.current_trip_id（单一事实来源）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-curtrip-srv-'));
const legacyDb = path.join(tmp, 'legacy.db');
// 先造一个「旧版库」：users 表没有 current_trip_id 列，验证通用迁移补列
{
  const old = new DatabaseSync(legacyDb);
  old.exec("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, nickname TEXT NOT NULL, created_at TEXT NOT NULL)");
  old.prepare('INSERT INTO users (id, nickname, created_at) VALUES (?, ?, ?)').run(1, '老用户', '2026-01-01T00:00:00.000Z');
  old.close();
}

process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = legacyDb;
process.env.USE_MOCK = '1';
process.env.PORT = '0';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const db = require('../server/db');
const workbench = require('../server/workbench');
const agent = require('../server/agent');
const { createServer } = require('../server/index');

let server;
let base;
let citySeq = 0;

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
    over.destination || `城市${++citySeq}`,
    over.dateRange || '',
    over.startDate || null,
    over.endDate || null,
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
    userId, `测试会话${Date.now()}`, now, now,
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

function storedCurrentTripId(userId) {
  const row = db.get('SELECT current_trip_id FROM users WHERE id = ?', userId);
  return row ? row.current_trip_id : null;
}

test('迁移：旧库 users 表自动补 current_trip_id，旧数据保留，来源是 EXTRA_COLUMNS 通用迁移', () => {
  db.open();
  const cols = db.all('PRAGMA table_info(users)').map((c) => c.name);
  assert.ok(cols.includes('current_trip_id'), 'users 表应补出 current_trip_id');
  const row = db.get('SELECT * FROM users WHERE id = 1');
  assert.equal(row.nickname, '老用户', '旧数据保留');
  db.run('UPDATE users SET current_trip_id = ? WHERE id = ?', 123, 1);
  assert.equal(db.get('SELECT current_trip_id FROM users WHERE id = 1').current_trip_id, 123);
  db.run('UPDATE users SET current_trip_id = NULL WHERE id = ?', 1);

  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'db.js'), 'utf8');
  assert.match(src, /users:\s*\{[^}]*current_trip_id:\s*'INTEGER'/, 'EXTRA_COLUMNS.users 应含 current_trip_id');
});

test('API：PUT /api/current-trip 校验归属；GET /api/state、/api/trips 返回 currentTripId；tripId=null 清除', async () => {
  const uid = 1;
  const tripA = addTrip(uid, { destination: '成都', days: 3 });
  const tripB = addTrip(uid, { destination: '西安', days: 2 });
  const otherTrip = addTrip(2, { destination: '上海', days: 1 });

  // 设置自己的行程
  let r = await api('/api/current-trip', { method: 'PUT', body: { userId: uid, tripId: tripA } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.currentTripId, tripA);
  assert.equal(storedCurrentTripId(uid), tripA);

  // 初始化来源：/api/state 与 /api/trips 都返回 currentTripId
  let st = await api(`/api/state?userId=${uid}`);
  assert.equal(st.body.currentTripId, tripA);
  let trips = await api(`/api/trips?userId=${uid}`);
  assert.equal(trips.body.currentTripId, tripA);

  // 他人的行程：拒绝且不改动当前值
  r = await api('/api/current-trip', { method: 'PUT', body: { userId: uid, tripId: otherTrip } });
  assert.ok(r.status >= 400 && r.status < 500, `他人行程应被拒绝，实际 ${r.status}`);
  assert.equal(r.body.ok, false);
  assert.equal(storedCurrentTripId(uid), tripA, '拒绝后当前值应保持不变');
  st = await api(`/api/state?userId=${uid}`);
  assert.equal(st.body.currentTripId, tripA);

  // 不存在的 id / 非法 id
  r = await api('/api/current-trip', { method: 'PUT', body: { userId: uid, tripId: 999999 } });
  assert.ok(r.status >= 400 && r.status < 500);
  assert.equal(storedCurrentTripId(uid), tripA);
  r = await api('/api/current-trip', { method: 'PUT', body: { userId: uid, tripId: 'abc' } });
  assert.equal(r.status, 400);
  assert.equal(storedCurrentTripId(uid), tripA);

  // 清除
  r = await api('/api/current-trip', { method: 'PUT', body: { userId: uid, tripId: null } });
  assert.equal(r.status, 200);
  assert.equal(r.body.currentTripId, null);
  assert.equal(storedCurrentTripId(uid), null);
  st = await api(`/api/state?userId=${uid}`);
  assert.equal(st.body.currentTripId, null);

  // 不带 currentTripId 时 /api/workbench 也能用服务端值（有 conversationId 的已绑定会话）
  const cid = addConversation(uid);
  db.run('UPDATE users SET current_trip_id = ? WHERE id = ?', tripB, uid);
  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.status, 200);
  assert.equal(wb.body.currentTrip.source, 'selected_trip');
  assert.equal(wb.body.currentTrip.tripId, tripB);
});

test('优先级：草稿 > 会话关联行程 > 前端显式 currentTripId > 服务端 users.current_trip_id > 空态', () => {
  const uid = 3;
  const t1 = addTrip(uid, { destination: '成都', days: 3 });
  const t2 = addTrip(uid, { destination: '西安', days: 2 });
  agent.setCurrentTripId(uid, t2);
  assert.equal(storedCurrentTripId(uid), t2);
  const cid = addConversation(uid);

  // 服务端保存值生效
  let ct = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null });
  assert.equal(ct.source, 'selected_trip');
  assert.equal(ct.tripId, t2);

  // 前端显式 currentTripId 优先于服务端保存值
  ct = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null, selectedTripId: t1 });
  assert.equal(ct.source, 'selected_trip');
  assert.equal(ct.tripId, t1);

  // 会话关联行程优先于前端显式
  ct = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null, state: { lastSavedTripId: t1 }, selectedTripId: t2 });
  assert.equal(ct.source, 'session_trip');
  assert.equal(ct.tripId, t1);

  // 草稿优先于全部
  ct = workbench.resolveCurrentTripContext({
    userId: uid, conversationId: cid, draft: { destination: '杭州', days: 4, packItems: [{ category: '其他', name: '草稿项' }] },
    state: { lastSavedTripId: t1 }, selectedTripId: t2,
  });
  assert.equal(ct.source, 'draft');
  assert.equal(ct.destination, '杭州');

  // 服务端值指向他人行程时不得泄漏，也不得自动回退唯一/最近（回到空态）
  const otherTrip = addTrip(999, { destination: '上海', days: 1, packItems: [{ category: '其他', name: '他人数据' }] });
  db.run('UPDATE users SET current_trip_id = ? WHERE id = ?', otherTrip, uid);
  ct = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null });
  assert.equal(ct.source, 'none');
  assert.equal(ct.tripId, null);
  assert.ok(!JSON.stringify(ct).includes('他人数据'));
  assert.ok(!JSON.stringify(ct).includes('上海'));
});

test('唯一已保存行程：服务端无选择时 none；有合法服务端选择时 selected_trip', () => {
  const uid = 4;
  const only = addTrip(uid, { destination: '青岛', days: 2 });
  const cid = addConversation(uid);
  let ct = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null });
  assert.equal(ct.source, 'none');
  assert.equal(ct.tripId, null);

  agent.setCurrentTripId(uid, only);
  ct = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null });
  assert.equal(ct.source, 'selected_trip');
  assert.equal(ct.tripId, only);
});

test('删除当前行程：DELETE /api/trips/:id 清理 users.current_trip_id 并回退', async () => {
  const uid = 5;
  const t1 = addTrip(uid, { destination: '成都', days: 3 });
  const t2 = addTrip(uid, { destination: '西安', days: 2, packItems: [{ category: '证件', name: '身份证' }] });
  agent.setCurrentTripId(uid, t1);
  assert.equal(storedCurrentTripId(uid), t1);

  // 删除非当前行程：选择保留
  let r = await api(`/api/trips/${t2}?userId=${uid}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(storedCurrentTripId(uid), t1, '删除别的行程不应清掉当前选择');

  // 删除当前行程：选择置空，回退到唯一行程（t1 仍存在）→ 再删后无行程
  r = await api(`/api/trips/${t1}?userId=${uid}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(r.body.currentTripId, null);
  assert.equal(storedCurrentTripId(uid), null);

  const ct = workbench.resolveCurrentTripContext({ userId: uid, draft: null });
  assert.equal(ct.source, 'none');

  // 还有行程时：删除当前行程 → 选择清空，不自动回退到唯一/最近行程
  const uid2 = 6;
  addTrip(uid2, { destination: '重庆', days: 2 });
  const b = addTrip(uid2, { destination: '桂林', days: 4 });
  agent.setCurrentTripId(uid2, b);
  const del = agent.deleteTrip(b, uid2);
  assert.equal(del.deleted, true);
  assert.equal(del.currentTripId, null);
  assert.equal(storedCurrentTripId(uid2), null);
  const cid2 = addConversation(uid2);
  const fallback = workbench.resolveCurrentTripContext({ userId: uid2, conversationId: cid2, draft: null });
  assert.equal(fallback.source, 'none');
  assert.equal(fallback.tripId, null);

  // P4：重复删除与不存在的行程统一 404（不再返回 200 deleted:false）
  let miss = await api(`/api/trips/${b}?userId=${uid2}`, { method: 'DELETE' });
  assert.equal(miss.status, 404);
  assert.equal(miss.body.ok, false);
  miss = await api(`/api/trips/999999?userId=${uid2}`, { method: 'DELETE' });
  assert.equal(miss.status, 404);
});

test('resetDemo：清空当前行程选择（服务端字段置空、行程删除后回退 none）', async () => {
  const uid = 7;
  addTrip(uid, { destination: '成都', days: 3 });
  agent.setCurrentTripId(uid, addTrip(uid, { destination: '西安', days: 2 }));
  assert.ok(storedCurrentTripId(uid));

  const r = agent.resetDemo(uid);
  assert.equal(r.ok, true);
  assert.equal(r.currentTripId, null);
  assert.equal(storedCurrentTripId(uid), null, 'users.current_trip_id 应被清空');
  const ct = workbench.resolveCurrentTripContext({ userId: uid, draft: null });
  assert.equal(ct.source, 'none');

  // HTTP 入口（固定重置 user 1）
  const t = addTrip(1, { destination: '成都', days: 2 });
  await api('/api/current-trip', { method: 'PUT', body: { userId: 1, tripId: t } });
  const reset = await api('/api/demo/reset', { method: 'POST' });
  assert.equal(reset.status, 200);
  assert.equal(storedCurrentTripId(1), null);
  const st = await api('/api/state?userId=1');
  assert.equal(st.body.currentTripId, null);
});

test('删除会话：清理悬空的 users.current_trip_id，但不误清有效选择', async () => {
  const uid = 8;
  const t = addTrip(uid, { destination: '杭州', days: 3 });
  agent.setCurrentTripId(uid, t);
  const conv = db.run(
    'INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
    uid, '测试会话', new Date().toISOString(), new Date().toISOString(),
  );
  const convId = Number(conv.lastInsertRowid);

  // 有效选择：删除会话后仍保留
  let res = agent.deleteConversation(convId, uid);
  assert.equal(res.deleted, true);
  assert.equal(res.currentTripId, t);
  assert.equal(storedCurrentTripId(uid), t);

  // 悬空引用（行程已不存在）：删除会话时顺带清理
  db.run('UPDATE users SET current_trip_id = ? WHERE id = ?', 987654, uid);
  const conv2 = db.run(
    'INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
    uid, '测试会话2', new Date().toISOString(), new Date().toISOString(),
  );
  const convId2 = Number(conv2.lastInsertRowid);
  res = agent.deleteConversation(convId2, uid);
  assert.equal(res.currentTripId, null);
  assert.equal(storedCurrentTripId(uid), null);
  assert.equal(workbench.resolveCurrentTripContext({ userId: uid, draft: null }).source, 'none', '会话删除后无 conversationId，不再全局回退');
});

test('无草稿工作台响应复用同一次当前行程解析，避免重复查询行程表', () => {
  const uid = 9;
  const tripId = addTrip(uid, { destination: '苏州', days: 4 });
  agent.setCurrentTripId(uid, tripId);
  const originalGet = db.get;
  let tripSelects = 0;
  db.get = function countedGet(sql, ...args) {
    if (/SELECT \* FROM trips WHERE id = \? AND user_id = \?/.test(String(sql))) tripSelects += 1;
    return originalGet.call(this, sql, ...args);
  };
  try {
    const result = workbench.effectiveDraftForResponse({}, null, { userId: uid });
    assert.equal(result.currentTrip.tripId, tripId);
    assert.equal(result.stageDraft.destination, '苏州');
    assert.equal(result.fromSavedTrip, true);
    assert.equal(tripSelects, 1, '解析当前行程与回退草稿应共享一次行程查询');
  } finally {
    db.get = originalGet;
  }
});

// B3-T3：原「前端静态回归」测试（对 main.js 做正则匹配）已迁移为行为测试：
// - 点击「设为当前行程」→ PUT /api/current-trip：frontend-behavior.test.js「renderTrips：当前卡…」用例；
// - refreshState 以服务端 currentTripId 为准并写回本地缓存：frontend-behavior.test.js「B3-T3 行为：refreshState 以服务端 currentTripId 为准」用例。
