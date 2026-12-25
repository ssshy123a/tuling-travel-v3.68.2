// 行程时间识别：工作台必须准确还原用户说的时间，不能编造也不能压缩
//
// 这些用例对应真实复现过的缺陷：
//   「12月25日到12月27日」被压成 2 天、「12月25日」被编成 2 天、
//   「三天后去成都2天」把出发间隔当成行程天数、12月12日问元旦返回已过去的 2026-01-01。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-date-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');
const workbench = require('../server/workbench');

const SAT = new Date(2026, 11, 12); // 2026-12-12 周六

// ---------- 明确区间：不能被天数覆盖 ----------

test('明确区间按用户说的算，天数由区间反推', () => {
  const cases = [
    ['12月25日到12月27日去成都', '2026-12-25', '2026-12-27', 3],
    ['12月25日到12月29日去成都', '2026-12-25', '2026-12-29', 5],
    ['1月1日到1月5日去成都', '2027-01-01', '2027-01-05', 5],
    ['12-25~12-27去成都', '2026-12-25', '2026-12-27', 3],
    ['12月25-28日去成都', '2026-12-25', '2026-12-28', 4],
    ['12.25-12.28去成都', '2026-12-25', '2026-12-28', 4],
  ];
  for (const [text, start, end, days] of cases) {
    const s = slots.extractSlots(text, SAT);
    assert.equal(s.startDate, start, `${text} 起始日`);
    assert.equal(s.endDate, end, `${text} 结束日`);
    assert.equal(s.days, days, `${text} 天数应由区间反推`);
    assert.equal(s.explicitEnd, true, `${text} 应标记为明确区间`);
  }
});

test('明确区间经过 applyPatch 后仍然保持', () => {
  const patch = slots.extractPatch('12月25日到12月27日去成都', SAT);
  const r = workbench.applyPatch(null, patch);
  assert.equal(r.draft.startDate, '2026-12-25');
  assert.equal(r.draft.endDate, '2026-12-27');
  assert.equal(r.draft.days, 3, '不能被默认天数压成 2 天');
});

// ---------- 只说单日：不许编造天数 ----------

test('只说出日期没说天数时，不编造行程天数', () => {
  for (const text of ['12月25日去成都', '明天去成都', '12.25去成都', '25号去成都', '下周一去成都']) {
    const s = slots.extractSlots(text, SAT);
    assert.ok(s.startDate, `${text} 应识别出日期`);
    assert.equal(s.days, null, `${text} 没说天数就不应有天数`);
    assert.equal(s.endDate, s.startDate, `${text} 结束日应等于出发日`);
    assert.equal(s.explicitEnd, false, `${text} 不应标记为明确区间`);
  }
});

test('单日 + 天数时，结束日按天数推算', () => {
  const s = slots.extractSlots('12月25日去成都玩3天', SAT);
  assert.equal(s.startDate, '2026-12-25');
  assert.equal(s.endDate, '2026-12-27');
  assert.equal(s.days, 3);
});

// ---------- 相对时间的 N 天 ≠ 行程天数 ----------

test('“三天后”是出发日，不是行程天数', () => {
  const s = slots.extractSlots('三天后去成都2天', SAT);
  assert.equal(s.startDate, '2026-12-15', '出发日应是三天后');
  assert.equal(s.days, 2, '行程天数应是用户明说的 2 天');
  assert.equal(s.endDate, '2026-12-16');
});

test('“两周后”同理', () => {
  const s = slots.extractSlots('两周后去成都', SAT);
  assert.equal(s.startDate, '2026-12-26');
  assert.equal(s.days, null);
});

// ---------- 节日跨年 ----------

test('元旦按最近一个未来元旦计算，不返回已过去的日期', () => {
  // 12月12日问元旦 → 应该是 2027-01-01
  const r = slots.extractDateRange('元旦去成都', SAT);
  assert.equal(r.startDate, '2027-01-01');
  assert.equal(r.endDate, '2027-01-03');
  // 11月问国庆 → 今年已过，顺延到明年
  const gq = slots.extractDateRange('国庆去成都', new Date(2026, 10, 1));
  assert.equal(gq.startDate, '2027-10-01');
  // 2月问五一 → 今年 5-1 还没到
  const wy = slots.extractDateRange('五一去成都', new Date(2026, 1, 1));
  assert.equal(wy.startDate, '2026-05-01');
});

test('春节按最近一个未来春节', () => {
  const r = slots.extractDateRange('春节去成都', SAT);
  assert.equal(r.startDate, '2027-02-06');
});

// ---------- 此前完全无法识别的说法 ----------

