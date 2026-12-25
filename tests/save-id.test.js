// 保存编号串号：新建行程继承了旧行程的 id，导致保存后编号指向别的行程
//
// 截图问题：新会话新建「成都1天」→ 确认卡片显示成都1天 → 保存提示"编号7"，
// 但列表里 #7 是「上海3天」——编号和内容对不上。
//
// 根因：tripRowToDraft 回填已保存行程时带了 id。用户新建行程时草稿继承了这个 id，
// tripCommit 里 `{id: 真实id, ...draft}` 被 draft 的旧 id 覆盖，
// 返回的编号指向另一条行程。
//
// 修复：
//   A. tripRowToDraft 不把 id 带进草稿（根因）
//   B. tripCommit 返回时真实 id 放在展开之后（防御）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-saveid-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const tools = require('../server/tools');

async function saveTrip(script) {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  let last;
  for (const m of script) last = await run(m);
  return last;
}

test('新草稿不继承已保存行程的 id', async () => {
  // 会话A先保存一条，会话B新建行程
  await saveTrip(['我想去上海玩3天，12月25日出发', '保存行程']);
  const last = await saveTrip(['我想去成都玩1天，预算5000，喜欢美食']);
  // workbench.summary 不该暴露 id；草稿内部也不该残留
  assert.ok(!Object.prototype.hasOwnProperty.call(last.workbench, 'id') || last.workbench.id == null,
    '工作台草稿不应带 trips 表的 id');
});

test('多会话保存：编号与内容一致，不再串号', async () => {
  let a = null;
  const runA = async (m) => { const r = await agent.handleChat(m, 1, a, {}); if (r.conversationId) a = r.conversationId; return r; };
  await runA('我想去上海玩3天，12月25日出发');
  let rA = await runA('保存行程');
  const confA = await agent.confirm(rA.confirmation.token, 'accept');
  assert.equal(confA.trip.destination, '上海');

  let b = null;
  const runB = async (m) => { const r = await agent.handleChat(m, 1, b, {}); if (r.conversationId) b = r.conversationId; return r; };
  await runB('我想去成都玩1天，12月25日出发，预算5000，喜欢美食');
  let rB = await runB('保存行程');
  assert.match(rB.confirmation.summary, /成都.*1 天/);
  const confB = await agent.confirm(rB.confirmation.token, 'accept');

  assert.notEqual(confB.trip.id, confA.trip.id, '两条行程编号应不同');
  assert.equal(confB.trip.destination, '成都', '编号应对应成都这条');
  assert.equal(confB.trip.days, 1);
  assert.equal(confB.trip.budget, 5000);
});

test('防御：payload 残留旧 id 时，真实插入 id 仍正确返回', async () => {
  // 直接构造带 id 的 payload（历史脏数据），commit 仍应返回真实 id
  const draft = { id: 999, destination: '测试城', days: 2, budget: 100 };
  const tools2 = require('../server/tools');
  // 用 tripSave 造一个带 id 的 payload
  const prepared = await tools2.run('trip.prepare_save', { draft, userId: 1, conversationId: null });
  const result = await tools2.run('trip.commit', { token: prepared.result.token, userId: 1 });
  assert.notEqual(result.result.id, 999, '不应返回 payload 里残留的旧 id');
  assert.ok(result.result.id > 0, '应返回数据库真实插入 id');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
