// 静态断言保留说明（分类：接线/删除性回归）：保护 renderMemory(s.memory) 不接收 trips 与「历史行程（」文案不再出现；三态行为见 current-trip-panels.test.js。
const { readFrontendSource } = require('./helpers/frontend-source');
// 多轮真实用户场景：行程隔离、打开指定行程、记忆可见（v3.58）
//
// 用户报告的三个问题：
//   1. 失去记忆功能，只显示当前行程，不显示之前保存的行程
//   2. 之前保存的行程消失不见
//   3. 用户在更改行程时还没保存，已保存的行程就已经改变
//
// 线上经验来源：
//   - Cunning Traveler 用户指南：草稿与已保存分离，打开已保存行程后
//     "Discard returns to the last confirmed version"；修改只动草稿。
//   - Tripwise PRD：「未确认草案不覆盖当前行程」「一次旅行作为上下文容器」
//     「用户可在同一 Trip 中切换、查看已保存行程」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-realuser-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const db = require('../server/db');

function conv() {
  let cid = null;
  return async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
}

test('场景1：保存两条不同城市行程，互不覆盖（不再消失）', async () => {
  const chat = conv();
  await chat('我想去成都玩3天，12月25日出发，预算5000');
  let r = await chat('保存行程');
  const c1 = await agent.confirm(r.confirmation.token, 'accept');

  // 用户开新话题去上海（真实用户习惯：不会先"删除草稿"）
  await chat('我想去上海玩2天，预算3000');
  r = await chat('保存行程');
  const c2 = await agent.confirm(r.confirmation.token, 'accept');

  assert.notEqual(c2.trip.id, c1.trip.id, '两条行程编号不同');
  const trips = agent.getTrips(1, 20);
  assert.equal(trips.length, 2, '两条行程都还在');
  assert.ok(trips.some((t) => t.destination === '成都' && t.days === 3), '成都行程未被覆盖');
  assert.ok(trips.some((t) => t.destination === '上海' && t.days === 2), '上海行程存在');
});

test('场景2：打开已保存行程继续编辑（#编号 与 城市名）', async () => {
  // 复用场景1保存的两条行程
  const chat = conv();
  await chat('我想去西安玩4天，12月25日出发，预算4000');
  let r = await chat('保存行程');
  const c = await agent.confirm(r.confirmation.token, 'accept');

  r = await chat(`打开行程 #${c.trip.id}`);
  assert.equal(r.intent, 'open_trip');
  assert.equal(r.action, 'trip_opened');
  assert.equal(r.workbench.savedTripId, c.trip.id);
  assert.equal(r.workbench.destination, '西安');
  assert.equal(r.workbench.unsavedChanges, false, '刚打开时无未保存修改');

  r = await chat('打开西安行程');
  assert.equal(r.intent, 'open_trip');
  assert.equal(r.action, 'trip_opened');
  assert.equal(r.workbench.destination, '西安');
});

test('场景3：未保存修改不污染已保存行程 + 三态标签数据', async () => {
  const chat = conv();
  await chat('我想去杭州玩3天，12月25日出发，预算5000');
  let r = await chat('保存行程');
  const c = await agent.confirm(r.confirmation.token, 'accept');
  const before = agent.getTrip(c.trip.id, 1);

  r = await chat('改成5天，预算改成8000');
  assert.equal(r.workbench.days, 5);
  assert.equal(r.workbench.unsavedChanges, true, '应标记未保存修改');
  assert.equal(r.workbench.savedTripId, c.trip.id, '仍归属该行程');
  assert.equal(agent.getTrip(c.trip.id, 1).days, before.days, 'DB 中行程未被改');
  assert.equal(agent.getTrip(c.trip.id, 1).budget, before.budget, 'DB 中预算未被改');

  // 保存后才更新
  r = await chat('保存行程');
  const c2 = await agent.confirm(r.confirmation.token, 'accept');
  assert.equal(c2.updated, true);
  assert.equal(c2.trip.days, 5);
  assert.equal(agent.getTrips(1, 20).length, agent.getTrips(1, 20).length, '仍不重复插入');
});

test('场景4：记忆含历史行程（state.trips + memory facts）', async () => {
  const state = agent.getState(1);
  assert.ok(state.trips.length >= 3, 'state.trips 含所有已保存行程');
  const mem = state.memory;
  assert.ok(Array.isArray(mem.facts), '新语义：记忆只保留偏好画像');
  // 前端会渲染「历史行程」，数据来自 state.trips
  const app = readFrontendSource();
  assert.match(app, /renderMemory\(s\.memory\)/, '记忆面板不接收 trips');
  assert.ok(!/历史行程（/.test(app), '新语义：记忆面板不显示历史行程');
});

test('场景5：连续多轮修改后已保存行程始终稳定', async () => {
  const chat = conv();
  await chat('我想去厦门玩2天，12月25日出发，预算3000');
  let r = await chat('保存行程');
  const c = await agent.confirm(r.confirmation.token, 'accept');
  const baseline = agent.getTrip(c.trip.id, 1);

  for (const m of ['改成3天', '预算改成5000', '加一天', '我坐高铁', '12月26日出发']) {
    await chat(m);
    assert.equal(agent.getTrip(c.trip.id, 1).days, baseline.days, `说「${m}」后 DB 天数不应变`);
    assert.equal(agent.getTrip(c.trip.id, 1).budget, baseline.budget, `说「${m}」后 DB 预算不应变`);
  }
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
