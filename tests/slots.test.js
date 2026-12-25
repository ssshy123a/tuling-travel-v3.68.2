const test = require('node:test');
const assert = require('node:assert/strict');
const slots = require('../server/slots');

const TODAY = new Date('2026-12-02T00:00:00'); // 周三

test('日期：下周末计算为 12-12/12-13', () => {
  const s = slots.extractSlots('下周末去长沙，两天', TODAY);
  assert.equal(s.dateRange, '下周末');
  assert.equal(s.startDate, '2026-12-12');
  assert.equal(s.endDate, '2026-12-13');
});

test('日期：明天与周末', () => {
  const tomorrow = slots.extractSlots('明天去北京出差一天', TODAY);
  assert.equal(tomorrow.startDate, '2026-12-03');
  assert.equal(tomorrow.days, 1);
  const weekend = slots.extractSlots('周末去重庆两天两晚', TODAY);
  assert.equal(weekend.dateRange, '这周末');
  assert.equal(weekend.startDate, '2026-12-05');
  assert.equal(weekend.days, 2);
});

test('日期不会把“11月30日”误判成 30 天', () => {
  const s = slots.extractSlots('11月30日去武汉，玩两天', TODAY);
  assert.equal(s.days, 2);
  assert.equal(s.dateRange, '11月30日');
});

test('预算：阿拉伯数字、人均、不超过、中文数字、1.5k', () => {
  assert.equal(slots.extractBudget('预算800'), 800);
  assert.equal(slots.extractBudget('人均1500'), 1500);
  assert.equal(slots.extractBudget('预算不超过1000'), 1000);
  assert.equal(slots.extractBudget('预算一千'), 1000);
  assert.equal(slots.extractBudget('预算两千'), 2000);
  assert.equal(slots.extractBudget('预算1.5k'), 1500);
  assert.equal(slots.extractBudget('预算1万'), 10000);
});

test('天数：四天三晚按 4 天计算', () => {
  assert.equal(slots.extractDays('去成都四天三晚'), 4);
  assert.equal(slots.extractDays('三天两晚'), 3);
  assert.equal(slots.extractDays('玩两天'), 2);
});

test('城市与偏好抽取', () => {
  const s = slots.extractSlots('下周末去长沙，两天，预算800，不想太早起', TODAY);
  assert.equal(s.destination, '长沙');
  assert.equal(s.days, 2);
  assert.equal(s.budget, 800);
  assert.deepEqual(s.preferences, ['不早起']);

  const beach = slots.extractSlots('去三亚五天，住海边，预算5000', TODAY);
  assert.equal(beach.destination, '三亚');
  assert.equal(beach.days, 5);
  assert.ok(beach.preferences.includes('偏好海滨'));

  const spicy = slots.extractSlots('去重庆三天，不吃辣', TODAY);
  assert.ok(spicy.preferences.includes('不吃辣'));
});

test('偏好否定：“不想太早起”不会同时命中“喜欢早起”', () => {
  const s = slots.extractSlots('下周末去长沙，不想太早起', TODAY);
  assert.ok(s.preferences.includes('不早起'));
  assert.ok(!s.preferences.includes('喜欢早起'));
});

test('槽位合并与缺失判断', () => {
  const a = { destination: '长沙', preferences: ['不早起'] };
  const b = slots.mergeSlots(a, { days: 2, preferences: ['偏好美食'] });
  assert.equal(b.destination, '长沙');
  assert.equal(b.days, 2);
  assert.deepEqual(b.preferences.sort(), ['偏好美食', '不早起'].sort());

  // T14/D11（Q1=A）：缺天数也要追问（不再静默默认 1 天）
  assert.deepEqual(slots.missingSlots('plan_trip', { destination: null }), ['destination', 'days']);
  assert.deepEqual(slots.missingSlots('plan_trip', { destination: '长沙' }), ['days']);
  assert.deepEqual(slots.missingSlots('plan_trip', { destination: '长沙', days: 3 }), []);
  assert.deepEqual(slots.missingSlots('save_trip', {}, false), ['draft']);
  assert.deepEqual(slots.missingSlots('save_trip', {}, true), []);
});

test('识别“X月X日到X月X日”的明确区间', () => {
  const base = new Date(2026, 11, 11);
  const r = slots.extractDateRange('12月25日到12月27日去', base);
  assert.equal(r.startDate, '2026-12-25');
  assert.equal(r.endDate, '2026-12-27');
  assert.equal(slots.daysBetween(r.startDate, r.endDate) + 1, 3);
});

test('语义化时间“下周”保留区间但不被当作明确结束日', () => {
  const base = new Date(2026, 11, 11); // 周五
  const r = slots.extractDateRange('改到下周出发', base);
  assert.equal(r.startDate, '2026-12-14');
  assert.equal(r.label, '下周');
});

