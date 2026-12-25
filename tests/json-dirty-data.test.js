// 回归：数据库 JSON 字段容错解析——单条脏数据不能让接口 500
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-json-safe-'));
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
const tools = require('../server/tools');
const { safeJsonParse, safeJsonArray, safeJsonObject } = require('../server/json-safe');
const { createServer } = require('../server/index');

let server;
let base;
let citySeq = 0;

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

test.before(async () => {
  db.open();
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
    over.days || 2,
    over.budget || 3000,
    over.people || 2,
    over.transport || '高铁',
    JSON.stringify(over.preferences || []),
    JSON.stringify(over.itinerary || []),
    JSON.stringify(over.packItems || []),
    JSON.stringify(over.weather || null),
    now,
  );
  return Number(info.lastInsertRowid);
}

test('json-safe：safeJsonParse / safeJsonArray / safeJsonObject 的容错约定', () => {
  assert.equal(safeJsonParse('{bad', 'F'), 'F');
  assert.deepEqual(safeJsonParse('{"a":1}'), { a: 1 });
  assert.equal(safeJsonParse(null, 'F'), 'F');
  assert.equal(safeJsonParse('', 'F'), 'F');
  assert.deepEqual(safeJsonParse({ a: 1 }), { a: 1 }, '非字符串按原值返回');

  assert.deepEqual(safeJsonArray('["a","b"]'), ['a', 'b']);
  assert.deepEqual(safeJsonArray('{bad'), []);
  assert.deepEqual(safeJsonArray('{"a":1}'), [], '对象不是数组 → []');
  assert.deepEqual(safeJsonArray('null'), []);
  assert.deepEqual(safeJsonArray(null), []);

  assert.deepEqual(safeJsonObject('{"a":1}'), { a: 1 });
  assert.equal(safeJsonObject('{bad'), null);
  assert.equal(safeJsonObject('[1,2]'), null, '数组不是对象 → null');
  assert.deepEqual(safeJsonObject('{bad', {}), {});
  assert.deepEqual(safeJsonObject(undefined, {}), {});
});

test('trips 脏 JSON：getTrips / getTrip / tripRowToDraft 单条容错，列表与详情不抛错', () => {
  const uid = 301;
  const badId = addTrip(uid, { destination: '脏数据城', days: 2 });
  db.run(
    'UPDATE trips SET pack_items_json = ?, weather_json = ?, itinerary_json = ?, preferences_json = ? WHERE id = ?',
    '{bad', '[1,2,3]', 'not-json', '{"a":1}', badId,
  );
  const goodId = addTrip(uid, {
    destination: '好城', days: 3,
    packItems: [{ category: '证件', name: '身份证' }],
    preferences: ['美食'],
    itinerary: [{ day: 1, items: [] }],
    weather: { condition: '晴', tempLow: 1, tempHigh: 9, rain: false },
  });

  const list = agent.getTrips(uid, 20);
  assert.equal(list.length, 2, '脏数据不应让整个列表失败');
  const bad = list.find((t) => t.id === badId);
  assert.deepEqual(bad.packItems, [], 'pack_items_json 损坏 → []');
  assert.deepEqual(bad.itinerary, [], 'itinerary_json 损坏 → []');
  assert.deepEqual(bad.preferences, [], 'preferences_json 非数组 → []');
  assert.equal(bad.weather, null, 'weather_json 非对象 → null');
  const good = list.find((t) => t.id === goodId);
  assert.equal(good.packItems.length, 1, '好数据不受影响');
  assert.equal(good.weather.condition, '晴');

  const one = agent.getTrip(badId, uid);
  assert.deepEqual(one.packItems, []);
  assert.equal(one.weather, null);

  const row = db.get('SELECT * FROM trips WHERE id = ?', badId);
  const draft = workbench.tripRowToDraft(row);
  assert.deepEqual(draft.packItems, []);
  assert.deepEqual(draft.itinerary, []);
  assert.deepEqual(draft.preferences, []);
  assert.equal(draft.weather, null);
});

