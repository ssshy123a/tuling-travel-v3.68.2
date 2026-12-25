// 保存行程后，用户开始新目的地但没说天数：不能继承旧行程天数，也不能凭空生成新草稿。
// 真实对话：用户保存成都 5 天后说「想去四川」「后天去四川」，
// 系统把成都 5 天直接改成四川 5 天并回复「已确认四川5天行程」，但用户从未说天数。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-fresh-dest-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '', 'utf8');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const agent = require('../server/agent');
const db = require('../server/db');

async function saveTrip(uid, planMessage) {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, uid, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  await run(planMessage);
  const r = await run('保存行程');
  const saved = await agent.confirm(r.confirmation.token, 'accept', uid);
  return { cid, run, tripId: saved.trip && saved.trip.id };
}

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

function makeConversationRunner(userId) {
  let cid = null;
  const run = async (message) => {
    const r = await agent.handleChat(message, userId, cid, {});
    if (r.conversationId) cid = r.conversationId;
    return r;
  };
  return { run, getCid: () => cid };
}

test('保存成都后说「后天去四川」：不继承旧行程，追问天数，不生成5天草稿', async () => {
  const uid = 9501;
  const { cid, run, tripId } = await saveTrip(uid, '我想去成都玩5天，2026年12月27日出发，预算5000，2个人');
  assert.ok(tripId, '成都行程应保存成功');

  let r = await run('后天去四川');
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.needClarify, true, '没说天数应追问');
  assert.match(String(r.reply), /打算玩几天|玩几天/, '应追问天数');
  assert.equal(r.draft, null, '新目的地缺天数不应生成草稿');
  assert.equal(r.workbench.hasDraft, false, '工作台不应出现新草稿');
  assert.ok(r.workbench.days == null, `不该继承旧行程 5 天，实际 days=${r.workbench.days}`);
  assert.ok(!/已确认.*四川.*5天|四川5天行程/.test(String(r.reply)), `不应声称四川5天：${String(r.reply).slice(0, 120)}`);

  r = await run('后天去四川');
  assert.equal(r.needClarify, true, '仍缺天数应继续追问');
  assert.equal(r.draft, null, '仍不应落草稿');
  assert.ok(r.workbench.days == null, `仍不应出现 5 天，实际 days=${r.workbench.days}`);
  assert.ok(!/5\s*天/.test(JSON.stringify(r.draft || {})), '草稿中不能出现凭空 5 天');

  r = await run('5天');
  const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + 2);
  const expectedStart = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  assert.ok(r.draft, '补充天数后才创建新草稿');
  assert.equal(r.draft.destination, '四川');
  assert.equal(r.draft.days, 5);
  assert.equal(r.draft.startDate, expectedStart, '应记住上一轮「后天」出发日');
  assert.ok(r.draft.budget == null, '不应继承成都行程预算');
  assert.ok(r.draft.people == null, '不应继承成都行程人数');
  assert.ok(!r.draft.savedTripId, '新行程不能绑定到旧成都行程编号');
  assert.ok(!/成都/.test(String(r.reply)), `新四川行程回复不应再提成都：${String(r.reply).slice(0, 120)}`);
  assert.ok((r.draft.itinerary || []).length === 5, '补充天数后生成 5 天四川行程');
});

test('保存成都后说「后天去成都」：同城新开题也不能套用旧 5 天', async () => {
  const uid = 9502;
  const { run } = await saveTrip(uid, '我想去成都玩5天，2026年12月27日出发');
  const r = await run('后天去成都');
  assert.equal(r.needClarify, true);
  assert.match(String(r.reply), /打算玩几天|玩几天/);
  assert.equal(r.draft, null);
  assert.ok(r.workbench.days == null, `同城新开题也不该继承 5 天：days=${r.workbench.days}`);
});

test('保存后「目的地改成西安」仍按修改旧行程处理，保留天数', async () => {
  const uid = 9503;
  const { run } = await saveTrip(uid, '我想去成都玩3天，2026年12月27日出发');
  const r = await run('目的地改成西安');
  assert.equal(r.workbench.destination, '西安');
  assert.equal(r.workbench.days, 3, '明确改目的地属于修改已有行程，应保留天数');
  assert.equal(r.draft.savedTripId != null, true, '应继续关联原行程，保存时原地更新');
});

