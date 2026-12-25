// 静态断言保留说明（分类：面板接线）：保护 renderPacking/renderSidebarReminder 读取 wb.currentTrip 的接线与三态来源文案；优先级与同源规则的行为测试在同文件前部及 tests/api-contract.test.js。
const { readFrontendSource } = require('./helpers/frontend-source');
// 回归：行李清单 / 行前提醒统一显示「当前行程」（同一份 currentTrip 数据源）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-curtrip-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.PORT = '0';
process.env.LLM_PROVIDER = 'local';
// 天气请求立即失败，走本地气候估计，避免用例依赖外网
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const db = require('../server/db');
const workbench = require('../server/workbench');
const agent = require('../server/agent');
const { createServer } = require('../server/index');

let server;
let base;
let citySeq = 0;
let convSeq = 0;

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
    userId, `会话${++convSeq}`, now, now,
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

test('无任何行程/草稿 → currentTrip.source = none（空对象不算草稿）', () => {
  const uid = 101;
  const ct = workbench.resolveCurrentTripContext({ userId: uid, draft: null });
  assert.equal(ct.source, 'none');
  assert.equal(ct.sourceLabel, '暂无行程');
  assert.equal(ct.tripId, null);
  assert.deepEqual(ct.packItems, []);
  assert.equal(ct.reminder.packCount, 0);

  const empty = workbench.resolveCurrentTripContext({ userId: uid, draft: {} });
  assert.equal(empty.source, 'none', '空对象不能当草稿');
  const created = workbench.resolveCurrentTripContext({ userId: uid, draft: { createdAt: '2026-01-01' } });
  assert.equal(created.source, 'none', '只有 createdAt 的草稿也不能当行程');
});

test('唯一已保存行程、无草稿 → 空态；显式选择后才展示 packItems/reminder 同源', () => {
  const uid = 102;
  const pack = [{ category: '证件', name: '身份证' }, { category: '衣物', name: '外套' }];
  const id = addTrip(uid, {
    destination: '成都', days: 3, startDate: '2026-12-25',
    packItems: pack,
    preferences: ['美食'],
  });
  const now = new Date('2026-12-20T00:00:00');
  const cid = addConversation(uid);
  const empty = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null, now });
  assert.equal(empty.source, 'none');
  assert.equal(empty.tripId, null);

  const ct = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null, selectedTripId: id, now });
  assert.equal(ct.source, 'selected_trip');
  assert.equal(ct.sourceLabel, '当前选中行程');
  assert.equal(ct.tripId, id);
  assert.equal(ct.destination, '成都');
  assert.equal(ct.days, 3);
  assert.equal(ct.endDate, '2026-12-27', '结束日应为出发日 + 2 天');
  assert.deepEqual(ct.packItems, pack);
  assert.equal(ct.reminder.packCount, 2, '提醒里的清单数量来自同一行程');
  assert.equal(ct.reminder.countdownText, '还有 5 天出发');
  assert.ok(ct.reminder.packGroups.some((g) => g.category === '证件' && g.names.includes('身份证')));
});

test('多条行程 + currentTripId → selected_trip；他人/不存在 id 不泄漏并回到空态', () => {
  const uid = 103;
  const tripA = addTrip(uid, { destination: '成都', days: 3, packItems: [{ category: '证件', name: 'A证件' }] });
  const tripB = addTrip(uid, { destination: '西安', days: 2, packItems: [{ category: '衣物', name: 'B外套' }] });
  const otherUserTrip = addTrip(999, { destination: '上海', days: 1, packItems: [{ category: '其他', name: '他人数据' }] });
  const cid = addConversation(uid);

  const selected = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null, selectedTripId: tripA });
  assert.equal(selected.source, 'selected_trip');
  assert.equal(selected.sourceLabel, '当前选中行程');
  assert.equal(selected.tripId, tripA);
  assert.equal(selected.packItems[0].name, 'A证件');
  assert.ok(!JSON.stringify(selected).includes('他人数据'));

  // 传他人的行程 id：必须忽略，不能回退到唯一/最近行程
  const leakAttempt = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null, selectedTripId: otherUserTrip });
  assert.equal(leakAttempt.source, 'none');
  assert.equal(leakAttempt.tripId, null);
  assert.ok(!JSON.stringify(leakAttempt).includes('他人数据'), '不能泄漏他人行程');
  assert.ok(!JSON.stringify(leakAttempt).includes('上海'));

  // 不存在的 id 同样不报错，也不自动回退 recent
  const missing = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null, selectedTripId: 987654321 });
  assert.equal(missing.source, 'none');
  assert.equal(missing.tripId, null);

  // 非法字符串同样忽略
  const bad = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null, selectedTripId: 'abc' });
  assert.equal(bad.source, 'none');
  assert.equal(bad.tripId, null);
});

