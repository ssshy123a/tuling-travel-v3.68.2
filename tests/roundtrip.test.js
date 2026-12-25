// 返程日期与返程时段：工作台必须正确区分「出发日 / 返程日」和「出发时间 / 返程时间 / 游玩时段」
//
// 对应真实复现过的缺陷：
//   「12月25日去成都，12月28日返程」返程日被丢弃、「后天回来」返程日反成出发日、
//   「晚上7点吃火锅」被判游玩、「下午2点返程」被判游玩。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-rt-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');
const workbench = require('../server/workbench');
const context = require('../server/context');

const SAT = new Date(2026, 11, 12); // 2026-12-12 周六

// ---------- 返程日期 ----------

test('出发日 + 返程日（绝对日期）', () => {
  const cases = [
    ['12月25日去成都，12月28日返程', '2026-12-25', '2026-12-28'],
    ['12月25日去成都，12月28日回来', '2026-12-25', '2026-12-28'],
    ['12月25日出发，28日返回', '2026-12-25', '2026-12-28'],
    ['元旦去成都，1月3日返程', '2027-01-01', '2027-01-03'],
    ['下周一去成都，下周四返程', '2026-12-14', '2026-12-17'],
  ];
  for (const [text, start, end] of cases) {
    const r = slots.extractDateRange(text, SAT);
    assert.equal(r.startDate, start, `${text} 出发日`);
    assert.equal(r.endDate, end, `${text} 返程日`);
    assert.equal(r.explicitEnd, true, `${text} 应标记为明确区间`);
  }
});

test('出发日 + 返程日（相对日期）', () => {
  const a = slots.extractDateRange('明天去北京，后天回来', SAT);
  assert.equal(a.startDate, '2026-12-13');
  assert.equal(a.endDate, '2026-12-14');

  // 「3天后回」要基于出发日而不是今天
  const b = slots.extractDateRange('12月25日去成都，3天后回', SAT);
  assert.equal(b.startDate, '2026-12-25');
  assert.equal(b.endDate, '2026-12-28');
});

test('裸周几已过时自动顺延到下一周', () => {
  // 周六说「周五去杭州，周日返程」→ 下周五出发、下周日返
  const r = slots.extractDateRange('周五去杭州，周日返程', SAT);
  assert.equal(r.startDate, '2026-12-18');
  assert.equal(r.endDate, '2026-12-20');
});

test('只给返程日 + 天数时反推出出发日', () => {
  // 「去成都玩3天，12月28日回」：出发 12-26、返程 12-28
  const s = slots.extractSlots('去成都玩3天，12月28日回', SAT);
  assert.equal(s.startDate, '2026-12-26');
  assert.equal(s.endDate, '2026-12-28');
  assert.equal(s.days, 3);
});

test('连续区间写法不能被往返逻辑误伤', () => {
  const r = slots.extractDateRange('12月25日到12月27日去成都', SAT);
  assert.equal(r.startDate, '2026-12-25');
  assert.equal(r.endDate, '2026-12-27');
  const s = slots.extractSlots('12月25日到12月27日去成都', SAT);
  assert.equal(s.days, 3, '天数应由区间反推');
});

test('单日 + 天数仍正常', () => {
  const s = slots.extractSlots('12月25日去成都玩3天', SAT);
  assert.equal(s.startDate, '2026-12-25');
  assert.equal(s.endDate, '2026-12-27');
  assert.equal(s.days, 3);
});

// ---------- 返程时段与游玩时段 ----------

test('返程时刻判为 return，不混入游玩', () => {
  const w = slots.extractTimeWindows('26日上午9点去武侯祠，27日下午2点返程', SAT);
  assert.equal(w[0].role, 'visit');
  assert.equal(w[1].role, 'return', `实际 ${w[1].role}`);
  assert.equal(w[1].time, '14:00');
});

test('返程时刻写入 returnTime，不在 dayTimes 里', () => {
  const w = slots.extractTimeWindows('27日下午2点返程', SAT);
  const r = workbench.applyPatch(
    { destination: '成都', startDate: '2026-12-25', days: 3 },
    { timeWindows: w },
  );
  assert.equal(r.draft.returnTime, '14:00');
  assert.equal((r.draft.dayTimes || []).length, 0, '返程不算游玩');
  const s = workbench.summary(r.draft, {});
  assert.equal(s.returnTime, '14:00');
});

test('用餐与休息有独立角色', () => {
  const meal = slots.extractTimeWindows('晚上7点吃火锅', SAT);
  assert.equal(meal[0].role, 'meal', `实际 ${meal[0].role}`);
  const rest = slots.extractTimeWindows('晚上6点回酒店', SAT);
  assert.equal(rest[0].role, 'rest', `实际 ${rest[0].role}`);
});

test('时间区间连接词「到」不算到达', () => {
  const w = slots.extractTimeWindows('上午9点到12点游览西湖', SAT);
  assert.equal(w.length, 2);
  assert.ok(w.every((x) => x.role === 'visit'), JSON.stringify(w.map((x) => x.role)));
});

test('末尾孤立的「到」算到达', () => {
  const w = slots.extractTimeWindows('早上8点出发，下午3点到', SAT);
  assert.equal(w[0].role, 'depart');
  assert.equal(w[1].role, 'arrive');
});

test('同句后续分句继承「第N天」', () => {
  const w = slots.extractTimeWindows('第一天上午去熊猫基地，下午逛宽窄巷子', SAT, {
    tripStartDate: '2026-12-25',
  });
  assert.equal(w.length, 2);
  assert.equal(w[0].dayIndex, 1);
  assert.equal(w[1].dayIndex, 1, '“下午”也应属于第一天');
  assert.ok(w.every((x) => x.date === '2026-12-25'), JSON.stringify(w.map((x) => x.date)));
});

test('上下文把返程时刻单独陈述', () => {
  const block = context.buildContext({
    draft: {
      destination: '成都', days: 3, startDate: '2026-12-25', endDate: '2026-12-27',
      timeWindows: [
        { kind: 'point', time: '14:00', role: 'return', roleLabel: '返程', date: '2026-12-27' },
        { kind: 'point', time: '09:00', role: 'visit', roleLabel: '游玩', date: '2026-12-26' },
      ],
    },
  });
  assert.ok(block.includes('返程时刻'), block);
  assert.ok(block.includes('这是离开，不是当天游玩'), block);
  assert.ok(block.includes('当天安排'), block);
});

test('跨年连续区间不会被当成返程（D5）', () => {
  for (const text of ['2026年12月30日到1月2日去成都', '12月30日到1月2日去成都', '2027年1月10日到1月12日去成都玩']) {
    const r = slots.extractDateRange(text, SAT);
    assert.ok(r, `${text} 应识别出区间`);
    assert.equal(r.explicitEnd, true, `${text} 应为明确区间`);
    assert.ok(r.endDate > r.startDate, `${text} end=${r.endDate} 应晚于 start=${r.startDate}`);
  }
  const a = slots.extractDateRange('2026年12月30日到1月2日去成都', SAT);
  assert.equal(a.startDate, '2026-12-30');
  assert.equal(a.endDate, '2027-01-02');
  assert.equal(a.spanDays, 4);
  const s = slots.extractSlots('2026年12月30日到1月2日去成都玩', SAT);
  assert.equal(s.days, 4);
  assert.equal(s.startDate, '2026-12-30');
  assert.equal(s.endDate, '2027-01-02');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
