// 按真实用户行为模式测试
//
// 用例依据来自对真实用户踩坑经历的调研（中新网、什么值得买、掘金、虎嗅等）：
//
// 1. 真实用户最常见的开场是「一句话丢全部需求」：
//    「三位成人去苏州玩两天，两间房，每晚预算500，父母腿脚不便希望少走路」
//
// 2. 真实用户最容易被 AI 坑的是「活信息」：
//    按 AI 给的时间赶到景区，到了发现当天闭园；推荐的餐厅周二休息。
//    调研结论：AI 攻略的问题不在「蠢」，而在「盲」——对实时信息是盲的。
//
// 3. 由此暴露我们自己的两个缺陷：
//    a) 问句被当成指令——「大熊猫基地明天开门吗」把出发日期改成了明天，
//       用户只是问一句，排好的行程就毁了。这是最伤的一类。
//    b) 问活信息一律回「没太理解」——不是没听懂，是听懂了但查不到。
//       诚实的回答必须明说查不到、给核实渠道、说明后果。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-rw-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');
const rules = require('../server/rules');
const agent = require('../server/agent');

test('一句话丢全部需求：槽位要一次抽全', () => {
  // 原句来自真实案例（媒体复盘中化名的张姓用户）
  const s = slots.extractSlots('三位成人去苏州玩两天，两间房，每晚预算500，父母腿脚不便希望少走路');
  assert.equal(s.destination, '苏州', '目的地');
  assert.equal(s.days, 2, '天数');
  assert.equal(s.people, 3, '人数');
  assert.equal(s.budget, 500, '预算');
});

test('问句识别：问开放状态的句子不能被当成出行指令', () => {
  const inquiries = [
    '大熊猫基地明天开门吗',
    '那家店周二休息吗',
    '周末人多吗',
    '门票要提前订吗',
    '需要预约吗',
    '有停车场吗',
    '排队要多久',
    '几点开门',
    '那边下雨吗',
  ];
  for (const q of inquiries) {
    assert.equal(slots.isInquiry(q), true, `「${q}」应识别为询问`);
    const s = slots.extractSlots(q);
    assert.equal(s.startDate, null, `「${q}」不该抽出出发日期，实际 ${s.startDate}`);
  }
});

test('问句识别：陈述需求的句子不能被误判成询问', () => {
  const statements = [
    '12月25日去成都',
    '我想明天去成都',
    '下周末去长沙两天',
    '改成12月28日出发',
    '玩5天',
  ];
  for (const t of statements) {
    assert.equal(slots.isInquiry(t), false, `「${t}」是陈述，不该判成询问`);
  }
});

test('问一句不该毁掉已经排好的行程（端到端）', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  const r0 = await run('我想去成都玩3天，12月25日出发');
  const baseDate = r0.workbench.startDate;
  const baseDays = r0.workbench.days;
  assert.equal(baseDate, '2026-12-25');

  const questions = [
    '大熊猫基地明天开门吗',
    '那家店周二休息吗',
    '周末人多吗',
    '门票要提前订吗',
    '那边下雨吗',
    '几点开门',
    '需要预约吗',
    '有停车场吗',
  ];
  for (const q of questions) {
    const r = await run(q);
    assert.equal(r.workbench.startDate, baseDate, `问「${q}」后出发日期被改成了 ${r.workbench.startDate}`);
    assert.equal(r.workbench.days, baseDays, `问「${q}」后天数被改成了 ${r.workbench.days}`);
  }
});

test('陈述句仍然能正常改行程（不能被保护机制误伤）', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('我想去成都玩3天，12月25日出发');
  const r1 = await run('改成12月28日出发');
  assert.equal(r1.workbench.startDate, '2026-12-28', '陈述句应能改出发日');
  const r2 = await run('玩5天');
  assert.equal(r2.workbench.days, 5, '陈述句应能改天数');
});

test('实时信息类问题被识别为「查不到」而不是「没听懂」', () => {
  const realtime = [
    '大熊猫基地明天开门吗',
    '那家店周二休息吗',
    '排队要多久',
    '需要预约吗',
    '有停车场吗',
    '还有票吗',
  ];
  for (const q of realtime) {
    const hit = rules.isOutOfScope(q);
    assert.ok(hit, `「${q}」应识别为实时信息`);
    assert.equal(hit.limit.key, 'realtime', `「${q}」应归到 realtime，实际 ${hit.limit.key}`);
  }
});

test('实时信息类回答必须诚实：明说查不到 + 给核实渠道', async () => {
  await agent.handleChat('我想去成都玩3天，12月25日出发', 1, null, {});
  const r = await agent.handleChat('大熊猫基地明天开门吗', 1, 1, {});
  const reply = String(r.reply);

  // 必须承认查不到，不能编一个像样的答案
  assert.match(reply, /查不到|不知道|无法确认|不能确定|不确定/, '应明说查不到');
  // 必须给出核实方法
  assert.match(reply, /官网|公众号|电话|地图|App/, '应给出核实渠道');
  // 不能斩钉截铁断言开放状态
  assert.doesNotMatch(reply, /明天[^，。]{0,10}(?:正常)?(?:开放|开门|营业)/, '不能假装知道明天开不开门');
  // 不能回「没太理解」
  assert.doesNotMatch(reply, /没太理解/, '这不是没听懂，是查不到');
});

test('知识库答实时问题时必须补时效提醒', async () => {
  // 「需要预约吗」能命中知识库，但知识库给的是通用经验，不能当现状
  const r = await agent.handleChat('需要预约吗', 1, null, {});
  if (r.intent === 'knowledge_search') {
    assert.match(String(r.reply), /以.{0,10}官方.{0,10}为准|官方渠道/, '知识库答实时问题应提醒核实');
  }
});

test('活信息不该被编造：任何回复都不能给出具体的排队时长', async () => {
  const r = await agent.handleChat('排队要多久', 1, null, {});
  const reply = String(r.reply);
  // 可以说明「查不到」，但不能说「大概30分钟」
  const 编造时长 = /\d+\s*(?:分钟|小时)/.test(reply) && /排队/.test(reply) && !/查不到|不确定/.test(reply);
  assert.equal(编造时长, false, `不该编造排队时长：${reply.slice(0, 100)}`);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
