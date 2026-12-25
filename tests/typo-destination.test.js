// 错别字识别：用户说「我想去上还玩两天」时，工作台要真的换成上海
//
// 真实截图：拼音输入错字「上还」（上海）、「北金」（北京）。
// CITY_TYPO_MAP 里其实早有这些映射，槽位层也能正确纠正；
// 但带天数的句子走 adjust_trip 重排分支，该分支不收集 destination——
// 于是回复文本说"去上海"，工作台却还是旧城市"成都"。
//
// 修复：重排分支收集 destination（已纠正），换城市时清旧派生数据并重排。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-typo-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');
const agent = require('../server/agent');

test('槽位层：常见错别字都纠正到正确城市', () => {
  const cases = [
    ['我想去上还玩两天', '上海'],
    ['我想去北金玩两天', '北京'],
    ['我想去成嘟玩3天', '成都'],
    ['我想去杭洲玩两天', '杭州'],
    ['我想去重亲玩两天', '重庆'],
    ['我想去长纱玩两天', '长沙'],
  ];
  for (const [msg, exp] of cases) {
    assert.equal(slots.extractCity(msg), exp, `${msg} → ${slots.extractCity(msg)}`);
  }
});

test('有旧行程时错别字换城市：工作台真的换成新城市', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('我想去成都玩3天，今天出发');
  const r = await run('我想去上还玩两天');
  assert.equal(r.workbench.destination, '上海', '工作台应显示纠正后的上海，不是旧城市成都');
  assert.equal(r.workbench.days, 2, '天数应改为 2');
  // 回复文本也应提到新城市
  assert.match(r.reply, /上海/, '回复应提到上海');
});

test('多个错别字都能换掉旧城市', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('我想去成都玩3天');
  for (const [msg, exp] of [['我想去北金玩两天', '北京'], ['我想去杭洲玩两天', '杭州']]) {
    const r = await run(msg);
    assert.equal(r.workbench.destination, exp, `${msg} 应切换到 ${exp}`);
  }
});

test('防误伤：同一城市只改天数，不清空数据', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  const first = await run('我想去成都玩3天');
  assert.equal(first.workbench.destination, '成都');
  const r = await run('我想去成都玩两天');
  assert.equal(r.workbench.destination, '成都', '同城市不应触发换城市清理');
  assert.equal(r.workbench.days, 2);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
