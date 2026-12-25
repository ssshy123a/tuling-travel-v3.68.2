// 短回复接续矩阵：用真实上下文批量测各类短回复
//
// 背景：连续多轮 bug 同源——用户的话很短，意思要靠上一轮才能确定。
// 已接住的：需要/不要、纯日期、5天、4个人、下午3点、那里天气、纯地点。
// 本轮补的缺口：纯金额「8000」——extractBudget 要「预算」前缀才识别，
// 纯数字落到 followup 让模型反问「是预算吗」，工作台预算还是 null。
//
// 这个测试把整类短回复固化成矩阵，防止"修一个漏一个"。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-shortreply-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');

async function convo(script) {
  let cid = null;
  const out = [];
  for (const m of script) {
    const r = await agent.handleChat(m, 1, cid, {});
    if (r.conversationId) cid = r.conversationId;
    out.push(r);
  }
  return out;
}

test('短回复矩阵：天数/人数/时间/天气/地点都能接住', async () => {
  // 天数
  let r = (await convo(['我想去成都玩', '5天']))[1];
  assert.equal(r.workbench.days, 5, '纯「5天」应改天数');

  // 人数
  r = (await convo(['我想去成都玩3天', '4个人']))[1];
  assert.equal(r.workbench.people, 4, '「4个人」应改人数');

  // 时间
  r = (await convo(['我想去成都玩3天，今天出发', '下午3点出发']))[1];
  assert.match(String(r.reply), /15:00|15点|下午3点/, '时间应被采纳');

  // 指代天气
  r = (await convo(['我想去成都玩3天，今天出发', '那里天气怎么样']))[1];
  assert.equal(r.intent, 'query_weather', '「那里天气」应结合上下文查天气');
  // 离线模板只给天气数据、不写城市名；AI 模式才会带城市。这里只校验拿到了天气
  assert.match(String(r.reply), /℃|雨|气温|天气/, '应返回天气数据');

  // 纯地点不该改城市
  r = (await convo(['我想去成都玩3天', '熊猫基地']))[1];
  assert.equal(r.workbench.destination, '成都', '景点不该覆盖城市');
});

test('纯金额补缺口：8000 记为预算且落草稿', async () => {
  const out = await convo(['我想去成都玩3天', '8000']);
  const r = out[1];
  assert.equal(r.action, 'budget_confirmed', '应走预算确认分支');
  assert.equal(r.workbench.budget, 8000, '预算应写入草稿');
  assert.doesNotMatch(String(r.reply), /是预算吗|如果是/, '不该反问');
});

test('防误伤：1-2位数字不当预算', async () => {
  const r = (await convo(['我想去成都玩3天', '4']))[1];
  assert.notEqual(r.action, 'budget_confirmed');
  assert.notEqual(r.workbench.budget, 4);
});

test('防误伤：已有预算时纯金额不覆盖', async () => {
  const r = (await convo(['我想去成都玩3天，预算5000', '8000']))[1];
  assert.notEqual(r.action, 'budget_confirmed');
  assert.equal(r.workbench.budget, 5000);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
