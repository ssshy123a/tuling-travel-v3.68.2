// 真实用户的「改主意」与「反悔」
//
// 用户不会一次说完，也不会一直不改：
//   加人、减人、换城市、改天数、取消保存、重复保存。
// 每一条都要正确落到草稿上，且不能把别的字段带坏。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-revise-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const intent = require('../server/intent');

async function chat(message, cid) {
  return agent.handleChat(message, 1, cid || null, {});
}

test('人数增减按相对量计算', async () => {
  let r = await chat('去西安玩3天，2个人');
  const cid = r.conversationId;
  assert.equal(r.draft.people, 2);

  r = await chat('再多加一个人', cid);
  assert.equal(r.draft.people, 3, `加一人后 ${r.draft.people}`);

  r = await chat('少去一个人', cid);
  assert.equal(r.draft.people, 2, `减一人后 ${r.draft.people}`);
});

test('人数表达不会被当成城市', async () => {
  let r = await chat('去成都玩3天，2个人');
  const cid = r.conversationId;
  r = await chat('少去一个人', cid);
  assert.equal(r.draft.destination, '成都', `目的地变成了 ${r.draft.destination}`);
});

test('「算了不保存了」不弹确认卡片', async () => {
  let r = await chat('去杭州玩2天');
  const cid = r.conversationId;
  r = await chat('算了不保存了', cid);
  assert.equal(r.intent, 'cancel_save');
  assert.equal(r.action, 'save_cancelled');
  assert.ok(!r.confirmation, '不该弹确认卡片');
});

test('「算了还是去重庆吧」仍然换城市，不是取消保存', async () => {
  let r = await chat('去成都玩3天');
  const cid = r.conversationId;
  r = await chat('算了还是去重庆吧', cid);
  assert.notEqual(r.intent, 'cancel_save', '不能判成取消保存');
  assert.equal(r.draft.destination, '重庆');
});

test('已保存后再说保存，提示已保存而不是报错', async () => {
  let r = await chat('去成都玩3天');
  const cid = r.conversationId;
  r = await chat('保存行程', cid);
  await agent.confirm(r.confirmation.token, 'accept', 1);
  r = await chat('保存行程', cid);
  assert.equal(r.action, 'already_saved');
  assert.match(r.reply, /已经保存过/);
  assert.ok(!/缺少参数/.test(r.reply), r.reply);
});

test('换城市保留天数预算人数', async () => {
  let r = await chat('12月25日去成都玩5天，4个人，预算8000');
  const cid = r.conversationId;
  r = await chat('把目的地改成西安', cid);
  assert.equal(r.draft.destination, '西安');
  assert.equal(r.draft.days, 5);
  assert.equal(r.draft.people, 4);
  assert.equal(r.draft.budget, 8000);
  assert.equal(r.draft.startDate, '2026-12-25');
});

test('取消保存后草稿仍在，可以继续改', async () => {
  let r = await chat('去杭州玩2天，预算3000');
  const cid = r.conversationId;
  r = await chat('算了不保存了', cid);
  assert.match(r.reply, /草稿还留着/);
  r = await chat('把天数改成4天', cid);
  assert.equal(r.draft.days, 4);
  assert.equal(r.draft.destination, '杭州');
});

test('意图层：否定表达不误判', async () => {
  const cases = [
    ['保存行程', 'save_trip'],
    ['算了不保存了', 'cancel_save'],
    ['不用保存了', 'cancel_save'],
    ['取消保存', 'cancel_save'],
    ['就按这个保存', 'save_trip'],
    ['算了还是去重庆吧', 'adjust_trip'],
  ];
  for (const [text, expected] of cases) {
    const r = await intent.recognize(text, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, expected, `${text} → ${r.intent}`);
  }
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

test('天数与人数支持相对增减', async () => {
  let r = await chat('去西安玩2天，2个人');
  const cid = r.conversationId;
  r = await chat('加一天', cid);
  assert.equal(r.draft.days, 3, `加一天后 ${r.draft.days} 天`);
  r = await chat('再加一个人', cid);
  assert.equal(r.draft.people, 3, `加一人后 ${r.draft.people} 人`);
  r = await chat('少去一个人', cid);
  assert.equal(r.draft.people, 2, `减一人后 ${r.draft.people} 人`);
  r = await chat('少玩一天', cid);
  assert.equal(r.draft.days, 2, `减一天后 ${r.draft.days} 天`);
});

test('「做个提醒」「导出日历」在长会话里也能识别', async () => {
  let r = await chat('去西安玩2天');
  const cid = r.conversationId;
  for (const m of ['做个提醒', '提醒我', '导出日历']) {
    r = await chat(m, cid);
    assert.ok(['reminder', 'calendar_export'].includes(r.intent), `${m} → ${r.intent}`);
  }
});
