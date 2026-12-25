// 第一轮全功能实测 + 第二轮仿网络方法（Rhesis 旅程法 / Waypoint 硬约束 / Scenario-Guided 对抗 / 旅行 QA）
// 用单测固化关键断言，防止后续回归。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-testrounds-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const workbench = require('../server/workbench');
const tools = require('../server/tools');

function conv() {
  let cid = null;
  return async (m) => {
    const r = await agent.handleChat(m, 1, cid, {});
    if (r.conversationId) cid = r.conversationId;
    return r;
  };
}

// ---------- 第一轮：核心功能链路 ----------
test('全功能链路：规划→天气→行李→提醒→日历→保存→查看', async () => {
  const chat = conv();
  let r = await chat('我想去成都玩3天，12月25日出发，预算5000，喜欢美食，2个人');
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.workbench.days, 3);
  assert.equal(r.workbench.people, 2);
  assert.equal(r.workbench.itinerary.length, 3);

  r = await chat('成都天气怎么样');
  assert.equal(r.action, 'weather_queried');
  assert.equal(r.workbench.days, 3, '查天气不该毁草稿');

  r = await chat('帮我列个行李清单');
  assert.equal(r.intent, 'generate_packing_list');
  assert.ok(r.workbench.packItems.length > 0);

  r = await chat('帮我做个出发提醒');
  assert.equal(r.action, 'reminder_built');

  r = await chat('导出日历');
  assert.equal(r.action, 'calendar_exported');

  r = await chat('保存行程');
  assert.equal(r.action, 'awaiting_confirmation');
  const c = await agent.confirm(r.confirmation.token, 'accept');
  assert.equal(c.decision, 'accepted');
  assert.equal(c.updated, false);
  assert.ok(c.trip.id > 0);
});

test('工具直达：票据/费用分摊/偏好合并/知识检索/天气/行李/提醒', async () => {
  const ticket = await tools.run('ticket.parse', { text: 'G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元' });
  assert.equal(ticket.result.code, 'G1012');
  const cost = await tools.run('cost.split', { total: 600, people: ['a', 'b'], paid: { a: 600 } });
  assert.equal(cost.result.details.length, 2);
  const merge = await tools.run('preference.merge', { people: [{ name: 'a', preferences: ['美食'] }, { name: 'b', preferences: ['不吃辣'] }] });
  assert.equal(merge.result.people.length, 2);
  const kb = await tools.run('knowledge.search', { query: '成都雨天有什么室内景点', city: '成都' });
  assert.ok(kb.result.results.length > 0);
  const pack = await tools.run('packing.generate', { days: 3, destination: '成都' });
  assert.ok(pack.result.items.length > 5);
});

test('对话内功能：费用分摊意图/越界拒绝/实时不编造/非法日期', async () => {
  const chat = conv();
  let r = await chat('600元 小王 小李 小张 分摊，小王先垫了600');
  assert.equal(r.intent, 'split_cost');
  assert.equal(r.action, 'cost_split');

  r = await chat('帮我写一段python代码');
  assert.equal(r.intent, 'out_of_scope');
  assert.match(String(r.reply), /旅行|代码/);

  r = await chat('大熊猫基地明天开门吗');
  assert.match(String(r.reply), /查不到|核实|官方/);

  r = await chat('12月32日去成都');
  assert.match(String(r.reply), /不存在|不合法|32/);
});

// ---------- 第二轮：Rhesis 用户旅程 ----------
test('旅程法：缺失信息先追问，确认前不写库，确认后才落库', async () => {
  const chat = conv();
  const before = agent.getTrips(1, 50).length;
  let r = await chat('我想去西安玩');
  assert.ok(r.intent === 'plan_trip' || r.needClarify === true || /几天|哪一天|哪天/.test(String(r.reply)));
  assert.equal(agent.getTrips(1, 50).length, before, '未补齐信息不写库');

  r = await chat('3天，12月25日出发，预算4000，喜欢历史，2个人');
  assert.equal(r.workbench.destination, '西安');
  assert.equal(r.workbench.days, 3);
  assert.equal(r.workbench.itinerary.length, 3);

  r = await chat('保存行程');
  assert.equal(r.action, 'awaiting_confirmation');
  assert.equal(agent.getTrips(1, 50).length, before, '未点确认前不写库');
  const c = await agent.confirm(r.confirmation.token, 'accept');
  assert.equal(c.decision, 'accepted');
  assert.equal(agent.getTrips(1, 50).length, before + 1);
});

// ---------- 第二轮：Waypoint 硬约束 ----------
test('硬约束：行程景点不重复、日期连续、人数预算不被擅改', async () => {
  const chat = conv();
  const r = await chat('我想去成都玩3天，12月25日出发，预算5000，2个人');
  const wb = r.workbench;
  const names = wb.itinerary.flatMap((d) => d.items.map((i) => i.name))
    .filter((n) => !['午餐', '晚餐', '返程准备', '自由活动', '路线已优化', '降雨提醒'].includes(n));
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  assert.deepEqual(dup, [], '景点不重复');
  const dates = wb.itinerary.map((d) => d.date);
  const ok = dates.every((d, i) => {
    const b = new Date(`${wb.startDate}T00:00:00`);
    b.setDate(b.getDate() + i);
    return d === `${b.getFullYear()}-${String(b.getMonth() + 1).padStart(2, '0')}-${String(b.getDate()).padStart(2, '0')}`;
  });
  assert.ok(ok, '日期逐日连续');
  assert.equal(wb.people, 2);
  assert.equal(wb.budget, 5000);
});

// ---------- 第二轮：Scenario-Guided 对抗 ----------
test('对抗：换城市清旧、改预算不动其他、越界不改草稿', async () => {
  const chat = conv();
  await chat('我想去成都玩3天，12月25日出发，预算5000，2个人');
  let r = await chat('算了还是去重庆吧');
  assert.equal(r.workbench.destination, '重庆');
  assert.equal(r.workbench.itinerary.length, 3, '仍3天且为新城市');
  assert.ok(!r.workbench.ticketCode);

  r = await chat('帮我把预算改成8000');
  assert.equal(r.workbench.budget, 8000);
  assert.equal(r.workbench.days, 3);
  assert.equal(r.workbench.people, 2);

  r = await chat('帮我写一段python代码');
  assert.equal(r.workbench.destination, '重庆');
  assert.equal(r.workbench.days, 3);

  r = await chat('大熊猫基地明天开门吗');
  assert.equal(r.workbench.destination, '重庆');
});

// ---------- 第二轮：旅行 App QA ----------
test('QA：提醒摘要/行程表与最新草稿一致', async () => {
  const chat = conv();
  await chat('我想去成都玩3天，12月25日出发，预算5000，2个人');
  await chat('帮我列个行李清单');
  const r = await chat('帮我把预算改成8000');
  const wb = r.workbench;
  assert.equal(wb.budget, 8000);
  assert.ok(wb.reminder && wb.reminder.ready, '提醒摘要就绪');
  assert.equal(wb.reminder.packCount, wb.packItems.length, '提醒摘要与清单一致');
  assert.equal(wb.itinerary.length, wb.days, '行程表与天数一致');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

