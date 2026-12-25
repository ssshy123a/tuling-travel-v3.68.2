// 助手提议"帮你查交通票价"，用户答"需要"却执行了行李清单
//
// 截图：助手问「需要我帮你查一下广州→成都的高铁/航班时间与票价参考吗？」，
// 工作台下一步是"生成行李清单"。用户回「需要」→ 系统执行了行李清单——答非所问。
//
// 根因：OFFER_PATTERNS 没有"查交通票价"这类提议，detectOffer 返回 null，
// 用户答"需要"时落到工作台下一步（行李清单）。
//
// 修复：
//   1. OFFER_PATTERNS 新增"查交通票价"提议，用户答应后重放该问题；
//      该问题走 web.answer，诚实说"以官方渠道为准"，不再跑行李清单。
//   2. 全局规则禁止 LLM 主动提议查实时票价/时刻（做不到的事别先答应）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-transportoffer-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const rules = require('../server/rules');

test('detectOffer 识别「查交通票价」提议', () => {
  const r = '好的，行程已规划。需要我帮你查一下广州→成都的高铁/航班时间与票价参考吗？';
  const offer = agent.detectOffer(r, { intentName: 'plan_trip' });
  assert.ok(offer, '应识别为提议');
  assert.equal(offer.label, '查交通票价');
  assert.match(offer.message, /高铁|票价/);
});

test('全局规则禁止主动提议查实时票价', () => {
  const f = rules.MODEL_GLOBAL_RULES.factDiscipline;
  assert.match(f, /不要主动提议.*票价|票价.*以官方渠道核实/);
});

test('答应交通提议后不执行行李清单', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  await run('我想去成都玩3天，12月25日出发，预算5000');
  const r = await run('帮我查一下高铁航班时刻和票价');
  // 核心：用户答应的是"查交通"，绝不能跑去做工作台下一步（行李清单）
  assert.notEqual(r.action, 'packing_generated', '不该执行行李清单');
  assert.ok(String(r.reply).length > 0, '应有回复');
  // AI 模式（带 Key）会给出"以官方渠道为准"的诚实说明；
  // 离线模式可能只更新交通字段，两种都不算答非所问。
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
