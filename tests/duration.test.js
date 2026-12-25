// 行程时长单位：周 / 星期 / 礼拜 / 月
//
// 对应真实缺陷：用户说「明天出发去北京，一个星期，预算三万」，
// 工作台显示「北京 · 1 天」——extractDays 只认「N天」，完全不认周/星期/月，
// 且第 897 行的清洗把「一个星期」当成星期几表达剔除了。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-wk-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');

const SAT = new Date(2026, 11, 12); // 2026-12-12 周六

test('周作时长单位：一个星期 / 一周 / 两个星期', () => {
  const cases = [
    ['明天去北京，一个星期', 7],
    ['明天去北京，一周', 7],
    ['明天去北京，两周', 14],
    ['明天去北京，两个星期', 14],
    ['明天去北京，三个礼拜', 21],
    ['明天去北京，玩一周', 7],
    ['明天去北京，住一个星期', 7],
    ['明天去北京，待一周', 7],
  ];
  for (const [text, want] of cases) {
    assert.equal(slots.extractDays(text), want, `${text} 应识别为 ${want} 天`);
  }
});

test('月作时长单位：半个月 / 一个月', () => {
  assert.equal(slots.extractDays('明天去北京，半个月'), 15);
  assert.equal(slots.extractDays('明天去北京，一个月'), 30);
  assert.equal(slots.extractDays('明天去北京，两个月'), 60);
});

test('「星期几」不能被当成时长', () => {
  const cases = ['下周三去北京', '周五去杭州', '周三晚上去北京', '星期天去北京'];
  for (const text of cases) {
    assert.equal(slots.extractDays(text), null, `${text} 不是时长表达`);
  }
});

test('周末仍是 2 天', () => {
  assert.equal(slots.extractDays('周末去北京'), 2);
  assert.equal(slots.extractDays('下个周末去北京'), 2);
});

test('时长与出发日一起算出结束日', () => {
  const s = slots.extractSlots('明天去北京，一个星期', SAT);
  assert.equal(s.startDate, '2026-12-13');
  assert.equal(s.endDate, '2026-12-19');
  assert.equal(s.days, 7);
});

test('完整原始句子（含预算）不再退化成 1 天', () => {
  const s = slots.extractSlots('明天出发去北京，一个星期，预算三万，花完预算', SAT);
  assert.equal(s.days, 7, '这是本次缺陷的原始复现句');
  assert.equal(s.startDate, '2026-12-13');
  assert.equal(s.endDate, '2026-12-19');
  assert.equal(s.destination, '北京');
  assert.equal(s.budget, 30000);
});

test('「N后回」是时间点偏移，不是时长', () => {
  // 一个星期后回 = 出发日 + 7 天，跨度 8 天（含头含尾）
  const a = slots.extractSlots('12月25日去成都，一个星期后回', SAT);
  assert.equal(a.startDate, '2026-12-25');
  assert.equal(a.endDate, '2027-01-01');
  // 玩一个星期 = 7 天
  const b = slots.extractSlots('12月25日去成都，玩一个星期', SAT);
  assert.equal(b.endDate, '2026-12-31');
  assert.equal(b.days, 7);
});

test('明确区间仍然优先于时长单位', () => {
  const s = slots.extractSlots('12月25日到12月27日去成都，一个星期', SAT);
  assert.equal(s.startDate, '2026-12-25');
  assert.equal(s.endDate, '2026-12-27');
  assert.equal(s.days, 3, '用户明确给了区间，时长单位不能覆盖');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
