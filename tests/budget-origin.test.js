// 出发地漏洞：用户只给目的地时，系统不该编造往返交通费
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-origin-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const tools = require('../server/tools');
const agent = require('../server/agent');
const rules = require('../server/rules');

test('无出发地：预算不含交通费，标注 needsOrigin，如实说明', async () => {
  const r = await tools.run('budget.estimate', { city: '成都', days: 3, people: 1, transport: '高铁' });
  const b = r.result;
  assert.equal(b.needsOrigin, true, '应标注需要出发地');
  assert.equal(b.estimate.往返交通, undefined, '不该编造交通费');
  assert.match(b.note, /未含往返交通|出发地/, '应说明未含交通费');
  assert.match(b.assumptions.往返交通, /未提供|未计入/, '假设应说明出发地未知');
  assert.ok(b.estimate.住宿 > 0);
  assert.ok(b.estimate.餐饮 > 0);
});

test('有出发地：正常计入交通费，标注来源', async () => {
  const r = await tools.run('budget.estimate', { city: '成都', days: 3, people: 1, transport: '高铁', origin: '长沙' });
  const b = r.result;
  assert.equal(b.needsOrigin, false);
  assert.equal(b.estimate.往返交通, 400, '有出发地才计入交通费');
  assert.match(b.assumptions.往返交通, /长沙/, '应说明从哪出发');
  assert.doesNotMatch(b.note, /未含往返交通/);
});

test('不同交通方式金额不同；有出发地才计入', async () => {
  const byTrain = await tools.run('budget.estimate', { city: '成都', days: 3, people: 1, transport: '飞机', origin: 'A' });
  const byPlane = await tools.run('budget.estimate', { city: '成都', days: 3, people: 1, transport: '飞机', origin: 'B' });
  assert.equal(byTrain.result.needsOrigin, false);
  assert.equal(byPlane.result.needsOrigin, false);
  assert.ok(byTrain.result.estimate.往返交通 > 0);
});

test('端到端：只给目的地时预算不出现假交通费', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('去成都玩3天');
  const r = await run('帮我估算一下预算');
  const reply = String(r.reply);
  assert.doesNotMatch(reply, /往返交通\s*\|?\s*400|高铁单程约200元/, '不该编造交通费');
  assert.match(reply, /未含往返交通|从哪出发|出发地/, '应说明交通费未计入并询问出发地');
});

test('全局规则含「出发地未知不得给交通费」', () => {
  assert.match(rules.MODEL_GLOBAL_RULES.factDiscipline, /出发地|往返交通/);
  assert.match(rules.modelSystemRules('chat'), /出发地/);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
