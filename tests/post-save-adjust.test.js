// T13 / BE-4（Q2 = B：先澄清基于哪条行程；唯一/会话刚保存的那条可直接采用）
//
// 保存后无草稿时的修改指令：
//   - 「加一天/少一天/交通改成飞机/目的地改成西安」不能落到 unknown「没理解」，
//     也不能生成只有 transport 的残缺草稿；
//   - 会话刚保存/唯一已保存行程 → 基于该行程生成完整草稿（继承 dest/days/start/end/itinerary）再改；
//   - 多条候选且无会话关联 → 先澄清基于哪条行程，用户选编号后再改；
//   - 没有任何已保存行程 → 仍走澄清/unknown。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-postsave-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '', 'utf8');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const agent = require('../server/agent');

async function saveTrip(uid, planMessage) {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, uid, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  await run(planMessage);
  const r = await run('保存行程');
  const saved = await agent.confirm(r.confirmation.token, 'accept', uid);
  return { cid, run, tripId: saved.trip && saved.trip.id };
}

test('保存成都3天后无草稿：加一天→完整草稿 days=4/endDate 顺延；再提前一天回→days=3/endDate 提前', async () => {
  const uid = 9401;
  const { cid, tripId } = await saveTrip(uid, '我想去成都玩3天，2027年1月10日出发，预算5000');
  assert.ok(tripId, '应保存成功');

  let r = await agent.handleChat('加一天', uid, cid, {});
  assert.equal(r.workbench.hasDraft, true, `hasDraft=${r.workbench.hasDraft} reply=${String(r.reply).slice(0, 80)}`);
  assert.equal(r.workbench.destination, '成都', `destination=${r.workbench.destination}`);
  assert.equal(r.workbench.days, 4, `days=${r.workbench.days}`);
  assert.equal(r.workbench.startDate, '2027-01-10');
  assert.equal(r.workbench.endDate, '2027-01-13', `endDate=${r.workbench.endDate}`);
  assert.ok(!/没太理解|没有改动/.test(String(r.reply || '')), `reply=${String(r.reply).slice(0, 100)}`);
  // 继承已保存行程
  assert.equal(r.draft && r.draft.savedTripId, tripId, `savedTripId=${r.draft && r.draft.savedTripId}`);

  r = await agent.handleChat('提前一天回', uid, cid, {});
  assert.equal(r.workbench.hasDraft, true);
  assert.equal(r.workbench.days, 3, `days=${r.workbench.days}`);
  assert.equal(r.workbench.startDate, '2027-01-10');
  assert.equal(r.workbench.endDate, '2027-01-12', `endDate=${r.workbench.endDate}`);
});

test('保存后「交通改成飞机」：完整草稿（destination/days 保留，transport=飞机），不是残缺草稿', async () => {
  const uid = 9402;
  const { cid } = await saveTrip(uid, '我想去成都玩3天，2027年1月10日出发，预算5000');
  const r = await agent.handleChat('交通改成飞机', uid, cid, {});
  assert.equal(r.workbench.hasDraft, true);
  assert.equal(r.workbench.destination, '成都', `destination=${r.workbench.destination}`);
  assert.equal(r.workbench.days, 3, `days=${r.workbench.days}`);
  assert.equal(r.workbench.startDate, '2027-01-10');
  assert.equal(r.workbench.endDate, '2027-01-12');
  assert.equal(r.workbench.transport, '飞机', `transport=${r.workbench.transport}`);
  assert.ok(!/没太理解/.test(String(r.reply || '')), `reply=${String(r.reply).slice(0, 100)}`);
});

test('保存后「目的地改成西安」：完整草稿（dest=西安、days/date 保留），不是残缺草稿', async () => {
  const uid = 9403;
  const { cid } = await saveTrip(uid, '我想去成都玩3天，2027年1月10日出发，预算5000');
  const r = await agent.handleChat('目的地改成西安', uid, cid, {});
  assert.equal(r.workbench.hasDraft, true, `hasDraft=${r.workbench.hasDraft}`);
  assert.equal(r.workbench.destination, '西安', `destination=${r.workbench.destination}`);
  assert.equal(r.workbench.days, 3, `days=${r.workbench.days}`);
  assert.equal(r.workbench.startDate, '2027-01-10');
  assert.equal(r.workbench.endDate, '2027-01-12');
});

test('无任何已保存行程：仍走 unknown 澄清（不建草稿）', async () => {
  const uid = 9404;
  let cid = null;
  const r1 = await agent.handleChat('你好', uid, null, {});
  cid = r1.conversationId;
  const r = await agent.handleChat('加一天', uid, cid, {});
  assert.equal(r.workbench.hasDraft, false, `hasDraft=${r.workbench.hasDraft}`);
  assert.equal(r.draft, null);
  assert.notEqual(r.action, 'trip_pick_needed');
});

test('多条已保存行程且无会话关联：先澄清基于哪条，用户选编号后再改（Q2=B）', async () => {
  const uid = 9410;
  await saveTrip(uid, '我想去成都玩3天，2027年1月10日出发，预算5000');
  await saveTrip(uid, '我想去西安玩2天，2027年2月10日出发，预算3000');
  // 全新会话（无 lastSavedTripId），且用户有多条行程
  const r0 = await agent.handleChat('你好', uid, null, {});
  const cid = r0.conversationId;

  const ask = await agent.handleChat('加一天', uid, cid, {});
  assert.equal(ask.action, 'trip_pick_needed', `action=${ask.action}`);
  assert.equal(ask.workbench.hasDraft, false, '澄清阶段不应落草稿');
  const reply = String(ask.reply || '');
  assert.ok(/哪条/.test(reply) && /成都/.test(reply) && /西安/.test(reply), `澄清应列出候选：${reply.slice(0, 160)}`);

  // 候选按最近保存倒序：1 = 西安 2 天
  const picked = await agent.handleChat('1', uid, cid, {});
  assert.equal(picked.workbench.hasDraft, true, `hasDraft=${picked.workbench.hasDraft}`);
  assert.equal(picked.workbench.destination, '西安', `destination=${picked.workbench.destination}`);
  assert.equal(picked.workbench.days, 3, `days=${picked.workbench.days}（2 天 +1）`);
  assert.equal(picked.workbench.startDate, '2027-02-10');
  assert.equal(picked.workbench.endDate, '2027-02-12');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