test('P4 真实会话 #36：同目的地只改日期；换新目的地缺天数须追问并清空旧四川草稿', async () => {
  const uid = 9601;
  const { run, getCid } = makeConversationRunner(uid);

  // 1) 新会话：先后天 → 追问；补“五天” → 四川 5 天草稿。
  let r = await run('后天去四川');
  assert.equal(r.needClarify, true, '新会话缺天数应追问');
  assert.match(String(r.reply), /打算玩几天|玩几天/);
  assert.equal(r.draft, null);
  assert.equal(r.workbench.hasDraft, false);

  r = await run('五天');
  assert.ok(r.draft, '补天数后应创建四川草稿');
  assert.equal(r.draft.destination, '四川');
  assert.equal(r.draft.days, 5);
  assert.equal(r.draft.startDate, dateOffset(2), '“后天”应为动态 +2 天');
  assert.equal(r.draft.endDate, addDays(dateOffset(2), 4), '5 天终点应为出发日 +4 天');

  // 给旧四川草稿补齐预算/人数/交通/偏好/行李，确保后续“不继承”断言有真实旧值。
  r = await run('预算5000');
  assert.equal(r.draft.budget, 5000, '旧四川草稿应有预算');
  r = await run('我们是2个人');
  assert.equal(r.draft.people, 2, '旧四川草稿应有人数');
  r = await run('坐高铁');
  assert.equal(r.draft.transport, '高铁', '旧四川草稿应有交通');
  r = await run('喜欢美食');
  assert.ok((r.draft.preferences || []).some((p) => /美食/.test(p)), '旧四川草稿应有偏好');
  r = await run('帮我列个行李清单');
  assert.ok((r.draft.packItems || []).length > 0, '旧四川草稿应有行李清单');
  assert.equal((r.draft.itinerary || []).length, 5, '旧四川草稿应有 5 天行程');
  const cid = getCid();

  // 2) 同一草稿、同目的地：仅更新日期，保留 5 天与其它字段。
  r = await run('大后天去四川');
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.draft.destination, '四川');
  assert.equal(r.draft.days, 5, '同目的地“大后天去四川”不应要求重说天数');
  assert.equal(r.draft.startDate, dateOffset(3), '“大后天”应为动态 +3 天');
  assert.equal(r.draft.endDate, addDays(dateOffset(3), 4), '5 天行程终点应为出发日 +4 天');
  assert.equal(r.draft.budget, 5000, '同目的地改日期应保留预算');
  assert.equal(r.draft.people, 2, '同目的地改日期应保留人数');
  assert.equal(r.draft.transport, '高铁', '同目的地改日期应保留交通');
  assert.ok((r.draft.preferences || []).some((p) => /美食/.test(p)), '同目的地改日期应保留偏好');
  assert.equal(r.conversationId, cid, '应继续使用同一会话');

  // 3) 同一草稿、新目的地（上还→上海）但没说天数：追问并清空旧草稿/旧上下文。
  r = await run('大后天去上还');
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.needClarify, true, '新目的地缺天数应追问');
  assert.equal(r.action, 'clarify', '应为追问 action');
  assert.match(String(r.reply), /打算玩几天/, '应追问天数');
  assert.equal(r.draft, null, '旧四川草稿必须被清空，不能生成上海5天');
  assert.equal(r.workbench.hasDraft, false, '工作台不应有新草稿');
  assert.equal(r.workbench.days, null, '工作台不应继承旧 5 天');
  assert.equal(r.workbench.currentTrip && r.workbench.currentTrip.source, 'none',
    '旧四川草稿清空后当前行程应为空态');
  assert.ok(!/已确认行程：上海，5天/.test(String(r.reply)), `不应声称上海5天：${String(r.reply).slice(0, 120)}`);

  const row = db.get('SELECT draft_json, pending_intent, pending_slots_json FROM conversation_state WHERE conversation_id = ?', cid);
  assert.ok(row, '应有 conversation_state 记录');
  assert.equal(row.draft_json, null, 'state.draft_json 必须为 null');
  assert.equal(row.pending_intent, 'plan_trip', '应进入 pending 新开题');
  const pending = JSON.parse(row.pending_slots_json || '{}');
  assert.equal(pending.destination, '上海', 'pending 槽位应保留纠正后的上海');
  assert.equal(pending.startDate, dateOffset(3), 'pending 槽位应保留动态大后天');
  assert.equal(pending.dateRange, '大后天', 'pending 槽位应保留 dateRange');
  assert.equal(pending.__freshNewTrip, true, 'pending 槽位应标记全新开题');
  assert.ok(pending.days == null, `pending 槽位不应带旧 5 天，实际 ${pending.days}`);

  // 4) 接着补“3天”：按 pending 的上海/大后天创建全新 3 天草稿，不继承旧四川字段。
  r = await run('3天');
  assert.ok(r.draft, '补天数后应创建上海草稿');
  assert.equal(r.conversationId, cid, '仍应留在同一会话');
  assert.equal(r.draft.destination, '上海');
  assert.equal(r.draft.days, 3);
  assert.equal(r.draft.startDate, dateOffset(3));
  assert.equal(r.draft.endDate, addDays(dateOffset(3), 2), '3 天终点应为出发日 +2 天');
  assert.ok(r.draft.budget == null, `不应继承旧预算，实际 ${r.draft.budget}`);
  assert.ok(r.draft.people == null, `不应继承旧人数，实际 ${r.draft.people}`);
  assert.ok(r.draft.transport == null, `不应继承旧交通，实际 ${r.draft.transport}`);
  assert.deepEqual(r.draft.preferences || [], [], '不应继承旧偏好');
  assert.equal((r.draft.itinerary || []).length, 3, '应生成全新的 3 天上海行程，而不是沿用旧 5 天');
  assert.ok((r.draft.packItems || []).length === 0, '不应继承旧四川行李清单');
  assert.ok(!r.draft.savedTripId, '新上海行程不能绑定旧四川行程编号');
  assert.ok(!String(r.reply).includes('四川'), `上海新行程回复不应再提四川：${String(r.reply).slice(0, 120)}`);
});

