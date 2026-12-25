// 票据场景下"提前一天返程"：工作台与回复日期不一致
//
// 截图问题：票据 11-30 出发（2天：11-30→12-01），用户说"提前一天返程"。
// 助手回复说"返程日期12月1日、时长1天"，但工作台显示 11-30→11-30（当天往返）。
// 用户问"我的行程还在吗"，看到的还是旧的12-25行程——因为回复里的日期自相矛盾，
// 用户没意识到这只是草稿变更、还没保存。
//
// 根因：earlyReturn 只设 days，不设 endDate。nearbyPlan 用 days 反算 endDate，
// 但交给模型的 facts 里仍是旧返程日，于是回复和工作台各说各的。
//
// 修复：同时设 endDate + explicitEnd + spanDays。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-ticket-return-'));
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

test('票据2天行程提前一天返程：工作台与回复不矛盾', async () => {
  const out = await convo([
    '我想去成都玩3天，12月25日出发，预算5000，喜欢美食',
    'G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元',
    '我定错机票了，要提前一天返程',
  ]);
  const r = out[2];
  assert.equal(r.workbench.days, 1, '压缩为1天');
  assert.equal(r.workbench.startDate, '2026-11-30');
  assert.equal(r.workbench.endDate, '2026-11-30', '返程日应与出发日一致（当天往返）');
  assert.equal(r.action, 'adjust_applied');
  // 回复不该再说"12月1日返程"（和工作台矛盾）
  assert.doesNotMatch(String(r.reply), /12月1日\s*返程|返程日期[：:]?\s*2026年12月1日/,
    '回复的返程日应与工作台一致');
});

test('保存确认卡片与调整后的天数一致', async () => {
  const out = await convo([
    '我想去成都玩3天，12月25日出发，预算5000',
    'G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元',
    '要提前一天返程',
    '保存行程',
  ]);
  assert.match(out[3].confirmation.summary, /1 天/, '确认卡片应是1天');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
