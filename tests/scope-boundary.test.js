// 边界：做不到的事要明确说「做不到」
//
// 截图暴露的两个问题：
//   1. 「帮我写一段python代码」→ 有 key 时交给大模型，大模型回
//      「当然可以！不过你想用这段 Python 代码实现什么功能呢」，还列了四类实现方向。
//      完全无视系统边界，用户会以为它真能写代码。
//   2. 助手问「需要我帮你把这份清单转成打印版PDF吗」，用户答「需要」，
//      因为句中有「清单」二字，被误判成「列行李清单」，又列了一遍清单。
//
// 共同点：系统对「自己做不到的事」含糊其辞，甚至假装能做。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-scope-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const intent = require('../server/intent');
const db = require('../server/db');

test('超出范围的请求判成 out_of_scope，不是 unknown', async () => {
  const cases = [
    '帮我写一段python代码',
    '写个python脚本',
    '帮我写代码',
    '生成一段sql',
    '写首诗',
    '帮我翻译成英文',
    '帮我订一张去北京的机票',
  ];
  for (const t of cases) {
    const r = await intent.recognize(t, { hasDraft: false, useLlm: false });
    assert.equal(r.intent, 'out_of_scope', `${t} → ${r.intent}`);
  }
});

test('超范围回复明确拒绝，不假装能写代码', async () => {
  const r = await agent.handleChat('帮我写一段python代码', 1, null, {});
  assert.equal(r.intent, 'out_of_scope');
  assert.equal(r.action, 'out_of_scope');
  assert.match(r.reply, /帮不上忙|不做|做不到/, '应明确拒绝');
  assert.doesNotMatch(r.reply, /当然可以/, '不能假装能做');
  assert.doesNotMatch(r.reply, /你想.*实现什么功能/, '不能反问实现细节');
});

test('旅行相关请求不被误判为超范围', async () => {
  const cases = [
    ['我想去成都玩3天', 'plan_trip'],
    ['成都天气怎么样', 'query_weather'],
    ['帮我列个行李清单', 'generate_packing_list'],
    ['帮我规划一下，也可以上传票务截图', 'plan_trip'],
  ];
  for (const [t, expected] of cases) {
    const r = await intent.recognize(t, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, expected, `${t} → ${r.intent}`);
    assert.notEqual(r.intent, 'out_of_scope');
  }
});

test('「转成PDF」的提议不被当成「列清单」', () => {
  const o = agent.detectOffer('需要我帮你把这份清单转成打印版PDF或微信收藏模板吗？', {});
  assert.ok(o);
  assert.equal(o.unsupported, true, '应标记为做不到的提议');
  assert.notEqual(o.label, '列行李清单', '不该被「清单」二字带偏');
});

test('答应做不到的提议时，诚实说明并给替代方案', async () => {
  const r0 = await agent.handleChat('我想去成都玩3天，预算5000', 1, null, {});
  const cid = r0.conversationId;
  db.run(
    'INSERT INTO conversation_state (conversation_id, pending_action, updated_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(conversation_id) DO UPDATE SET pending_action = excluded.pending_action',
    cid, JSON.stringify({ label: '导出成文件', message: null, unsupported: true }), new Date().toISOString(),
  );
  const r = await agent.handleChat('需要', 1, cid, {});
  assert.equal(r.action, 'offer_unsupported');
  assert.match(r.reply, /做不到|没法/, '应明确说做不到');
  assert.match(r.reply, /日历|ics/, '应给出真的能做的替代方案');
});

test('真能做的提议仍然正常执行', () => {
  const o = agent.detectOffer('需要我帮你把这2060元花得值，推荐几个高性价比美食吗？', {});
  assert.ok(o);
  assert.equal(o.label, '推荐美食');
  assert.ok(o.message, '可执行提议应有重放语句');
  assert.notEqual(o.unsupported, true);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