test('补齐常见日期说法', () => {
  const cases = [
    ['12.25去成都', '2026-12-25'],
    ['25号去成都', '2026-12-25'],
    ['5号去成都', '2027-01-05'],   // 本月 5 号已过，顺延
    ['12月去成都', '2026-12-01'],
    ['下月去成都', '2027-01-01'],
    ['本月去成都', '2026-12-01'],
    ['年底去成都', '2026-12-31'],
    ['明年1月去成都', '2027-01-01'],
    ['圣诞去成都', '2026-12-25'],
    ['圣诞前去成都', '2026-12-24'],
    ['情人节去成都', '2027-02-14'],
    ['下个礼拜去成都', '2026-12-14'],
    ['今晚去成都', '2026-12-12'],
    ['明早去成都', '2026-12-13'],
  ];
  for (const [text, want] of cases) {
    const r = slots.extractDateRange(text, SAT);
    assert.ok(r, `${text} 应能识别`);
    assert.equal(r.startDate, want, `${text} 起始日`);
  }
});

// ---------- 不能因为补能力而误伤 ----------

test('人数、天数、价格、电话不会被当成日期', () => {
  for (const text of ['3-4人', '1-2天', '09:30-11:05', '二等座 314元', '电话 138-1234-5678', '版本 3.5.0']) {
    assert.equal(slots.extractDateRange(text, SAT), null, `${text} 不应被解析成日期`);
  }
});

test('“第N天”仍然不产生日期与天数', () => {
  for (const text of ['第一天去哪', '第2天下午干什么']) {
    assert.equal(slots.extractDateRange(text, SAT), null, `${text} 不应有日期`);
    assert.equal(slots.extractDays(text), null, `${text} 不应有天數`);
  }
});

// ---------- 日期与时段共存 ----------

test('日期与具体时刻可以同时识别且互不干扰', () => {
  const s = slots.extractSlots('12月25日下午3点去成都', SAT);
  assert.equal(s.startDate, '2026-12-25');
  assert.equal(s.timeWindows[0].time, '15:00');
  assert.equal(s.days, null, '时段不应被当天数');
});

// ---------- normalizeDraft 的口径优先级 ----------

test('normalizeDraft 优先服从明确区间', () => {
  const d = workbench.normalizeDraft({
    startDate: '2026-12-25', endDate: '2026-12-27', days: 2,
    explicitEnd: true, spanDays: 3,
  });
  assert.equal(d.endDate, '2026-12-27');
  assert.equal(d.days, 3, '区间应覆盖错误的天数');
});

test('normalizeDraft 无天数时不编造结束日', () => {
  const d = workbench.normalizeDraft({ startDate: '2026-12-25' });
  assert.equal(d.endDate, '2026-12-25');
  assert.equal(d.days, undefined);
});

test('normalizeDraft 有天数时结束日跟随天数', () => {
  const d = workbench.normalizeDraft({ startDate: '2026-12-25', days: 5 });
  assert.equal(d.endDate, '2026-12-29');
});

// ---------- 多轮改时间：区间与天数要能互相切换 ----------

test('明确区间后改成天数：区间口径要让位（回归）', () => {
  // 初版：12-25 ~ 12-27（3天，explicitEnd）
  const draft = {
    destination: '成都', startDate: '2026-12-25', endDate: '2026-12-27', days: 3,
    explicitEnd: true, spanDays: 3,
  };
  // 用户说「改成4天」：必须清掉 explicitEnd，否则会被区间顶回去
  const near = workbench.nearbyPlan(draft, {
    days: 4, explicitEnd: false, spanDays: null, endDate: null,
  });
  assert.equal(near.days, 4);
  assert.equal(near.endDate, '2026-12-28', '结束日应按 4 天重算');
});

test('改成天数后再改成区间：区间为准（回归）', () => {
  const draft = {
    destination: '成都', startDate: '2026-12-25', endDate: '2026-12-28', days: 4, explicitEnd: false,
  };
  const near = workbench.nearbyPlan(draft, {
    startDate: '2027-01-01', dateRange: '1月1日', days: 5,
    explicitEnd: true, spanDays: 5, endDate: '2027-01-05',
  });
  assert.equal(near.startDate, '2027-01-01');
  assert.equal(near.endDate, '2027-01-05', '区间不能被旧天数改短');
  assert.equal(near.days, 5);
});

