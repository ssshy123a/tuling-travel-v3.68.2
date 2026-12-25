// 「删除草稿」：用户明确要清空草稿，不能回"草稿还留着"
//
// 截图问题：用户说「删除草稿」，系统回「好的，这次不保存。草稿还留着（重庆·2天）」——
// 把它当成 cancel_save（不保存但保留草稿），而用户要的是真的删掉。
//
// 新增 delete_draft 意图 + 处理分支：清空 state.draft，不动已保存行程。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-deldraft-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const intent = require('../server/intent');

test('删除类说法识别为 delete_draft', async () => {
  for (const t of ['删除草稿', '删掉草稿', '清空草稿', '移除这份草稿']) {
    const r = await intent.recognize(t, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, 'delete_draft', `${t} → ${r.intent}`);
  }
});

test('取消保存仍保留草稿（与删除区分）', async () => {
  const r = await intent.recognize('算了不保存了', { hasDraft: true, useLlm: false });
  assert.equal(r.intent, 'cancel_save');
});

test('删除草稿：真清空，已保存行程不受影响', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  await run('我想去重庆玩2天，12月25日出发，预算5000');
  let r = await run('保存行程');
  await agent.confirm(r.confirmation.token, 'accept');
  await run('改成3天');

  r = await run('删除草稿');
  assert.equal(r.action, 'draft_deleted');
  assert.match(String(r.reply), /草稿已删除/);
  assert.doesNotMatch(String(r.reply), /草稿还留着/, '不该再说草稿留着');

  const view = await run('我的行程还在吗');
  assert.match(String(view.reply), /已保存的行程/, '已保存行程应还在');
  assert.doesNotMatch(String(view.reply), /未保存的草稿/, '草稿应已清空');
  // D8：删除草稿的聊天响应 workbench 不得再是旧草稿（即使有已保存行程，也应走 currentTrip 回退）
  assert.equal(r.workbench.hasDraft, false, `hasDraft=${r.workbench.hasDraft}`);
  assert.equal(r.workbench.destination, null, `destination=${r.workbench.destination}`);
  assert.equal(r.workbench.days, null, `days=${r.workbench.days}`);
  assert.equal(r.workbench.currentTrip && r.workbench.currentTrip.source, 'session_trip', `currentTrip=${JSON.stringify(r.workbench.currentTrip && r.workbench.currentTrip.source)}`);
});

test('删除草稿的聊天响应 workbench 不再携带旧草稿（D8）', async () => {
  const uid = 9101;
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, uid, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  const plan = await run('我想去成都玩3天，12月25日出发，预算5000');
  assert.equal(plan.workbench.days, 3);

  const r = await run('删除草稿');
  assert.equal(r.action, 'draft_deleted');
  assert.match(String(r.reply), /草稿已删除/);
  assert.equal(r.workbench.hasDraft, false, `hasDraft=${r.workbench.hasDraft}`);
  assert.equal(r.workbench.destination, null, `destination=${r.workbench.destination}`);
  assert.equal(r.workbench.days, null, `days=${r.workbench.days}`);
  assert.equal(r.workbench.startDate, null, `startDate=${r.workbench.startDate}`);
  assert.equal(r.workbench.endDate, null, `endDate=${r.workbench.endDate}`);
  assert.deepEqual(r.workbench.itinerary || [], []);
  assert.equal(r.workbench.currentTrip && r.workbench.currentTrip.source, 'none', `currentTrip=${JSON.stringify(r.workbench.currentTrip && r.workbench.currentTrip.source)}`);
  assert.equal(r.workbench.completed, 0, `completed=${r.workbench.completed}`);
  assert.equal(r.draft, null);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
