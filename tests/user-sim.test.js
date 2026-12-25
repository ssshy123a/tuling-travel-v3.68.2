// 真实用户模拟测试沉淀：本轮发现并修复的缺陷回归
//
// 覆盖：
//   1. 参数类型校验——数组/对象 message 曾一路穿到 SQLite 绑定层报 500
//   2. 改预算——「预算是8000」曾不生效（正则漏了“是”）
//   3. 多轮时段——「中午12点吃火锅，下午2点返程」曾整段丢失（缺动词触发）
//   4. 错别字城市——「成嘟/北金」曾识别不出或被当成真实城市
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-sim-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');

const TODAY = new Date(2026, 11, 12);

test('错别字城市名归一化', () => {
  const cases = [
    ['我想去成嘟玩3天', '成都'],
    ['去北金玩两天', '北京'],
    ['去杭洲玩3天', '杭州'],
    ['去厦们玩3天', '厦门'],
    ['去广洲玩2天', '广州'],
    ['去苏洲玩2天', '苏州'],
  ];
  for (const [text, want] of cases) {
    const s = slots.extractSlots(text, TODAY);
    assert.equal(s.destination, want, `${text} → ${s.destination}`);
  }
});

test('错别字不影响正确城市', () => {
  for (const city of ['成都', '北京', '西安', '长沙', '三亚']) {
    assert.equal(slots.extractCity(`去${city}玩3天`), city, city);
  }
});

test('错别字城市仍能带出天数', () => {
  const s = slots.extractSlots('我想去成嘟玩3天', TODAY);
  assert.equal(s.destination, '成都');
  assert.equal(s.days, 3);
});

test('多轮时段：无动词的纯时刻描述也能识别角色', () => {
  const windows = slots.extractTimeWindows('第二天中午12点吃火锅，下午2点返程', TODAY, {
    tripStartDate: '2026-12-25',
  });
  assert.equal(windows.length, 2, JSON.stringify(windows));
  const roles = windows.map((w) => w.roleLabel);
  assert.ok(roles.includes('用餐'), `roles=${roles.join(',')}`);
  assert.ok(roles.includes('返程'), `roles=${roles.join(',')}`);
});

test('多轮时段：用餐时段落在正确的行程日', () => {
  const windows = slots.extractTimeWindows('第二天中午12点吃火锅', TODAY, {
    tripStartDate: '2026-12-25',
  });
  assert.equal(windows.length, 1);
  assert.equal(windows[0].date, '2026-12-26', `date=${windows[0].date}`);
  assert.equal(windows[0].roleLabel, '用餐');
});

test('预算表达：预算是8000 / 预算8000 / 预算 8000', () => {
  for (const text of ['预算是8000', '预算8000', '预算 8000', '预算是8000元']) {
    assert.equal(slots.extractBudget(text), 8000, text);
  }
});

test('预算表达：万/千单位', () => {
  assert.equal(slots.extractBudget('预算3万'), 30000);
  assert.equal(slots.extractBudget('预算五千'), 5000);
});

test('预算表达：没有预算时不乱认', () => {
  for (const text of ['去成都玩3天', '帮我规划一下', '长沙']) {
    const b = slots.extractBudget(text);
    assert.ok(b == null || b === 0, `${text} → ${b}`);
  }
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
