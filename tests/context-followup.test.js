// 上下文接续：助手问完，用户回「需要」，系统要能接上
//
// 截图里的问题：助手问「需要我帮你把这2060元花得值，推荐几个高性价比美食吗？」，
// 用户回「需要」，系统却说「抱歉，我暂时没太理解这句话」——助手自己问完又不认账。
//
// 「需要」这种短句单独看没有任何语义，必须结合上一轮的提议才能理解。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-ctx-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const db = require('../server/db');

const { detectOffer } = agent;

/** 建一个会话并手工写入「上一轮提议过某动作」的状态 */
async function withOffer(offer = { label: '推荐美食', message: '推荐几个高性价比的美食' }) {
  const r = await agent.handleChat('我想去成都玩3天，预算5000，喜欢美食', 1, null, {});
  const cid = r.conversationId;
  db.run(
    'INSERT INTO conversation_state (conversation_id, pending_action, updated_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(conversation_id) DO UPDATE SET pending_action = excluded.pending_action',
    cid, JSON.stringify(offer), new Date().toISOString(),
  );
  return cid;
}

test('提议识别：截图里的原句能识别出「推荐美食」', () => {
  const offer = detectOffer('需要我帮你把这2060元花得值，推荐几个高性价比美食或体验吗？', {});
  assert.ok(offer, '应识别出提议');
  assert.equal(offer.label, '推荐美食');
  assert.match(offer.message, /美食/);
});

test('提议识别：各类提议都能认', () => {
  const cases = [
    ['需要我帮你推荐几个高性价比的美食吗？', '推荐美食'],
    ['要不要我再帮你列个行李清单？', '列行李清单'],
    ['需要我做个出发提醒吗？', '做出发提醒'],
    ['需要我把行程导出到日历吗？', '导出日历'],
    ['需要我帮你估算一下预算吗？', '估算预算'],
  ];
  for (const [text, label] of cases) {
    const o = detectOffer(text, {});
    assert.ok(o, `${text} 应识别出提议`);
    assert.equal(o.label, label, text);
  }
});

test('提议识别：需要用户给信息的追问不算可确认动作', () => {
  // 「你想去哪些城市？」是在等用户填信息，不是「我帮你做某事」
  assert.equal(detectOffer('你想去哪些城市？', {}), null);
  assert.equal(detectOffer('还需要补充什么信息吗？', {}), null);
  assert.equal(detectOffer('行程已经更新好了。', {}), null, '没有问号不算提议');
});

test('提议识别：工作台「下一步」也算提议', () => {
  const o = detectOffer('--- 行程工作台 3/7 步已完成。下一步：生成行李清单（直接回复「帮我列一下」即可）', {});
  assert.ok(o, '应识别出下一步');
  assert.equal(o.label, '列行李清单');
  assert.equal(o.message, '帮我列个行李清单');
});

test('简短肯定：8 种说法都能接住', async () => {
  for (const ans of ['需要', '要', '好的', '可以', '嗯', '行', '来吧', '推荐吧']) {
    const cid = await withOffer();
    const r = await agent.handleChat(ans, 1, cid, {});
    assert.notEqual(r.intent, 'unknown', `「${ans}」不该是 unknown`);
    assert.doesNotMatch(r.reply, /没太理解/, `「${ans}」不该回「没太理解」`);
  }
});

test('简短拒绝：明确回「先不弄了」', async () => {
  const cid = await withOffer();
  const r = await agent.handleChat('不需要', 1, cid, {});
  assert.equal(r.action, 'offer_declined');
  assert.match(r.reply, /先不弄/);
});

test('不误吞复合意图：带新信息的回答照常处理', async () => {
  const cases = [
    ['好的，顺便帮我改一下预算成8000', 'adjust_trip'],
    ['需要加一个人', 'plan_trip'],
    ['可以改成4天吗', 'adjust_trip'],
    ['行，那去重庆吧', 'adjust_trip'],
  ];
  for (const [msg, expected] of cases) {
    const cid = await withOffer();
    const r = await agent.handleChat(msg, 1, cid, {});
    assert.equal(r.intent, expected, `「${msg}」应识别为 ${expected}，实际 ${r.intent}`);
  }
});

test('没有待确认动作时，「需要」不会被当成提议', async () => {
  const r = await agent.handleChat('我想去成都玩3天', 1, null, {});
  const r2 = await agent.handleChat('需要', 1, r.conversationId, {});
  // 这时没有 pendingAction（或已被新一轮覆盖），不该崩、也不该乱执行
  assert.ok(r2.reply, '应有回复');
});

test('提议语句本身能被识别（重放路径要能走通）', async () => {
  // knowledge_search 是 agent 层的工具意图，不在 intent.recognize 的意图表里，
  // 所以这里断言 handleChat 的结果，而不是 recognize 的结果。
  const r = await agent.handleChat('推荐几个高性价比的美食', 1, null, {});
  assert.notEqual(r.intent, 'unknown', '「推荐几个高性价比的美食」不该是 unknown');
  assert.match(r.reply, /攻略|美食|餐厅|推荐/, '应给出美食或攻略内容');
});

test('语气词前缀的换城市说法能识别', async () => {
  const intent = require('../server/intent');
  for (const t of ['行，那去重庆吧', '行那去重庆吧', '那去重庆吧', '好，那就去西安']) {
    const r = await intent.recognize(t, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, 'adjust_trip', `${t} → ${r.intent}`);
  }
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
