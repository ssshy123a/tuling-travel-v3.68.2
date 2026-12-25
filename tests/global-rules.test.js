// 全局规则：能力边界与对外承诺的唯一事实来源
//
// 这个测试文件守的是「系统说的话必须是真的」：
//   1. 能力清单里写的每一项，背后都必须有真实实现
//   2. 系统做不到的事，必须明确说做不到，且给替代方案
//   3. 写库类工具绝不能暴露给大模型（默认安全，不靠调用方自觉）
//
// 这几条以前都是靠人记着，结果反复出问题：
//   - 大模型回「当然可以，你想用 Python 实现什么功能？」
//   - 助手问「需要我帮你转成 PDF 吗」，用户答应后去列清单
//   - aiTools() 裸调用会把 trip.commit 暴露出去
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-rules-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const rules = require('../server/rules');
const tools = require('../server/tools');
const intent = require('../server/intent');
const agent = require('../server/agent');

test('能力清单引用的工具必须真实存在', () => {
  const catalogNames = tools.catalog().map((t) => t.name);
  const missing = rules.missingTools(catalogNames);
  assert.deepEqual(missing, [], `能力清单引用了不存在的工具：${JSON.stringify(missing)}`);
});

test('每个能力项要么有工具，要么有 intent 处理器', () => {
  for (const cap of rules.CAPABILITIES) {
    assert.ok(cap.key, '能力项缺少 key');
    assert.ok(cap.label, `能力项 ${cap.key} 缺少 label`);
    assert.ok(cap.example, `能力项 ${cap.key} 缺少示例`);
    const hasTool = Boolean(cap.tool);
    const hasHandler = cap.handler === 'intent';
    assert.ok(hasTool || hasHandler, `能力项 ${cap.key} 既没有 tool 也没有 handler`);
    assert.ok(!(hasTool && hasHandler), `能力项 ${cap.key} 不该同时声明 tool 和 handler`);
  }
});

test('能力清单与聊天里展示的示例一致', () => {
  // agent.intentExamples 必须引用 rules，不能自己再写一份
  const shown = agent.intentExamples();
  const fromRules = rules.describeCapabilities('');
  assert.deepEqual(shown, fromRules, '聊天展示的能力清单必须来自 rules.CAPABILITIES');
});

test('写库类工具永不暴露给大模型，且默认安全', () => {
  assert.ok(rules.FORBIDDEN_AI_TOOLS.length > 0, '必须声明写库类工具');
  const names = tools.aiTools().map((t) => t.function.name);
  for (const name of rules.FORBIDDEN_AI_TOOLS) {
    assert.ok(!names.includes(tools.aiToolName(name)), `${name} 不该出现在默认 aiTools 里`);
  }
  // 不传任何参数也必须安全——这是「默认安全」的核心
  assert.ok(!tools.aiTools().some((t) => t.function.name === 'trip_commit'));
});

test('做不到的事能被 isOutOfScope 识别', () => {
  const cases = [
    ['帮我写一段python代码', 'code'],
    ['帮我订一张明天去长沙的票', 'booking'],
    ['帮我翻译成英文', 'writing'],
    ['帮我做个PPT', 'office'],
    ['把清单转成PDF', 'export_file'],
  ];
  for (const [text, key] of cases) {
    const hit = rules.isOutOfScope(text);
    assert.ok(hit, `${text} 应被识别为超出范围`);
    assert.equal(hit.limit.key, key, `${text} → ${hit.limit.key}`);
    assert.ok(hit.reply, `${text} 应有拒绝话术`);
    assert.ok(hit.alternative, `${text} 应有替代方案`);
  }
});

test('正常旅行请求不被判为超出范围', () => {
  const cases = [
    '我想去成都玩3天',
    '成都天气怎么样',
    '帮我列个行李清单',
    '帮我估算一下预算',
    '把行程导出到日历',
    '解析票据 G1012 11月30日 长沙到广州',
    '我走错飞机票了明天就得回去',
  ];
  for (const text of cases) {
    assert.equal(rules.isOutOfScope(text), null, `${text} 不该被判为超出范围`);
  }
});

test('拒绝话术包含明确拒绝、替代方案和能力清单', () => {
  const reply = rules.refusalReply('帮我写一段python代码');
  assert.match(reply, /帮不上忙|做不到|不能/, '要明确拒绝');
  assert.match(reply, /不写代码|不做写代码/, '要说明具体不做什么');
  assert.match(reply, /我能做的是这些/, '要列能力清单');
  assert.match(reply, /规划行程/, '能力清单要有实际内容');
  assert.doesNotMatch(reply, /当然可以/, '不能假装能做');
});

test('意图层的 out_of_scope 规则来自 rules.LIMITS，不是另写一份', async () => {
  // 改 rules.LIMITS 就应该影响意图识别，说明只有一处事实来源
  const allPatterns = rules.LIMITS.flatMap((l) => l.patterns);
  assert.ok(allPatterns.length >= 5, 'LIMITS 应覆盖多类场景');
  for (const text of ['帮我写一段python代码', '帮我订一张明天去长沙的票']) {
    const r = await intent.recognize(text, { useLlm: false });
    assert.equal(r.intent, 'out_of_scope', `${text} → ${r.intent}`);
  }
});

test('超范围请求的回复不经过大模型，边界由代码保证', async () => {
  const r = await agent.handleChat('帮我写一段python代码', 1, null, {});
  assert.equal(r.intent, 'out_of_scope');
  assert.equal(r.action, 'out_of_scope');
  assert.match(r.reply, /帮不上忙|做不到/);
  assert.doesNotMatch(r.reply, /你想.*实现什么功能/, '不能反问实现细节，那等于假装能做');
});

test('能力清单覆盖了所有用户可用的工具', () => {
  // 反向检查：工具表里的工具都应在能力清单里出现（写库类除外，它们不对外）
  const catalogNames = tools.catalog().map((t) => t.name);
  const declared = new Set(rules.CAPABILITIES.map((c) => c.tool).filter(Boolean));
  const undeclared = catalogNames.filter(
    (n) => !declared.has(n) && !rules.FORBIDDEN_AI_TOOLS.includes(n),
  );
  assert.deepEqual(undeclared, [], `这些工具没有出现在能力清单里：${undeclared.join(', ')}`);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
