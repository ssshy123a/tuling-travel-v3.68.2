// 回归：有草稿时「加一天 / 少一天 / 再加一天 / 减少一天」必须识别为调整行程，
// 无草稿时保持原行为；多轮调整后天数、结束日与回复/工作台一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-daysdelta-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.LLM_PROVIDER = 'local';
process.env.USE_MOCK = '1';
// 天气请求立即失败，走本地气候估计，避免用例依赖外网
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const intent = require('../server/intent');
const agent = require('../server/agent');
const slots = require('../server/slots');

function dateAfter(start, offset) {
  return slots.fmtDate(slots.addDays(new Date(`${start}T00:00:00`), offset));
}

test('有草稿时纯规则：加/少/再加/减少等天数增减 → adjust_trip（source=days-delta）', async () => {
  const cases = [
    ['加一天', 1], ['少一天', -1], ['再加一天', 1], ['减少一天', -1],
    ['增加一天', 1], ['加1天', 1], ['加两天', 2],
  ];
  for (const [text, delta] of cases) {
    const r = await intent.recognize(text, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, 'adjust_trip', `${text} → ${r.intent}`);
    assert.equal(r.source, 'days-delta', `${text} source=${r.source}`);
    assert.equal(r.confidence, 0.9, `${text} confidence=${r.confidence}`);
    assert.ok(r.slots, `${text} 应带 slots`);
    assert.equal(r.slots.daysDelta, delta, `${text} daysDelta=${r.slots.daysDelta}`);
  }
});

test('无草稿保护：加一天/少一天/再加一天 不会被判为调整草稿', async () => {
  for (const text of ['加一天', '少一天', '再加一天', '加1天', '加两天']) {
    const r = await intent.recognize(text, { hasDraft: false, useLlm: false });
    assert.notEqual(r.intent, 'adjust_trip', `无草稿「${text}」不应是 adjust_trip（实际 ${r.intent}）`);
    assert.notEqual(r.source, 'days-delta');
    assert.ok(['plan_trip', 'unknown'].includes(r.intent), `无草稿「${text}」应走规划/追问，实际 ${r.intent}`);
  }
  // 「减少一天」「多待一天」无草稿时原本走规划规则，行为保持不变
  for (const text of ['减少一天', '多待一天']) {
    const r = await intent.recognize(text, { hasDraft: false, useLlm: false });
    assert.equal(r.intent, 'plan_trip', `${text} 无草稿 → ${r.intent}`);
    assert.notEqual(r.source, 'days-delta');
  }
});

test('端到端：规划2天 → 加一天 → 3天/结束日+2 → 少一天 → 2天；把天数改成5天仍正常', async () => {
  let r = await agent.handleChat('明天去成都玩2天', 1, null, {});
  const cid = r.conversationId;
  assert.equal(r.intent, 'plan_trip');
  const start = r.draft.startDate;
  assert.ok(start, '规划后应有出发日');
  assert.equal(r.draft.days, 2);
  assert.equal(r.draft.endDate, dateAfter(start, 1));

  r = await agent.handleChat('加一天', 1, cid, {});
  assert.equal(r.intent, 'adjust_trip');
  assert.equal(r.draft.days, 3);
  assert.equal(r.draft.startDate, start, '出发日不应改变');
  assert.equal(r.draft.endDate, dateAfter(start, 2), '结束日应为出发日+2天');
  assert.equal(r.workbench.days, 3);
  assert.equal(r.workbench.endDate, dateAfter(start, 2));
  assert.match(r.reply, /天数\s*2\s*→\s*3/, r.reply);
  assert.match(r.reply, /3 天/, r.reply);
  assert.ok(!/玩2\s*天要带什么/.test(r.reply), `联动建议不应还写旧天数：${r.reply}`);
  assert.ok(/玩3\s*天要带什么/.test(r.reply), `联动建议应同步为 3 天：${r.reply}`);

  r = await agent.handleChat('少一天', 1, cid, {});
  assert.equal(r.intent, 'adjust_trip');
  assert.equal(r.draft.days, 2);
  assert.equal(r.draft.endDate, dateAfter(start, 1));
  assert.equal(r.workbench.days, 2);
  assert.equal(r.workbench.endDate, dateAfter(start, 1));
  assert.match(r.reply, /天数\s*3\s*→\s*2/, r.reply);
  assert.ok(/玩2\s*天要带什么/.test(r.reply), `联动建议应同步为 2 天：${r.reply}`);
  assert.ok(!/玩3\s*天要带什么/.test(r.reply), r.reply);

  r = await agent.handleChat('把天数改成5天', 1, cid, {});
  assert.equal(r.intent, 'adjust_trip');
  assert.equal(r.draft.days, 5);
  assert.equal(r.workbench.days, 5);
  assert.equal(r.draft.endDate, dateAfter(start, 4));
});

test('无草稿端到端：「加一天」不产生调整草稿', async () => {
  const r = await agent.handleChat('加一天', 1, null, {});
  assert.notEqual(r.intent, 'adjust_trip', `无草稿 → ${r.intent}`);
  assert.ok(!r.draft || !r.draft.days, `无草稿不应生成行程草稿：${JSON.stringify(r.draft)}`);
});

test('下一步建议话术里的「玩N 天要带什么」会同步最新天数', () => {
  const fixed = agent.refreshNextContext(
    { key: 'packing', label: '行李清单', message: '帮我列一下去成都玩2 天要带什么' },
    { destination: '成都', days: 3 },
  );
  assert.equal(fixed.message, '帮我列一下去成都玩3天要带什么');
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
