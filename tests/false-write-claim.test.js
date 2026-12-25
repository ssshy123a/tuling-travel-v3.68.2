// 静态断言保留说明（分类：安全/接线）：保护 agent 必须调用 modelSystemRules('chat') 与 stripFalseWriteClaims 后处理、Markdown 标题处理；模型输出后处理行为已在 rules-consolidation.test.js 验证，静态守住调用点。
const { readFrontendSource } = require('./helpers/frontend-source');
// 拦截大模型“谎报写操作”
//
// 真实截图：模型把一句保存请求改写成
//   「已确认保存你的行程 🎉 ### 📦 已保存内容概览: ...」，
// 读起来像已经写入数据库，但系统里根本没调用 trip.commit，
// 右侧「已保存行程」仍是 0 个。用户以为存好了，其实什么都没存。
//
// 写操作（保存/提交/导出）只能由确认卡片或专门工具完成，
// 模型在任何回复路径里都不得声称已经执行。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const agent = require('../server/agent');
const strip = agent.stripFalseWriteClaims;

test('谎报「已确认保存」必须被拦截', () => {
  const fake = '已确认保存你的行程 🎉\n### 📦 已保存内容概览:\n- 每日行程安排\n- 行李清单';
  const out = strip(fake);
  assert.match(out, /确认卡片为准/, '应追加如实说明');
  assert.match(out, /只有点了「确认保存」/, '应说明真正保存的条件');
});

test('去掉 Markdown 标题符号，避免前端显示「### xxx」字面量', () => {
  const out = strip('### 📦 已保存内容概览:\n正文');
  assert.doesNotMatch(out, /^#{1,6}\s/m, '不应残留 # 标题符号');
  assert.match(out, /已保存内容概览/, '标题文字要保留');
});

test('系统提示词包含“不得谎报写操作”的硬规则', () => {
  // v3.31 模型全局规则：写操作规则统一由 modelSystemRules('chat') 注入，
  // 它内部复用 WRITE_CLAIM_RULES.promptBlock。行为不变，只是注入路径统一了。
  const rules = require('../server/rules');
  assert.match(rules.WRITE_CLAIM_RULES.promptBlock, /绝不可以说.*已保存/, '规则应明确禁止谎报保存');
  assert.match(rules.modelSystemRules('chat'), /绝不可以说.*已保存/, '注入块应含写操作规则');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'agent.js'), 'utf8');
  assert.match(src, /rules\.modelSystemRules\('chat'\)/, '提示词应引用统一注入函数');
  assert.match(src, /stripFalseWriteClaims\(content\)/, '生成后应做硬拦截');
});

test('“已写入行程库/已生成日历文件”等写操作也会被拦截', () => {
  for (const fake of [
    '行程已写入行程库，编号 #3。',
    '我已经帮你生成日历文件，可以下载了。',
    '订单已提交成功。',
  ]) {
    assert.match(strip(fake), /确认卡片为准/, `应拦截：${fake}`);
  }
});

test('普通回复不被误伤', () => {
  const plain = '成都在12月有雨后转晴，建议带件外套。Day1 大熊猫基地。';
  assert.equal(strip(plain), plain, '没有写操作措辞时原文不动');
});

test('前端 renderRich 支持 Markdown 标题', () => {
  const src = readFrontendSource();
  assert.match(src, /markdown|Markdown/, '应有 Markdown 标题处理');
  assert.match(src, /md-heading/, '应渲染成 md-heading 样式');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  assert.match(css, /\.md-heading/, '应有对应样式');
});
