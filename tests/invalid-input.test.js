// 异常输入要「指出问题」，不能静默接受
//
// 真实用户会打错日期（12月32日）、给出不成立的天数（0天/100天）。
// 槽位层会安全丢弃这些值，但如果不告诉模型，回复就会装作收到了有效信息：
//   「12月32日去成都」→「已更新行程：目的地：成都」
//   「去成都玩100天」→ 模型按 100 天生成方案，工作台却只有 1 天
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-invalid-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const context = require('../server/context');

test('非法日期不被解析成有效槽位', async () => {
  for (const text of ['12月32日去成都', '13月45日去北京', '12月0日去成都', '2026-02-30去成都']) {
    const r = await agent.handleChat(text, 1, null, {});
    assert.ok(!r.draft || !r.draft.startDate, `${text} → startDate=${r.draft && r.draft.startDate}`);
  }
});

test('非法日期会在上下文里被标注，模型才会指出', () => {
  const block = context.buildContext({
    draft: null,
    currentMessage: '12月32日去成都',
    invalidDateHint: '用户提到了「12月32日」，日期不合法。请指出这一点并请他确认日期。',
  });
  assert.ok(/日期问题/.test(block), block.slice(0, 300));
  assert.ok(/12月32日/.test(block));
});

test('超范围天数会在上下文里被标注', () => {
  const block = context.buildContext({
    draft: null,
    currentMessage: '去成都玩100天',
    rejectedDaysHint: '用户说了「100天」，超出可规划范围（1~30 天）。',
  });
  assert.ok(/天数问题/.test(block), block.slice(0, 300));
});

test('合法输入不产生误报提示', async () => {
  const r = await agent.handleChat('12月25日去成都玩3天', 1, null, {});
  assert.equal(r.draft.startDate, '2026-12-25');
  assert.equal(r.draft.days, 3);
});

test('天数边界：1~30 有效，超出无效', async () => {
  const slots = require('../server/slots');
  const TODAY = new Date(2026, 11, 12);
  assert.equal(slots.extractDays('玩1天'), 1);
  assert.equal(slots.extractDays('玩30天'), 30);
  assert.equal(slots.extractDays('玩31天'), null);
  assert.equal(slots.extractDays('玩0天'), null);
  assert.equal(slots.extractDays('玩100天'), null);
});

test('日期里的「31日」不会被误判成 31 天（D4）', async () => {
  let r = await agent.handleChat('2027年1月31日去成都玩3天', 8801, null, {});
  assert.notEqual(r.action, 'invalid_days', `action=${r.action}`);
  assert.equal(r.workbench.days, 3, `days=${r.workbench.days}`);
  assert.equal(r.workbench.startDate, '2027-01-31');
  assert.equal(r.workbench.endDate, '2027-02-02');

  r = await agent.handleChat('2026年12月31日去成都玩2天', 8802, null, {});
  assert.notEqual(r.action, 'invalid_days', `action=${r.action}`);
  assert.equal(r.workbench.days, 2, `days=${r.workbench.days}`);
  assert.equal(r.workbench.startDate, '2026-12-31');
  assert.equal(r.workbench.endDate, '2027-01-01');

  r = await agent.handleChat('2027-01-31去成都玩3天', 8803, null, {});
  assert.notEqual(r.action, 'invalid_days', `ISO 日期 + 3 天 action=${r.action}`);
  assert.equal(r.workbench.days, 3);
  assert.equal(r.workbench.startDate, '2027-01-31');
});

test('「去成都玩31天」仍拦截；非法日期仍 invalid_date（D4 回归）', async () => {
  let r = await agent.handleChat('去成都玩31天', 8804, null, {});
  assert.equal(r.action, 'invalid_days', `action=${r.action}`);

  // 日期含 31 日 + 明确 31 天：仍应拦截（不能被日期剥离误放行）
  r = await agent.handleChat('1月31日去成都玩31天', 8805, null, {});
  assert.equal(r.action, 'invalid_days', `action=${r.action}`);

  r = await agent.handleChat('2027年2月29日去成都玩2天', 8806, null, {});
  assert.equal(r.action, 'invalid_date', `action=${r.action}`);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
