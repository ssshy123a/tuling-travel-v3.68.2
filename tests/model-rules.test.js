// 静态断言保留说明（分类：安全/规则注入）：保护 OCR 场景不注入写操作/Markdown 规则、主对话注入 modelSystemRules('chat')；规则块内容由同文件行为断言验证，静态守住各场景调用点。
// 接入模型的全局规则：五处模型提示词统一注入同一套硬规则
//
// 项目里共有五处调用大模型：主对话、工具路由、意图分类、下一步建议、OCR。
// 过去通用硬规则（禁止谎报写操作、不编造事实、不用 Markdown 标题）
// 散在各处提示词里，新调用点容易漏掉，于是出现「模型谎报已保存」等问题。
//
// v3.31 把这些规则集中到 rules.MODEL_GLOBAL_RULES，统一由 modelSystemRules()
// 注入。本测试守住：规则内容正确、五处都引用了它、场景组合正确、无重复注入。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const S = (p) => fs.readFileSync(path.join(__dirname, '..', 'server', p), 'utf8');
const rules = require('../server/rules');

test('rules.js 导出模型全局规则与注入函数', () => {
  assert.ok(rules.MODEL_GLOBAL_RULES, '应导出 MODEL_GLOBAL_RULES');
  assert.equal(typeof rules.modelSystemRules, 'function', '应导出 modelSystemRules');
  const g = rules.MODEL_GLOBAL_RULES;
  for (const k of ['noFalseWriteClaim', 'factDiscipline', 'noMarkdownHeading']) {
    assert.ok(g[k], `应含规则 ${k}`);
  }
});

test('写操作规则复用 WRITE_CLAIM_RULES，不重复定义第二份', () => {
  assert.equal(
    rules.MODEL_GLOBAL_RULES.noFalseWriteClaim,
    rules.WRITE_CLAIM_RULES.promptBlock,
    '写操作规则应直接引用已有规则块',
  );
});

test('事实纪律规则含「不编造」与「实时信息如实说查不到」', () => {
  const f = rules.MODEL_GLOBAL_RULES.factDiscipline;
  assert.match(f, /不编造|不得编造/);
  assert.match(f, /查不到|如实/);
  assert.match(f, /官方核实|核实渠道/);
});

test('场景组合：chat/工具路由/意图/建议都含写操作规则，OCR 不含', () => {
  for (const scene of ['chat', 'tool_route', 'intent', 'suggest']) {
    const block = rules.modelSystemRules(scene);
    assert.match(block, /绝不可以说|写操作/, `${scene} 应含写操作规则`);
    assert.match(block, /不编造|不得编造/, `${scene} 应含事实纪律`);
    assert.match(block, /Markdown/, `${scene} 应含 Markdown 规则`);
  }
  const ocr = rules.modelSystemRules('ocr');
  assert.match(ocr, /不编造|不得编造/, 'OCR 应含事实纪律（数字原样识别）');
  assert.doesNotMatch(ocr, /绝不可以说|写操作/, 'OCR 不应含写操作规则（纯识别）');
  assert.doesNotMatch(ocr, /Markdown/, 'OCR 不应含 Markdown 规则（纯 JSON 输出）');
});

test('五处模型提示词都引用了 modelSystemRules', () => {
  const agent = S('agent.js');
  const intent = S('intent.js');
  const workbench = S('workbench.js');
  const llm = S('llm.js');

  assert.match(agent, /rules\.modelSystemRules\('chat'\)/, '主对话应注入');
  assert.match(agent, /rules\.modelSystemRules\('tool_route'\)/, '工具路由应注入');
  assert.match(intent, /rules\.modelSystemRules\('intent'\)/, '意图分类应注入');
  assert.match(workbench, /rules\.modelSystemRules\('suggest'\)/, '下一步建议应注入');
  assert.match(llm, /rules\.modelSystemRules\('ocr'\)/, 'OCR 应注入');
});

test('无重复注入：主对话不再单独引用写操作规则块', () => {
  const agent = S('agent.js');
  // 写操作规则现在通过 modelSystemRules('chat') 统一注入，
  // 主对话不应再单独插值 WRITE_CLAIM_RULES.promptBlock（会重复一遍）。
  assert.doesNotMatch(agent, /\$\{rules\.WRITE_CLAIM_RULES\.promptBlock\}/);
});

test('依赖方向正确：rules.js 是叶子模块，不被任何 require 反向依赖', () => {
  const src = S('rules.js');
  assert.doesNotMatch(src, /require\(/, 'rules.js 不应 require 任何模块（保持叶子，避免循环依赖）');
});

test('注入后行为仍自洽：规则函数对未知场景按默认全量处理', () => {
  const block = rules.modelSystemRules('unknown_scene');
  assert.match(block, /绝不可以说/, '未知场景按最严格的全量规则处理');
});