test('多条行程、无草稿、未传 currentTripId → 空态，不自动取最近保存', () => {
  const uid = 104;
  addTrip(uid, { destination: '青岛', days: 2, packItems: [{ category: '证件', name: '旧行程' }] });
  addTrip(uid, { destination: '厦门', days: 4, packItems: [{ category: '衣物', name: '新行程' }] });
  const cid = addConversation(uid);
  const ct = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null });
  assert.equal(ct.source, 'none');
  assert.equal(ct.tripId, null);
  assert.equal(ct.destination, null);
  assert.deepEqual(ct.packItems, []);
});

test('当前会话有草稿 → draft 优先于已保存/选中行程，包含未保存修改的 packItems', () => {
  const uid = 105;
  const savedId = addTrip(uid, { destination: '西安', days: 2, packItems: [{ category: '衣物', name: '已保存外套' }] });
  const draft = {
    destination: '杭州', days: 4, startDate: '2026-12-25',
    packItems: [{ category: '其他', name: '草稿新增项' }],
  };
  const ct = workbench.resolveCurrentTripContext({ userId: uid, draft, selectedTripId: savedId, now: new Date('2026-12-20T00:00:00') });
  assert.equal(ct.source, 'draft');
  assert.equal(ct.sourceLabel, '当前草稿');
  assert.equal(ct.tripId, null, '草稿未关联已保存行程');
  assert.equal(ct.destination, '杭州');
  assert.equal(ct.days, 4);
  assert.equal(ct.endDate, '2026-12-28');
  assert.deepEqual(ct.packItems, [{ category: '其他', name: '草稿新增项' }]);
  assert.equal(ct.reminder.packCount, 1);
  assert.ok(!JSON.stringify(ct).includes('已保存外套'), '草稿优先，不能混入已保存行程的清单');
});

test('当前会话无草稿但 state.savedTripId / lastSavedTripId 指向某行程 → session_trip', () => {
  const uid = 106;
  const sessionTrip = addTrip(uid, { destination: '南京', days: 3, packItems: [{ category: '证件', name: '会话行程证件' }] });
  const selectedTrip = addTrip(uid, { destination: '重庆', days: 2, packItems: [{ category: '衣物', name: '选中行程外套' }] });

  const bySaved = workbench.resolveCurrentTripContext({
    userId: uid, draft: null, state: { savedTripId: sessionTrip }, selectedTripId: selectedTrip,
  });
  assert.equal(bySaved.source, 'session_trip');
  assert.equal(bySaved.sourceLabel, '当前会话行程');
  assert.equal(bySaved.tripId, sessionTrip);
  assert.equal(bySaved.packItems[0].name, '会话行程证件');

  const byLast = workbench.resolveCurrentTripContext({
    userId: uid, draft: null, state: { lastSavedTripId: sessionTrip }, selectedTripId: selectedTrip,
  });
  assert.equal(byLast.source, 'session_trip');
  assert.equal(byLast.tripId, sessionTrip);
});

test('API 集成：GET /api/workbench 接受 currentTripId 并返回 currentTrip；无草稿时行程表口径不变', async () => {
  const uid = 107;
  const tripA = addTrip(uid, { destination: '成都', days: 3, packItems: [{ category: '证件', name: '身份证' }] });
  const tripB = addTrip(uid, { destination: '西安', days: 2, packItems: [{ category: '衣物', name: '外套' }] });
  const cid = addConversation(uid);

  const selected = await api(`/api/workbench?userId=${uid}&conversationId=${cid}&currentTripId=${tripA}`);
  assert.equal(selected.status, 200);
  assert.equal(selected.body.currentTrip.source, 'selected_trip');
  assert.equal(selected.body.currentTrip.tripId, tripA);
  assert.equal(selected.body.currentTrip.packItems[0].name, '身份证');
  assert.equal(selected.body.currentTrip.reminder.packCount, 1);
  // #itinerary-box 口径不变：无会话草稿时行程表仍为空，不回填已保存行程
  assert.equal(selected.body.hasDraft, false);
  assert.deepEqual(selected.body.itinerary, []);
  assert.equal(selected.body.destination, null);

  const recent = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(recent.body.currentTrip.source, 'none');
  assert.equal(recent.body.currentTrip.tripId, null);

  const invalid = await api(`/api/workbench?userId=${uid}&conversationId=${cid}&currentTripId=not-a-number`);
  assert.equal(invalid.status, 200, '非法 currentTripId 不报错');
  assert.equal(invalid.body.currentTrip.source, 'none');

  const missing = await api(`/api/workbench?userId=${uid}&conversationId=${cid}&currentTripId=999999`);
  assert.equal(missing.body.currentTrip.source, 'none');
  assert.equal(missing.body.currentTrip.tripId, null);
});