test('daysBetween 跨月计算正确', () => {
  assert.equal(slots.daysBetween('2026-12-28', '2027-01-02'), 5);
  assert.equal(slots.daysBetween('2026-12-12', '2026-12-12'), 0);
});

// ---------- v3.4 新增：日期时段识别 ----------
// 这批用例用固定的“周六”作基准，便于对照日历核对结果
const SAT = new Date(2026, 11, 12); // 2026-12-12 周六

test('“第N天”是行程内指代，不会把天数改成 N', () => {
  for (const text of ['第一天去哪', '第2天下午干什么', '第三天安排室内']) {
    assert.equal(slots.extractDays(text), null, `${text} 不应解析出总天数`);
  }
  // 真实天数表达仍然要认
  assert.equal(slots.extractDays('3日游'), 3);
  assert.equal(slots.extractDays('5天4晚'), 5);
});

test('车票时间 09:30-11:05 不会被误判成日期', () => {
  assert.equal(slots.extractDateRange('09:30-11:05', SAT), null);
  assert.equal(slots.extractDateRange('3-4人', SAT), null);
  assert.equal(slots.extractDateRange('1-2天', SAT), null);
  assert.equal(slots.extractDateRange('电话 138-1234-5678', SAT), null);
});

test('具体时刻被识别为时段（下午3点 / 晚上7点半 / 今晚8点）', () => {
  const a = slots.extractTimeWindows('后天下午3点的高铁', SAT);
  assert.equal(a.length, 1);
  assert.equal(a[0].time, '15:00');
  assert.equal(a[0].dayPart, '下午');
  assert.equal(a[0].date, '2026-12-14');

  const b = slots.extractTimeWindows('晚上7点半到站', SAT);
  assert.equal(b[0].time, '19:30');

  // “今晚”必须按晚上换算成 20:00，而不是 08:00
  const c = slots.extractTimeWindows('今晚8点', SAT);
  assert.equal(c[0].time, '20:00');
  assert.equal(c[0].dayPart, '晚上');

  // 时间区间单独归类
  const d = slots.extractTimeWindows('09:30-11:05 到达', SAT);
  assert.equal(d[0].kind, 'span');
  assert.equal(d[0].from, '09:30');
  assert.equal(d[0].to, '11:05');
});

test('只有时段没有时刻时也保留粗粒度（明天上午）', () => {
  const w = slots.extractTimeWindows('明天上午出发', SAT);
  assert.equal(w.length, 1);
  assert.equal(w[0].kind, 'part');
  assert.equal(w[0].dayPart, '上午');
  assert.equal(w[0].date, '2026-12-13');
});

test('周几 / 月内相对 / N天后都能解析', () => {
  assert.equal(slots.extractDateRange('下周三', SAT).startDate, '2026-12-16');
  assert.equal(slots.extractDateRange('这周五', SAT).startDate, '2026-12-11');
  assert.equal(slots.extractDateRange('下下周末', SAT).startDate, '2026-12-26');
  assert.equal(slots.extractDateRange('下个月5号', SAT).startDate, '2027-01-05');
  assert.equal(slots.extractDateRange('这个月月底', SAT).startDate, '2026-12-31');
  assert.equal(slots.extractDateRange('三天后', SAT).startDate, '2026-12-15');
  assert.equal(slots.extractDateRange('两周后', SAT).startDate, '2026-12-26');
});

test('日期区间的几种常见写法都给出正确结束日', () => {
  const cases = [
    ['12月25日到12月27日', '2026-12-25', '2026-12-27'],
    ['12-25~12-27', '2026-12-25', '2026-12-27'],
    ['12/25-12/27', '2026-12-25', '2026-12-27'],
    ['12月25-27日', '2026-12-25', '2026-12-27'],
    ['25号到27号', '2026-12-25', '2026-12-27'],
  ];
  for (const [text, start, end] of cases) {
    const r = slots.extractDateRange(text, SAT);
    assert.ok(r, `${text} 应能解析`);
    assert.equal(r.startDate, start, `${text} 起始日`);
    assert.equal(r.endDate, end, `${text} 结束日`);
  }
});

test('星期表达不会被当成“N晚”', () => {
  // “下周三晚上”里的“三晚”是星期三的晚上，不是 3 晚
  const s = slots.extractSlots('下周三晚上7点半到广州', SAT);
  assert.equal(s.days, null);
  assert.equal(s.timeWindows[0].time, '19:30');
});

test('城市名清洗：站名/机场后缀还原成城市', () => {
  assert.equal(slots.normalizeCityName('成都东'), '成都');
  assert.equal(slots.normalizeCityName('广州南站'), '广州');
  assert.equal(slots.normalizeCityName('北京市'), '北京');
  assert.equal(slots.normalizeCityName('上海虹桥机场'), '上海虹桥');
  assert.equal(slots.normalizeCityName('杭州'), '杭州');
});

