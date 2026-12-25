// 演示流程里承诺过的行为，逐条当测试跑
//
// 背景：演示流程文档按设计意图写成，代码却没实现到位，
// 出现过「文档说会指出 0 天不成立、实际静默改成 1 天」这类问题。
// 这个文件把文档里每条预期都变成断言，避免文档和实现再次走偏。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-demo-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const tools = require('../server/tools');

function fresh() {
  return { cid: null };
}

async function say(state, message) {
  const r = await agent.handleChat(message, 1, state.cid, {});
  if (r.conversationId) state.cid = r.conversationId;
  return r;
}

test('主线：一句话抽出多个槽位并主动查天气', async () => {
  const s = fresh();
  const r = await say(s, '我想去成都玩3天，预算5000，喜欢美食，2个人');
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.workbench.destination, '成都');
  assert.equal(r.workbench.days, 3);
  assert.equal(r.workbench.budget, 5000);
  assert.equal(r.workbench.people, 2);
  assert.ok((r.workbench.preferences || []).some((p) => p.includes('美食')));
  assert.match(r.reply, /雨|℃|气温|度/, '回复里应带天气');
});

test('主线：补日期后前面信息全部保留', async () => {
  const s = fresh();
  await say(s, '我想去成都玩3天，预算5000，喜欢美食，2个人');
  const r = await say(s, '12月25日出发');
  assert.equal(r.workbench.startDate, '2026-12-25');
  assert.equal(r.workbench.days, 3, '天数不该丢');
  assert.equal(r.workbench.budget, 5000, '预算不该丢');
  assert.equal(r.workbench.people, 2, '人数不该丢');
});

test('主线：行李清单读天气和偏好', async () => {
  const s = fresh();
  await say(s, '我想去成都玩3天，预算5000，喜欢美食，2个人');
  await say(s, '12月25日出发');
  const r = await say(s, '帮我列个行李清单');
  assert.equal(r.intent, 'generate_packing_list');
  const packing = r.toolTrace.find((item) => item.tool === 'packing.generate' && item.ok);
  assert.ok(packing, '应执行行李清单生成工具');
  assert.notEqual(packing.result.weather, '未获取', '应使用已获取的天气');
  assert.ok(packing.result.items.some((item) => item.name === '肠胃药'), '偏好美食应提示肠胃药');
});

test('行李规则：低温、降雨与美食偏好均产生对应物品', () => {
  const result = tools.packingGenerate({
    days: 3,
    destination: '成都',
    weather: { condition: '小雨', tempLow: 2, tempHigh: 6, rain: true },
    preferences: ['偏好美食'],
  });
  const names = result.items.map((item) => item.name);
  assert.ok(names.includes('雨伞 / 轻便雨衣'), '降雨应提示雨具');
  assert.ok(names.includes('外套'), '低温应提示外套');
  assert.ok(names.includes('保暖内衣'), '低温应提示保暖衣物');
  assert.ok(names.includes('肠胃药'), '偏好美食应提示肠胃药');
});

test('主线：日历导出产出真实文件名', async () => {
  const s = fresh();
  await say(s, '我想去成都玩3天，预算5000');
  await say(s, '12月25日出发');
  const r = await say(s, '导出日历');
  assert.equal(r.intent, 'calendar_export');
  assert.match(r.reply, /成都-2026-12-25\.ics/);
});

test('突发：错别字「成嘟」纠正为成都', async () => {
  const r = await agent.handleChat('我想去成嘟玩3天', 1, null, {});
  assert.equal(r.workbench.destination, '成都');
});

test('突发：提到票不等于解析票据', async () => {
  const r = await agent.handleChat('帮我规划一下，也可以上传票务截图', 1, null, {});
  assert.notEqual(r.intent, 'ticket');
});

test('突发：真票据能解析出结构化字段', async () => {
  const r = await agent.handleChat('G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元', 1, null, {});
  assert.equal(r.intent, 'ticket');
  assert.equal(r.workbench.ticketCode, 'G1012');
  assert.equal(r.workbench.departTime, '08:30');
});

test('突发：提前返程不答「没有改动」；返程早于出发时指出矛盾并澄清', async () => {
  const s = fresh();
  await say(s, '我想去成都玩5天，预算8000');
  await say(s, '12月20日出发');
  const r = await say(s, '我走错飞机票了明天就得回去');
  assert.equal(r.intent, 'adjust_trip');
  assert.doesNotMatch(r.reply, /本次没有改动行程/, '不能回「没有改动」');
  // 「明天」(系统今天+1) 早于出发日 12-20，是日期矛盾：
  // 应指出矛盾请澄清，而不是沉默压成假的 1 天行程。
  assert.ok(r.action === 'date_conflict' || Number(r.workbench.days) < 5,
    `应识别矛盾或缩短天数，实际 action=${r.action} days=${r.workbench.days}`);
  if (r.action === 'date_conflict') {
    assert.equal(r.needClarify, true, '矛盾时应要求澄清');
    assert.match(r.reply, /返程比出发还早|日期对不上/);
  }
});

test('突发：雨天建议用的是当前城市的景点，不是硬编码长沙', async () => {
  const s = fresh();
  await say(s, '我想去成都玩5天');
  await say(s, '12月20日出发');
  const r = await say(s, '我走错飞机票了明天就得回去');
  assert.doesNotMatch(r.reply, /岳麓山|橘子洲/, '成都行程不该出现长沙景点');
});

test('突发：0 天要明确指出，不能静默改成 1 天', async () => {
  const r = await agent.handleChat('去成都玩0天', 1, null, {});
  assert.equal(r.action, 'invalid_days');
  assert.match(r.reply, /0 天/);
});

test('突发：超过 30 天要指出，不能静默按 1 天生成', async () => {
  const r = await agent.handleChat('去成都玩100天', 1, null, {});
  assert.equal(r.action, 'invalid_days');
  assert.match(r.reply, /30 天/);
  assert.match(r.reply, /100/);
});

test('突发：合法天数不被误拦', async () => {
  for (const d of [1, 3, 30]) {
    const r = await agent.handleChat(`去成都玩${d}天`, 1, null, {});
    assert.notEqual(r.action, 'invalid_days', `${d} 天不该被拦`);
    assert.equal(r.workbench.days, d);
  }
});

test('健壮性：闲聊与业务能分开', async () => {
  const r = await agent.handleChat('你好', 1, null, {});
  assert.equal(r.intent, 'chitchat');
});

test('健壮性：超范围请求不崩', async () => {
  const r = await agent.handleChat('帮我写一段python代码', 1, null, {});
  assert.ok(r.reply, '应有回复');
});

test('健壮性：SQL 注入无效', async () => {
  const r = await agent.handleChat("'; DROP TABLE conversations; --", 1, null, {});
  assert.ok(r.reply, '应有回复');
  const again = await agent.handleChat('你好', 1, null, {});
  assert.ok(again.reply, '数据库仍可用');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
