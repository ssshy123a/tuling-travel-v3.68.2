// B4-T2：原「交叉一致性信号」静态源码匹配测试已移除（B3-T3 遗留 suspect）。
// 行为覆盖：换城市清票/预算一致性（本文件下方用例）、删除草稿 chat vs GET（D8）、
// 规划/调整/保存后 chat 与 GET workbench 一致（A3c，本文件）；不再锁内部变量/参数名。
// 交叉测试发现的"回复与工作台不一致"问题
//
// 交叉测试（乱序功能组合 + 票据 + 跨会话）发现三个前后端不一致：
//   1. 换城市后回复引用已清空的车次 G1012（ticketCleared 信号）
//   2. 回复把估算金额当用户预算（budgetLimit 分开传）
//   3. 跨会话有多条同城行程时，模型挑旧的（12-27）当"原计划返程日"
//
// 修法：让上下文与工作台同源——显式传 draft/otherTrips 给 composeReply，
// 并在 facts/提示词里给出权威日期与清理信号。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-crossfix-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');

async function convo(script, mkCb) {
  let cid = null;
  const out = [];
  for (const m of script) {
    const r = await agent.handleChat(m, 1, cid, {});
    if (r.conversationId) cid = r.conversationId;
    out.push(r);
  }
  return out;
}

test('换城市清票后，回复不再引用已清空的车次', async () => {
  const out = await convo([
    '我想去成都玩3天，12月25日出发，预算5000，2个人',
    'G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元',
    '算了还是去重庆吧',
  ]);
  const r = out[2];
  assert.equal(r.workbench.ticketCode, null, '后端票应清空');
  assert.doesNotMatch(String(r.reply), /G1012/, '回复不该复述已清空车次');
  assert.match(String(r.reply), /5000/, '预算应与草稿一致');
});

test('删除草稿：聊天响应 workbench 与即时 GET 关键字段一致（D8）', async () => {
  const db = require('../server/db');
  const { createServer } = require('../server/index');
  db.open();
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const uid = 9102;
    const post = async (message, conversationId) => {
      const res = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, userId: uid, ...(conversationId ? { conversationId } : {}) }),
      });
      return res.json();
    };
    const plan = await post('我想去成都玩3天，12月25日出发，预算5000');
    const cid = plan.conversationId;
    assert.equal(plan.workbench.days, 3);
    const del = await post('删除草稿', cid);
    assert.equal(del.action, 'draft_deleted');
    assert.match(String(del.reply), /草稿已删除/);

    const got = await (await fetch(`${base}/api/workbench?userId=${uid}&conversationId=${cid}`)).json();
    for (const k of ['hasDraft', 'destination', 'days', 'startDate', 'endDate', 'completed', 'total']) {
      assert.deepEqual(del.workbench[k], got[k], `字段 ${k}：chat=${JSON.stringify(del.workbench[k])} get=${JSON.stringify(got[k])}`);
    }
    assert.equal(del.workbench.currentTrip && del.workbench.currentTrip.source, got.currentTrip && got.currentTrip.source,
      `currentTrip.source：chat=${JSON.stringify(del.workbench.currentTrip && del.workbench.currentTrip.source)} get=${JSON.stringify(got.currentTrip && got.currentTrip.source)}`);
    assert.deepEqual(del.workbench.currentTrip && del.workbench.currentTrip.tripId, got.currentTrip && got.currentTrip.tripId);
    assert.deepEqual(
      (del.workbench.lastChange && del.workbench.lastChange.changed) || [],
      (got.lastChange && got.lastChange.changed) || [],
      'lastChange.changed 应一致',
    );
    assert.equal(del.workbench.hasDraft, false);
    assert.equal(del.workbench.destination, null);
    assert.equal(del.workbench.days, null);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('A3c：状态一致性契约 —— chat 响应 workbench 与 GET /api/workbench 关键字段一致（规划/调整/保存后）', async () => {
  const db = require('../server/db');
  const { createServer } = require('../server/index');
  const agent = require('../server/agent');
  db.open();
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const uid = 9201;
    const post = async (message, conversationId) => {
      const res = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, userId: uid, ...(conversationId ? { conversationId } : {}) }),
      });
      return res.json();
    };
    const getWb = async (cid) => (await fetch(`${base}/api/workbench?userId=${uid}&conversationId=${cid}`)).json();
    const compare = async (chatRes, label) => {
      const got = await getWb(chatRes.conversationId);
      const cw = chatRes.workbench || {};
      for (const k of ['hasDraft', 'destination', 'days', 'startDate', 'endDate', 'completed', 'total']) {
        assert.deepEqual(cw[k] ?? null, got[k] ?? null, `${label} 字段 ${k}：chat=${JSON.stringify(cw[k])} get=${JSON.stringify(got[k])}`);
      }
      const cs = (cw.stages || []).find((s) => s.key === 'saved');
      const gs = (got.stages || []).find((s) => s.key === 'saved');
      assert.equal(Boolean(cs && cs.done), Boolean(gs && gs.done), `${label} saved.done 应一致`);
      assert.deepEqual(
        (cw.lastChange && cw.lastChange.changed) || [],
        (got.lastChange && got.lastChange.changed) || [],
        `${label} lastChange.changed 应一致`,
      );
      assert.equal(cw.currentTrip && cw.currentTrip.source, got.currentTrip && got.currentTrip.source, `${label} currentTrip.source`);
      assert.deepEqual(cw.currentTrip && cw.currentTrip.tripId, got.currentTrip && got.currentTrip.tripId, `${label} currentTrip.tripId`);
      return { cw, got };
    };

    // 1) 规划
    let r = await post('我想去成都玩3天，12月25日出发，预算5000');
    assert.equal(r.workbench.hasDraft, true);
    assert.equal(r.workbench.destination, '成都');
    assert.equal(r.workbench.days, 3);
    await compare(r, '规划');
    const cid = r.conversationId;

    // 2) 调整（预算）
    r = await post('预算改成8000', cid);
    await compare(r, '调整');

    // 3) 保存后（accept 落库；再聊一句看 workbench 与 GET 一致）
    r = await post('保存行程', cid);
    assert.ok(r.confirmation && r.confirmation.token, '应返回确认 token');
    const done = await agent.confirm(r.confirmation.token, 'accept', uid);
    assert.equal(done.decision, 'accepted');
    r = await post('你好', cid);
    const { cw, got } = await compare(r, '保存后');
    assert.equal(Boolean((cw.stages || []).find((s) => s.key === 'saved' && s.done)), true, 'chat saved.done 应为 true');
    assert.equal(Boolean((got.stages || []).find((s) => s.key === 'saved' && s.done)), true, 'GET saved.done 应为 true');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
