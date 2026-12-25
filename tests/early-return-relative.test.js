// 「提前一天返程」只给建议、不落草稿
//
// 截图问题：用户说「我定错机票了，要提前一天返程」，助手回复说
// 「调整为2天1晚（12-25→12-26）」，但工作台还是3天，保存确认卡片也显示3天。
//
// 根因两个：
//   1. TRIP_DISRUPT_PATTERN 只认「提前返程」，中间插了「一天」就失配；
//   2. earlyReturn 只从「明天/后天/今天」算返程日，不认「提前N天」。
//
// 修复：模式支持「提前N天返程」；earlyReturn 从当前 end_date 往前推 N 天。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-early-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const intent = require('../server/intent');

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

test('TRIP_DISRUPT_PATTERN 认「提前N天返程」', () => {
  for (const t of ['要提前一天返程', '提前两天回去', '提前三天返回']) {
    assert.ok(intent.TRIP_DISRUPT_PATTERN.test(t), `应认「${t}」`);
  }
});

test('提前一天返程：真正写入草稿（2天），不是只给建议', async () => {
  const out = await convo([
    '我想去成都玩3天，12月25日出发，预算5000，喜欢美食，2个人',
    '我定错机票了，要提前一天返程',
  ]);
  const r = out[1];
  assert.equal(r.workbench.days, 2, '应改为2天');
  assert.equal(r.workbench.endDate, '2026-12-26', '返程日应是12-26');
  assert.equal(r.action, 'adjust_applied', '应真正写入，不是 suggest');
  // 预算、人数等不变
  assert.equal(r.workbench.budget, 5000);
  assert.equal(r.workbench.people, 2);
});

test('保存确认卡片显示调整后的天数', async () => {
  const out = await convo([
    '我想去成都玩3天，12月25日出发，预算5000',
    '要提前一天返程',
    '保存行程',
  ]);
  const r = out[2];
  assert.ok(r.confirmation, '应产生确认');
  assert.match(r.confirmation.summary, /2 天/, '确认卡片应是2天，不是旧的3天');
});

test('提前两天：5天变3天', async () => {
  const out = await convo([
    '我想去成都玩5天，12月20日出发',
    '提前两天回去',
  ]);
  assert.equal(out[1].workbench.days, 3);
});

test('TRIP_DISRUPT_PATTERN 认「提前N天回」（裸「回」，D7）', () => {
  for (const t of ['提前一天回', '提前两天回', '提前两天返回', '提前一天回来']) {
    assert.ok(intent.TRIP_DISRUPT_PATTERN.test(t), `应认「${t}」`);
  }
});

test('「提前一天回」真正调整：4天→3天、返程日01-12、回复说明新日期（D7）', async () => {
  const out = await convo([
    '我想去成都玩4天，2027年1月10日出发',
    '提前一天回',
  ]);
  const r = out[1];
  assert.equal(r.intent, 'adjust_trip', `intent=${r.intent}`);
  assert.equal(r.action, 'adjust_applied', `action=${r.action}`);
  assert.equal(r.workbench.startDate, '2027-01-10');
  assert.equal(r.workbench.days, 3, `days=${r.workbench.days}`);
  assert.equal(r.workbench.endDate, '2027-01-12', `endDate=${r.workbench.endDate}`);
  assert.match(String(r.reply || ''), /2027-01-12/, `回复应含新返程日：${String(r.reply).slice(0, 160)}`);
});

test('「提前两天返回」同样生效（D7 回归）', async () => {
  const out = await convo([
    '我想去成都玩5天，2027年1月10日出发',
    '提前两天返回',
  ]);
  assert.equal(out[1].workbench.days, 3, `days=${out[1].workbench.days}`);
  assert.equal(out[1].workbench.endDate, '2027-01-12', `endDate=${out[1].workbench.endDate}`);
});

test('咨询句「提前回去有什么建议」不误改草稿（D7）', async () => {
  const out = await convo([
    '我想去成都玩4天，2027年1月10日出发',
    '提前回去有什么建议',
  ]);
  assert.equal(out[1].workbench.days, 4, `days=${out[1].workbench.days}`);
  assert.equal(out[1].workbench.endDate, '2027-01-13');
  assert.notEqual(out[1].action, 'adjust_applied', `action=${out[1].action}`);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