test('P4 显式修改目的地仍保留原天数/预算/人数/出发日', async () => {
  const uid = 9602;
  const { run } = makeConversationRunner(uid);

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
  assert.equal(r.draft.days, 5, '显式改目的地应保留天数');
  assert.equal(r.draft.budget, 5000, '显式改目的地应保留预算');
  assert.equal(r.draft.people, 2, '显式改目的地应保留人数');
  assert.equal(r.draft.transport, '高铁', '显式改目的地应保留交通');
  assert.equal(r.draft.startDate, startDate, '显式改目的地应保留出发日');
  assert.ok((r.draft.preferences || []).some((p) => /美食/.test(p)), '显式改目的地应保留偏好');

  r = await run('算了还是去重庆吧');
  assert.equal(r.draft.destination, '重庆');
  assert.equal(r.draft.days, 5, '“还是去重庆”应保留天数');
  assert.equal(r.draft.budget, 5000, '“还是去重庆”应保留预算');
  assert.equal(r.draft.people, 2, '“还是去重庆”应保留人数');
  assert.equal(r.draft.transport, '高铁', '“还是去重庆”应保留交通');
  assert.equal(r.draft.startDate, startDate, '“还是去重庆”应保留出发日');
  assert.ok((r.draft.preferences || []).some((p) => /美食/.test(p)), '“还是去重庆”应保留偏好');
});

test('P4 规则2：已有四川5天草稿 + 大后天去上海玩3天，必须全新上海3天且不继承旧偏好/行程', async () => {
  const uid = 9603;
  const { run } = makeConversationRunner(uid);

  await run('后天去四川');
  await run('五天');
  await run('预算5000');
  await run('我们是2个人');
  await run('坐高铁');
  await run('喜欢美食');
  let r = await run('帮我列个行李清单');
  assert.equal(r.draft.destination, '四川');
  assert.equal(r.draft.days, 5);
  assert.ok((r.draft.preferences || []).some((p) => /美食/.test(p)), '旧四川草稿应带偏好，才能验证不继承');
  assert.ok((r.draft.packItems || []).length > 0, '旧四川草稿应带行李清单');
  assert.equal((r.draft.itinerary || []).length, 5, '旧四川草稿应带 5 天行程');
  const oldItinerary = JSON.stringify(r.draft.itinerary || []);
  const oldPackItems = JSON.stringify(r.draft.packItems || []);

  // 同轮明确给出新目的地 + 天数：应全新开局，不追问、不按“原行程调整”继承旧字段。
  r = await run('大后天去上海玩3天');
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.needClarify, false, '同轮已明确天数不应追问');
  assert.ok(r.draft, '应生成上海草稿');
  assert.equal(r.draft.destination, '上海');
  assert.equal(r.draft.days, 3);
  assert.equal(r.draft.startDate, dateOffset(3), '“大后天”应为动态 +3 天');
  assert.equal(r.draft.endDate, addDays(dateOffset(3), 2), '3 天终点应为出发日 +2 天');
  assert.ok(r.draft.budget == null, `新上海草稿不应继承旧预算，实际 ${r.draft.budget}`);
  assert.ok(r.draft.people == null, `新上海草稿不应继承旧人数，实际 ${r.draft.people}`);
  assert.ok(r.draft.transport == null, `新上海草稿不应继承旧交通，实际 ${r.draft.transport}`);
  assert.deepEqual(r.draft.preferences || [], [], '新上海草稿不应继承旧偏好（含 memoryFilledPreferences）');
  assert.equal((r.draft.itinerary || []).length, 3, '应生成 3 天上海行程');
  assert.notEqual(JSON.stringify(r.draft.itinerary || []), oldItinerary, '上海行程不能沿用旧四川 5 天安排');
  assert.ok((r.draft.packItems || []).length === 0, '新上海草稿不应继承旧四川行李清单');
  assert.notEqual(JSON.stringify(r.draft.packItems || []), oldPackItems, '行李清单不能复用旧四川内容');
  assert.ok(!r.draft.savedTripId, '新上海行程不能绑定旧四川行程编号');
  assert.ok(!String(r.reply).includes('四川'), `上海新行程回复不应再提四川：${String(r.reply).slice(0, 160)}`);
  assert.ok(!String(r.reply).includes('在原行程基础上调整'), `新目的地同轮带天数不应按旧行程调整：${String(r.reply).slice(0, 160)}`);
  assert.equal(r.workbench.destination, '上海', '工作台应显示上海');
  assert.equal(r.workbench.days, 3, '工作台应显示 3 天');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});