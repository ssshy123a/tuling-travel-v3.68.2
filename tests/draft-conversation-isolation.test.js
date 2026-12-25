// P3 测试先行：同一用户的不同会话草稿必须隔离。
// 目标：同目的地、不同天数/日期/偏好/行程/行李/提醒的 A/B 草稿互不覆盖；
// A 保存、再生成并删除草稿后，B 的 draft/workbench/三块面板数据保持不变；
// 不同 userId 的同目的地会话不串；不同会话的变更日志与保存 token 归属不串。
// 隔离：临时 ENV_PATH/DATA_DIR/DB_PATH，USE_MOCK=1，不读取/写入正式库。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-draft-isolation-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.PORT = '0';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const db = require('../server/db');
const { createServer } = require('../server/index');
const {
  createBrowserStub, installBrowserGlobals, loadFrontendModules,
} = require('./helpers/frontend-dom');

let server;
let base;

test.before(async () => {
  db.open();
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch (_) { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* non-json */ }
  return { status: res.status, body: json, text };
}

async function chat(userId, message, conversationId) {
  const payload = { message, userId };
  if (conversationId != null) payload.conversationId = conversationId;
  const r = await api('/api/chat', { method: 'POST', body: payload });
  assert.equal(r.status, 200, `chat 应 200：${r.text}`);
  return r.body;
}

async function getWorkbench(userId, conversationId) {
  const r = await api(`/api/workbench?userId=${userId}&conversationId=${conversationId}`);
  assert.equal(r.status, 200, `GET /api/workbench 应 200：${r.text}`);
  return r.body;
}

async function getState(userId, conversationId) {
  const r = await api(`/api/state?userId=${userId}&conversationId=${conversationId}`);
  assert.equal(r.status, 200, `GET /api/state 应 200：${r.text}`);
  return r.body;
}

async function getScopedDraft(userId, conversationId, label) {
  const st = await getState(userId, conversationId);
  assert.ok(st.draft, `${label}：GET /api/state 应按 conversationId 返回本会话 draft，实际为空`);
  return st.draft;
}

function draftCore(d) {
  assert.ok(d && typeof d === 'object', 'draft 应为对象');
  return {
    destination: d.destination,
    days: d.days,
    startDate: d.startDate,
    endDate: d.endDate,
    budget: d.budget,
    people: d.people,
    preferences: d.preferences,
    itinerary: d.itinerary,
    packItems: d.packItems,
  };
}

// currentTrip 是面板数据源，不包含 budget/people/preferences；只比较它实际承载的行程字段。
function tripCore(ct) {
  assert.ok(ct && typeof ct === 'object', 'currentTrip 应为对象');
  return {
    destination: ct.destination,
    days: ct.days,
    startDate: ct.startDate,
    endDate: ct.endDate,
    itinerary: ct.itinerary,
    packItems: ct.packItems,
  };
}

function wbCore(wb) {
  return {
    hasDraft: wb.hasDraft,
    destination: wb.destination,
    days: wb.days,
    startDate: wb.startDate,
    endDate: wb.endDate,
    currentTrip: wb.currentTrip && {
      source: wb.currentTrip.source,
      tripId: wb.currentTrip.tripId,
      destination: wb.currentTrip.destination,
      days: wb.currentTrip.days,
      startDate: wb.currentTrip.startDate,
      endDate: wb.currentTrip.endDate,
      itinerary: wb.currentTrip.itinerary,
      packItems: wb.currentTrip.packItems,
      reminder: wb.currentTrip.reminder && {
        countdownText: wb.currentTrip.reminder.countdownText,
        ready: wb.currentTrip.reminder.ready,
        tips: wb.currentTrip.reminder.tips,
        packCount: wb.currentTrip.reminder.packCount,
        packGroups: wb.currentTrip.reminder.packGroups,
      },
    },
  };
}

// 真实加载前端 ES module，用 DOM 桩渲染三块面板，直接验证面板输出而非仅看接口字段。
// render-sidebar 与 main 互相引用，因此用 loadFrontendModules 并等待 init 的异步刷新结束。
async function renderPanels(wb) {
  const dom = createBrowserStub();
  const restore = installBrowserGlobals(dom);
  let loaded;
  try {
    loaded = await loadFrontendModules();
    await new Promise((resolve) => setTimeout(resolve, 80));
    loaded.sidebar.renderPacking(wb);
    loaded.sidebar.renderItinerary(wb);
    loaded.sidebar.renderSidebarReminder(wb);
    const out = {
      packing: dom.document.getElementById('packing-box').innerHTML,
      itinerary: dom.document.getElementById('itinerary-box').innerHTML,
      reminder: dom.document.getElementById('sidebar-reminder-box').innerHTML,
    };
    await new Promise((resolve) => setTimeout(resolve, 80));
    return out;
  } finally {
    if (loaded) loaded.cleanup();
    restore();
  }
}

// 为指定用户创建一个“成都”规划会话，并生成行李清单，返回 conversationId。
async function createChengduConversation(userId, prompt) {
  const planned = await chat(userId, prompt);
  assert.equal(planned.intent, 'plan_trip', `应识别为规划：${planned.reply}`);
  assert.equal(planned.draft && planned.draft.destination, '成都');
  const cid = planned.conversationId;
  assert.ok(Number.isInteger(Number(cid)) && Number(cid) > 0, '应返回 conversationId');
  const packed = await chat(userId, '帮我列个行李清单', cid);
  assert.equal(packed.intent, 'generate_packing_list', `应生成行李清单：${packed.reply}`);
  assert.ok(packed.draft && Array.isArray(packed.draft.packItems) && packed.draft.packItems.length > 0,
    '规划会话应生成非空 packItems');
  return Number(cid);
}

test('P3-A/B 同用户：同目的地不同草稿往返切换、刷新 workbench/state 互不覆盖', async () => {
  const uid = 9401;
  const aId = await createChengduConversation(uid,
    '我想去成都玩3天，2027年3月1日出发，预算4000，喜欢美食，2个人');
  const bId = await createChengduConversation(uid,
    '我想去成都玩5天，2027年4月10日出发，预算9000，亲子出行，3个人');
  assert.notEqual(aId, bId, 'A/B 必须是两个不同会话');

  const aWb0 = await getWorkbench(uid, aId);
  const bWb0 = await getWorkbench(uid, bId);
  const aDraft0 = await getScopedDraft(uid, aId, 'A');
  const bDraft0 = await getScopedDraft(uid, bId, 'B');
  assert.equal(aDraft0.days, 3, 'A 草稿应为 3 天');
  assert.equal(bDraft0.days, 5, 'B 草稿应为 5 天');
  assert.notEqual(aDraft0.startDate, bDraft0.startDate, 'A/B 出发日期应不同');
  assert.notDeepEqual(aDraft0.preferences, bDraft0.preferences, 'A/B 偏好应不同');
  assert.notDeepEqual(aDraft0.itinerary, bDraft0.itinerary, 'A/B 行程应不同');
  assert.notDeepEqual(aDraft0.packItems, bDraft0.packItems, 'A/B 行李应不同');
  assert.notEqual(aDraft0.itinerary.length, bDraft0.itinerary.length, 'A/B 行程天数应不同');
  assert.notDeepEqual(aWb0.currentTrip.reminder.packGroups, bWb0.currentTrip.reminder.packGroups,
    'A/B 提醒中的行李分组应不同');
  assert.notEqual(aWb0.currentTrip.reminder.countdownText, bWb0.currentTrip.reminder.countdownText,
    'A/B 提醒倒计时应不同');
  assert.equal(aWb0.currentTrip.source, 'draft', 'A 当前行程来源应为草稿');
  assert.equal(bWb0.currentTrip.source, 'draft', 'B 当前行程来源应为草稿');

  const aDraftSig = JSON.stringify(draftCore(aDraft0));
  const bDraftSig = JSON.stringify(draftCore(bDraft0));
  const aWbSig = JSON.stringify(wbCore(aWb0));
  const bWbSig = JSON.stringify(wbCore(bWb0));

  // 往返切换：每次切换后，另一会话仍保持原内容。
  for (const [uidNow, cid, draftSig, wbSig, label] of [
    [uid, aId, aDraftSig, aWbSig, 'A'],
    [uid, bId, bDraftSig, bWbSig, 'B'],
    [uid, aId, aDraftSig, aWbSig, 'A（再次切回）'],
    [uid, bId, bDraftSig, bWbSig, 'B（再次切回）'],
  ]) {
    const st = await getState(uidNow, cid);
    assert.ok(st.draft, `${label} 刷新 state 应返回本会话草稿`);
    assert.equal(JSON.stringify(draftCore(st.draft)), draftSig, `${label} 的 state.draft 被其它会话覆盖`);
    const wb = await getWorkbench(uidNow, cid);
    assert.equal(JSON.stringify(tripCore(wb.currentTrip)), JSON.stringify(tripCore(JSON.parse(draftSig))),
      `${label} 的 workbench.currentTrip 与本会话草稿不一致`);
    assert.equal(JSON.stringify(wbCore(wb)), wbSig, `${label} 的 workbench 被其它会话覆盖`);
  }

  // 再次同时刷新，确认不是“最后一次请求”临时覆盖出来的假象。
  const [aAgain, bAgain] = await Promise.all([
    getState(uid, aId), getState(uid, bId),
  ]);
  assert.equal(JSON.stringify(draftCore(aAgain.draft)), aDraftSig, '并发刷新后 A 草稿应保持不变');
  assert.equal(JSON.stringify(draftCore(bAgain.draft)), bDraftSig, '并发刷新后 B 草稿应保持不变');
});

test('P3-A 保存确认后再生成并删除 A 草稿，B 的 draft/workbench/三块面板不变', async () => {
  const uid = 9402;
  const aId = await createChengduConversation(uid,
    '我想去成都玩3天，2027年3月1日出发，预算4000，喜欢美食，2个人');
  const bId = await createChengduConversation(uid,
    '我想去成都玩5天，2027年4月10日出发，预算9000，亲子出行，3个人');

  const bDraftBefore = JSON.stringify(draftCore(await getScopedDraft(uid, bId, 'A 保存前的 B')));
  const bWbBefore = JSON.stringify(wbCore(await getWorkbench(uid, bId)));
  const bPanelsBefore = await renderPanels(await getWorkbench(uid, bId));

  // A：保存行程 → 确认保存；A 的 draft 清空，B 不受影响。
  const save = await chat(uid, '保存行程', aId);
  assert.ok(save.confirmation && save.confirmation.token, 'A 应返回保存确认 token');
  const accepted = await api('/api/confirm', {
    method: 'POST', body: { token: save.confirmation.token, decision: 'accept', userId: uid },
  });
  assert.equal(accepted.status, 200, `A 确认保存应成功：${accepted.text}`);
  assert.ok(accepted.body && accepted.body.trip && accepted.body.trip.id, 'A 应保存出 trip id');
  const aAfterSave = await getWorkbench(uid, aId);
  assert.equal(aAfterSave.hasDraft, false, 'A 保存确认后草稿应清空');
  assert.equal(aAfterSave.currentTrip.source, 'session_trip', 'A 当前行程应回退到已保存行程');
  assert.equal(JSON.stringify(draftCore(await getScopedDraft(uid, bId, 'A 保存确认后的 B'))), bDraftBefore,
    'A 保存确认不应改动 B 草稿');
  assert.equal(JSON.stringify(wbCore(await getWorkbench(uid, bId))), bWbBefore,
    'A 保存确认不应改动 B workbench');
  assert.deepEqual(await renderPanels(await getWorkbench(uid, bId)), bPanelsBefore,
    'A 保存确认不应改动 B 的三块面板');

  // A：在已保存行程上再生成 4 天草稿，然后明确删除草稿。
  const adjusted = await chat(uid, '改成4天', aId);
  assert.ok(adjusted.draft && adjusted.draft.days === 4, `A 应重新生成 4 天草稿：${adjusted.reply}`);
  const deleted = await chat(uid, '删除草稿', aId);
  assert.equal(deleted.action, 'draft_deleted', 'A 应执行删除草稿');
  assert.equal(deleted.draft, null, 'A 删除草稿后响应 draft 应为空');
  const aAfterDelete = await getWorkbench(uid, aId);
  assert.equal(aAfterDelete.hasDraft, false, 'A 删除草稿后工作台不应残留草稿');

  // B：整个过程中保持原草稿、原 workbench、原三块面板。
  assert.equal(JSON.stringify(draftCore(await getScopedDraft(uid, bId, 'A 删除草稿后的 B'))), bDraftBefore,
    'A 删除草稿不应改动 B 草稿');
  assert.equal(JSON.stringify(wbCore(await getWorkbench(uid, bId))), bWbBefore,
    'A 删除草稿不应改动 B workbench');
  assert.deepEqual(await renderPanels(await getWorkbench(uid, bId)), bPanelsBefore,
    'A 删除草稿不应改动 B 的三块面板');
});

test('P3-跨用户：不同 userId 的同目的地会话不串，越权访问被拒绝', async () => {
  const uidA = 9403;
  const uidB = 9404;
  const aId = await createChengduConversation(uidA,
    '我想去成都玩3天，2027年3月1日出发，预算4000，喜欢美食，2个人');
  const bId = await createChengduConversation(uidB,
    '我想去成都玩5天，2027年4月10日出发，预算9000，亲子出行，3个人');

  const aWb = await getWorkbench(uidA, aId);
  const bWb = await getWorkbench(uidB, bId);
  assert.equal(aWb.destination, '成都');
  assert.equal(bWb.destination, '成都');
  assert.equal(aWb.days, 3, 'A 用户草稿应为 3 天');
  assert.equal(bWb.days, 5, 'B 用户草稿应为 5 天');
  assert.notEqual(JSON.stringify(wbCore(aWb)), JSON.stringify(wbCore(bWb)), '不同用户同目的地内容应保持不同');

  // 用户 A 拿用户 B 的 conversationId 读取：必须 403，且不返回 B 的草稿内容。
  const cross = await api(`/api/workbench?userId=${uidA}&conversationId=${bId}`);
  assert.equal(cross.status, 403, `跨用户读取应 403：${cross.text}`);
  assert.ok(!cross.text.includes('9000') && !cross.text.includes('亲子出行'), '跨用户响应不应泄漏 B 草稿');

  // 用户 B 删除自己的草稿后，A 的草稿不变。
  const aBefore = JSON.stringify(draftCore(await getScopedDraft(uidA, aId, 'B 删除前的 A')));
  const del = await chat(uidB, '删除草稿', bId);
  assert.equal(del.action, 'draft_deleted');
  assert.equal(JSON.stringify(draftCore(await getScopedDraft(uidA, aId, 'B 删除后的 A'))), aBefore,
    'B 用户删除草稿不应改动 A 用户草稿');
  const aAfter = await getWorkbench(uidA, aId);
  assert.equal(aAfter.hasDraft, true, 'A 用户草稿应仍在');
  assert.equal(aAfter.days, 3);
});

test('P3-变更日志与保存归属：A/B 的 lastChange 与保存 token 互不串', async () => {
  const uid = 9405;
  const aId = await createChengduConversation(uid,
    '我想去成都玩3天，2027年3月1日出发，预算4000，喜欢美食，2个人');
  const bId = await createChengduConversation(uid,
    '我想去成都玩5天，2027年4月10日出发，预算9000，亲子出行，3个人');

  const aChanged = await chat(uid, '预算改成4100', aId);
  const bChanged = await chat(uid, '预算改成9100', bId);
  assert.equal(aChanged.workbench.budget, 4100, 'A 预算应改为 4100');
  assert.equal(bChanged.workbench.budget, 9100, 'B 预算应改为 9100');
  const aLog = JSON.stringify((aChanged.workbench.lastChange && aChanged.workbench.lastChange.changed) || []);
  const bLog = JSON.stringify((bChanged.workbench.lastChange && bChanged.workbench.lastChange.changed) || []);
  assert.match(aLog, /4100/, `A 变更日志应记录 A 的预算变化：${aLog}`);
  assert.doesNotMatch(aLog, /9100/, `A 变更日志不应出现 B 的预算：${aLog}`);
  assert.match(bLog, /9100/, `B 变更日志应记录 B 的预算变化：${bLog}`);
  assert.doesNotMatch(bLog, /4100/, `B 变更日志不应出现 A 的预算：${bLog}`);

  // A/B 都发起保存确认：两个 token 各自归属自己的会话，确认 A 不应消费/改动 B。
  const aSave = await chat(uid, '保存行程', aId);
  const bSave = await chat(uid, '保存行程', bId);
  assert.ok(aSave.confirmation && aSave.confirmation.token, 'A 应有保存 token');
  assert.ok(bSave.confirmation && bSave.confirmation.token, 'B 应有保存 token');
  assert.notEqual(aSave.confirmation.token, bSave.confirmation.token, 'A/B 保存 token 应不同');

  const bBeforeConfirm = JSON.stringify(draftCore(await getScopedDraft(uid, bId, 'A 确认前的 B')));
  const aConfirm = await api('/api/confirm', {
    method: 'POST', body: { token: aSave.confirmation.token, decision: 'accept', userId: uid },
  });
  assert.equal(aConfirm.status, 200, `A 确认应成功：${aConfirm.text}`);
  assert.equal(aConfirm.body.trip.days, 3, 'A 保存出的行程应为 3 天');
  assert.equal(JSON.stringify(draftCore(await getScopedDraft(uid, bId, 'A 确认后的 B'))), bBeforeConfirm,
    '确认 A 后 B 草稿不应变化');

  // B 的 token 仍可用，确认后得到 B 自己的 5 天行程。
  const bConfirm = await api('/api/confirm', {
    method: 'POST', body: { token: bSave.confirmation.token, decision: 'accept', userId: uid },
  });
  assert.equal(bConfirm.status, 200, `B 确认应成功：${bConfirm.text}`);
  assert.equal(bConfirm.body.trip.days, 5, 'B 保存出的行程应为 5 天');
  assert.equal(bConfirm.body.trip.budget, 9100, 'B 保存出的预算应为 9100');

  const trips = await api(`/api/trips?userId=${uid}&limit=20`);
  assert.equal(trips.status, 200, trips.text);
  const days = trips.body.trips.map((t) => Number(t.days)).sort((x, y) => x - y);
  assert.deepEqual(days, [3, 5], '同一用户应保存出 A/B 两条独立行程');
  const budgets = trips.body.trips.map((t) => Number(t.budget)).sort((x, y) => x - y);
  assert.deepEqual(budgets, [4100, 9100], '两条行程的预算应分别属于 A/B，不得串写');
});
