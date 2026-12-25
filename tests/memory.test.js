const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DB_PATH = path.join(os.tmpdir(), `tuling-memory-${Date.now()}.db`);
process.env.DB_PATH = DB_PATH;
process.env.USE_MOCK = '1';

const db = require('../server/db');
const memory = require('../server/memory');

test.after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB_PATH + suffix); } catch (_) { /* ignore */ }
  }
});

test('写入偏好后可跨“会话”召回且自动去重', () => {
  memory.rememberPreference(1, '不早起');
  memory.rememberPreference(1, '不早起');
  memory.rememberPreference(1, '喜欢博物馆');
  let mem = memory.recall(1);
  assert.deepEqual(mem.preferences.sort(), ['不早起', '喜欢博物馆'].sort());
  assert.equal(mem.facts.filter((f) => f.value === '不早起').length, 1);

  db.close();
  db.open();
  mem = memory.recall(1);
  assert.ok(mem.preferences.includes('不早起'));
});

test('反馈会更新长期记忆并记录事件', () => {
  const updates = memory.applyFeedback(1, '这次行程太赶了，下次轻松点');
  assert.ok(updates.some((u) => u.includes('偏好轻松行程')));
  const mem = memory.recall(1);
  assert.ok(mem.preferences.includes('偏好轻松行程'));
  assert.ok(mem.recentEvents.some((e) => e.type === 'feedback'));
});

test('保存行程后写入历史行程与记忆事件', () => {
  db.run(
    `INSERT INTO trips (user_id, destination, date_range, start_date, end_date, days, budget, transport, preferences_json, itinerary_json, pack_items_json, weather_json, created_at)
     VALUES (1, '长沙', '下周末', '2026-12-12', '2026-12-13', 2, 800, '高铁', '["不早起"]', '[]', '[]', 'null', ?)`,
    new Date().toISOString(),
  );
  const tripId = db.get('SELECT last_insert_rowid() AS id').id;
  memory.rememberTrip(1, {
    id: tripId, destination: '长沙', days: 2, budget: 800, transport: '高铁', preferences: ['不早起'],
  });
  const mem = memory.recall(1);
  assert.ok(mem.historyTrips.some((t) => t.destination === '长沙'));
    // 新语义：长期记忆不再记录预算/目的地/出行方式
    // 新语义：长期记忆不再记录预算/目的地/出行方式
  assert.ok(mem.recentEvents.some((e) => e.type === 'trip_saved'));
});

test('记忆补全只填空槽位，不覆盖用户本轮输入', () => {
  const mem = memory.recall(1);
  const filled = memory.mergeIntoSlots({ destination: '北京', preferences: [], transport: null }, mem);
  assert.equal(filled.transport, null, '新语义：出行方式不从记忆回填');
  assert.ok(filled.preferences.includes('不早起'));

  const keep = memory.mergeIntoSlots({ destination: '上海', preferences: ['偏好美食'], transport: '飞机' }, mem);
  assert.deepEqual(keep.preferences, ['偏好美食']);
  assert.equal(keep.transport, '飞机');
});

test('不同用户记忆隔离，可主动删除记忆', () => {
  memory.rememberPreference(2, '偏好海滨');
  assert.ok(!memory.recall(1).preferences.includes('偏好海滨'));
  assert.ok(memory.recall(2).preferences.includes('偏好海滨'));

  const changed = memory.forget(2, 'preference:偏好海滨');
  assert.equal(changed, 1);
  assert.ok(!memory.recall(2).preferences.includes('偏好海滨'));
});
