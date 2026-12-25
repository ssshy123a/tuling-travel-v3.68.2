// A1a：日期/天数「单一事实来源」表驱动矩阵（只锁现状，不改行为）
//
// 覆盖维度：相对词（下周/下周末/下个月/明天）× 明确天数 × 明确双端区间 × 节日（跨年/元旦）
// × 月末/闰年；并断言同一句在 slots → workbench → agent 的 days/dates 一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 隔离临时库：本文件会加载 workbench/agent（会 require db/config），不能碰真实 server/data
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-datematrix-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '', 'utf8');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const slots = require('../server/slots');
const workbench = require('../server/workbench');

const TODAY = new Date('2026-12-20T00:00:00');

// 已锁定的优先级（见 docs 优先级矩阵）：
//   1) 明确双端区间（explicitEnd）→ 天数由区间反推，压过用户顺口说的天数
//   2) 明确天数 → 压过相对周/周末/节日/月的隐式区间
//   3) 相对周/周末/节日/月 → 给 start（必要时给隐式 end），无天数时按隐式区间天数
const CASES = [
  // 相对周 × 明确天数（D3：明确天数压过「下周」的 5 天隐式区间）
  { msg: '下周去成都玩3天', days: 3, start: '2026-12-21', end: '2026-12-23', explicitEnd: false },
  { msg: '下周去成都玩2天', days: 2, start: '2026-12-21', end: '2026-12-22', explicitEnd: false },
  { msg: '下周去成都', days: 5, start: '2026-12-21', end: '2026-12-25', explicitEnd: true },
  // 相对周末
  { msg: '下周末去成都', days: 2, start: '2026-12-26', end: '2026-12-27', explicitEnd: true },
  { msg: '下周末去成都玩3天', days: 3, start: '2026-12-26', end: '2026-12-28', explicitEnd: false },
  // 明确双端区间（无天数）
  { msg: '2027年1月10日到1月12日去成都', days: 3, start: '2027-01-10', end: '2027-01-12', explicitEnd: true },
  { msg: '12月25日到12月27日去成都', days: 3, start: '2026-12-25', end: '2026-12-27', explicitEnd: true },
  // 明确双端区间 + 顺口天数 → 区间赢（days 应为 3，不是 5）
  { msg: '2027年1月10日到1月12日去成都玩5天', days: 3, start: '2027-01-10', end: '2027-01-12', explicitEnd: true, rawDays: 5 },
  // 单出发日 × 明确天数
  { msg: '2027年1月10日去成都玩3天', days: 3, start: '2027-01-10', end: '2027-01-12', explicitEnd: false },
  // 单出发日无天数（T14：days 留空，不编造；end 同 start）
  { msg: '2027年1月10日去成都', days: null, start: '2027-01-10', end: '2027-01-10', explicitEnd: false },
  { msg: '明天去成都', days: null, start: '2026-12-21', end: '2026-12-21', explicitEnd: false },
  // 月末 / 闰年
  { msg: '2028年2月28日去成都玩2天', days: 2, start: '2028-02-28', end: '2028-02-29', explicitEnd: false },
  { msg: '2027年2月28日去成都玩2天', days: 2, start: '2027-02-28', end: '2027-03-01', explicitEnd: false },
  { msg: '2027年1月31日去成都玩2天', days: 2, start: '2027-01-31', end: '2027-02-01', explicitEnd: false },
  // 节日：跨年 = 12-31 出发（Q4），有天数时按天数推结束；元旦默认 1/1~1/3 区间
  { msg: '跨年去成都玩3天', days: 3, start: '2026-12-31', end: '2027-01-02', explicitEnd: false },
  { msg: '跨年去成都', days: null, start: '2026-12-31', end: '2026-12-31', explicitEnd: false },
  { msg: '元旦去成都玩3天', days: 3, start: '2027-01-01', end: '2027-01-03', explicitEnd: true },
  { msg: '元旦去成都玩5天', days: 3, start: '2027-01-01', end: '2027-01-03', explicitEnd: true, rawDays: 5 },
  // 只有月份（Q11：跨年 label 带年份）
  { msg: '下个月去成都玩3天', days: 3, start: '2027-01-01', end: '2027-01-03', explicitEnd: false, label: '2027年1月' },
  { msg: '下个月去成都', days: null, start: '2027-01-01', end: '2027-01-01', explicitEnd: false, label: '2027年1月' },
];

