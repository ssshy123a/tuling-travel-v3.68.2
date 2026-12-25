// P4：已保存行程删除（服务端归属校验/引用清理/三块面板联动 + 前端二次确认与刷新）。
// 全部用例使用临时目录隔离 DB/env，不触碰正式 server/data/app.db 与 server/.env；零新依赖。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-saved-trip-del-'));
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
const { createBrowserStub, installBrowserGlobals, loadFrontendModules, defaultFetch } = require('./helpers/frontend-dom');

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
    userId, `测试会话${Date.now()}-${Math.random().toString(16).slice(2, 6)}`, now, now,
  ).lastInsertRowid);
}

function addMessage(conversationId, userId, role, content) {
  return Number(db.run(
    'INSERT INTO messages (conversation_id, user_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
    conversationId, userId, role, content, new Date().toISOString(),
  ).lastInsertRowid);
}

function upsertState(conversationId, { draft = null, lastSavedTripId = null, lastSavedSnapshot = null } = {}) {
  db.run(
    `INSERT INTO conversation_state (conversation_id, draft_json, last_saved_trip_id, last_saved_snapshot_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET
       draft_json = excluded.draft_json,
       last_saved_trip_id = excluded.last_saved_trip_id,
       last_saved_snapshot_json = excluded.last_saved_snapshot_json,
       updated_at = excluded.updated_at`,
    conversationId,
    draft == null ? null : JSON.stringify(draft),
    lastSavedTripId,
    lastSavedSnapshot == null ? null : JSON.stringify(lastSavedSnapshot),
    new Date().toISOString(),
  );
}

function readState(conversationId) {
  const row = db.get('SELECT * FROM conversation_state WHERE conversation_id = ?', conversationId);
  if (!row) return null;
  return {
    draft: row.draft_json ? JSON.parse(row.draft_json) : null,
    lastSavedTripId: row.last_saved_trip_id == null ? null : Number(row.last_saved_trip_id),
    lastSavedSnapshot: row.last_saved_snapshot_json ? JSON.parse(row.last_saved_snapshot_json) : null,
  };
}

function addConfirmation({ token, userId, conversationId, action, payload }) {
  const now = new Date();
  const expires = new Date(now.getTime() + 15 * 60 * 1000);
  db.run(
    `INSERT INTO confirmations (token, user_id, conversation_id, action, payload_json, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    token, userId, conversationId, action, JSON.stringify(payload), now.toISOString(), expires.toISOString(),
  );
}

function tripIds(userId) {
  return db.all('SELECT id FROM trips WHERE user_id = ? ORDER BY id', userId).map((r) => Number(r.id));
}

function storedCurrentTripId(userId) {
  const row = db.get('SELECT current_trip_id FROM users WHERE id = ?', userId);
  return row ? row.current_trip_id : null;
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

/* ============================ 服务端行为 ============================ */

test('P4 服务端：删除非当前行程保留当前选择，列表/详情/工作台三处一致', async () => {
  const uid = 701;
  const t1 = addTrip(uid, { destination: '成都', days: 3, packItems: [{ category: '证件', name: '身份证' }] });
  const t2 = addTrip(uid, { destination: '西安', days: 2, packItems: [{ category: '衣物', name: '外套' }] });
  const cid = addConversation(uid);
  agent.setCurrentTripId(uid, t1);

  const r = await api(`/api/trips/${t2}?userId=${uid}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.deleted, true);
  assert.equal(r.body.id, t2);
  assert.equal(r.body.currentTripId, t1);
  assert.equal(storedCurrentTripId(uid), t1, '删除非当前行程不得清空当前选择');

  const list = await api(`/api/trips?userId=${uid}`);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.trips.map((t) => t.id), [t1]);
  assert.equal(list.body.currentTripId, t1);

  const detail = await api(`/api/trips/${t2}?userId=${uid}`);
  assert.equal(detail.status, 404);
  assert.equal(detail.body.ok, false);

  const state = await api(`/api/state?userId=${uid}`);
  assert.equal(state.status, 200);
  assert.deepEqual(state.body.trips.map((t) => t.id), [t1]);
  assert.equal(state.body.currentTripId, t1);

  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.status, 200);
  assert.equal(wb.body.currentTrip.source, 'selected_trip');
  assert.equal(wb.body.currentTrip.tripId, t1);
  assert.deepEqual(wb.body.currentTrip.packItems, [{ category: '证件', name: '身份证' }]);
  assert.ok(!JSON.stringify(wb.body.currentTrip).includes('外套'), '被删行程的行李不得残留');
  assert.ok(!JSON.stringify(wb.body.currentTrip).includes('西安'), '被删行程目的地不得残留');

  const wbAgain = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wbAgain.body.currentTrip.source, 'selected_trip');
  assert.equal(wbAgain.body.currentTrip.tripId, t1);
});

