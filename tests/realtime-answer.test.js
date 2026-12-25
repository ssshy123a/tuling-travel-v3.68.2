// 实时信息问句要"有用 + 诚实"，不要生硬拒答
//
// 截图问题：用户问「大熊猫基地明天开门吗」，系统回「这个我帮不上忙——…」
// 加 13 项能力清单。但知识库里明明有「熊猫基地建议早上开园就到」这类
// 稳定经验，系统却不查就拒答，用户什么有用信息都没拿到。
//
// 实时信息（开门吗/排队多久/要预约吗）和「写代码/订票」不是一类：
// 前者是"听懂了但查不到当天状态"，应该给出已知经验 + 诚实说明 + 核实渠道；
// 后者才是真正的能力边界，明确拒绝。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-realtime-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const rules = require('../server/rules');

test('实时问句：给出有用信息，不说"帮不上忙"、不列能力清单', async () => {
  const r = await agent.handleChat('大熊猫基地明天开门吗', 1, null, {});
  const reply = String(r.reply);
  assert.equal(r.action, 'realtime_unknown', '应走实时信息专用分支');
  assert.doesNotMatch(reply, /帮不上忙/, '不该生硬拒答');
  assert.doesNotMatch(reply, /我能做的是这些/, '不该甩能力清单');
  assert.match(reply, /查不到|核实|官方/, '应说明实时状态查不到并给渠道');
});

test('实时问句：用上知识库里的稳定经验', async () => {
  const r = await agent.handleChat('大熊猫基地明天开门吗', 1, null, {});
  assert.ok((r.knowledgeRefs || []).length > 0, '应检索知识库');
  // 知识库里有「建议早上开园就到、上午更活跃」
  assert.match(String(r.reply), /早上开园|上午更活跃|早到/);
});

test('多种实时问法都不生硬拒答', async () => {
  for (const m of ['排队要多久', '需要预约吗', '那家店周二休息吗', '有停车场吗']) {
    const r = await agent.handleChat(m, 1, null, {});
    assert.doesNotMatch(String(r.reply), /帮不上忙|我能做的是这些/, `「${m}」不该拒答`);
  }
});

test('真正超范围（写代码）仍明确拒绝', async () => {
  const r = await agent.handleChat('帮我写一段python代码', 1, null, {});
  assert.equal(r.action, 'out_of_scope');
  assert.match(String(r.reply), /帮不上忙|不写代码/);
});

test('realtime 规则数据完整（reply + alternative）', () => {
  const hit = rules.isOutOfScope('明天开门吗');
  assert.ok(hit);
  assert.equal(hit.limit.key, 'realtime');
  assert.ok(hit.reply && hit.alternative);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
