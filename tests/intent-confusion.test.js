// A2：意图/问句守卫（shadow 分类 + 混淆集）
//
// A2a（只记录不改路由）：server/question-shadow.js 的 classify() 给出
//   fact_question / question / chitchat_question / command / statement；
//   agent 在每条消息上 record() 一次，但不改变任何路由/回复/草稿。
// A2b（unknown 疑问句不落槽位）：unknown 疑问句走 knowledge/web.answer，不写草稿；
//   明确陈述/操作/规划不受影响（「我喜欢美食」写偏好、「我想去成都玩3天」正常规划）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-intentconf-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '', 'utf8');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const agent = require('../server/agent');

function loadShadow() {
  try {
    return require('../server/question-shadow');
  } catch (e) {
    assert.fail(`缺少 server/question-shadow.js：${e.message}`);
  }
}

test('A2a：shadow 事实问句分类器 —— 事实问句/普通问句/寒暄问句/命令/陈述', () => {
  const qs = loadShadow();
  const cases = [
    ['成都熊猫基地门票多少钱', 'fact_question'],
    ['熊猫基地开放时间是多少', 'fact_question'],
    ['成都有什么好吃的？', 'fact_question'],
    ['宽窄巷子值得去吗', 'fact_question'],
    ['大熊猫基地怎么去', 'fact_question'],
    ['成都博物馆周一开门吗', 'fact_question'],
    ['熊猫基地在哪儿', 'fact_question'],
    ['成都到西安高铁多久', 'fact_question'],
    ['你好吗', 'chitchat_question'],
    ['今天几号', 'question'],
    ['为什么天空是蓝色的', 'question'],
    ['我想去成都玩3天', 'command'],
    ['预算改成8000', 'command'],
    ['把交通改成飞机', 'command'],
    ['保存行程', 'command'],
    ['帮我列个行李清单', 'command'],
    ['我喜欢美食', 'statement'],
    ['成都天气不错', 'statement'],
  ];
  for (const [msg, kind] of cases) {
    const c = qs.classify(msg);
    assert.ok(c && typeof c === 'object', `${msg} 应返回分类对象`);
    assert.equal(c.kind, kind, `${msg} → ${JSON.stringify(c)}`);
    assert.equal(typeof c.isQuestion, 'boolean', 'isQuestion 应为布尔');
  }
});

test('A2a：shadow 只记录不改路由 —— 聊天产生记录，原行为不变', async () => {
  const qs = loadShadow();
  assert.equal(typeof qs.record, 'function', '应有 record()');
  assert.equal(typeof qs.getRecords, 'function', '应有 getRecords()');
  if (typeof qs.clearRecords === 'function') qs.clearRecords();

  const r1 = await agent.handleChat('成都熊猫基地门票多少钱', 33001, null, {});
  assert.notEqual(r1.action, 'slot_updated');
  assert.equal(r1.workbench.hasDraft, false);
  const recs = qs.getRecords();
  assert.ok(recs.some((x) => x.message === '成都熊猫基地门票多少钱' && x.kind === 'fact_question' && x.intent === 'unknown'),
    `应有 shadow 记录：${JSON.stringify(recs.slice(-2))}`);

  const r2 = await agent.handleChat('我想去成都玩3天', 33002, null, {});
  assert.equal(r2.workbench.destination, '成都');
  assert.equal(r2.workbench.days, 3);
  assert.ok(qs.getRecords().some((x) => x.message === '我想去成都玩3天' && x.kind === 'command'),
    '规划指令应记录为 command');
});

test('A2b：unknown 疑问句不落槽位，走 knowledge/web.answer；不建草稿/不回「已更新行程」', async () => {
  const uid = 33101;
  for (const q of ['成都博物馆周一开门吗', '熊猫基地在哪儿', '成都到西安高铁多久', '熊猫基地停车方便吗']) {
    const r = await agent.handleChat(q, uid, null, {});
    assert.notEqual(r.action, 'slot_updated', `${q} 不应 slot_updated（实际 ${r.action}）`);
    assert.ok(['web_answered', 'web_no_answer', 'realtime_unknown'].includes(r.action) || r.intent !== 'unknown',
      `${q} → intent=${r.intent} action=${r.action}`);
    assert.equal(r.workbench.hasDraft, false, `${q} 不应建草稿（destination=${r.workbench.destination}）`);
    assert.ok(!/已更新行程/.test(String(r.reply)), `${q} 回复不应含「已更新行程」`);
    assert.ok(String(r.reply || '').trim().length > 8, `${q} 应有实质回复`);
  }
});

test('A2b：有草稿时 unknown 疑问句不改写草稿；明确规划/陈述仍正常', async () => {
  const uid = 33102;
  const plan = await agent.handleChat('我想去成都玩3天', uid, null, {});
  assert.equal(plan.workbench.destination, '成都');
  assert.equal(plan.workbench.days, 3);
  const cid = plan.conversationId;
  for (const q of ['成都博物馆周一开门吗', '熊猫基地在哪儿']) {
    const r = await agent.handleChat(q, uid, cid, {});
    assert.notEqual(r.action, 'slot_updated', `${q} 不应 slot_updated（实际 ${r.action}）`);
    assert.equal(r.workbench.destination, '成都', `${q} 不应改目的地`);
    assert.equal(r.workbench.days, 3, `${q} 不应改天数`);
  }
  // 非疑问的偏好陈述仍写草稿（不被误伤）
  const pref = await agent.handleChat('我喜欢美食', 33103, null, {});
  assert.ok(Array.isArray(pref.workbench.preferences) && pref.workbench.preferences.some((p) => /美食/.test(p)),
    `偏好应写入草稿：${JSON.stringify(pref.workbench.preferences)}`);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
