// 统一响应组装：字段只定义一次
//
// 这个测试守的是「返回结构不再靠人记着对齐」：
//   1. buildResponse 保证数组字段永远存在（前端 .map() 不会崩）
//   2. 拒绝 trace 这种错误字段名
//   3. handleChatInner 里不再有裸 return {...}（必须走 buildResponse）
//
// v3.23 出过一次事故：两条提前返回分支把字段写成 trace，前端读 toolTrace，
// undefined.map() 让整条消息崩成「出错了」。修法是让所有响应经过同一个组装函数。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-resp-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const { buildResponse, ARRAY_FIELDS } = require('../server/response');
const agent = require('../server/agent');
const db = require('../server/db');

test('数组字段永远存在，不传也是空数组', () => {
  const r = buildResponse({ reply: '你好' });
  for (const field of ARRAY_FIELDS) {
    assert.ok(Array.isArray(r[field]), `${field} 必须是数组`);
  }
});

test('数组字段传了 undefined 也被兜底', () => {
  const r = buildResponse({
    reply: '你好',
    patch: { toolTrace: undefined, knowledgeRefs: undefined, artifacts: undefined },
  });
  for (const field of ARRAY_FIELDS) {
    assert.ok(Array.isArray(r[field]), `${field} 传 undefined 也要兜底为数组`);
  }
});

test('传了非数组的数组字段也被纠正', () => {
  const r = buildResponse({ reply: '你好', patch: { toolTrace: 'oops' } });
  assert.ok(Array.isArray(r.toolTrace), 'toolTrace 不是数组时要纠正');
});

test('拒绝 trace 错误字段名', () => {
  assert.throws(
    () => buildResponse({ reply: '你好', patch: { trace: [] } }),
    /trace/,
    '写成 trace 必须直接报错，而不是悄悄放过',
  );
});

test('reply 为空直接报错，不返回半成品', () => {
  assert.throws(() => buildResponse({}), /reply/);
  assert.throws(() => buildResponse({ reply: '' }), /reply/);
});

test('默认值齐全，前端读任何字段都不会 undefined', () => {
  const r = buildResponse({ reply: '你好' });
  const expected = [
    'ok', 'requestId', 'conversationId', 'intent', 'confidence', 'source', 'slots',
    'reply', 'action', 'needClarify', 'needConfirm', 'confirmation', 'artifacts',
    'toolTrace', 'knowledgeRefs', 'knowledgeSearch', 'draft', 'workbench', 'memory',
    'mode', 'model', 'truncated', 'continued', 'latencyMs',
  ];
  for (const key of expected) {
    assert.ok(key in r, `响应缺少字段 ${key}`);
  }
});

test('patch 覆盖默认值', () => {
  const r = buildResponse({ reply: '你好', intent: 'plan_trip', action: 'draft_created' });
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.action, 'draft_created');
  const r2 = buildResponse({ reply: '你好', patch: { intent: 'chitchat' } });
  assert.equal(r2.intent, 'chitchat', 'patch 应优先于 intent 参数');
});

test('源码里不再有裸 return { 返回响应对象', () => {
  // 静态检查：handleChatInner 里的响应返回点必须走 buildResponse
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'agent.js'), 'utf8');
  const lines = src.split('\n');
  const start = lines.findIndex((l) => /^async function handleChatInner/.test(l));
  assert.ok(start > 0, '找不到 handleChatInner');

  let depth = 0;
  let end = -1;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]
      .replace(/'(?:\\.|[^'\\])*'/g, "''")
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/`(?:\\.|[^`\\])*`/g, '``')
      .replace(/\/\/.*$/, '');
    for (const ch of line) {
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0 && i > start) { end = i; break; } }
    }
    if (end >= 0) break;
  }

  const offenders = [];
  for (let i = start; i <= end; i++) {
    if (/^\s+return\s*\{\s*$/.test(lines[i])) {
      // 允许内部辅助函数返回小对象（如 { days, endDate }），
      // 但响应对象必须带 reply，所以看下面几行有没有 reply
      const lookahead = lines.slice(i + 1, i + 6).join('\n');
      if (/reply[,:]/.test(lookahead)) {
        offenders.push(`agent.js:${i + 1} 裸返回响应对象，应改用 buildResponse`);
      }
    }
  }
  assert.deepEqual(offenders, [], offenders.join('\n'));
});

test('所有实际对话路径都返回结构完整的响应', async () => {
  const cases = [
    ['我想去成都玩3天，预算5000', '规划'],
    ['帮我写一段python代码', '超范围'],
    ['12月32日去成都', '非法日期'],
    ['去成都玩100天', '非法天数'],
    ['蓝色的大象在跳舞', '无法识别'],
  ];
  for (const [msg, label] of cases) {
    const r = await agent.handleChat(msg, 1, null, {});
    assert.ok(typeof r.reply === 'string' && r.reply.length, `${label}：reply 为空`);
    for (const field of ARRAY_FIELDS) {
      assert.ok(Array.isArray(r[field]), `${label}：${field} 不是数组`);
    }
    assert.equal(r.trace, undefined, `${label}：不该有 trace 字段`);
  }
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
