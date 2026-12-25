// P1：长期记忆偏好进入规划；偏好变更后整份行程重排；否定/跨用户边界。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-pref-adapt-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const db = require('../server/db');
const agent = require('../server/agent');
const memory = require('../server/memory');

async function chat(uid, message, conversationId = null) {
  return agent.handleChat(message, uid, conversationId, {});
}

test('长期记忆偏好与忌口进入新规划草稿，并在 3 天行程中体现', async () => {
  const uid = 701;
  memory.rememberPreference(uid, '偏好美食');
  memory.rememberPreference(uid, '不吃辣');

  const r = await chat(uid, '我想去成都玩3天，12月25日出发，预算5000');
  assert.equal(r.intent, 'plan_trip');
  assert.ok(r.draft, '应返回当前草稿');
  assert.ok((r.draft.preferences || []).includes('偏好美食'), '记忆中的美食偏好应进入草稿');
  assert.ok((r.draft.preferences || []).includes('不吃辣'), '记忆中的忌口应进入草稿');
  assert.equal(r.workbench.itinerary.length, 3);
  const text = JSON.stringify(r.workbench.itinerary);
  assert.match(text, /清淡|不吃辣/, '行程应体现清淡忌口');
  assert.match(text, /美食|小吃|本地/, '行程应体现美食偏好');
});

test('无偏好用户正常规划，不误用其他用户/其他会话的偏好', async () => {
  const otherUid = 702;
  memory.rememberPreference(otherUid, '偏好美食');
  memory.rememberPreference(otherUid, '不吃辣');

  const uid = 703;
  const r = await chat(uid, '我想去西安玩3天，12月25日出发');
  assert.equal(r.intent, 'plan_trip');
  assert.deepEqual(r.draft.preferences || [], [], '无偏好用户草稿不应带偏好');
  assert.equal(r.workbench.itinerary.length, 3);
  const text = JSON.stringify(r.workbench.itinerary);
  assert.doesNotMatch(text, /清淡|偏好美食|自然风景/, '不应串用其他用户的偏好');
});

test('用户明确变更偏好：记忆更新、3 天行程全部重排、回复说明整份行程、已保存行程不变', async () => {
  const uid = 704;
  memory.rememberPreference(uid, '偏好辣');
  memory.rememberPreference(uid, '偏好美食');

  const before = await chat(uid, '我想去成都玩3天，12月25日出发，预算5000');
  const cid = before.conversationId;
  assert.equal(before.intent, 'plan_trip');
  assert.ok((before.draft.preferences || []).includes('偏好辣'));
  const oldItin = JSON.stringify(before.draft.itinerary);

  // 预置一条已保存的旧版本行程：偏好变更不得自动改写它
  const savedItinJson = JSON.stringify([{ day: 1, items: [{ time: '12:30', name: '午餐', note: '火锅、串串' }] }]);
  const savedId = Number(db.run(
    `INSERT INTO trips (user_id, destination, date_range, start_date, end_date, days, budget, people, transport,
      preferences_json, itinerary_json, pack_items_json, weather_json, status, created_at)
     VALUES (?, '成都', '', '2026-12-25', '2026-12-27', 3, 5000, 1, '高铁', ?, ?, '[]', 'null', 'saved', ?)`,
    uid, JSON.stringify(['偏好辣']), savedItinJson, new Date().toISOString(),
  ).lastInsertRowid);

  const after = await chat(uid, '我现在不吃辣了，喜欢清淡', cid);
  assert.equal(after.intent, 'adjust_trip');
  assert.ok((after.draft.preferences || []).includes('不吃辣'), '草稿应更新为不吃辣');
  assert.ok(!(after.draft.preferences || []).includes('偏好辣'), '旧辣偏好应退出草稿');
  assert.equal(after.draft.itinerary.length, 3);
  assert.notEqual(JSON.stringify(after.draft.itinerary), oldItin, '偏好变化后整份行程应重排');
  for (const day of after.draft.itinerary) {
    assert.match(JSON.stringify(day), /清淡|不吃辣/, `Day${day.day} 应体现新忌口`);
  }
  assert.doesNotMatch(JSON.stringify(after.draft.itinerary), /火锅|串串/, '旧辣味餐食不应继续主导行程');
  assert.match(after.reply, /整份行程|全部.*天|所有天/, '回复应说明整份行程已调整');

  const mem = memory.recall(uid);
  assert.ok(mem.dietary.includes('不吃辣'), '长期记忆应新增不吃辣');
  assert.ok(!mem.preferences.includes('偏好辣'), '长期记忆应移除旧辣偏好');

  const saved = db.get('SELECT itinerary_json, preferences_json FROM trips WHERE id = ?', savedId);
  assert.equal(saved.itinerary_json, savedItinJson, '不应自动修改已保存行程');
  assert.deepEqual(JSON.parse(saved.preferences_json), ['偏好辣']);

  // 新会话/刷新后按新偏好继续：旧偏好不再覆盖结果
  const fresh = await chat(uid, '我想去成都玩3天，12月25日出发');
  assert.ok((fresh.draft.preferences || []).includes('不吃辣'));
  assert.ok(!(fresh.draft.preferences || []).includes('偏好辣'));
  assert.doesNotMatch(JSON.stringify(fresh.draft.itinerary), /火锅|串串/);
});

test('改成自然风景 / 节奏改慢：偏好变化驱动整份行程，不被旧偏好覆盖', async () => {
  const uid = 705;
  memory.rememberPreference(uid, '喜欢博物馆');
  let r = await chat(uid, '我想去成都玩3天，12月25日出发');
  assert.ok((r.draft.preferences || []).includes('喜欢博物馆'));

  r = await chat(uid, '改成喜欢自然风景', r.conversationId);
  assert.equal(r.intent, 'adjust_trip');
  assert.ok((r.draft.preferences || []).includes('喜欢自然风景'));
  assert.ok(!(r.draft.preferences || []).includes('喜欢博物馆'), '被替换的旧兴趣偏好应退出草稿');
  assert.equal(r.draft.itinerary.length, 3);
  for (const day of r.draft.itinerary) {
    assert.match(JSON.stringify(day), /自然风景|自然/, `Day${day.day} 应体现自然风景偏好`);
  }
  const mem = memory.recall(uid);
  assert.ok(mem.preferences.includes('喜欢自然风景'));
  assert.ok(!mem.preferences.includes('喜欢博物馆'));

  const uid2 = 706;
  let r2 = await chat(uid2, '我想去成都玩3天，12月25日出发');
  r2 = await chat(uid2, '节奏改慢一点', r2.conversationId);
  assert.equal(r2.intent, 'adjust_trip');
  assert.ok((r2.draft.preferences || []).includes('偏好轻松行程'));
  assert.equal(r2.draft.itinerary.length, 3);
  const placeCounts = r2.draft.itinerary.map((day) => day.items.filter((it) => /^\d{2}:\d{2}$/.test(it.time) && it.name !== '午餐').length);
  assert.ok(placeCounts.every((n) => n <= 2), `轻松节奏每天应减少景点安排，实际 ${placeCounts.join('/')}`);
  assert.ok(!r2.draft.timeWindows || r2.draft.timeWindows.length === 0, '节奏句不应被误解析成 01:00 时段');
});

test.after(() => {
  try { db.close(); } catch (_) { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