test('日期矩阵：slots.extractSlots 与 workbench.applyPatch 的 days/dates 一致', () => {
  for (const c of CASES) {
    const s = slots.extractSlots(c.msg, TODAY);
    const patch = slots.extractPatch(c.msg, TODAY);
    const wb = workbench.applyPatch({}, patch, { reason: 'matrix' }).draft;
    const tag = `${c.msg} →`;
    assert.equal(s.days, c.days, `${tag} slots.days`);
    assert.equal(s.startDate, c.start, `${tag} slots.startDate`);
    assert.equal(s.endDate, c.end, `${tag} slots.endDate`);
    assert.equal(Boolean(s.explicitEnd), c.explicitEnd, `${tag} slots.explicitEnd`);
    if (c.label) assert.equal(s.dateRange, c.label, `${tag} slots.dateRange`);
    if (c.rawDays != null) assert.equal(slots.extractDays(c.msg), c.rawDays, `${tag} extractDays（原始天数，可被区间压过）`);
    // workbench 与 slots 同源：天数/起止日一致
    assert.equal(wb.days ?? null, c.days, `${tag} workbench.days`);
    assert.equal(wb.startDate, c.start, `${tag} workbench.startDate`);
    assert.equal(wb.endDate, c.end, `${tag} workbench.endDate`);
  }
});

test('同一句在 slots / workbench / agent 的 days/dates 一致（明确日期/区间/节日/闰年）', async () => {
  const agent = require('../server/agent');
  // agent 用独立临时库（本文件其它用例不 touch 数据库；此处只在需要时建）
  const agentCases = [
    '2027年1月10日到1月12日去成都玩5天',
    '2027年1月10日去成都玩3天',
    '2028年2月28日去成都玩2天',
    '2027年2月28日去成都玩2天',
    '2027年1月31日去成都玩2天',
  ];
  for (let i = 0; i < agentCases.length; i += 1) {
    const msg = agentCases[i];
    const s = slots.extractSlots(msg, TODAY);
    const wbRef = workbench.applyPatch({}, slots.extractPatch(msg, TODAY), { reason: 'matrix' }).draft;
    const uid = 31000 + i;
    const r = await agent.handleChat(msg, uid, null, {});
    assert.equal(r.workbench.days, s.days, `${msg} → agent days 应等于 slots.days`);
    assert.equal(r.workbench.days, wbRef.days, `${msg} → agent days 应等于 workbench.days`);
    assert.equal(r.workbench.startDate, s.startDate, `${msg} → agent startDate 应等于 slots.startDate`);
    assert.equal(r.workbench.endDate, s.endDate, `${msg} → agent endDate 应等于 slots.endDate`);
  }
});

test('A1b：天数提取/拒绝判断统一走 slots 出口（extractDayToken / stripDateFragmentsForDays）', async () => {
  assert.equal(typeof slots.extractDayToken, 'function', 'slots 应导出 extractDayToken');
  assert.equal(typeof slots.stripDateFragmentsForDays, 'function', 'slots 应导出 stripDateFragmentsForDays');
  for (const [msg, n] of [
    ['去成都玩100天', 100], ['去成都玩0天', 0], ['去成都玩30天', 30], ['去成都玩31天', 31],
    ['去成都玩三天', 3], ['去成都玩百天', 100], ['去成都玩2天', 2], ['2027年1月31日去成都玩3天', 3],
  ]) {
    const tk = slots.extractDayToken(msg);
    assert.ok(tk, `${msg} 应能抽出天数 token`);
    assert.equal(tk.n, n, `${msg} → n=${n}`);
  }
  assert.equal(slots.extractDayToken('三天后去成都'), null, '「三天后」是出发日不是天数');
  assert.equal(slots.extractDayToken('大概四五天'), null, '范围说法（四五天）不当作 45 天（交给 extractDays 范围逻辑）');
  assert.equal(slots.extractDayToken('没有天数'), null);
  assert.ok(!slots.stripDateFragmentsForDays('2027年1月31日去成都').includes('31'), '日期片段应被剔除');

  // 行为不变（旧 API 保留）：100 天 / 0 天 → invalid_days；30 天正常成稿
  const agent = require('../server/agent');
  const r100 = await agent.handleChat('去成都玩100天', 32001, null, {});
  assert.equal(r100.action, 'invalid_days');
  assert.match(String(r100.reply), /100|30/);
  const r0 = await agent.handleChat('去成都玩0天', 32002, null, {});
  assert.equal(r0.action, 'invalid_days');
  const r30 = await agent.handleChat('去成都玩30天', 32003, null, {});
  assert.notEqual(r30.action, 'invalid_days');
  assert.equal(r30.workbench.days, 30);
});

// B3-T3：原 A1c 静态断言（检查 agent.js 里是否还有重复 numMap / 天数正则、是否委托 slots）已移除。
// 行为覆盖：上方用例直接验证 slots.extractDayToken / stripDateFragmentsForDays 的边界，并验证
// agent.handleChat 的 100 天/0 天 invalid_days 与 30 天成稿；重复正则属于实现细节，不再锁源码文本。

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
