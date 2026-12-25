// 真实用户说法：口语化表达也要能被正确理解
//
// 这些用例全部来自模拟真实用户试用时暴露的问题。
// 共同点：用户说的和文档里的「标准说法」不一样——
// 用户说「大概四五天」不说「4天」，说「预算一个人两千」不说「预算2000」，
// 说「我老婆也去」不说「再加1个人」。
//
// 最严重的是「回复说了但没做到」：助手回「已调整为4-5天」，
// 草稿里还是 1 天；回「已生成日历，点击下载」，实际没有文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-real-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');
const intent = require('../server/intent');
const agent = require('../server/agent');

test('天数：口语范围「四五天」要能识别', () => {
  const cases = [
    ['大概四五天', 5],
    ['四五天', 5],
    ['三五天', 5],
    ['两三天', 3],
    ['玩四五天', 5],
    ['四五天的行程', 5],
  ];
  for (const [text, expected] of cases) {
    assert.equal(slots.extractDays(text), expected, `${text} → ${slots.extractDays(text)}`);
  }
});

test('天数：精确说法不受影响', () => {
  assert.equal(slots.extractDays('3天'), 3);
  assert.equal(slots.extractDays('五天'), 5);
  assert.equal(slots.extractDays('三天两晚'), 3);
});

test('预算：「两千」这类中文数字能识别', () => {
  const cases = [
    ['预算一个人两千', 2000],
    ['预算两千', 2000],
    ['一个人两千', 2000],
    ['预算八千', 8000],
    ['预算一万', 10000],
  ];
  for (const [text, expected] of cases) {
    assert.equal(slots.extractBudget(text), expected, `${text} → ${slots.extractBudget(text)}`);
  }
});

test('「一个人」在说预算时不该被当成人数 1', () => {
  // 「预算一个人两千」里的「一个人」是「每人」的意思。
  // 以前它会被抽成 people=1，把带爸妈的 4 人行程改成 1 人。
  assert.equal(slots.extractPeople('预算一个人两千'), null);
  assert.equal(slots.extractPeople('一个人两千够吗'), null);
  // 但「一个人去」确实是 1 人
  assert.equal(slots.extractPeople('一个人去成都'), 1);
  assert.equal(slots.extractPeople('就我一个人'), 1);
});

test('同行人：「我老婆也去」要算加人', () => {
  const cases = [
    ['我老婆也去', 1],
    ['对了我老婆也去', 1],
    ['加上我妈', 1],
    ['爸妈一起去', 2],
    ['带上我朋友', 1],
  ];
  for (const [text, expected] of cases) {
    assert.equal(slots.extractPeopleDelta(text), expected, `${text} → ${slots.extractPeopleDelta(text)}`);
  }
});

test('同行人：描述偏好时不算加人', () => {
  // 「我妈不吃辣」是在说偏好，不是要加人
  assert.equal(slots.extractPeopleDelta('我妈不吃辣'), null);
  assert.deepEqual(slots.extractSlots('我妈不吃辣').preferences, ['不吃辣']);
});

test('同行人说法能被意图层识别为槽位补充', async () => {
  for (const t of ['我老婆也去', '加上我妈', '孩子也一起', '爸妈一起去', '对了还有我老婆']) {
    const r = await intent.recognize(t, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, 'adjust_trip', `${t} → ${r.intent}`);
  }
});

test('追问「还有别的吗」不该被当成加人', async () => {
  for (const t of ['还有别的吗', '还有吗']) {
    const r = await intent.recognize(t, { hasDraft: true, useLlm: false });
    assert.notEqual(r.intent, 'adjust_trip', `${t} → ${r.intent}`);
  }
});

test('口语化的日历请求能被理解（无草稿时说明原因，不是「没太理解」）', async () => {
  const cases = ['那个日历怎么弄', '导出日历', '能加到手机日历吗', '日历怎么加', '同步到手机日历'];
  for (const t of cases) {
    const r = await agent.handleChat(t, 1, null, {});
    // 没有草稿时不能真的导出，但必须表现出「听懂了，只是缺行程」——
    // 回「抱歉，我暂时没太理解这句话」就是没听懂，那是缺陷。
    assert.doesNotMatch(r.reply, /没太理解/, `${t} 不该回「没太理解」`);
    assert.match(r.reply, /行程|日历/, `${t} 应提到行程或日历`);
    assert.notEqual(r.action, 'unknown', `${t} 不该落到 unknown 动作`);
  }
});

test('有草稿时，口语化的日历请求真的能导出', async () => {
  const r0 = await agent.handleChat('我想去成都玩3天，12月25日出发', 1, null, {});
  const cid = r0.conversationId;
  for (const t of ['那个日历怎么弄', '能加到手机日历吗']) {
    const r = await agent.handleChat(t, 1, cid, {});
    assert.equal(r.intent, 'calendar_export', `${t} → ${r.intent}`);
    assert.equal(r.action, 'calendar_exported');
  }
});

test('回复说的和草稿记的必须一致（天数）', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('下个月想带爸妈去成都玩几天');
  const r = await run('大概四五天');
  assert.equal(r.workbench.days, 5, `回复说 4-5 天，草稿应记 5 天，实际 ${r.workbench.days}`);
});

test('回复说的和草稿记的必须一致（预算）', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('下个月想带爸妈去成都玩几天');
  await run('玩5天'); // T14/D11（Q1=A）：缺天数先澄清；补天数成稿后再补预算
  const r = await run('预算一个人两千');
  assert.equal(r.workbench.budget, 2000, `草稿预算应为 2000，实际 ${r.workbench.budget}`);
});

test('回复说的和草稿记的必须一致（人数）', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  const first = await run('带爸妈去成都玩3天');
  const before = first.workbench.people;
  const r = await run('我老婆也去');
  assert.equal(r.workbench.people, before + 1, `${before} 人应变成 ${before + 1} 人，实际 ${r.workbench.people}`);
});

test('草稿行程也能拿到日历下载地址', async () => {
  const r0 = await agent.handleChat('我想去成都玩3天，12月25日出发', 1, null, {});
  const cid = r0.conversationId;
  const r = await agent.handleChat('导出日历', 1, cid, {});
  assert.equal(r.intent, 'calendar_export');
  const cal = (r.artifacts || []).find((a) => a.type === 'calendar');
  assert.ok(cal, '应生成日历 artifact');
  assert.ok(cal.data.downloadUrl, '草稿也要有下载地址，不能是 null');
  assert.match(cal.data.downloadUrl, /\/calendar\.ics$/);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
