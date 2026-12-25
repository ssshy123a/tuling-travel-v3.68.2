const { readFrontendSource } = require('./helpers/frontend-source');
// 返回结构契约：每条响应都必须带前端要读的字段
//
// 截图里的崩溃：助手提议后用户回「需要」，页面显示
// 「出错了：Cannot read properties of undefined (reading 'map')」。
//
// 根因不是前端写错，是后端两条提前返回的分支把字段写成了 trace，
// 而前端读的是 toolTrace。字段名不一致 → undefined → .map() 崩溃。
//
// 这类问题单元测试很难覆盖（因为分支多、字段多），但可以立一条契约：
// **handleChat 的任何返回路径，都必须带上前端依赖的字段。**
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-contract-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const db = require('../server/db');

/** 前端 renderDebugTools / renderDebugRefs 会直接读的字段 */
const REQUIRED_ARRAY_FIELDS = ['toolTrace', 'knowledgeRefs'];

function assertContract(r, label) {
  assert.ok(r && typeof r === 'object', `${label}：没有返回对象`);
  assert.ok(typeof r.reply === 'string' && r.reply.length, `${label}：reply 为空`);
  for (const field of REQUIRED_ARRAY_FIELDS) {
    assert.ok(
      Array.isArray(r[field]),
      `${label}：${field} 必须是数组，实际 ${typeof r[field]}——`
      + '前端会直接对它调用 .map()，缺失就崩',
    );
  }
  // 常见的写错方式：把 toolTrace 写成 trace
  assert.equal(r.trace, undefined, `${label}：不该有 trace 字段，应为 toolTrace`);
}

async function fresh() {
  const r = await agent.handleChat('我想去成都玩3天，预算5000，喜欢美食', 1, null, {});
  return r.conversationId;
}

function setPending(cid, offer) {
  db.run(
    'INSERT INTO conversation_state (conversation_id, pending_action, updated_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(conversation_id) DO UPDATE SET pending_action = excluded.pending_action',
    cid, JSON.stringify(offer), new Date().toISOString(),
  );
}

test('正常规划路径符合返回契约', async () => {
  const r = await agent.handleChat('我想去成都玩3天，预算5000', 1, null, {});
  assertContract(r, '规划');
});

test('拒绝提议的路径符合返回契约', async () => {
  const cid = await fresh();
  setPending(cid, { label: '推荐美食', message: '推荐几个高性价比的美食' });
  const r = await agent.handleChat('不需要', 1, cid, {});
  assert.equal(r.action, 'offer_declined');
  assertContract(r, '拒绝提议');
});

test('答应做不到的提议，路径符合返回契约', async () => {
  const cid = await fresh();
  setPending(cid, { label: '导出成文件', message: null, unsupported: true });
  const r = await agent.handleChat('需要', 1, cid, {});
  assert.equal(r.action, 'offer_unsupported');
  assertContract(r, '做不到的提议');
});

test('答应能做的提议，路径符合返回契约', async () => {
  const cid = await fresh();
  setPending(cid, { label: '推荐美食', message: '推荐几个高性价比的美食' });
  const r = await agent.handleChat('需要', 1, cid, {});
  assertContract(r, '答应提议');
});

test('非法日期拦截路径符合返回契约', async () => {
  const cid = await fresh();
  const r = await agent.handleChat('12月32日去成都', 1, cid, {});
  assert.equal(r.action, 'invalid_date');
  assertContract(r, '日期拦截');
});

test('非法天数拦截路径符合返回契约', async () => {
  const cid = await fresh();
  const r = await agent.handleChat('去成都玩100天', 1, cid, {});
  assert.equal(r.action, 'invalid_days');
  assertContract(r, '天数拦截');
});

test('知识检索路径符合返回契约', async () => {
  const cid = await fresh();
  const r = await agent.handleChat('推荐几个高性价比的美食', 1, cid, {});
  assertContract(r, '知识检索');
});

test('超范围请求路径符合返回契约', async () => {
  const r = await agent.handleChat('帮我写一段python代码', 1, null, {});
  assert.equal(r.action, 'out_of_scope');
  assertContract(r, '超范围');
});

test('无法识别路径符合返回契约', async () => {
  const r = await agent.handleChat('蓝色的大象在跳舞', 1, null, {});
  assertContract(r, '无法识别');
});

test('取消保存路径符合返回契约', async () => {
  const cid = await fresh();
  const r = await agent.handleChat('算了不保存了', 1, cid, {});
  assertContract(r, '取消保存');
});

test('前端不直接对可能缺失的字段调 .map()', () => {
  // 静态检查：doneData.xxx.map( 这种写法必须是 doneData.xxx 已被保证为数组，
  // 否则要写成 (doneData.xxx || []).map( 或先用 Array.isArray 判定。
  const src = readFrontendSource();
  const offenders = [];
  src.split('\n').forEach((line, i) => {
    if (/^\s*\/\//.test(line)) return;
    const m = line.match(/done(?:Data)?\.(\w+)\.map\(/);
    if (m && !/\|\|\s*\[\]/.test(line) && !/Array\.isArray/.test(line)) {
      offenders.push(`frontend:${i + 1} doneData.${m[1]}.map(...)`);
    }
  });
  assert.deepEqual(offenders, [], `这些位置可能崩在 undefined.map()：\n${offenders.join('\n')}`);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
