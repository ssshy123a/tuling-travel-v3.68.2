// 工作台与对话的联动
//
// 真实用户会：规划 → 补日期 → 行李 → 提醒 → 日历 → 保存 → 再问一句 → 改天数。
// 每一步右侧工作台都要跟着走，不能倒退、不能显示过期状态。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-link-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');

async function chat(message, cid) {
  return agent.handleChat(message, 1, cid || null, {});
}

test('保存行程后问「还在吗」，要报出已保存行程而不是重新要目的地', async () => {
  let r = await chat('12月25日去成都玩3天，预算5000');
  const cid = r.conversationId;
  r = await chat('保存行程', cid);
  await agent.confirm(r.confirmation.token, 'accept', 1);

  r = await chat('我的行程还在吗', cid);
  assert.equal(r.intent, 'view_trips', `intent=${r.intent}`);
  assert.match(r.reply, /成都/, r.reply);
  assert.match(r.reply, /已保存/, r.reply);
  // 不能反过来问「先告诉我目的地是哪里」
  assert.ok(!/先告诉我目的地/.test(r.reply), r.reply);
});

test('多种询问行程的说法都能识别', async () => {
  let r = await chat('去西安玩2天');
  const cid = r.conversationId;
  r = await chat('保存行程', cid);
  await agent.confirm(r.confirmation.token, 'accept', 1);

  for (const m of ['行程还在吗', '我的行程呢', '我有哪些行程', '查看我的行程', '我的行程是什么']) {
    const x = await chat(m, cid);
    assert.equal(x.intent, 'view_trips', `${m} → ${x.intent}`);
  }
});

test('保存后工作台不回退', async () => {
  let r = await chat('12月25日去杭州玩3天，预算6000');
  const cid = r.conversationId;
  await chat('帮我列个行李清单', cid);
  await chat('帮我做个出发提醒', cid);
  await chat('导出日历', cid);
  r = await chat('保存行程', cid);
  await agent.confirm(r.confirmation.token, 'accept', 1);

  const before = r.workbench.completed;
  r = await chat('我的行程还在吗', cid);
  assert.ok(r.workbench.completed >= before, `保存前 ${before} → 查询后 ${r.workbench.completed}`);
  assert.equal(r.workbench.destination, '杭州', `dest=${r.workbench.destination}`);
});

test('已保存行程后改天数，目的地不丢', async () => {
  let r = await chat('12月25日去重庆玩3天，预算4000');
  const cid = r.conversationId;
  await chat('保存行程', cid);
  r = await chat('把天数改成5天', cid);
  assert.equal(r.draft.destination, '重庆', `dest=${r.draft.destination}`);
  assert.equal(r.draft.days, 5, `days=${r.draft.days}`);
  assert.ok(r.workbench.completed >= 3, `进度=${r.workbench.completed}`);
});

test('行程关键信息变了，日历与提醒要失效', async () => {
  let r = await chat('12月25日去成都玩3天');
  const cid = r.conversationId;
  await chat('帮我列个行李清单', cid);
  await chat('帮我做个出发提醒', cid);
  r = await chat('导出日历', cid);
  assert.equal(r.draft.calendarReady, true, '导出后应标记为已完成');

  r = await chat('把天数改成5天', cid);
  assert.equal(r.draft.calendarReady, false, '改天数后日历应失效');
  assert.equal(r.draft.reminderReady, false, '改天数后提醒应失效');
  assert.equal(r.draft.endDate, '2026-12-29', `endDate=${r.draft.endDate}`);
});

test('改天数不产生 null 文案', async () => {
  let r = await chat('去成都玩3天');
  const cid = r.conversationId;
  r = await chat('把天数改成5天', cid);
  assert.ok(!/null/.test(r.reply), r.reply.slice(0, 300));
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
