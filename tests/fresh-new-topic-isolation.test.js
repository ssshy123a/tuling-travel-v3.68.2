// P5 新开题隔离回归：已有活动草稿时，用户开启另一个目的地的新行程，必须按“全新开局”处理：
// 不继承旧草稿的天数/预算/人数/交通/偏好/行程/行李/版本与 diff，也不把旧行程消息交给模型上下文。
// 同时锁定：无天数的新目的地追问并清空旧草稿、显式修改目的地仍保留原字段。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-fresh-topic-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '', 'utf8');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const agent = require('../server/agent');
const db = require('../server/db');
const workbench = require('../server/workbench');

const TODAY = new Date();
TODAY.setHours(0, 0, 0, 0);

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function dateOffset(offset) {
  const d = new Date(TODAY);
  d.setDate(d.getDate() + offset);
  return ymd(d);
}

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00`);
  d.setDate(d.getDate() + days);
  return ymd(d);
}

function makeRunner(userId) {
  let cid = null;
  const run = async (message) => {
    const r = await agent.handleChat(message, userId, cid, {});
    if (r.conversationId) cid = r.conversationId;
    return r;
  };
  return { run, getCid: () => cid };
}

function assertFreshEmptyFields(draft, label) {
  assert.ok(draft, `${label}：draft 应存在`);
  assert.ok(draft.budget == null, `${label}：budget 应为空，实际 ${draft.budget}`);
  assert.ok(draft.people == null, `${label}：people 应为空，实际 ${draft.people}`);
  assert.ok(draft.transport == null, `${label}：transport 应为空，实际 ${draft.transport}`);
  assert.deepEqual(draft.preferences || [], [], `${label}：preferences 应为空`);
  assert.ok((draft.packItems || []).length === 0, `${label}：packItems 应为空`);
  assert.ok(!draft.savedTripId, `${label}：不应绑定 savedTripId`);
}

// 活动上海5天草稿：含预算/人数/交通/偏好/行程/行李，并人为落一份旧版本与旧 diff，
// 用于验证新开题不会沿用旧 revisions/lastChange。
async function setupActiveShanghaiFive(uid) {
  const { run, getCid } = makeRunner(uid);
  await run('后天去上海');
  await run('五天');
  await run('预算9000');
  await run('我们是2个人');
  await run('坐高铁');
  await run('喜欢博物馆');
  let r = await run('帮我列个行李清单');
  assert.equal(r.draft.destination, '上海');
  assert.equal(r.draft.days, 5);
  assert.equal(r.draft.budget, 9000);
  assert.equal(r.draft.people, 2);
  assert.equal(r.draft.transport, '高铁');
  assert.ok((r.draft.preferences || []).some((p) => /博物馆/.test(p)), '旧上海草稿应带博物馆偏好');
  assert.ok((r.draft.packItems || []).length > 0, '旧上海草稿应带行李清单');
  assert.equal((r.draft.itinerary || []).length, 5, '旧上海草稿应带 5 天行程');

  const cid = getCid();
  const old = agent.loadState(cid).draft;
  const withRevision = workbench.pushRevision(old, '旧上海版本');
  const seeded = {
    ...withRevision,
    lastChange: { at: new Date().toISOString(), changed: ['预算 8000 → 9000'] },
  };
  agent.saveState(cid, { draft: seeded });
  return { run, cid, oldDraft: seeded };
}

test('P5-1 活动上海5天草稿 + 完整新成都3天：全新生成、旧 revisions/lastChange 不沿用', async () => {
  const uid = 9701;
  const { run, oldDraft } = await setupActiveShanghaiFive(uid);
  const oldItinerary = JSON.stringify(oldDraft.itinerary || []);
  assert.ok((oldDraft.revisions || []).length > 0, '旧上海草稿应有旧 revisions 供隔离验证');
  assert.ok((oldDraft.lastChange && oldDraft.lastChange.changed || []).length > 0,
    '旧上海草稿应有旧 lastChange 供隔离验证');

  const r = await run('我想去成都玩3天，预算5000，喜欢美食，2个人');
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.needClarify, false);
  assert.ok(r.draft, '应生成成都草稿');
  assert.equal(r.draft.destination, '成都');
  assert.equal(r.draft.days, 3);
  assert.equal(r.draft.startDate, null, '未说出发日时 startDate 应为空');
  assert.equal(r.draft.endDate, null, '未说出发日时 endDate 应为空');
  assert.equal(r.draft.budget, 5000);
  assert.equal(r.draft.people, 2);
  assert.equal((r.draft.preferences || []).length, 1, `偏好应只剩本轮美食：${JSON.stringify(r.draft.preferences)}`);
  assert.match((r.draft.preferences || [])[0], /美食/);
  assert.ok(!(r.draft.preferences || []).some((p) => /博物馆/.test(p)), '不应带入旧上海偏好');
  assert.equal((r.draft.itinerary || []).length, 3, '应生成 3 天成都行程');
  assert.notEqual(JSON.stringify(r.draft.itinerary || []), oldItinerary, '不能沿用旧上海 5 天行程');
  assert.ok(!JSON.stringify(r.draft.itinerary || []).includes('上海'), '新成都行程不应含上海景点/标题');
  assert.ok((r.draft.packItems || []).length === 0, '新成都草稿不应继承旧上海行李清单');
  assert.ok(!r.draft.savedTripId, '新成都草稿不应绑定旧 savedTripId');
  assert.equal((r.draft.revisions || []).length, 0, '新开题不应沿用旧 revisions');
  assert.equal(r.workbench.destination, '成都');
  assert.equal(r.workbench.days, 3);

  const lc = (r.workbench && r.workbench.lastChange) || (r.draft && r.draft.lastChange) || {};
  const changed = Array.isArray(lc.changed) ? lc.changed : [];
  assert.ok(lc.fresh === true || changed.length === 0,
    `新开题不应沿用旧 diff：fresh=${lc.fresh} changed=${JSON.stringify(changed)}`);

  const reply = String(r.reply || '');
  assert.ok(!reply.includes('保留原'), `回复不应说保留原：${reply.slice(0, 160)}`);
  assert.ok(!reply.includes('原5天'), `回复不应说原5天：${reply.slice(0, 160)}`);
  assert.ok(!reply.includes('原行程'), `回复不应说原行程：${reply.slice(0, 160)}`);
  assert.ok(!reply.includes('上海'), `新成都回复不应提上海：${reply.slice(0, 160)}`);
});

test('P5-3 新开题本轮 smartActions/上下文 messages 不含旧上海5天/四川5天消息', async () => {
  const uid = 9702;
  const { run } = await setupActiveShanghaiFive(uid);

  const original = workbench.smartActions;
  const captured = [];
  let capturing = false;
  workbench.smartActions = async function patchedSmartActions(draft, extras, messages) {
    if (capturing) captured.push(Array.isArray(messages) ? messages.slice() : []);
    return original.call(this, draft, extras, messages);
  };
  let r;
  try {
    capturing = true;
    r = await run('我想去成都玩3天，预算5000，喜欢美食，2个人');
  } finally {
    capturing = false;
    workbench.smartActions = original;
  }

  assert.equal(r.draft.destination, '成都');
  assert.ok(captured.length > 0, '本轮应调用 smartActions 并传入上下文 messages');
  const all = captured.flat();
  const joined = all.map((m) => String(m && m.content || '')).join('\n');
  assert.ok(!/上海[^。\n]*5\s*天|5\s*天[^。\n]*上海/.test(joined),
    `新开题上下文不应含旧上海5天消息：${joined.slice(0, 200)}`);
  assert.ok(!/四川[^。\n]*5\s*天|5\s*天[^。\n]*四川/.test(joined),
    `新开题上下文不应含旧四川5天消息：${joined.slice(0, 200)}`);
});

test('P5-2 活动四川5天草稿 + 大后天去上还：追问清空，补3天为全新上海3天', async () => {
  const uid = 9703;
  const { run, getCid } = makeRunner(uid);
  await run('后天去四川');
  await run('五天');
  await run('预算5000');
  await run('我们是2个人');
  await run('坐高铁');
  await run('喜欢美食');
  let r = await run('帮我列个行李清单');
  assert.equal(r.draft.destination, '四川');
  assert.equal(r.draft.days, 5);
  assert.ok((r.draft.packItems || []).length > 0, '旧四川草稿应带行李清单');
  const cid = getCid();

  r = await run('大后天去上还');
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.needClarify, true, '新目的地缺天数应追问');
  assert.equal(r.draft, null, '应清空旧四川草稿');
  assert.equal(r.workbench.hasDraft, false);
  assert.equal(r.workbench.currentTrip && r.workbench.currentTrip.source, 'none');
  assert.match(String(r.reply), /打算玩几天/);

  const row = db.get('SELECT draft_json, pending_intent, pending_slots_json FROM conversation_state WHERE conversation_id = ?', cid);
  assert.ok(row, '应有 conversation_state');
  assert.equal(row.draft_json, null, '旧草稿应已清空');
  assert.equal(row.pending_intent, 'plan_trip');
  const pending = JSON.parse(row.pending_slots_json || '{}');
  assert.equal(pending.destination, '上海');
  assert.equal(pending.startDate, dateOffset(3), 'pending 应保留动态大后天');
  assert.equal(pending.__freshNewTrip, true);
  assert.ok(pending.days == null, `pending 不应带旧 5 天，实际 ${pending.days}`);

  r = await run('3天');
  assert.equal(r.draft.destination, '上海');
  assert.equal(r.draft.days, 3);
  assert.equal(r.draft.startDate, dateOffset(3));
  assert.equal(r.draft.endDate, addDays(dateOffset(3), 2));
  assertFreshEmptyFields(r.draft, '上海3天新开题');
  assert.equal((r.draft.itinerary || []).length, 3);
  assert.ok(!String(r.reply).includes('四川'), '上海新开题回复不应提四川');
});

test('P5-4 显式修改目的地「改成西安」「算了还是去重庆吧」仍保留原字段', async () => {
  const uid = 9704;
  const { run } = makeRunner(uid);
  await run('后天去四川');
  await run('五天');
  await run('预算5000');
  await run('我们是2个人');
  await run('坐高铁');
  let r = await run('喜欢美食');
  const startDate = dateOffset(2);
  assert.equal(r.draft.startDate, startDate);
  assert.equal(r.draft.days, 5);

  r = await run('把目的地改成西安');
  assert.equal(r.draft.destination, '西安');
  assert.equal(r.draft.days, 5);
  assert.equal(r.draft.budget, 5000);
  assert.equal(r.draft.people, 2);
  assert.equal(r.draft.transport, '高铁');
  assert.equal(r.draft.startDate, startDate);
  assert.ok((r.draft.preferences || []).some((p) => /美食/.test(p)));

  r = await run('算了还是去重庆吧');
  assert.equal(r.draft.destination, '重庆');
  assert.equal(r.draft.days, 5, '“还是去重庆”应保留天数');
  assert.equal(r.draft.budget, 5000, '“还是去重庆”应保留预算');
  assert.equal(r.draft.people, 2, '“还是去重庆”应保留人数');
  assert.equal(r.draft.transport, '高铁', '“还是去重庆”应保留交通');
  assert.equal(r.draft.startDate, startDate, '“还是去重庆”应保留出发日');
  assert.ok((r.draft.preferences || []).some((p) => /美食/.test(p)), '“还是去重庆”应保留偏好');
});

test.after(() => {
  try { db.close(); } catch (_) { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
