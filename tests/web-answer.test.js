// 静态断言保留说明（分类：安全接线）：保护 isTravelFactQuestion 判定与保守回退的调用接线（旅游事实先查再答、保存/导出类不走联网）；判定逻辑本身由同文件行为测试覆盖。
// 旅行事实问答：能答就答，并强制标注信息来源
//
// 用户需求：旅行相关问题（门票/美食/风俗/怎么玩）如果 model 能回答，
// 就回答并给出信息来源。但当前环境通用搜索端点不可达，所以用
// 「内置知识库 + 模型内置知识」回答，来源由代码/提示词强制标注，
// 绝不让模型谎称"已联网查询"。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-webqa-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const tools = require('../server/tools');
const agent = require('../server/agent');
const rules = require('../server/rules');

test('能力清单覆盖 web.answer 工具', () => {
  assert.ok(rules.CAPABILITIES.some((c) => c.tool === 'web.answer'), '应有旅行知识问答能力');
});

test('web.answer 离线模式：只用内置资料，不编造', async () => {
  const r = await tools.run('web.answer', { question: '大熊猫基地门票多少钱', hints: [] });
  // tools.run 成功时返回 {result, latencyMs, tool}（无 ok 字段）
  assert.ok(r.result, '应有结果');
  const b = r.result;
  assert.equal(b.answer, '', '无资料时不编造答案');
  assert.deepEqual(b.sources, []);
  assert.match(b.note, /离线|配置大模型/);
});

test('web.answer 离线模式：有资料时给出资料并标来源', async () => {
  const hints = [{ title: '成都攻略', snippet: '熊猫基地建议早到', source: '内置攻略库' }];
  const r = await tools.run('web.answer', { question: '熊猫基地', city: '成都', hints });
  const b = r.result;
  assert.match(b.answer, /熊猫基地建议早到/);
  assert.equal(b.sources[0].type, '内置知识库');
});

test('全局规则禁止模型谎称联网、要求标注来源', () => {
  const f = rules.MODEL_GLOBAL_RULES.factDiscipline;
  assert.match(f, /不要说.*联网|没有联网/);
  assert.match(f, /核实/);
});

test('事实问答判定：门票/美食/风俗算，操作类不算', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'agent.js'), 'utf8');
  assert.match(src, /function isTravelFactQuestion/);
  assert.match(src, /门票\|多少钱\|票价/);
  assert.match(src, /保存\|导出\|日历\|提醒\|行李/);
});

test('聊天级：门票事实问句走知识/web.answer，不写草稿、不回“已更新行程”', async () => {
  const r = await agent.handleChat('成都熊猫基地门票多少钱', 1, null, {});
  assert.notEqual(r.action, 'slot_updated', `action=${r.action}`);
  assert.ok(!/已更新行程/.test(r.reply || ''), String(r.reply).slice(0, 120));
  assert.equal(r.draft, null, '不应写草稿');
  assert.equal(r.workbench.hasDraft, false);
  assert.equal(r.workbench.destination, null);
  assert.ok(String(r.reply || '').trim().length > 10, '应有实质回复');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