test('nearbyPlan 只在没有 explicitEnd 时才用天数重算结束日', () => {
  const draft = { destination: '成都', startDate: '2026-12-25', endDate: '2026-12-27', days: 3 };
  // 有明确区间标记
  const withSpan = workbench.nearbyPlan(draft, {
    startDate: '2027-01-01', days: 3, explicitEnd: true, spanDays: 5, endDate: '2027-01-05',
  });
  assert.equal(withSpan.endDate, '2027-01-05');
  assert.equal(withSpan.days, 5, '天数应服从区间');
});

test('相对周/周末 + 明确天数：天数优先，不被 implicit 区间改成 5 天（D3）', () => {
  const base = new Date(2026, 11, 22); // 2026-12-22 周二
  const cases = [
    ['下周去成都玩3天', '2026-12-28', 3],
    ['这周末去成都玩3天', '2026-12-26', 3],
    ['下周末去成都玩3天', '2027-01-02', 3],
  ];
  for (const [text, start, days] of cases) {
    const s = slots.extractSlots(text, base);
    assert.equal(s.days, days, `${text} 天数应取用户明确天数`);
    assert.equal(s.startDate, start, `${text} 起始日`);
    const d = new Date(`${start}T00:00:00`);
    d.setDate(d.getDate() + days - 1);
    const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    assert.equal(s.endDate, ymd, `${text} 结束日应按明确天数推算`);
    assert.equal(s.explicitEnd, false, `${text} 明确天数时相对周/周末不标 explicitEnd`);
  }
  // 无天数时：下周保持原行为（周一至周五 5 天）
  const plain = slots.extractSlots('下周去成都玩', base);
  assert.equal(plain.startDate, '2026-12-28');
  assert.equal(plain.endDate, '2027-01-01');
  assert.equal(plain.days, 5);
  assert.equal(plain.explicitEnd, true);
});

test('聊天：下周去成都玩3天 → days=3 且起止日按 3 天推算（D3）', async () => {
  const agent = require('../server/agent');
  const r = await agent.handleChat('下周去成都玩3天', 8801, null, {});
  assert.equal(r.intent, 'plan_trip', `intent=${r.intent}`);
  assert.equal(r.workbench.days, 3, `days=${r.workbench.days}`);
  // 与 slots 同一基准计算期望起止日（避免依赖测试运行日期）
  const now = new Date();
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const range = slots.extractDateRange('下周去成都玩3天', base);
  assert.equal(range.explicitEnd, false, 'slots.extractDateRange 也不应标 explicitEnd');
  assert.equal(r.workbench.startDate, range.startDate, `start=${r.workbench.startDate} 期望 ${range.startDate}`);
  const e = new Date(`${range.startDate}T00:00:00`);
  e.setDate(e.getDate() + 2);
  const ymd = `${e.getFullYear()}-${String(e.getMonth() + 1).padStart(2, '0')}-${String(e.getDate()).padStart(2, '0')}`;
  assert.equal(r.workbench.endDate, ymd, `end=${r.workbench.endDate} 期望 ${ymd}`);
  assert.ok(!/5\s*天/.test((r.reply || '').split('\n')[0]), `回复不应说 5 天：${(r.reply || '').slice(0, 80)}`);
});

test('带年份的连续区间：第二端点继承起始年，跨年 +1（D5）', () => {
  const base = new Date(2026, 11, 22); // 2026-12-22
  const cases = [
    ['2027年1月10日到1月12日去成都玩', '2027-01-10', '2027-01-12', 3],
    ['2027年1月10日至1月12日去成都玩', '2027-01-10', '2027-01-12', 3],
    ['2027年1月10日-1月12日去成都玩', '2027-01-10', '2027-01-12', 3],
    ['2027年1月10日—1月12日去成都玩', '2027-01-10', '2027-01-12', 3],
    ['2027年1月10日到2027年1月12日去成都玩', '2027-01-10', '2027-01-12', 3],
    // Q13 默认口径：第二端点早于起始日 → 跨年 +1 年
    ['2026年12月30日到1月2日去成都', '2026-12-30', '2027-01-02', 4],
    ['12月30日到1月2日去成都', '2026-12-30', '2027-01-02', 4],
  ];
  for (const [text, start, end, days] of cases) {
    const r = slots.extractDateRange(text, base);
    assert.ok(r, `${text} 应识别出区间`);
    assert.equal(r.startDate, start, `${text} 起始日`);
    assert.equal(r.endDate, end, `${text} 结束日`);
    assert.equal(r.explicitEnd, true, `${text} 应为明确区间`);
    assert.equal(r.spanDays, days, `${text} spanDays`);
    const s = slots.extractSlots(text, base);
    assert.equal(s.days, days, `${text} days`);
    assert.equal(s.startDate, start);
    assert.equal(s.endDate, end);
  }
});