test('API：/api/trips、/api/trips/:id、/api/state、/api/workbench 遇到脏行程 JSON 仍 200', async () => {
  const uid = 302;
  const badId = addTrip(uid, { destination: '脏数据城', days: 2 });
  db.run(
    'UPDATE trips SET pack_items_json = ?, weather_json = ?, itinerary_json = ?, preferences_json = ? WHERE id = ?',
    '{bad', 'not-json', '[]}{', '"broken"', badId,
  );

  let r = await api(`/api/trips?userId=${uid}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.trips.length, 1);
  assert.deepEqual(r.body.trips[0].packItems, []);
  assert.deepEqual(r.body.trips[0].itinerary, []);
  assert.deepEqual(r.body.trips[0].preferences, []);
  assert.equal(r.body.trips[0].weather, null);

  r = await api(`/api/trips/${badId}?userId=${uid}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.trip.destination, '脏数据城');
  assert.deepEqual(r.body.trip.packItems, []);

  r = await api(`/api/state?userId=${uid}`);
  assert.equal(r.status, 200);
  const stTrip = r.body.trips.find((t) => t.id === badId);
  assert.ok(stTrip, '/api/state 仍能返回行程');
  assert.deepEqual(stTrip.packItems, []);
  assert.equal(stTrip.weather, null);

  const convNow = new Date().toISOString();
  const cid = Number(db.run(
    'INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
    uid, '脏数据会话', convNow, convNow,
  ).lastInsertRowid);
  // P2：未显式选择时唯一行程也不再自动回退；显式选中后仍能容错脏 JSON
  r = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.currentTrip.source, 'none');
  assert.equal(r.body.currentTrip.tripId, null);
  r = await api(`/api/workbench?userId=${uid}&conversationId=${cid}&currentTripId=${badId}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.currentTrip.source, 'selected_trip');
  assert.equal(r.body.currentTrip.tripId, badId);
  assert.deepEqual(r.body.currentTrip.packItems, [], '脏 packItems → []，提醒仍可用');
  assert.equal(typeof r.body.currentTrip.reminder.countdownText, 'string');
});

test('conversation_state 脏 JSON：loadState / /api/workbench / /api/state / /api/chat 不 500', async () => {
  const uid = 303;
  const now = new Date().toISOString();
  const conv = db.run(
    'INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
    uid, '坏会话', now, now,
  );
  const cid = Number(conv.lastInsertRowid);
  db.run(
    `INSERT INTO conversation_state (conversation_id, pending_intent, pending_slots_json, draft_json,
       pending_action, pending_options, last_saved_trip_id, last_saved_snapshot_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    cid, 'plan_trip', '{bad-slots', '{bad-draft', '{bad-action', '{bad-options', null, '{bad-snap', now,
  );

  const state = agent.loadState(cid);
  assert.equal(state.draft, null, 'draft_json 损坏 → null');
  assert.equal(state.pendingSlots, null);
  assert.equal(state.pendingAction, null);
  assert.deepEqual(state.pendingOptions, [], 'pending_options 损坏 → []');
  assert.equal(state.lastSavedSnapshot, null);

  let r = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.hasDraft, false);
  assert.ok(r.body.currentTrip, 'currentTrip 仍返回');
  assert.equal(r.body.currentTrip.source, 'none');

  r = await api(`/api/state?userId=${uid}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.draft, null);
  assert.deepEqual(r.body.trips, []);

  r = await api('/api/chat', { method: 'POST', body: { message: '你好', userId: uid, conversationId: cid } });
  assert.equal(r.status, 200, `chat 不应 500：${r.text.slice(0, 120)}`);
  assert.ok(r.body.reply);
});

test('tools：损坏的确认 payload 返回可读错误而非 SyntaxError；损坏行程的 reminder.build 正常返回', async () => {
  const uid = 304;
  const now = new Date().toISOString();
  const token = `cfm_bad_${Date.now()}`;
  db.run(
    `INSERT INTO confirmations (token, user_id, conversation_id, action, payload_json, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    token, uid, null, 'save_trip', '{bad', 'pending', now, new Date(Date.now() + 600000).toISOString(),
  );
  await assert.rejects(
    () => tools.run('trip.commit', { token, userId: uid }),
    (e) => !(e instanceof SyntaxError) && /确认信息已失效/.test(e.message),
    '损坏 payload 应抛业务错误而不是 SyntaxError',
  );

  const tripId = addTrip(uid, { destination: '脏提醒城', days: 2, startDate: '2026-12-25' });
  db.run(
    'UPDATE trips SET preferences_json = ?, pack_items_json = ?, weather_json = ? WHERE id = ?',
    '{bad', '{bad2', 'bad3', tripId,
  );
  const rem = await tools.run('reminder.build', { tripId }, { userId: uid });
  assert.ok(rem && rem.result, 'reminder.build 应正常返回');
  assert.deepEqual(rem.result.trip.preferences, [], '损坏偏好 → []');
  assert.ok(Array.isArray(rem.result.sections));
  assert.ok(rem.result.sections.some((s) => /天气与穿着/.test(s.title)));
});
