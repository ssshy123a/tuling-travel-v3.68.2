// B4-T2：原 save_trip 分支静态接线测试（saveDraft/effectiveDraft 变量与 prepare_save 参数正则）已移除；
// 调整后保存行为由本文件下方「行为回归：保存后同会话调整再保存…」覆盖。
// 剩余「composeReply：draftWritten=false 提示词规则」静态断言为提示词契约例外，见治理文档。
// 调整行程后点「保存行程」却说"已保存过"——两种潜在成因的防御
//
// 截图：助手建议"点击确认保存以同步最新安排"，用户点「保存行程」，
// 系统回「这份行程已经保存过了（#6 成都·3天）」——用户刚调整的2天变更丢了。
//
// 防御1（save_trip）：草稿为空但 effectiveDraft 与最近保存行程不同 → 有未保存变更，
//        用 effectiveDraft 发起保存，而不是说"已保存过"。
// 防御2（composeReply）：draftWritten=false 时，提示词强制只能用"建议改成X"，
//        不许说"已调整/调整后行程"——避免用户误以为已改好。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const S = (p) => fs.readFileSync(path.join(__dirname, '..', 'server', p), 'utf8');

test('composeReply：draftWritten=false 的提示词规则存在', () => {
  const src = S('agent.js');
  assert.match(src, /draftWritten: Boolean\(replyDraft\)/, 'facts 应按本轮将写入的最新草稿标记 draftWritten');
  assert.match(src, /facts && facts\.draftWritten === false/, '提示词应按 draftWritten 分支');
  assert.match(src, /绝不可以说「已调整」/, '应禁止未写入时声称已调整');
});

test('行为回归：保存后同会话调整再保存，确认卡片是调整后的天数', async () => {
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'tuling-save3-'));
  process.env.ENV_PATH = path.join(tmp, 'env');
  fs.writeFileSync(process.env.ENV_PATH, '');
  process.env.DATA_DIR = tmp;
  const agent = require('../server/agent');
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('我想去成都玩3天，12月25日出发，预算5000');
  let r = await run('保存行程');
  await agent.confirm(r.confirmation.token, 'accept');
  // 保存后草稿清空，再说提前返程
  r = await run('我定错机票了，要提前一天返程');
  assert.equal(r.workbench.days, 2);
  // T13/BE-4：基于刚保存行程建的是完整草稿（不能只有天数、缺口的地/日期）
  assert.equal(r.workbench.hasDraft, true, `hasDraft=${r.workbench.hasDraft}`);
  assert.equal(r.workbench.destination, '成都', `destination=${r.workbench.destination}`);
  assert.equal(r.workbench.startDate, '2026-12-25');
  assert.equal(r.workbench.endDate, '2026-12-26');
  assert.ok(r.draft && r.draft.savedTripId, `savedTripId=${r.draft && r.draft.savedTripId}`);
  const save = await run('保存行程');
  assert.equal(save.action, 'awaiting_confirmation', '应弹确认卡片，不说已保存过');
  assert.match(save.confirmation.summary, /2 天/);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* 数据库文件占用，忽略 */ }
});