test('API：无 conversationId 的 /api/workbench 不读取其它会话的最新草稿（新会话不残留旧草稿）', async () => {
  const uid = 109;
  const now = new Date().toISOString();
  const cid = Number(db.run(
    'INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
    uid, '旧草稿会话', now, now,
  ).lastInsertRowid);
  db.run(
    'INSERT INTO conversation_state (conversation_id, pending_intent, draft_json, updated_at) VALUES (?, ?, ?, ?)',
    cid, 'plan_trip', JSON.stringify({ destination: '旧草稿城市', days: 2 }), now,
  );
  const r = await api(`/api/workbench?userId=${uid}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.hasDraft, false, '无 conversationId 不应把其它会话草稿当作当前草稿');
  assert.notEqual(r.body.currentTrip.source, 'draft');
  assert.equal(r.body.destination, null);
  assert.equal(r.body.currentTrip.source, 'none', '该用户无选中/已保存行程时应为 none');
});

test('API 集成：POST /api/chat 传入 currentTripId 后 workbench 带同一 currentTrip', async () => {
  const uid = 108;
  const tripA = addTrip(uid, { destination: '成都', days: 3, packItems: [{ category: '证件', name: '身份证' }] });
  addTrip(uid, { destination: '西安', days: 2, packItems: [{ category: '衣物', name: '外套' }] });

  const r = await api('/api/chat', { method: 'POST', body: { message: '你好', userId: uid, currentTripId: tripA } });
  assert.equal(r.status, 200);
  assert.equal(r.body.workbench.currentTrip.source, 'selected_trip');
  assert.equal(r.body.workbench.currentTrip.tripId, tripA);
  assert.equal(r.body.workbench.currentTrip.packItems[0].name, '身份证');
});

test('SSE 事件：agent 的 meta/workbench 事件与最终返回都带 currentTrip，且来源一致', async () => {
  const uid = 109;
  const tripA = addTrip(uid, { destination: '成都', days: 3, packItems: [{ category: '证件', name: '旧证件' }] });
  const events = [];
  const r = await agent.handleChat('明天去杭州玩2天', uid, null, {
    currentTripId: tripA,
    onEvent: (e) => { if (e && e.workbench) events.push({ type: e.type, wb: e.workbench }); },
  });
  assert.equal(r.intent, 'plan_trip');
  assert.ok(r.workbench.currentTrip, '最终返回的 workbench 必须带 currentTrip');
  assert.equal(r.workbench.currentTrip.source, 'draft');
  assert.equal(r.workbench.currentTrip.destination, '杭州');
  const wbEvents = events.filter((e) => e.type === 'workbench');
  assert.ok(wbEvents.length >= 1, '应收到 SSE workbench 事件');
  const last = wbEvents[wbEvents.length - 1].wb.currentTrip;
  assert.equal(last.source, r.workbench.currentTrip.source, '事件与最终返回来源一致');
  assert.equal(last.tripId, r.workbench.currentTrip.tripId);
  assert.equal(last.destination, '杭州');
});

test('前端静态回归：renderPacking / renderSidebarReminder 读取 currentTrip，renderTrips 有设为当前行程交互', () => {
  const app = readFrontendSource();
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(app, /CURRENT_TRIP_KEY = 'tuling_current_trip_id'/, 'localStorage 新 key');
  assert.match(app, /currentTripId: \(\(\) => \{[\s\S]*?localStorage\.getItem\(CURRENT_TRIP_KEY\)/, 'appState 读取 currentTripId');
  assert.match(app, /function renderPacking\(wb\)[\s\S]*?wb\.currentTrip[\s\S]*?ct\.packItems/, '行李清单读 currentTrip');
  assert.match(app, /function renderSidebarReminder\(wb\)[\s\S]*?wb\.currentTrip[\s\S]*?ct\.reminder/, '行前提醒读 currentTrip');
  assert.match(app, /当前行程（\$\{escapeHtml\(brief\)\}）/, '空态标注当前行程目的地与天数');
  assert.match(app, /还没有行李清单/, '区分空态');
  assert.match(app, /pack-empty-cta/, '空态生成按钮');
  assert.match(app, /aria-pressed=/, '切换按钮 aria-pressed');
  assert.match(app, /is-current/, '当前行程高亮 class');
  assert.match(app, /最近保存行程 · 可切换/, '最近保存行程标注');
  assert.match(app, /设为当前行程/, 'renderTrips 有设为当前行程入口');
  assert.match(app, /trip-current-btn/, '当前行程按钮');
  assert.match(app, /trip-current-badge/, '当前行程徽标');
  assert.match(app, /currentTripId: appState\.currentTripId \|\| undefined/, '聊天请求带 currentTripId');
  assert.match(app, /fetch\(workbenchUrl\(\)\)/, '工作台请求带 currentTripId');
  assert.match(html, /id="packing-source"/, '行李清单来源标注容器');
  assert.match(html, /id="sidebar-reminder-source"/, '行前提醒来源标注容器');
  // 可访问性（静态结构：语义属性/布局顺序，行为测试见 tests/frontend-behavior.test.js）
  assert.match(html, /id="packing-box"[^>]*aria-live="polite"/, '行李清单内容 aria-live');
  assert.match(html, /id="sidebar-reminder-box"[^>]*aria-live="polite"/, '行前提醒内容 aria-live');
  assert.match(html, /aria-labelledby="packing-title"/, '行李清单面板有可读标题');
  assert.match(html, /aria-labelledby="sidebar-reminder-title"/, '行前提醒面板有可读标题');
  assert.match(html, /id="sidebar-reminder-countdown"[^>]*aria-live="polite"/, '倒计时更新会被播报');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  assert.match(css, /\.trip-current-btn:focus-visible/, '切换按钮键盘 focus 可见');
  assert.match(css, /\.trip-card\.is-current/, '当前行程卡片高亮样式');
  assert.match(css, /@media \(max-width: 900px\) \{\s*\.left-col \{ order: 1; \}\s*\.right-col \{ order: 2; \}/, '窄屏顺序：对话 → 左栏 → 右栏');
});

test('Q3=A/P2 服务端优先级：草稿 > 会话行程 > 显式选中 > 空态（BE-2）', () => {
  const uid = 120;
  const t1 = addTrip(uid, { destination: '成都', days: 3 });
  const t2 = addTrip(uid, { destination: '西安', days: 2 });
  const cid = addConversation(uid);

  // 1) 草稿最优先（即使有会话行程 + 显式选中）
  let ct = workbench.resolveCurrentTripContext({
    userId: uid, conversationId: cid, draft: { destination: '杭州', days: 4 }, state: { lastSavedTripId: t1 }, selectedTripId: t2,
  });
  assert.equal(ct.source, 'draft');
  assert.equal(ct.destination, '杭州');

  // 2) 无草稿：会话行程压过显式选中
  ct = workbench.resolveCurrentTripContext({
    userId: uid, conversationId: cid, draft: null, state: { lastSavedTripId: t1 }, selectedTripId: t2,
  });
  assert.equal(ct.source, 'session_trip', `source=${ct.source}`);
  assert.equal(ct.tripId, t1);
  assert.equal(ct.destination, '成都');

  // 3) 无草稿、无会话行程：显式选中生效
  ct = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null, state: {}, selectedTripId: t2 });
  assert.equal(ct.source, 'selected_trip', `source=${ct.source}`);
  assert.equal(ct.tripId, t2);
  assert.equal(ct.destination, '西安');

  // 4) 无选中、无会话：多条也不再回退最近保存
  ct = workbench.resolveCurrentTripContext({ userId: uid, conversationId: cid, draft: null, state: {}, selectedTripId: null });
  assert.equal(ct.source, 'none');
  assert.equal(ct.tripId, null);
});

// B4-T2：原「前端静态回归（Q3=A）」测试（对 main.js 函数名/文案正则匹配）已移除。
// 行为覆盖见 tests/frontend-behavior.test.js 的 Q3=A 用例：被草稿/会话行程覆盖时 toast 与两个面板来源标注一致；
// 这里不再锁 tripPriorityNote/currentTripSourceWithNote 的函数名与模板字符串源码。

test('P2 新会话仅显式选择才显示；有 conversationId 也不自动回退唯一/最近', async () => {
  // 新会话：未显式选择时，唯一/最近行程都不出现
  const uid = 140;
  const a = addTrip(uid, { destination: '成都', days: 3, packItems: [{ category: '证件', name: '身份证' }] });
  addTrip(uid, { destination: '西安', days: 2, packItems: [{ category: '衣物', name: '外套' }] });
  agent.setCurrentTripId(uid, null);
  let r = await api(`/api/workbench?userId=${uid}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.hasDraft, false);
  assert.equal(r.body.currentTrip.source, 'none', '新会话不应自动回退唯一/最近行程');
  assert.equal(r.body.currentTrip.tripId, null);
  assert.deepEqual(r.body.currentTrip.packItems, []);
  assert.equal(r.body.currentTrip.reminder.packCount, 0);
  assert.deepEqual(r.body.itinerary, []);

  // 显式传入 currentTripId：只有此时才显示选中行程
  r = await api(`/api/workbench?userId=${uid}&currentTripId=${a}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.currentTrip.source, 'selected_trip');
  assert.equal(r.body.currentTrip.tripId, a);
  assert.equal(r.body.currentTrip.packItems[0].name, '身份证');

  // 显式持久化选择（PUT /api/current-trip 等价）后，新会话也跟随
  agent.setCurrentTripId(uid, a);
  r = await api(`/api/workbench?userId=${uid}`);
  assert.equal(r.body.currentTrip.source, 'selected_trip');
  assert.equal(r.body.currentTrip.tripId, a);

  const uidOnly = 141;
  addTrip(uidOnly, { destination: '青岛', days: 2 });
  r = await api(`/api/workbench?userId=${uidOnly}`);
  assert.equal(r.body.currentTrip.source, 'none', '新会话唯一行程也不回退');

  const uidRecent = 142;
  addTrip(uidRecent, { destination: '重庆', days: 2 });
  addTrip(uidRecent, { destination: '桂林', days: 4 });
  r = await api(`/api/workbench?userId=${uidRecent}`);
  assert.equal(r.body.currentTrip.source, 'none', '新会话最近行程也不回退');

  // 有 conversationId 的会话：显式选择仍生效；清除后不能自动回退
  const uidBound = 143;
  const x = addTrip(uidBound, { destination: '南京', days: 3, packItems: [{ category: '证件', name: '会话证件' }] });
  const y = addTrip(uidBound, { destination: '杭州', days: 2, packItems: [{ category: '衣物', name: '会话外套' }] });
  agent.setCurrentTripId(uidBound, x);
  const cid = addConversation(uidBound);
  r = await api(`/api/workbench?userId=${uidBound}&conversationId=${cid}`);
  assert.equal(r.body.currentTrip.source, 'selected_trip');
  assert.equal(r.body.currentTrip.tripId, x);
  r = await api(`/api/workbench?userId=${uidBound}&conversationId=${cid}&currentTripId=${y}`);
  assert.equal(r.body.currentTrip.source, 'selected_trip');
  assert.equal(r.body.currentTrip.tripId, y, '有会话绑定时显式 currentTripId 仍生效');
  agent.setCurrentTripId(uidBound, null);
  r = await api(`/api/workbench?userId=${uidBound}&conversationId=${cid}`);
  assert.equal(r.body.currentTrip.source, 'none');
  assert.equal(r.body.currentTrip.tripId, null, '清除选择后不回退最近行程');

  // 有 conversationId 且只有唯一行程：没有显式选择也不自动回退
  const uidBoundOnly = 144;
  addTrip(uidBoundOnly, { destination: '苏州', days: 2 });
  const cidOnly = addConversation(uidBoundOnly);
  r = await api(`/api/workbench?userId=${uidBoundOnly}&conversationId=${cidOnly}`);
  assert.equal(r.body.currentTrip.source, 'none');
  assert.equal(r.body.currentTrip.tripId, null);
});
