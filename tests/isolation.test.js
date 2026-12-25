// 静态断言保留说明（分类：接线/删除性回归）：保护 renderMemory(s.memory) 不接收 trips、三态标签与「历史行程（」文案不再出现；核心三态行为由 current-trip-panels.test.js 行为测试覆盖。
const { readFrontendSource } = require('./helpers/frontend-source');
// 草稿与已保存行程隔离 + 记忆可见（v3.58）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-isolate-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const workbench = require('../server/workbench');

function conv() {
  let cid = null;
  return async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
}

test('unsavedChanges：草稿相对已保存快照有修改时为 true', () => {
  const saved = { destination: '成都', days: 3, budget: 5000, startDate: '2026-12-25', endDate: '2026-12-27', people: 2, transport: null,
    savedTripId: 1, savedSnapshot: { destination: '成都', days: 3, budget: 5000, startDate: '2026-12-25', endDate: '2026-12-27', people: 2, transport: null, preferences: [] },
    preferences: [] };
  assert.equal(workbench.unsavedChanges(saved), false);
  const dirty = { ...saved, days: 5, budget: 8000 };
  assert.equal(workbench.unsavedChanges(dirty), true);
  const noSnap = { destination: '成都', days: 3 };
  assert.equal(workbench.unsavedChanges(noSnap), false, '无快照的纯草稿不算 dirty');
});

test('summary 三态：草稿/已保存/未保存修改', () => {
  const base = { destination: '成都', days: 3, budget: 5000, startDate: '2026-12-25', endDate: '2026-12-27',
    savedTripId: 1, savedSnapshot: { destination: '成都', days: 3, budget: 5000, startDate: '2026-12-25', endDate: '2026-12-27', preferences: [] }, preferences: [] };
  const clean = workbench.summary(base, {});
  assert.equal(clean.savedTripId, 1);
  assert.equal(clean.unsavedChanges, false);
  assert.equal(clean.stages.find((s) => s.key === 'saved').done, true);

  const dirty = workbench.summary({ ...base, days: 5 }, {});
  assert.equal(dirty.unsavedChanges, true);
  assert.equal(dirty.stages.find((s) => s.key === 'saved').done, false, '未保存修改时 saved 阶段应回退');
});

test('端到端：改草稿不污染已保存行程，记忆含历史行程', async () => {
  const chat = conv();
  await chat('我想去成都玩3天，12月25日出发，预算5000');
  let r = await chat('保存行程');
  const c = await agent.confirm(r.confirmation.token, 'accept');
  const id = c.trip.id;

  // 改草稿（未保存）
  r = await chat('改成5天，预算改成8000');
  assert.equal(r.workbench.days, 5);
  assert.equal(r.workbench.unsavedChanges, true);
  assert.equal(r.workbench.savedTripId, id);
  // 已保存行程仍是 3 天 5000
  const trip = agent.getTrip(id, 1);
  assert.equal(trip.days, 3, '已保存行程天数不应被未保存修改改变');
  assert.equal(trip.budget, 5000, '已保存行程预算不应被改变');

  // 记忆面板数据含历史行程
  const state = agent.getState(1);
  assert.ok(state.trips.some((t) => t.id === id), 'state.trips 含已保存行程');
  // 新语义：长期记忆不记录预算/目的地/出行方式，只保留偏好等画像
  assert.ok(Array.isArray(state.memory.facts), '记忆 facts 是数组');

  // 保存后 dirty 清除
  r = await chat('保存行程');
  const c2 = await agent.confirm(r.confirmation.token, 'accept');
  assert.equal(c2.updated, true);
  assert.equal(c2.trip.days, 5);
  const state2 = agent.getState(1);
  assert.equal(state2.trips.length, 1, '仍是一条行程（原地更新）');
  assert.equal(state2.trips[0].days, 5);
});

test('前端：三态标签、未保存提示、记忆历史行程区存在', () => {
  const app = readFrontendSource();
  assert.match(app, /未保存的修改 · 基于/, '三态标签');
  assert.match(app, /workbench-dirty-note/, '未保存提示');
  assert.ok(!/历史行程（/.test(app), '新语义：记忆面板不显示历史行程');
  assert.match(app, /renderMemory\(s\.memory\)/, '记忆面板不接收 trips');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /id="workbench-dirty-note"/, '提示元素存在');
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