test('P4 服务端：删除当前行程清空选择，三块面板回空态且不回退其它行程', async () => {
  const uid = 702;
  const t1 = addTrip(uid, { destination: '成都', days: 3, packItems: [{ category: '证件', name: '身份证' }] });
  const t2 = addTrip(uid, { destination: '西安', days: 2, packItems: [{ category: '衣物', name: '外套' }] });
  const cid = addConversation(uid);
  agent.setCurrentTripId(uid, t1);

  const r = await api(`/api/trips/${t1}?userId=${uid}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.deleted, true);
  assert.equal(r.body.currentTripId, null);
  assert.equal(storedCurrentTripId(uid), null, 'users.current_trip_id 必须置空');

  const state = await api(`/api/state?userId=${uid}`);
  assert.equal(state.body.currentTripId, null);
  assert.deepEqual(state.body.trips.map((t) => t.id), [t2]);

  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.status, 200);
  assert.equal(wb.body.currentTrip.source, 'none', 'P2：不自动回退到剩余行程');
  assert.equal(wb.body.currentTrip.tripId, null);
  assert.equal(wb.body.currentTrip.destination, null);
  assert.deepEqual(wb.body.currentTrip.packItems, []);
  assert.deepEqual(wb.body.currentTrip.itinerary, []);
  assert.equal(wb.body.currentTrip.reminder.packCount, 0);
  const json = JSON.stringify(wb.body.currentTrip);
  assert.ok(!json.includes('成都') && !json.includes('西安') && !json.includes('身份证') && !json.includes('外套'));

  // 模拟刷新：再次请求结果不变（持久化）
  const again = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(again.body.currentTrip.source, 'none');
  assert.equal(again.body.currentTrip.tripId, null);
  assert.deepEqual(again.body.currentTrip.packItems, []);
});

test('P4 服务端：他人/不存在/重复删除返回 404，不删数据不越权', async () => {
  const uidA = 703;
  const uidB = 704;
  const tA = addTrip(uidA, { destination: '成都', days: 3 });
  const tB = addTrip(uidB, { destination: '上海', days: 3, packItems: [{ category: '其他', name: '他人数据' }] });
  agent.setCurrentTripId(uidA, tA);
  agent.setCurrentTripId(uidB, tB);

  // A 删 B 的行程 → 404，不删、不泄漏
  let r = await api(`/api/trips/${tB}?userId=${uidA}`, { method: 'DELETE' });
  assert.equal(r.status, 404);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.error, '行程不存在');
  assert.ok(tripIds(uidB).includes(tB), '他人行程仍存在');
  assert.equal(storedCurrentTripId(uidB), tB, '他人当前选择不受影响');
  assert.equal(storedCurrentTripId(uidA), tA, '发起方当前选择不受影响');
  const bDetail = await api(`/api/trips/${tB}?userId=${uidB}`);
  assert.equal(bDetail.status, 200);
  assert.deepEqual(bDetail.body.trip.packItems, [{ category: '其他', name: '他人数据' }]);

  // 不存在的 id → 404
  r = await api(`/api/trips/999999?userId=${uidA}`, { method: 'DELETE' });
  assert.equal(r.status, 404);
  assert.equal(r.body.ok, false);
  // 0 与非数字 id → 404，不 500
  r = await api(`/api/trips/0?userId=${uidA}`, { method: 'DELETE' });
  assert.equal(r.status, 404);
  r = await api(`/api/trips/abc?userId=${uidA}`, { method: 'DELETE' });
  assert.equal(r.status, 404);
  assert.equal(r.body.ok, false);

  // 本人首次删除成功，重复删除 404（幂等且不 500）
  r = await api(`/api/trips/${tA}?userId=${uidA}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(r.body.deleted, true);
  r = await api(`/api/trips/${tA}?userId=${uidA}`, { method: 'DELETE' });
  assert.equal(r.status, 404);
  assert.equal(r.body.ok, false);
  assert.deepEqual(tripIds(uidA), []);
  assert.deepEqual(tripIds(uidB), [tB], '另一用户的行程数据未被影响');
});

test('P4 服务端：删除当前行程清理草稿/会话引用与待处理确认单，草稿内容与聊天消息保留', async () => {
  const uid = 705;
  const t1 = addTrip(uid, { destination: '成都', days: 3, packItems: [{ category: '证件', name: '身份证' }] });
  const t2 = addTrip(uid, { destination: '西安', days: 2 });
  const cid = addConversation(uid);
  agent.setCurrentTripId(uid, t1);

  const m1 = addMessage(cid, uid, 'user', '我想去成都玩3天');
  const m2 = addMessage(cid, uid, 'assistant', `行程已保存（编号 ${t1}）`);
  const draft = {
    destination: '成都', days: 3, startDate: '2026-12-20', endDate: '2026-12-22',
    savedTripId: t1, savedSnapshot: { destination: '成都', days: 3 }, saved: true,
    itinerary: [{ day: 1, title: '成都', items: [{ time: '09:00', name: '宽窄巷子' }] }],
    packItems: [{ category: '证件', name: '身份证' }],
  };
  upsertState(cid, { draft, lastSavedTripId: t1, lastSavedSnapshot: { destination: '成都', days: 3 } });
  const undoToken = `p4-undo-${uid}`;
  const saveToken = `p4-save-${uid}`;
  addConfirmation({ token: undoToken, userId: uid, conversationId: cid, action: 'undo_save', payload: { tripId: t1, snapshot: { destination: '成都', days: 3 } } });
  addConfirmation({ token: saveToken, userId: uid, conversationId: cid, action: 'save_trip', payload: { savedTripId: t1, destination: '成都', days: 3 } });

  // 附件独立于行程：上传索引与文件不应受删除行程影响
  const uploadDir = path.join(tmp, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const uploadIndexFile = path.join(uploadDir, 'index.json');
  const uploadFile = path.join(uploadDir, 'keepme.txt');
  const uploadIndexRaw = JSON.stringify([{ id: 'keepme0000000001', name: '票据.txt', stored: 'keepme.txt', ownerUserId: uid, size: 6 }]);
  fs.writeFileSync(uploadIndexFile, uploadIndexRaw);
  fs.writeFileSync(uploadFile, '票据原文');

  const r = await api(`/api/trips/${t1}?userId=${uid}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(r.body.deleted, true);
  assert.deepEqual(tripIds(uid), [t2]);
  assert.equal(fs.readFileSync(uploadIndexFile, 'utf8'), uploadIndexRaw, '删除行程不得修改附件索引');
  assert.equal(fs.readFileSync(uploadFile, 'utf8'), '票据原文', '删除行程不得删除附件文件');

  // 草稿保留（不删除），但去掉指向已删行程的引用
  const st = readState(cid);
  assert.ok(st.draft, '当前会话草稿必须保留');
  assert.equal(st.draft.destination, '成都', '草稿内容不得被删除/改写');
  assert.equal(st.draft.days, 3);
  assert.equal(st.draft.itinerary[0].items[0].name, '宽窄巷子');
  assert.equal(st.draft.savedTripId, undefined, 'draft.savedTripId 必须清理');
  assert.equal(st.draft.savedSnapshot, undefined, 'draft.savedSnapshot 必须清理');
  assert.equal(st.draft.saved, false, '草稿应退回未保存态');
  assert.equal(st.lastSavedTripId, null, 'last_saved_trip_id 必须清理');
  assert.equal(st.lastSavedSnapshot, null, 'last_saved_snapshot 必须清理');

  // 待处理确认单失效，不能把已删行程复活/重新写回
  const undoRow = db.get('SELECT status, payload_json FROM confirmations WHERE token = ?', undoToken);
  const saveRow = db.get('SELECT status, payload_json FROM confirmations WHERE token = ?', saveToken);
  assert.notEqual(undoRow.status, 'pending', 'undo_save 确认单不应保持待处理');
  assert.equal(undoRow.payload_json, '{}');
  assert.notEqual(saveRow.status, 'pending', 'save_trip 确认单不应保持待处理');
  assert.equal(saveRow.payload_json, '{}');
  await assert.rejects(agent.confirm(undoToken, 'accept', uid), /已处理|superseded|不存在/);
  await assert.rejects(agent.confirm(saveToken, 'accept', uid), /已处理|superseded|不存在/);
  assert.ok(!tripIds(uid).includes(t1), '已删行程不得被确认单复活');

  // 消息保留
  const msgs = db.all('SELECT id FROM messages WHERE conversation_id = ? AND user_id = ? ORDER BY id', cid, uid);
  assert.deepEqual(msgs.map((m) => Number(m.id)), [m1, m2], '聊天消息不得随行程删除');

  // 工作台：草稿仍在 → source=draft，但不再带已删行程编号
  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.status, 200);
  assert.equal(wb.body.currentTrip.source, 'draft');
  assert.equal(wb.body.currentTrip.tripId, null, '草稿不再把已删行程 id 当作当前行程编号');
});

test('P4 服务端：删除后会话的 last_saved_trip_id 不产生悬空 session_trip，聊天仍可用', async () => {
  const uid = 706;
  const t1 = addTrip(uid, { destination: '成都', days: 3, packItems: [{ category: '证件', name: '身份证' }] });
  const cid = addConversation(uid);
  agent.setCurrentTripId(uid, t1);
  upsertState(cid, { draft: null, lastSavedTripId: t1, lastSavedSnapshot: null });

  const r = await api(`/api/trips/${t1}?userId=${uid}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(r.body.currentTripId, null);
  const st = readState(cid);
  assert.equal(st.lastSavedTripId, null);

  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.status, 200);
  assert.equal(wb.body.currentTrip.source, 'none');
  assert.equal(wb.body.currentTrip.tripId, null);
  assert.deepEqual(wb.body.currentTrip.packItems, []);
  assert.equal(wb.body.currentTrip.reminder.packCount, 0);

  const state = await api(`/api/state?userId=${uid}&conversationId=${cid}`);
  assert.equal(state.body.currentTripId, null);
  assert.deepEqual(state.body.trips, []);
  assert.equal(state.body.draft, null);

  const chat = await api('/api/chat', { method: 'POST', body: { message: '我的行程还在吗', userId: uid, conversationId: cid } });
  assert.equal(chat.status, 200);
  assert.equal(chat.body.ok, true);
  assert.equal(chat.body.workbench.currentTrip.source, 'none');
  assert.equal(chat.body.workbench.currentTrip.tripId, null);
});

/* ============================ 前端行为 ============================ */

const TRIP_CURRENT = {
  id: 8, destination: '成都', days: 3, budget: 3000, transport: '高铁', dateRange: '12月20日',
  preferences: ['美食'],
  itinerary: [{ day: 1, title: '成都', items: [{ time: '09:00', name: '宽窄巷子' }] }],
  packItems: [{ category: '证件', name: '身份证' }],
};
const TRIP_OTHER = {
  id: 7, destination: '西安', days: 2, budget: 2000, transport: '高铁', dateRange: '12月28日',
  preferences: [],
  itinerary: [{ day: 1, title: '西安', items: [{ time: '09:00', name: '城墙' }] }],
  packItems: [{ category: '衣物', name: '外套' }],
};

function currentTripFor(state) {
  if (state.currentTripId === 8 && state.trips.some((t) => t.id === 8)) {
    return {
      source: 'selected_trip', sourceLabel: '当前选中行程', tripId: 8, destination: '成都', days: 3,
      itinerary: TRIP_CURRENT.itinerary, packItems: TRIP_CURRENT.packItems,
      reminder: { countdownText: '还有 2 天出发', ready: true, tips: ['带好身份证'], packCount: 1, packGroups: [{ category: '证件', names: ['身份证'] }], note: '' },
    };
  }
  return {
    source: 'none', sourceLabel: '暂无行程', tripId: null, destination: null, days: null,
    itinerary: [], packItems: [],
    reminder: { countdownText: '日期待定', ready: false, tips: [], packCount: 0, packGroups: [], note: '' },
  };
}

function makeTripFetchState() {
  const state = { trips: [TRIP_CURRENT, TRIP_OTHER], currentTripId: 8, failDelete: false, calls: [] };
  const jsonResp = (obj, status = 200) => ({
    ok: status < 400, status, json: async () => obj, text: async () => JSON.stringify(obj), body: null,
  });
  const baseFetch = defaultFetch();
  state.fn = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    state.calls.push({ url: u, method });
    if (u.startsWith('/api/state')) {
      return jsonResp({
        mode: 'local', version: '3.68.2', currentTripId: state.currentTripId,
        trips: state.trips,
        memory: { facts: [], preferences: [], recentEvents: [] }, knowledge: {}, stats: {}, knowledgeSearch: {},
      });
    }
    if (u.startsWith('/api/workbench')) {
      const ct = currentTripFor(state);
      return jsonResp({
        completed: ct.source === 'none' ? 0 : 7, total: 7, stages: [], next: [],
        destination: null, itinerary: [], packItems: [], currentTrip: ct,
      });
    }
    if (u.startsWith('/api/conversations')) return jsonResp({ ok: true, conversations: [], hasMore: false, nextCursor: null });
    if (u.startsWith('/api/health')) return jsonResp({ mode: 'local', model: 'rule-only', version: '3.68.2' });
    if (u.startsWith('/api/trips/') && method === 'DELETE') {
      if (state.failDelete) return jsonResp({ ok: false, error: '行程不存在' }, 404);
      const m = u.match(/^\/api\/trips\/(\d+)/);
      const id = m ? Number(m[1]) : NaN;
      if (!state.trips.some((t) => t.id === id)) return jsonResp({ ok: false, error: '行程不存在' }, 404);
      state.trips = state.trips.filter((t) => t.id !== id);
      if (state.currentTripId === id) state.currentTripId = null;
      return jsonResp({ ok: true, deleted: true, id, currentTripId: state.currentTripId });
    }
    return baseFetch(url, opts);
  };
  return state;
}

async function withTripFrontend(env, fn) {
  const dom = createBrowserStub({ localStorage: env.localStorage || {} });
  const restore = installBrowserGlobals(dom, env.fetchImpl);
  let mods;
  try {
    if (env.beforeLoad) env.beforeLoad(dom);
    if (env.onReady) env.onReady(dom);
    mods = await loadFrontendModules();
    await new Promise((r) => setTimeout(r, 30));
    await fn({ dom, mods });
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
}

function installTripButtonStubs(dom, latest) {
  const box = dom.document.getElementById('trip-box');
  box.querySelectorAll = (sel) => {
    if (sel === '.trip-current-btn' || sel === '.trip-delete-btn') {
      const arr = ['8', '7'].map((id) => {
        const b = dom.createElement('button');
        b.dataset.tripId = id;
        return b;
      });
      latest[sel] = arr;
      return arr;
    }
    return [];
  };
}

async function waitUntil(cond, timeoutMs = 1500) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}

test('P4 前端：已保存行程卡片有删除按钮，取消确认不发 DELETE、卡片与选择保持不变', async () => {
  const state = makeTripFetchState();
  const latest = {};
  let confirmCalls = 0;
  await withTripFrontend({
    localStorage: { 'tuling_current_trip_id': '8' },
    fetchImpl: state.fn,
    beforeLoad: (dom) => installTripButtonStubs(dom, latest),
    onReady: (dom) => { dom.window.confirm = () => { confirmCalls += 1; return false; }; },
  }, async ({ dom }) => {
    const html = dom.document.getElementById('trip-box').innerHTML;
    assert.match(html, /trip-delete-btn/, '已保存行程卡片应有删除按钮');
    assert.match(html, /data-trip-id="8"/, '删除按钮应带行程 id');
    assert.match(html, /trip-current-badge/, '既有当前徽标不应被破坏');

    const btn = latest['.trip-delete-btn'].find((b) => b.dataset.tripId === '8');
    assert.ok(btn, '应绑定删除按钮');
    btn.dispatch('click');
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(confirmCalls, 1, '删除必须二次确认');
    assert.equal(state.calls.filter((c) => c.method === 'DELETE').length, 0, '取消确认不得发送 DELETE');
    assert.equal(state.trips.length, 2, '取消后两条行程都保留');
    assert.equal(dom.document.getElementById('trip-box').innerHTML.includes('data-trip-id="8"'), true, '取消后卡片保留');
    assert.match(dom.document.getElementById('trip-box').innerHTML, /trip-current-badge/);
  });
});

test('P4 前端：确认删除当前行程 → DELETE 发送、列表移除、localStorage 清理、两面板来源一致回空态', async () => {
  const state = makeTripFetchState();
  const latest = {};
  await withTripFrontend({
    localStorage: { 'tuling_current_trip_id': '8' },
    fetchImpl: state.fn,
    beforeLoad: (dom) => installTripButtonStubs(dom, latest),
    onReady: (dom) => { dom.window.confirm = () => true; },
  }, async ({ dom, mods }) => {
    assert.equal(mods.state.appState.currentTripId, 8);
    const btn = latest['.trip-delete-btn'].find((b) => b.dataset.tripId === '8');
    btn.dispatch('click');

    const done = await waitUntil(() => state.calls.some((c) => c.method === 'DELETE')
      && state.trips.length === 1
      && !dom.document.getElementById('trip-box').innerHTML.includes('data-trip-id="8"'));
    assert.ok(done, '删除后应刷新列表并移除被删卡片');

    const dels = state.calls.filter((c) => c.method === 'DELETE');
    assert.equal(dels.length, 1, '应只发送一次 DELETE');
    assert.match(dels[0].url, /^\/api\/trips\/8(\?.*)?$/, 'DELETE 目标应为当前行程 id');

    assert.equal(mods.state.appState.currentTripId, null, '当前行程选择应清空');
    assert.equal(dom.store.has('tuling_current_trip_id'), false, 'localStorage 当前行程键应移除');

    const boxHtml = dom.document.getElementById('trip-box').innerHTML;
    assert.ok(!boxHtml.includes('data-trip-id="8"'), '被删行程卡片不得残留');
    assert.match(boxHtml, /data-trip-id="7"/, '其它已保存行程应保留');

    const packSource = dom.document.getElementById('packing-source').textContent;
    const remSource = dom.document.getElementById('sidebar-reminder-source').textContent;
    assert.equal(packSource, '', '空态下来源标注应为空');
    assert.equal(packSource, remSource, '两面板来源标注应一致');

    const packHtml = dom.document.getElementById('packing-box').innerHTML;
    const itinHtml = dom.document.getElementById('itinerary-box').innerHTML;
    const remHtml = dom.document.getElementById('sidebar-reminder-box').innerHTML;
    assert.ok(!packHtml.includes('身份证'), '行李清单不得残留已删行程内容');
    assert.ok(!itinHtml.includes('宽窄巷子'), '当前行程表不得残留已删行程内容');
    assert.ok(!remHtml.includes('带好身份证'), '行前提醒不得残留已删行程内容');
    assert.doesNotMatch(dom.document.getElementById('toast').textContent, /失败/);
    assert.match(dom.document.getElementById('toast').textContent, /行程 #8 已删除/);
  });
});

test('P4 前端：删除非当前行程只减少列表，不改变当前行程与三块面板', async () => {
  const state = makeTripFetchState();
  const latest = {};
  await withTripFrontend({
    localStorage: { 'tuling_current_trip_id': '8' },
    fetchImpl: state.fn,
    beforeLoad: (dom) => installTripButtonStubs(dom, latest),
    onReady: (dom) => { dom.window.confirm = () => true; },
  }, async ({ dom, mods }) => {
    const summaryBefore = dom.document.getElementById('workbench-summary').innerHTML;
    const packBefore = dom.document.getElementById('packing-box').innerHTML;
    const btn = latest['.trip-delete-btn'].find((b) => b.dataset.tripId === '7');
    btn.dispatch('click');
    const done = await waitUntil(() => state.calls.some((c) => c.url.startsWith('/api/trips/7') && c.method === 'DELETE')
      && state.trips.length === 1
      && !dom.document.getElementById('trip-box').innerHTML.includes('data-trip-id="7"'));
    assert.ok(done, '应发送删除 #7 的请求并刷新');
    assert.equal(mods.state.appState.currentTripId, 8, '删除非当前行程不应改变当前选择');
    assert.equal(dom.store.get('tuling_current_trip_id'), '8');
    const boxHtml = dom.document.getElementById('trip-box').innerHTML;
    assert.ok(!boxHtml.includes('data-trip-id="7"'), '被删的非当前行程应移除');
    assert.match(boxHtml, /trip-current-badge/, '当前行程卡片仍高亮');
    assert.equal(dom.document.getElementById('workbench-summary').innerHTML, summaryBefore, '当前工作台摘要不应变化');
    assert.equal(dom.document.getElementById('packing-box').innerHTML, packBefore, '当前行李清单不应变化');
    assert.match(dom.document.getElementById('toast').textContent, /行程 #7 已删除/);
  });
});

test('P4 前端：删除失败（404）提示失败、卡片与当前面板保留、不误清选择', async () => {
  const state = makeTripFetchState();
  state.failDelete = true;
  const latest = {};
  await withTripFrontend({
    localStorage: { 'tuling_current_trip_id': '8' },
    fetchImpl: state.fn,
    beforeLoad: (dom) => installTripButtonStubs(dom, latest),
    onReady: (dom) => { dom.window.confirm = () => true; },
  }, async ({ dom, mods }) => {
    const btn = latest['.trip-delete-btn'].find((b) => b.dataset.tripId === '8');
    btn.dispatch('click');
    const done = await waitUntil(() => state.calls.some((c) => c.method === 'DELETE')
      && dom.document.getElementById('toast').textContent.includes('删除行程失败'));
    assert.ok(done, '失败应给出 toast 提示');
    assert.match(dom.document.getElementById('toast').textContent, /删除行程失败/);
    assert.match(dom.document.getElementById('toast').textContent, /行程不存在/);
    assert.equal(mods.state.appState.currentTripId, 8, '失败不得清空当前选择');
    assert.equal(dom.store.get('tuling_current_trip_id'), '8');
    assert.equal(dom.document.getElementById('trip-box').innerHTML.includes('data-trip-id="8"'), true, '失败后卡片保留');
    assert.match(dom.document.getElementById('packing-box').innerHTML, /身份证/, '失败后当前面板不得被清空');
  });
});
