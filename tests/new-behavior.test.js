// 静态断言保留说明（分类：删除性回归/接线）：保护已删除的注意事项面板（notice-panel/renderNotice）不再回归、confirmation.header 渲染接线；删除性回归只能以源码/页面结构断言守住。
const { readFrontendSource } = require('./helpers/frontend-source');
// 新需求回归：保存覆盖/撤销恢复、行程表只显示草稿、记忆精简、注意事项删除
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-new-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
const agent = require('../server/agent');
const memory = require('../server/memory');
const db = require('../server/db');
const base = path.join(__dirname, '..');

function conversation() {
  const st = { cid: null };
  return {
    get cid() { return st.cid; },
    run: async (m) => { const r = await agent.handleChat(m, 1, st.cid, {}); if (r.conversationId) st.cid = r.conversationId; return r; },
  };
}

test('保存覆盖：修改已保存行程后确认保存，原地更新同一编号', async () => {
  const c = conversation();
  await c.run('我想去成都玩3天，12月25日出发，预算5000');
  let r = await c.run('保存行程');
  const first = await agent.confirm(r.confirmation.token, 'accept', 1);
  assert.equal(first.trip.days, 3);

  await c.run('改成5天，预算改成8000');
  r = await c.run('保存行程');
  const second = await agent.confirm(r.confirmation.token, 'accept', 1);
  assert.equal(second.trip.id, first.trip.id, '原地更新，不新建');
  assert.equal(second.trip.days, 5);
  assert.equal(agent.getTrips(1, 20).length, 1, '仍只有一条行程');
});

test('撤销刚保存：说"不保存了"→ 弹确认卡片，确认后删除新行程并恢复修改前版本', async () => {
  const c = conversation();
  await c.run('我想去上海玩2天，12月25日出发，预算3000');
  let r = await c.run('保存行程');
  await agent.confirm(r.confirmation.token, 'accept', 1);
  // 修改并保存
  await c.run('改成4天，预算改成6000');
  r = await c.run('保存行程');
  const updated = await agent.confirm(r.confirmation.token, 'accept', 1);
  const id = updated.trip.id;

  // 紧接着反悔
  r = await c.run('不保存了');
  assert.equal(r.action, 'save_cancelled');
  assert.ok(r.confirmation, '应弹撤销确认卡片');
  assert.equal(r.confirmation.action, 'undo_save');
  const undone = await agent.confirm(r.confirmation.token, 'accept', 1);
  assert.equal(undone.action, 'undo_save');
  // 修改前版本恢复为已保存行程（同编号），而不是只写草稿
  const restored = agent.getTrip(id, 1);
  assert.ok(restored, '修改前行程已恢复为已保存行程');
  assert.equal(restored.destination, '上海', '恢复修改前目的地');
  assert.equal(restored.days, 2, '恢复修改前天数');
  const d = agent.loadState(c.cid).draft;
  assert.ok(d && d.destination === '上海', '恢复的行程也载入为当前草稿');
});

test('取消撤销：点"取消"保持行程不变', async () => {
  const c = conversation();
  await c.run('我想去杭州玩2天，12月25日出发');
  let r = await c.run('保存行程');
  const saved = await agent.confirm(r.confirmation.token, 'accept', 1);
  r = await c.run('不保存了');
  assert.ok(r.confirmation);
  await agent.confirm(r.confirmation.token, 'reject', 1);
  assert.ok(agent.getTrip(saved.trip.id, 1), '行程仍在');
});

test('长期记忆不再记录预算/目的地/出行方式', () => {
  memory.rememberTrip(2, { id: 99, destination: '东京', days: 3, budget: 5000, transport: '飞机', preferences: ['喜欢博物馆'] });
  const p = memory.panel(2);
  assert.ok(!p.budgets || p.budgets.length === 0);
  assert.ok(!p.transports || p.transports.length === 0);
  assert.ok(!p.destinations || p.destinations.length === 0);
  assert.ok(p.preferences.includes('喜欢博物馆'), '偏好仍进记忆');
});

test('静态：注意事项已删、行程表只显示草稿、确认卡片支持自定义文案', () => {
  const html = fs.readFileSync(path.join(base, 'public', 'index.html'), 'utf8');
  assert.ok(!html.includes('notice-panel'), '注意事项面板已删');
  const app = readFrontendSource();
  assert.ok(!app.includes('renderNotice'), 'renderNotice 已删');
  assert.match(app, /confirmation\.header/, '确认卡片自定义标题');
  const idx = fs.readFileSync(path.join(base, 'server', 'index.js'), 'utf8');
  assert.match(idx, /当前行程表只显示用户正在对话/, '行程表只显示草稿');
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
