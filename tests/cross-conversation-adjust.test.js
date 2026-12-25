// 跨会话「我成都的行程，定错机票了，要提前一天返程」错乱
//
// 三张截图串起来的问题：
//   1. 新会话说这句话，助手回"调整行程"，但草稿保持旧的3天
//   2. 保存确认卡片显示"今天·1天"（不是12-25→12-26的2天）
//   3. 查看最新行程显示"交通：飞机"（用户没说过飞机）
//
// 根因三个：
//   a. extractTransport 把「定错机票」当成交通偏好 → 草稿被写成飞机
//   b. extractDays 把「提前一天」当成绝对1天 → 天数被压成1
//   c. 新会话 state.draft 为空 → hasDraft=false → 判成 plan_trip，
//      且「成都」触发 onlyFillFields，绕过 earlyReturn 的重排逻辑
//
// 修复：三处都改，且保持「走错飞机票」仍能识别为换飞机（原用例）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-crossconv-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const slots = require('../server/slots');
const intent = require('../server/intent');

test('「定错机票」不抽成交通方式；「走错飞机票」仍识别为飞机', () => {
  assert.equal(slots.extractTransport('我成都的行程，定错机票了，要提前一天返程'), null);
  assert.equal(slots.extractTransport('定错机票了'), null);
  assert.equal(slots.extractTransport('我走错飞机票了'), '飞机', '原用例保持');
  assert.equal(slots.extractTransport('我想坐飞机去成都'), '飞机');
});

test('「提前一天返程」不被 extractDays 当成绝对1天', () => {
  assert.equal(slots.extractDays('要提前一天返程'), null);
  assert.equal(slots.extractDays('提前两天回去'), null);
  assert.equal(slots.extractDays('去成都玩3天'), 3, '正常天数不受影响');
});

test('有已保存行程时，中断表达判为 adjust_trip', async () => {
  const r = await intent.recognize('我成都的行程，要提前一天返程', { hasDraft: false, hasSavedTrip: true, useLlm: false });
  assert.equal(r.intent, 'adjust_trip');
});

test('跨会话：新会话说提前返程，真正调整且确认卡片一致', async () => {
  // 会话A保存成都3天
  let a = null;
  const runA = async (m) => { const r = await agent.handleChat(m, 1, a, {}); if (r.conversationId) a = r.conversationId; return r; };
  await runA('我想去成都玩3天，12月25日出发，预算5000，喜欢美食，2个人');
  let rA = await runA('保存行程');
  const confirmed = await agent.confirm(rA.confirmation.token, 'accept');
  assert.ok(confirmed.trip && confirmed.trip.id, '应先保存成都行程');
  // P2：跨会话使用已保存行程前必须显式设为当前行程
  agent.setCurrentTripId(1, confirmed.trip.id);

  // 会话B（新会话）说这句话
  let b = null;
  const runB = async (m) => { const r = await agent.handleChat(m, 1, b, {}); if (r.conversationId) b = r.conversationId; return r; };
  const r = await runB('我成都的行程，定错机票了，要提前一天返程');
  assert.equal(r.intent, 'adjust_trip');
  assert.equal(r.workbench.days, 2, '应改为2天');
  assert.equal(r.workbench.endDate, '2026-12-26', '返程日12-26');
  assert.notEqual(r.workbench.transport, '飞机', '不该被写飞机');

  const save = await runB('就按这个保存');
  assert.match(save.confirmation.summary, /2 天/, '确认卡片应是2天');
  assert.doesNotMatch(save.confirmation.summary, /1 天/);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