test('给了天数时结束日按天数推算，不再等于起始日', () => {
  const s = slots.extractSlots('后天下午3点的高铁去成都，玩4天', SAT);
  assert.equal(s.startDate, '2026-12-14');
  assert.equal(s.endDate, '2026-12-17');
  assert.equal(s.days, 4);
});

test('extractDateRange：相对周/周末有明确天数时不标 explicitEnd；无天数保持原区间', () => {
  const base = new Date(2026, 11, 22); // 2026-12-22 周二
  const withDays = slots.extractDateRange('下周去成都玩3天', base);
  assert.equal(withDays.startDate, '2026-12-28');
  assert.equal(withDays.explicitEnd, false, '明确天数时不应标 explicitEnd');
  assert.equal(withDays.spanDays, null);

  const plain = slots.extractDateRange('下周去成都玩', base);
  assert.equal(plain.explicitEnd, true, '无天数时保持原区间口径');
  assert.equal(plain.endDate, '2027-01-01');

  const wkWithDays = slots.extractDateRange('下周末去成都玩3天', base);
  assert.equal(wkWithDays.explicitEnd, false, '周末 + 明确天数时也不标 explicitEnd');
  const wkPlain = slots.extractDateRange('下周末去成都', base);
  assert.equal(wkPlain.explicitEnd, true, '周末无天数时保持 explicitEnd=true');
  assert.equal(wkPlain.spanDays, 2);
});

test('日期里的「31日」不是天数：extractDays 只取真正天数（D4）', () => {
  assert.equal(slots.extractDays('2027年1月31日去成都玩3天'), 3);
  assert.equal(slots.extractDays('2026年12月31日去成都玩2天'), 2);
  assert.equal(slots.extractDays('12月31日去成都玩2天'), 2);
  assert.equal(slots.extractDays('2027-01-31去成都玩3天'), 3);
  assert.equal(slots.extractDays('去成都玩31天'), null);
});

test('跨年：extractDateRange 识别为 12-31 单点（Q4 方案 A，D6）', () => {
  const base = new Date(2026, 11, 2); // 2026-12-02
  const r = slots.extractDateRange('跨年去成都玩2天', base);
  assert.equal(r.startDate, '2026-12-31');
  assert.equal(r.explicitEnd, false);
  assert.equal(r.label, '跨年');

  const s = slots.extractSlots('跨年去成都玩2天', base);
  assert.equal(s.days, 2);
  assert.equal(s.startDate, '2026-12-31');
  assert.equal(s.endDate, '2027-01-01');

  // 1 月已过 12-31 → 下一个跨年
  const next = slots.extractDateRange('跨年去成都玩2天', new Date(2027, 0, 5));
  assert.equal(next.startDate, '2027-12-31');

  // 既有节日用例回归
  assert.equal(slots.extractDateRange('圣诞去成都', base).startDate, '2026-12-25');
  assert.equal(slots.extractDateRange('元旦去成都', base).startDate, '2027-01-01');
});

test('「下个月」跨年标签归一化：12月→次年1月、11月→12月、1月→2月（D12）', () => {
  const dec = new Date(2026, 11, 22); // 2026-12-22
  const r = slots.extractDateRange('下个月去成都玩3天', dec);
  assert.equal(r.startDate, '2027-01-01');
  assert.equal(r.label, '2027年1月', `label=${r.label}`);
  assert.ok(!/13月/.test(r.label), '不应出现 13 月');

  const s = slots.extractSlots('下个月去成都玩3天', dec);
  assert.equal(s.dateRange, '2027年1月');
  assert.equal(s.startDate, '2027-01-01');
  assert.equal(s.days, 3);

  // 11 月 → 12 月（不跨年，标签不带年份）
  const nov = slots.extractDateRange('下个月去成都玩3天', new Date(2026, 10, 15));
  assert.equal(nov.startDate, '2026-12-01');
  assert.equal(nov.label, '12月');

  // 1 月 → 2 月
  const jan = slots.extractDateRange('下个月去成都玩3天', new Date(2027, 0, 10));
  assert.equal(jan.startDate, '2027-02-01');
  assert.equal(jan.label, '2月');
});

test('出行方式覆盖导航可选模式，且不把步行街误判为步行', () => {
  assert.equal(slots.extractTransport('坐地铁去成都'), '地铁');
  assert.equal(slots.extractTransport('乘公交去机场'), '公交');
  assert.equal(slots.extractTransport('骑行前往西湖'), '骑行');
  assert.equal(slots.extractTransport('步行去博物馆'), '步行');
  assert.equal(slots.extractTransport('晚上去春熙路步行街'), null);
});