test('明确双端区间回归：12月25日到12月27日 仍不变（D5）', () => {
  const base = new Date(2026, 11, 11);
  const r = slots.extractDateRange('12月25日到12月27日去', base);
  assert.equal(r.startDate, '2026-12-25');
  assert.equal(r.endDate, '2026-12-27');
  assert.equal(r.spanDays, 3);
});

test('跨年按 Q4 方案 A：跨年=12-31 出发，天数推 endDate（D6）', () => {
  const base = new Date(2026, 11, 22); // 2026-12-22
  const r = slots.extractDateRange('跨年去成都玩2天', base);
  assert.ok(r, '跨年应识别出日期');
  assert.equal(r.startDate, '2026-12-31');
  assert.equal(r.explicitEnd, false, '跨年是出发日口径，不是显式区间');
  assert.equal(r.label, '跨年');

  const s = slots.extractSlots('跨年去成都玩2天', base);
  assert.equal(s.days, 2, `days=${s.days}`);
  assert.equal(s.startDate, '2026-12-31');
  assert.equal(s.endDate, '2027-01-01', `endDate=${s.endDate}`);

  // 同义词
  for (const text of ['跨年夜去成都玩2天', '跨年那天去成都玩2天']) {
    const x = slots.extractSlots(text, base);
    assert.equal(x.startDate, '2026-12-31', text);
    assert.equal(x.days, 2, text);
    assert.equal(x.endDate, '2027-01-01', text);
  }

  // 明确 3 天以天数为准
  const s3 = slots.extractSlots('跨年去成都玩3天', base);
  assert.equal(s3.days, 3);
  assert.equal(s3.startDate, '2026-12-31');
  assert.equal(s3.endDate, '2027-01-02');

  // 无天数：只给出发日（不编造天数）
  const plain = slots.extractSlots('跨年去成都', base);
  assert.equal(plain.startDate, '2026-12-31');
  assert.equal(plain.days, null);

  // 年份滚动：已过 12-31 就顺延到下一个跨年
  const later = slots.extractDateRange('跨年去成都玩2天', new Date(2027, 0, 5));
  assert.equal(later.startDate, '2027-12-31');
});

test('聊天：跨年去成都玩2天 按 Q4 方案 A 有确定日期且 days=2（D6）', async () => {
  const agent = require('../server/agent');
  const now = new Date();
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const r = await agent.handleChat('跨年去成都玩2天', 8807, null, {});
  assert.notEqual(r.action, 'invalid_date', `action=${r.action}`);
  assert.equal(r.workbench.days, 2, `days=${r.workbench.days}`);
  const expected = slots.extractDateRange('跨年去成都玩2天', base);
  assert.equal(r.workbench.startDate, expected.startDate, `start=${r.workbench.startDate}`);
  const e = new Date(`${expected.startDate}T00:00:00`);
  e.setDate(e.getDate() + 1);
  const ymd = `${e.getFullYear()}-${String(e.getMonth() + 1).padStart(2, '0')}-${String(e.getDate()).padStart(2, '0')}`;
  assert.equal(r.workbench.endDate, ymd, `end=${r.workbench.endDate} 期望 ${ymd}`);
});

test('「下个月」跨年标签归一化（D12，Q11 默认口径）', () => {
  const dec = new Date(2026, 11, 22); // 2026-12-22
  const r = slots.extractDateRange('下个月去成都玩3天', dec);
  assert.equal(r.startDate, '2027-01-01');
  assert.equal(r.label, '2027年1月', `label=${r.label}`);
  assert.ok(!/13月/.test(r.label), 'label 不应含 13月');
  const s = slots.extractSlots('下个月去成都玩3天', dec);
  assert.equal(s.days, 3);
  assert.equal(s.startDate, '2027-01-01');
  assert.equal(s.endDate, '2027-01-03');
  assert.ok(!/13月/.test(s.dateRange || ''), `dateRange=${s.dateRange}`);
});

test('聊天：下个月去成都玩3天 的回复与工作台不含「13月」（D12）', async () => {
  const agent = require('../server/agent');
  const r = await agent.handleChat('下个月去成都玩3天', 8808, null, {});
  const reply = String(r.reply || '');
  assert.ok(!/13月/.test(reply), `reply=${reply.slice(0, 120)}`);
  assert.ok(!/13月/.test(String(r.workbench.dateRange || '')), `dateRange=${r.workbench.dateRange}`);
  assert.equal(r.workbench.days, 3);
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const expected = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-01`;
  assert.equal(r.workbench.startDate, expected, `start=${r.workbench.startDate}`);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
