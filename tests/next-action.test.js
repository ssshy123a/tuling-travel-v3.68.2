const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-next-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');

test('建议话术里的旧天数会被本轮最新天数替换', () => {
  const action = { key: 'packing', label: '行李清单', message: '请根据杭州3天行程（12月19-21日）生成行李清单' };
  const fixed = agent.refreshNextContext(action, { destination: '杭州', days: 4 });
  assert.ok(fixed.message.includes('4天'), fixed.message);
  assert.ok(!fixed.message.includes('杭州3天'), fixed.message);
});

test('建议没提目的地时补上，便于一键执行接住上下文', () => {
  const action = { key: 'packing', label: '行李清单', message: '帮我列一下要带什么' };
  const fixed = agent.refreshNextContext(action, { destination: '成都', days: 3 });
  assert.ok(fixed.message.includes('成都'), fixed.message);
});

test('话术已正确时不做无意义改写', () => {
  const action = { key: 'packing', label: '行李清单', message: '帮我列一下去成都3天要带什么' };
  const fixed = agent.refreshNextContext(action, { destination: '成都', days: 3 });
  assert.equal(fixed.message, action.message);
});

test('没有草稿或没有 message 时原样返回', () => {
  const action = { key: 'source', label: '提供线索', message: '我想去旅行' };
  assert.deepEqual(agent.refreshNextContext(action, null), action);
  assert.equal(agent.refreshNextContext(null, { destination: '成都' }), null);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
