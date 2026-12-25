// 只说"想去玩几天"，系统套用了上一次行程的全部信息
//
// 截图：用户说「我想去成都玩3天」，系统回「已为你规划好【成都3天2晚 | 2人 |
// 偏好美食 | 预算约5000元】，出发日为2026年12月25日」——这些用户都没说，
// 全是从上一次行程继承的。
//
// 修复：区分"新规划开题"和"单字段补充"：
//   新开题（我想去X玩N天）→ 用干净草稿，只保留本轮说的字段
//   单字段补充（预算改成8000）→ 继承旧草稿
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-freshplan-'));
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

test('新规划开题不继承旧行程未提及的字段', async () => {
  const out = await convo([
    '我想去成都玩3天，12月25日出发，预算5000，喜欢美食，2个人',
    '我想去成都玩3天',
  ]);
  const r = out[1];
  assert.equal(r.workbench.destination, '成都');
  assert.equal(r.workbench.days, 3);
  assert.ok(r.workbench.people == null, '人数不该继承');
  assert.ok(r.workbench.budget == null, '预算不该继承');
  assert.ok(!r.workbench.startDate, '出发日不该继承');
});

test('换城市的新开题同样干净', async () => {
  const out = await convo([
    '我想去成都玩3天，12月25日出发，预算5000，喜欢美食，2个人',
    '我想去重庆玩4天',
  ]);
  const r = out[1];
  assert.equal(r.workbench.destination, '重庆');
  assert.equal(r.workbench.days, 4);
  assert.ok(r.workbench.budget == null);
});

test('防误伤：单字段补充仍继承旧行程', async () => {
  const out = await convo([
    '我想去成都玩3天，预算5000，2个人',
    '预算改成8000',
  ]);
  const r = out[1];
  assert.equal(r.workbench.budget, 8000);
  assert.equal(r.workbench.destination, '成都', '补充不该丢目的地');
  assert.equal(r.workbench.people, 2, '补充不该丢人数');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
