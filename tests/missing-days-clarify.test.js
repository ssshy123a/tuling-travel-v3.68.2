// T14 / D11（Q1=A：缺天数强制澄清）
//
// 目标：
// 1) 「我想去成都玩」→ needClarify=true，追问天数，workbench.days == null，不默认 1 天建稿；
// 2) 补一句「3天」→ 沿用地名（pending 槽位），days=3 成稿；
// 3) 只给出发日缺天数 → 同样先追问，补天数后日期/天数补齐；
// 4) 明确天数（3天）或明确区间（1月10日到1月12日）不受影响；
// 5) 先缺目的地再缺天数 → 依次追问，补齐后成稿。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-missingdays-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '', 'utf8');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const agent = require('../server/agent');

test('缺天数（Q1=A）：我想去成都玩 → 追问天数、不默认 1 天；补「3天」→ days=3', async () => {
  const uid = 9601;
  let r = await agent.handleChat('我想去成都玩', uid, null, {});
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.needClarify, true, '缺天数应强制澄清');
  assert.equal(r.action, 'clarify');
  assert.match(String(r.reply), /几天/, `应追问玩几天：${r.reply}`);
  assert.equal(r.workbench.days, null, `澄清轮 workbench.days 应为 null，实际 ${r.workbench.days}`);
  assert.equal(r.draft, null, '澄清轮不应生成 1 天草稿');
  const cid = r.conversationId;

  r = await agent.handleChat('3天', uid, cid, {});
  assert.equal(r.needClarify, false, '补了天数后不再澄清');
  assert.equal(r.workbench.destination, '成都', '应沿用地名（pending 槽位）');
  assert.equal(r.workbench.days, 3, '补「3天」后 days=3');
  assert.equal((r.workbench.itinerary || []).length, 3, '行程表应按 3 天生成');
});

test('缺天数 + 只给出发日：2027年1月10日去成都 → 先追问；补「3天」后日期/天数补齐', async () => {
  const uid = 9602;
  let r = await agent.handleChat('2027年1月10日去成都', uid, null, {});
  assert.equal(r.needClarify, true, '只给出发日没说天数 → 先追问天数');
  assert.match(String(r.reply), /几天/);
  assert.equal(r.workbench.days, null);
  r = await agent.handleChat('3天', uid, r.conversationId, {});
  assert.equal(r.workbench.days, 3);
  assert.equal(r.workbench.startDate, '2027-01-10', '出发日应保留');
  assert.equal(r.workbench.endDate, '2027-01-12', '结束日按 3 天补齐');
});

test('明确天数 / 明确区间不受影响（不追问）', async () => {
  let r = await agent.handleChat('我想去成都玩3天', 9603, null, {});
  assert.equal(r.needClarify, false);
  assert.equal(r.workbench.days, 3);

  r = await agent.handleChat('2027年1月10日到1月12日去西安', 9604, null, {});
  assert.equal(r.needClarify, false, '明确起止区间应直接成稿');
  assert.equal(r.workbench.days, 3);
});

test('先缺目的地再缺天数：帮我规划一下 → 成都 → 3天', async () => {
  const uid = 9605;
  let r = await agent.handleChat('帮我规划一下', uid, null, {});
  assert.equal(r.needClarify, true);
  const cid = r.conversationId;
  r = await agent.handleChat('成都', uid, cid, {});
  assert.equal(r.needClarify, true, '补了目的地但没天数 → 继续追问天数');
  assert.match(String(r.reply), /几天/);
  assert.equal(r.workbench.days, null);
  r = await agent.handleChat('3天', uid, cid, {});
  assert.equal(r.needClarify, false);
  assert.equal(r.workbench.destination, '成都');
  assert.equal(r.workbench.days, 3);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
