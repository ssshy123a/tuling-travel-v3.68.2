// 侧边栏当前行程表/行前提醒 + 草稿跟随变化 + 已保存行程原地更新（v3.55）
//
// 需求：
//   1. 侧边栏显示「当前行程表」与「行前提醒」，用户随时能看到当前行程与清单
//   2. 草稿行程跟随用户每轮变化（plan/改天数/行李/天气）
//   3. 已保存行程也随更新变化：同会话再次保存 → 原地更新同一条，不重复插入、不互相覆盖
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-sidebar-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const workbench = require('../server/workbench');
const sidebar = require('../server/sidebar');

function conv() {
  let cid = null;
  return async (m) => {
    const r = await agent.handleChat(m, 1, cid, {});
    if (r.conversationId) cid = r.conversationId;
    return r;
  };
}

test('sidebar.reminderSummary：倒计时、天气、行李清单随草稿变化', () => {
  const empty = sidebar.reminderSummary({});
  assert.equal(empty.ready, false);
  assert.match(empty.tips[0], /目的地/);
  const withData = sidebar.reminderSummary({
    destination: '成都', startDate: '2026-12-25', endDate: '2026-12-27', days: 3,
    weather: { condition: '阴', tempLow: 0, tempHigh: 11, rain: true },
    packItems: [{ name: '身份证', category: '证件' }, { name: '充电器', category: '电子' }],
  }, { now: new Date('2026-12-18T00:00:00') });
  assert.equal(withData.ready, true);
  assert.equal(withData.countdownText, '还有 7 天出发');
  assert.equal(withData.packCount, 2);
  assert.equal(withData.packGroups.length, 2);
  assert.ok(withData.tips.some((t) => /有雨/.test(t)));
});

test('workbench.summary 返回行程表与提醒摘要（侧边栏数据源）', () => {
  const s = workbench.summary({
    destination: '成都', days: 2, startDate: '2026-12-25', endDate: '2026-12-26',
    itinerary: [{ day: 1, date: '2026-12-25', title: '抵达', items: [{ time: '09:00', name: '宽窄巷子', note: '建议 2 小时' }] }],
    packItems: [{ name: '身份证', category: '证件' }],
  }, {});
  assert.equal(s.itinerary.length, 1);
  assert.equal(s.itinerary[0].items[0].time, '09:00');
  assert.ok(s.reminder && s.reminder.ready);
  assert.equal(s.reminder.packCount, 1);
});

test('草稿行程跟随用户每轮变化', async () => {
  const chat = conv();
  let r = await chat('我想去成都玩3天，12月25日出发，预算5000，2个人');
  assert.equal(r.workbench.itinerary.length, 3, '规划后 3 天行程表');
  assert.ok(r.workbench.itinerary[0].items.some((i) => i.time === '09:00'));
  assert.equal(r.workbench.reminder.countdownText.includes('天'), true);

  r = await chat('帮我列个行李清单');
  assert.ok(r.workbench.packItems.length > 0, '清单落草稿');
  assert.equal(r.workbench.reminder.packCount, r.workbench.packItems.length);

  r = await chat('改成4天');
  assert.equal(r.workbench.days, 4);
  assert.equal(r.workbench.itinerary.length, 4);
  // 改天数后每个条目仍要带时间（snapshot/nearbyPlan 不能把 time 丢掉）
  for (const day of r.workbench.itinerary) {
    for (const it of day.items) assert.ok(it.time, `Day${day.day} ${it.name} 应有时间`);
  }
});

test('保存后再次修改并保存：原地更新同一条，不重复插入', async () => {
  const chat = conv();
  await chat('我想去成都玩3天，12月25日出发，预算5000');
  let r = await chat('保存行程');
  const c1 = await agent.confirm(r.confirmation.token, 'accept');
  const id = c1.trip.id;
  assert.equal(c1.updated, false);
  assert.equal(agent.getTrips(1, 20).length, 1);

  r = await chat('改成4天');
  assert.equal(r.workbench.savedTripId, id, '草稿仍归属这条已保存行程');
  r = await chat('保存行程');
  const c2 = await agent.confirm(r.confirmation.token, 'accept');
  assert.equal(c2.trip.id, id, '应更新原编号');
  assert.equal(c2.updated, true);
  assert.equal(c2.trip.days, 4);
  assert.equal(agent.getTrips(1, 20).length, 1, '不产生重复行程');
  assert.equal(agent.getTrip(id, 1).days, 4, '库里已更新');
});

test('新会话新建行程：不覆盖已保存行程，编号不同', async () => {
  // 复用上一条保存的行程
  let b = null;
  const runB = async (m) => { const r = await agent.handleChat(m, 1, b, {}); if (r.conversationId) b = r.conversationId; return r; };
  await runB('我想去上海玩2天，预算3000');
  const r = await runB('保存行程');
  const c = await agent.confirm(r.confirmation.token, 'accept');
  assert.equal(c.updated, false, '新行程应新建');
  const trips = agent.getTrips(1, 20);
  assert.ok(trips.some((t) => t.destination === '上海'), '上海行程存在');
  assert.ok(trips.some((t) => t.destination === '成都'), '成都行程仍在（未被覆盖）');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
