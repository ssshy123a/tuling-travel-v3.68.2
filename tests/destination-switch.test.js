// 换目的地时，旧行程的交通信息必须一起失效
//
// 截图里的问题：目的地从成都改成重庆后，工作台还挂着
//   G1012、出发 08:30 → 到达 11:05、D1 11月30日 上午10:00
// 那是去成都的车和日程，不是去重庆的。
//
// 但也不能清得过头：出发地是常住地、交通方式是偏好、天数和预算是计划，
// 这些跟目的地无关，换城市不该一起丢。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-destswitch-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const workbench = require('../server/workbench');

const { applyPatch } = workbench;

function baseDraft() {
  return {
    destination: '成都',
    origin: '长沙',
    transport: '高铁',
    ticketCode: 'G1012',
    departTime: '08:30',
    arriveTime: '11:05',
    seat: '二等座',
    ticketPrice: 314,
    days: 3,
    startDate: '2026-11-30',
    budget: 12000,
    people: 4,
    preferences: ['偏好美食'],
    itinerary: [{ day: 1, items: [{ name: '宽窄巷子' }] }],
    packItems: ['雨伞'],
    places: ['宽窄巷子'],
    weather: { city: '成都', tempLow: 2 },
    estimate: { total: 5000 },
    timeWindows: [{ date: '2026-11-30', time: '10:00', role: 'visit' }],
    dayTimes: ['10:00'],
    dayPart: '上午',
    source: 'ticket',
    calendarReady: true,
    reminderReady: true,
  };
}

test('换目的地：车次、时刻、座位、票价清空', () => {
  const r = applyPatch(baseDraft(), { destination: '重庆' }, { reason: '换城市' });
  assert.equal(r.draft.destination, '重庆');
  assert.equal(r.draft.ticketCode, null, '车次应清空');
  assert.equal(r.draft.departTime, null, '出发时刻应清空');
  assert.equal(r.draft.arriveTime, null, '到达时刻应清空');
  assert.equal(r.draft.seat, null, '座位应清空');
  assert.equal(r.draft.ticketPrice, null, '票价应清空');
});

test('换目的地：日程、行李、天气、景点一并作废', () => {
  const r = applyPatch(baseDraft(), { destination: '重庆' }, { reason: '换城市' });
  assert.deepEqual(r.draft.itinerary, [], '日程应清空');
  assert.deepEqual(r.draft.packItems, [], '行李应清空');
  assert.deepEqual(r.draft.places, [], '景点应清空');
  assert.equal(r.draft.weather, null, '天气应清空');
  assert.equal(r.draft.estimate, null, '预算估算应清空');
  assert.deepEqual(r.draft.timeWindows, [], '时段安排应清空');
  assert.deepEqual(r.draft.dayTimes, [], '当天时刻应清空');
  assert.equal(r.draft.calendarReady, false, '日历应失效');
  assert.equal(r.draft.reminderReady, false, '提醒应失效');
});

test('换目的地：出发地、交通方式、天数、预算、人数、偏好保留', () => {
  const r = applyPatch(baseDraft(), { destination: '重庆' }, { reason: '换城市' });
  assert.equal(r.draft.origin, '长沙', '出发地是常住地，应保留');
  assert.equal(r.draft.transport, '高铁', '交通方式是偏好，应保留');
  assert.equal(r.draft.days, 3, '天数应保留');
  assert.equal(r.draft.startDate, '2026-11-30', '出发日期应保留');
  assert.equal(r.draft.budget, 12000, '预算应保留');
  assert.equal(r.draft.people, 4, '人数应保留');
  assert.deepEqual(r.draft.preferences, ['偏好美食'], '偏好应保留');
});

test('换目的地：来源标记不再是票据', () => {
  const r = applyPatch(baseDraft(), { destination: '重庆' }, { reason: '换城市' });
  assert.equal(r.draft.source, 'chat', '票据已作废，来源应改回 chat');
});

test('换目的地：回复里说明清空了哪些', () => {
  const r = applyPatch(baseDraft(), { destination: '重庆' }, { reason: '换城市' });
  const text = r.added.join(' ');
  assert.match(text, /目的地已改/);
  assert.match(text, /票据|出发时刻/);
});

test('只改天数/预算/人数，不清交通信息', () => {
  for (const patch of [{ days: 5 }, { budget: 8000 }, { people: 4 }, { preferences: ['亲子'] }]) {
    const r = applyPatch(baseDraft(), patch, { reason: '微调' });
    assert.equal(r.draft.ticketCode, 'G1012', `${JSON.stringify(patch)} 不该清车次`);
    assert.ok(r.draft.itinerary.length > 0, `${JSON.stringify(patch)} 不该清日程`);
  }
});

