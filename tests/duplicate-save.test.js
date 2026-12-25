// 重复保存防护：同一会话旧确认 token 自动失效
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-dupsave-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const tools = require('../server/tools');

test('同一会话重复保存，旧确认 token 被 superseded', async () => {
  const st = { cid: null };
  const run = async (m) => { const r = await agent.handleChat(m, 1, st.cid, {}); if (r.conversationId) st.cid = r.conversationId; return r; };
  await run('我想去杭州玩3天，12月25日出发');
  const r1 = await run('保存行程');
  const r2 = await run('保存行程');
  assert.ok(r1.confirmation && r2.confirmation, '两次保存各给确认');
  assert.notEqual(r1.confirmation.token, r2.confirmation.token);

  // 旧 token 应失效
  await assert.rejects(() => agent.confirm(r1.confirmation.token, 'accept'), /superseded|已处理/);
  // 新 token 正常
  const c = await agent.confirm(r2.confirmation.token, 'accept');
  assert.equal(c.ok, true);
  assert.equal(agent.getTrips(1, 20).filter((t) => t.destination === '杭州').length, 1, '只产生一条行程');
});

test('前端确认卡片堆积防护存在（行为）', async () => {
  const { createBrowserStub, installBrowserGlobals, loadFrontendModules } = require('./helpers/frontend-dom');
  const dom = createBrowserStub();
  const restore = installBrowserGlobals(dom);
  let mods;
  try {
    mods = await loadFrontendModules();
    await new Promise((r) => setTimeout(r, 20));
    const oldCard = dom.createElement('div');
    oldCard.querySelectorAll = () => [];
    oldCard.querySelector = () => null;
    dom.document.querySelectorAll = (sel) => (sel === '.confirm-card:not(.expired)' ? [oldCard] : []);
    mods.chat.addConfirmCard(dom.createElement('div'), { token: 't1' });
    assert.ok(oldCard.classList.contains('expired'));
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
