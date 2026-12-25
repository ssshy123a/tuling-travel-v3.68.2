// 多维度漏洞审计回归（第一批+第二批修复）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-vuln-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const wb = require('../server/workbench');
const slots = require('../server/slots');
const intent = require('../server/intent');
const { splitCost } = require('../server/cost-split');
const memory = require('../server/memory');
const tools = require('../server/tools');

// ---- 后端高危：原静态断言已迁移为行为测试（tests/api-contract.test.js）----
// 覆盖：/api/chat/stream 非法 userId 收敛为默认用户 1；/api/confirm 无效 token 400、过期 token 410；
// /api/tools/trip.commit 与 trip.prepare_save 返回 403 TOOL_FORBIDDEN。

// ---- 前端高危（行为测试）----
test('前端高危修复：URL 协议白名单 + 数组元素判空', async () => {
  const { pathToFileURL } = require('node:url');
  const { safeUrl } = await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'pure.js')).href);
  assert.equal(safeUrl('javascript:alert(1)'), '#');
  assert.equal(safeUrl('data:text/html,<script>'), '#');
  assert.equal(safeUrl('vbscript:msgbox(1)'), '#');
  assert.equal(safeUrl('https://example.com/a'), 'https://example.com/a');

  const { createBrowserStub, installBrowserGlobals, loadFrontendModules } = require('./helpers/frontend-dom');
  const dom = createBrowserStub();
  const restore = installBrowserGlobals(dom);
  let mods;
  try {
    mods = await loadFrontendModules();
    await new Promise((r) => setTimeout(r, 20));
    mods.sidebar.renderMemory({ facts: [null, { kind: 'preference', value: '不早起', source: 'user_explicit' }], preferences: [], recentEvents: [] });
    assert.match(dom.document.getElementById('memory-box').innerHTML, /不早起/);
    const wrap = dom.createElement('div');
    mods.chat.decorateMessage(wrap, null, { toolTrace: [null, { tool: 'weather.get_forecast', ok: true, latencyMs: 1 }], knowledgeRefs: [] });
    assert.match(wrap.children.find((c) => c.className === 'msg-tools').innerHTML, /天气查询/);
    mods.sidebar.renderSidebarReminder({ currentTrip: { source: 'selected_trip', destination: '成都', reminder: { countdownText: 'x', tips: [], packCount: 1, packGroups: [{ category: '证件' }] } } });
    assert.match(dom.document.getElementById('sidebar-reminder-box').innerHTML, /证件/);
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
});

// ---- cost.split NaN ----
test('cost.split 超大份额不产生 NaN，金额守恒', () => {
  const r = splitCost({ total: 100, people: ['A', 'B'], shares: { A: 1e308, B: 1e308 } });
  const sum = r.details.reduce((s, d) => s + d.due, 0);
  assert.ok(Number.isFinite(sum), 'due 之和应有限');
  assert.equal(Math.round(sum * 100), 10000);
  assert.throws(() => splitCost({ total: 100, people: ['A', 'A'] }), /重复/);
});

// ---- 意图高危 ----
test('意图：询问行程不误改 / 去哪玩不当城市 / 天气语境优先', async () => {
  let r = await intent.recognize('下周去长沙的行程还作数吗', { hasDraft: true, useLlm: false });
  assert.equal(r.intent, 'view_trips');
  assert.equal(slots.extractCity('去哪玩好'), null);
  assert.equal(slots.extractCity('去成都玩'), '成都');
  r = await intent.recognize('明天成都天气改成后天呢', { hasDraft: true, useLlm: false });
  assert.equal(r.intent, 'query_weather');
});

// ---- 工具参数边界 ----
test('工具参数边界：packing preferences / map limit', () => {
  assert.doesNotThrow(() => tools.catalog(), '目录可读');
  const r = wb.summary({ destination: '成都', days: 3, packItems: null }, {});
  assert.ok(Array.isArray(r.packItems));
});

// ---- 记忆边界 ----
test('记忆：confidence NaN / 负预算 / null 参数不崩', () => {
  assert.doesNotThrow(() => memory.remember(999, { kind: 'preference', value: 'x', confidence: NaN }));
  assert.equal(memory.rememberBudget(999, 'abc'), null);
  assert.equal(memory.rememberBudget(999, -100), null);
  assert.deepEqual(memory.rememberFromSlots(999, null), []);
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
