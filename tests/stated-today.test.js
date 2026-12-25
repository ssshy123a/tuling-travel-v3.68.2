// 用户声明“今天是几号”时，相对日期必须以他说的为准
//
// 对应真实缺陷：用户说「今天是13号我机票订错了后天就得回去」，
// 系统一边说“今天是2026年12月13日”，一边把“后天”算成 12-14（应为 12-15）。
// 根因：所有相对日期都以服务器时间（12-12）为基准，用户的“今天是13号”被完全忽略。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-today-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');
const context = require('../server/context');

const SYS = new Date(2026, 11, 12); // 服务器时间是 12-12

test('解析用户声明的今天：今天是13号', () => {
  const d = slots.parseStatedToday('今天是13号我机票订错了后天就得回去', SYS);
  assert.ok(d, '应解析出用户声明的今天');
  assert.equal(slots.fmtDate(d), '2026-12-13');
});

test('多种“今天是几号”说法都能解析', () => {
  const cases = [
    ['今天是13号', '2026-12-13'],
    ['今天13号了', '2026-12-13'],
    ['现在是13号', '2026-12-13'],
    ['今天12月13日', '2026-12-13'],
    ['今天是2026年12月13日', '2026-12-13'],
  ];
  for (const [text, want] of cases) {
    const d = slots.parseStatedToday(text, SYS);
    assert.ok(d, `${text} 应解析成功`);
    assert.equal(slots.fmtDate(d), want, text);
  }
});

test('没有声明时返回 null，不影响默认行为', () => {
  for (const text of ['明天去北京', '12月25日去成都', '后天就得回去']) {
    assert.equal(slots.parseStatedToday(text, SYS), null, text);
  }
});

test('「13号的票」不是今天声明', () => {
  assert.equal(slots.parseStatedToday('13号的票我订错了', SYS), null);
});

test('相对日期跟随用户声明的今天', () => {
  const cases = [
    ['今天是13号，明天回去', '2026-12-14'],
    ['今天是13号，后天回去', '2026-12-15'],
    ['今天是13号，大后天回去', '2026-12-16'],
  ];
  for (const [text, want] of cases) {
    const r = slots.extractDateRange(text, SYS);
    assert.equal(r.startDate, want, `${text} → ${r.startDate}`);
  }
});

test('原始复现句：今天是13号…后天就得回去 = 12-15', () => {
  const s = slots.extractSlots('今天是13号我机票订错了后天就得回去', SYS);
  assert.equal(s.startDate, '2026-12-15', `实际 ${s.startDate}`);
  assert.equal(s.endDate, '2026-12-15');
});

test('声明今天不影响绝对日期', () => {
  const r = slots.extractDateRange('今天是13号，12月25日去成都', SYS);
  assert.equal(r.startDate, '2026-12-25');
});

test('上下文时间锚点跟随用户声明的今天', () => {
  const block = context.buildContext({
    draft: null,
    currentMessage: '今天是13号，后天就得回去',
    now: new Date(2026, 11, 13),
  });
  assert.ok(block.includes('12月13日') || block.includes('2026-12-13'), block.slice(0, 400));
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
