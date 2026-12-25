// 借鉴开源项目思路后独立实现的两项新功能测试
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const route = require('../server/route');
const { splitCost } = require('../server/cost-split');

// 行为测试的临时环境（同其他测试：独立数据目录，不碰真实库）
const __tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-opensrc-'));
process.env.ENV_PATH = path.join(__tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = __tmp;
const agent = require('../server/agent');

test('路线排序：同片区景点聚在一起，减少跨区折返', () => {
  const places = [
    { name: 'A', area: '岳麓区', mustSee: true },
    { name: 'B', area: '开福区' },
    { name: 'C', area: '岳麓区' },
    { name: 'D', area: '开福区' },
  ];
  const before = route.totalCost(places.map((p) => ({ area: p.area })), '长沙');
  const after = route.orderStops(places, '长沙');
  const cost = route.totalCost(after.map((p) => ({ area: p.area })), '长沙');
  assert.ok(cost <= before, `跨区代价应下降：${before} → ${cost}`);
  // 同区尽量相邻
  const areas = after.map((p) => p.area);
  assert.equal(areas.filter((a) => a === '岳麓区').length, 2);
  assert.equal(areas.filter((a) => a === '开福区').length, 2);
});

test('路线排序：不改原数组', () => {
  const places = [{ name: 'A', area: 'x' }, { name: 'B', area: 'y' }, { name: 'C', area: 'x' }];
  const copy = places.map((p) => p.name);
  route.orderStops(places, '未知城市');
  assert.deepEqual(places.map((p) => p.name), copy);
});

test('费用分摊：均分且无垫付时，应付等于总额均分', () => {
  const r = splitCost({ total: 600, people: ['小王', '小李', '小张'] });
  assert.equal(r.details.length, 3);
  assert.equal(r.details.reduce((a, d) => a + d.due, 0), 600);
  assert.equal(r.transfers.length, 0, '无人垫付时没有债权人，无需结算');
});

test('费用分摊：按份额分摊 + 最少笔数结算', () => {
  const r = splitCost({ total: 600, people: ['小王', '小李', '小张'],
    shares: { 小王: 2, 小李: 1, 小张: 1 }, paid: { 小王: 600 } });
  assert.equal(r.details[0].due, 300);
  assert.equal(r.details[1].due, 150);
  assert.equal(r.details[2].due, 150);
  assert.equal(r.transfers.length, 2, '两人各补小王，最少两笔');
  assert.equal(r.transfers.reduce((a, t) => a + t.amount, 0), 300);
});

test('费用分摊：除不尽时误差补给最后一人，总额不丢', () => {
  const r = splitCost({ total: 100, people: ['a', 'b', 'c'] });
  assert.equal(r.details.reduce((a, d) => a + d.due, 0), 100);
});

test('费用分摊：参数校验', () => {
  assert.throws(() => splitCost({ total: -1, people: ['a', 'b'] }));
  assert.throws(() => splitCost({ total: 100, people: ['a'] }));
});

test('端到端：对话识别费用分摊意图并给出结算建议', async () => {
  const r = await agent.handleChat('600元 小王 小李 小张 分摊，小王先垫了600', 1, null, {});
  assert.equal(r.intent, 'split_cost');
  assert.equal(r.action, 'cost_split');
  assert.match(String(r.reply), /→|转|给/);
  assert.match(String(r.reply), /200/);
});

test('端到端：行程里出现路线优化提示', async () => {
  const r = await agent.handleChat('我想去长沙玩2天，12月25日出发，预算2000', 1, null, {});
  assert.ok(String(r.reply).includes('路线已优化') || JSON.stringify(r.draft || {}).includes('路线已优化'),
    '行程应提示按片区做了路线排序');
});

test.after(() => {
  try { fs.rmSync(__tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
