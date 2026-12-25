// 静态断言保留说明（分类：接线）：保护 agent.js 切换清理必须走 rules.switchClearPatch('destination')；字段清单行为已在本文件前部与 rules-consolidation.test.js 行为测试覆盖。
// 字段收拢守护：所有"切换类变更"的清理字段只定义一次
//
// 连续四轮修的 bug（换城市不清票、改出发日留旧票、换交通不清票、
// 错别字换城市工作台不换）根源相同：清理字段散在 workbench.applyPatch
// 与 agent.js 重排分支多处，改一处漏一处。
//
// v3.35 把三类切换的清理字段收拢到 rules.SWITCH_CLEAR / switchClearPatch，
// 两处共用。本测试守住：字段清单正确、引用点都用它、行为不变。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const S = (p) => fs.readFileSync(path.join(__dirname, '..', 'server', p), 'utf8');
const rules = require('../server/rules');
const workbench = require('../server/workbench');

test('SWITCH_CLEAR 三类清单正确，且都不含人的属性', () => {
  const c = rules.SWITCH_CLEAR;
  // 换目的地：票 + 派生数据
  for (const k of ['ticketCode', 'departTime', 'arriveTime', 'seat', 'ticketPrice',
    'places', 'weather', 'itinerary', 'packItems', 'estimate', 'timeWindows', 'dayTimes']) {
    assert.ok(c.destination.includes(k), `换目的地应清 ${k}`);
  }
  // 换交通：只清票
  assert.deepEqual(c.transport, rules.TRIP_BOUND_FIELDS);
  // 改出发日：票 + 交通
  assert.deepEqual(c.startDate, [...rules.TRIP_BOUND_FIELDS, 'transport']);
  // 三类都不清 origin / people / preferences
  for (const kind of ['destination', 'transport', 'startDate']) {
    assert.ok(!c[kind].includes('origin'), `${kind} 不该清出发地`);
    assert.ok(!c[kind].includes('people'), `${kind} 不该清人数`);
  }
});

test('switchClearPatch：数组清成 []，布尔清成 false，其余 null', () => {
  const p = rules.switchClearPatch('destination');
  assert.deepEqual(p.itinerary, []);
  assert.deepEqual(p.packItems, []);
  assert.deepEqual(p.places, []);
  assert.equal(p.weather, null);
  assert.equal(p.calendarReady, false);
  assert.equal(p.reminderReady, false);
  assert.equal(p.ticketCode, null);
});

test('两处引用点都使用统一清单，不再手写字段数组', () => {
  const agent = S('agent.js');
  const workbenchSrc = S('workbench.js');
  // agent.js 换城市/换交通/重建都走 switchClearPatch
  assert.match(agent, /rules\.switchClearPatch\('destination'\)/);
  assert.match(agent, /rules\.switchClearPatch\('transport'\)/);
  assert.match(agent, /Object\.keys\(rules\.switchClearPatch\('destination'\)\)/);
  // workbench.js 三处清理都走 clearBySwitch → switchClearPatch
  assert.match(workbenchSrc, /rules\.switchClearPatch\(kind\)/);
  assert.match(workbenchSrc, /clearBySwitch\(merged, 'transport'\)/);
  assert.match(workbenchSrc, /clearBySwitch\(merged, 'startDate'\)/);
  assert.match(workbenchSrc, /clearBySwitch\(merged, 'destination'\)/);
  // 不再有手写的 ['ticketCode', 'departTime', ...] 清理数组
  assert.doesNotMatch(workbenchSrc, /for \(const key of DESTINATION_BOUND_FIELDS\)/);
});

test('行为不变：applyPatch 三处清理结果符合预期', () => {
  const base = () => ({
    destination: '成都', transport: '高铁', startDate: '2026-11-30',
    ticketCode: 'G1012', departTime: '08:30', arriveTime: '11:05', seat: '二等座', ticketPrice: 314,
    places: [{ name: '熊猫基地' }], weather: { temp: 8 }, itinerary: [{ day: 1 }],
    packItems: [{ name: '雨伞' }], estimate: { total: 1000 },
    timeWindows: [{ time: '09:00' }], dayTimes: [{ time: '10:00' }],
    calendarReady: true, reminderReady: true, origin: '长沙', people: 2, preferences: ['偏好美食'], source: 'ticket',
  });

  // 换目的地
  const d = workbench.applyPatch(base(), { destination: '重庆' }, {}).draft;
  assert.equal(d.ticketCode, null);
  assert.deepEqual(d.itinerary, []);
  assert.deepEqual(d.places, []);
  assert.equal(d.calendarReady, false);
  assert.equal(d.source, 'chat');
  assert.equal(d.origin, '长沙', '出发地保留');
  assert.equal(d.people, 2, '人数保留');
  assert.deepEqual(d.preferences, ['偏好美食'], '偏好保留');

  // 换交通：只清票，不清派生数据
  const t = workbench.applyPatch(base(), { transport: '飞机' }, {}).draft;
  assert.equal(t.ticketCode, null);
  assert.equal(t.transport, '飞机');
  assert.equal(t.itinerary.length, 1, '换交通不清日程');
  assert.ok(t.weather, '换交通不清天气');

  // 改出发日（有票）：清票 + 清交通，派生数据保留
  const s = workbench.applyPatch(base(), { startDate: '2026-12-13' }, {}).draft;
  assert.equal(s.ticketCode, null);
  assert.equal(s.transport, null, '改出发日后交通需重选');
  assert.equal(s.itinerary.length, 1, '改出发日不清日程');
});