test('重申同一目的地，不清任何东西', () => {
  const r = applyPatch(baseDraft(), { destination: '成都' }, { reason: '重申' });
  assert.equal(r.draft.ticketCode, 'G1012');
  assert.ok(r.draft.itinerary.length > 0);
});

test('端到端：票据建行程后换城市', async () => {
  const agent = require('../server/agent');
  let r = await agent.handleChat(
    'G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元 高铁 4人',
    1, null, {},
  );
  const cid = r.conversationId;
  assert.equal(r.workbench.ticketCode, 'G1012');
  assert.equal(r.workbench.departTime, '08:30');

  r = await agent.handleChat('算了还是去重庆吧', 1, cid, {});
  const w = r.workbench;
  assert.equal(w.destination, '重庆');
  assert.equal(w.ticketCode, null, `车次应清空，实际 ${w.ticketCode}`);
  assert.equal(w.departTime, null, `出发时刻应清空，实际 ${w.departTime}`);
  assert.equal(w.arriveTime, null, `到达时刻应清空，实际 ${w.arriveTime}`);
  // 常住地与偏好保留
  assert.equal(w.origin, '长沙');
  assert.equal(w.transport, '高铁');
  assert.equal(w.people, 4, '票据里带的「4人」不该丢');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

test('只说出发日时不编造返回日', () => {
  const slots = require('../server/slots');
  const T = new Date(2026, 11, 12);
  const p = slots.extractPatch('12月25日出发', T, {});
  assert.equal(p.startDate, '2026-12-25');
  assert.equal(p.endDate, undefined, '没给区间就不该带 endDate');
});

test('给了区间时正常带结束日', () => {
  const slots = require('../server/slots');
  const T = new Date(2026, 11, 12);
  const p = slots.extractPatch('12月25日到12月27日', T, {});
  assert.equal(p.startDate, '2026-12-25');
  assert.equal(p.endDate, '2026-12-27');
  assert.equal(p.days, 3);
});

test('「算了还是回成都吧」也能识别为调整', async () => {
  const intent = require('../server/intent');
  for (const t of ['算了还是回成都吧', '改回成都', '换回成都']) {
    const r = await intent.recognize(t, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, 'adjust_trip', `${t} → ${r.intent}`);
  }
});

test('「帮我估算一下预算」能识别', async () => {
  const intent = require('../server/intent');
  for (const t of ['帮我估算一下预算', '估算预算', '帮我算算预算']) {
    const r = await intent.recognize(t, { hasDraft: true, useLlm: false });
    assert.notEqual(r.intent, 'unknown', `${t} 不该是 unknown`);
  }
});

test('票据里带的人数不该丢', async () => {
  const agent = require('../server/agent');
  const r = await agent.handleChat(
    'G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元 高铁 4人',
    1, null, {},
  );
  assert.equal(r.workbench.people, 4, `人数 ${r.workbench.people}`);
});

test('不存在的日期被硬拦截，草稿不受影响', async () => {
  const agent = require('../server/agent');
  let r = await agent.handleChat('去重庆玩3天', 1, null, {});
  const cid = r.conversationId;
  assert.equal(r.workbench.destination, '重庆');

  r = await agent.handleChat('12月32日去成都', 1, cid, {});
  assert.equal(r.action, 'invalid_date');
  assert.equal(r.workbench.destination, '重庆', '草稿不该被改');
  assert.match(r.reply, /12月32日/);
  assert.match(r.reply, /12月31日/, '应给出建议');
  assert.match(r.reply, /没有改动/);
});

test('各类非法日期都能拦下', async () => {
  const agent = require('../server/agent');
  for (const m of ['12月32日去成都', '13月5日去成都', '2026-02-30去成都', '2月30日出发']) {
    const r = await agent.handleChat(m, 1, null, {});
    assert.equal(r.action, 'invalid_date', `${m} 应被拦截`);
  }
});

test('合法日期不被误拦', async () => {
  const agent = require('../server/agent');
  for (const m of ['12月31日去成都', '2月28日去成都', '12月25日到12月27日去成都', '1月1日出发']) {
    const r = await agent.handleChat(m, 1, null, {});
    assert.notEqual(r.action, 'invalid_date', `${m} 不该被拦`);
  }
});
