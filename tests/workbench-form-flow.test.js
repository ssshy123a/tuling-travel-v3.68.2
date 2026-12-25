// P3：确认卡片（保存确认）点击后工作台摘要不回退、不重复追加消息、连点/慢响应有保护。
// 用户确认的“形成工作台”目标 = 确认卡片 data-decision=accept/reject 流程。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBrowserStub, installBrowserGlobals, loadFrontendModules } = require('./helpers/frontend-dom');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withFrontend(fn, fetchImpl, localStorage) {
  const dom = createBrowserStub({ localStorage });
  const restore = installBrowserGlobals(dom, fetchImpl);
  let mods;
  try {
    mods = await loadFrontendModules();
    await mods.main.ready;
    await fn({ dom, mods });
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
}

function makeFetch() {
  const base = require('./helpers/frontend-dom').defaultFetch();
  const jsonResp = (obj, status = 200) => ({ ok: status < 400, status, body: null, json: async () => obj, text: async () => JSON.stringify(obj) });
  const stages = (saved) => [{ key: 'source', label: '信息来源', done: true, message: '', actionLabel: '' }, { key: 'saved', label: '保存行程', done: saved, message: '保存行程', actionLabel: '保存行程' }];
  const preWb = {
    completed: 5, total: 7, destination: '成都', days: 3, startDate: '2027-01-10', endDate: '2027-01-12',
    stages: stages(false), next: [], itinerary: [],
    currentTrip: { source: 'draft', destination: '成都', days: 3, startDate: '2027-01-10', endDate: '2027-01-12', packItems: [], itinerary: [], reminder: { countdownText: '还有 3 天', tips: [], packCount: 0, packGroups: [] } },
  };
  const postWb = {
    completed: 6, total: 7, destination: null, days: null, startDate: null, endDate: null,
    stages: stages(true), next: [], itinerary: [],
    currentTrip: { source: 'session_trip', tripId: 1, destination: '成都', days: 3, startDate: '2027-01-10', endDate: '2027-01-12', packItems: [], itinerary: [], reminder: { countdownText: '还有 3 天', tips: [], packCount: 0, packGroups: [] } },
  };
  let confirmed = false;
  let confirmCalls = 0;
  let confirmDelay = 0;
  let confirmFail = false;
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('/api/confirm')) {
      confirmCalls += 1;
      if (confirmDelay) await sleep(confirmDelay);
      if (confirmFail) return jsonResp({ ok: false, error: '服务暂时不可用' }, 500);
      confirmed = true;
      return jsonResp({ ok: true, decision: 'accepted', trip: { id: 1, destination: '成都' }, message: '行程已保存（编号 1）。' });
    }
    if (u.startsWith('/api/workbench')) return jsonResp(confirmed ? postWb : preWb);
    if (u.startsWith('/api/state')) {
      return jsonResp({ mode: 'local', version: '3.68.2', currentTripId: null, trips: [], memory: { facts: [], preferences: [], recentEvents: [] }, knowledge: {}, stats: {}, knowledgeSearch: {} });
    }
    if (u.startsWith('/api/conversations')) return jsonResp({ ok: true, conversations: [], hasMore: false, nextCursor: null });
    if (u.startsWith('/api/messages')) return jsonResp({ conversation: { id: 5 }, messages: [] });
    return base(url, opts);
  };
  return {
    fetchImpl,
    get confirmCalls() { return confirmCalls; },
    setConfirmDelay: (ms) => { confirmDelay = ms; },
    setConfirmFail: (v) => { confirmFail = v; },
    isConfirmed: () => confirmed,
  };
}

function attachConfirmCard(dom, mods) {
  const accept = dom.createElement('button'); accept.dataset.decision = 'accept';
  const reject = dom.createElement('button'); reject.dataset.decision = 'reject';
  const status = dom.createElement('div');
  const origCreate = dom.document.createElement;
  dom.document.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'div') {
      el.querySelectorAll = (sel) => {
        if (sel === '.confirm-card:not(.expired)') return [];
        if (sel === 'button[data-decision]' || sel === 'button') return [accept, reject];
        return [];
      };
      el.querySelector = (sel) => (sel === '.confirm-status' ? status : null);
    }
    return el;
  };
  const wrap = dom.createElement('div');
  mods.chat.addConfirmCard(wrap, { token: 't1', header: '待确认 · 保存行程', summary: '成都 3 天', confirmLabel: '确认保存' });
  dom.document.createElement = origCreate;
  return { accept, reject, status, card: wrap.children[0] };
}

async function waitForConfirm(card) {
  for (let i = 0; i < 100; i += 1) {
    if (card.getAttribute('aria-busy') === 'false') return;
    await sleep(20);
  }
  assert.fail('确认操作未在预期时间内结束');
}

test('P3 确认保存：点击 accept 后工作台摘要保留已保存行程、不回到“尚未确定目的地”，不追加消息', async () => {
  const mock = makeFetch();
  await withFrontend(async ({ dom, mods }) => {
    const messages = dom.document.getElementById('messages');
    const beforeMsgCount = messages.children.length;
    const card = attachConfirmCard(dom, mods);
    card.accept.dispatch('click');
    await waitForConfirm(card.card);
    assert.equal(mock.isConfirmed(), true, '应已提交确认');
    assert.equal(mock.confirmCalls, 1);
    assert.match(dom.document.getElementById('workbench-summary').innerHTML, /成都/, '确认保存后摘要不应回到“尚未确定目的地”');
    assert.match(dom.document.getElementById('workbench-progress').textContent, /6 \/ 7/, '进度不应回退');
    assert.equal(messages.children.length, beforeMsgCount, '确认点击不应重复追加消息');
    // 再次 refresh（模拟刷新/慢响应后回写），摘要仍保持当前已保存行程
    await mods.main.refreshState();
    assert.match(dom.document.getElementById('workbench-summary').innerHTML, /成都/);
  }, mock.fetchImpl, { 'tuling.conversationId': '5' });
});

test('P3 确认保存：快速连续点击只提交一次，慢响应期间不回退', async () => {
  const mock = makeFetch();
  mock.setConfirmDelay(80);
  await withFrontend(async ({ dom, mods }) => {
    const card = attachConfirmCard(dom, mods);
    card.accept.dispatch('click');
    card.accept.dispatch('click'); // 网络慢时第二次点击
    await waitForConfirm(card.card);
    assert.equal(mock.confirmCalls, 1, '连续点击只应发一次 /api/confirm');
    assert.match(dom.document.getElementById('workbench-summary').innerHTML, /成都/);
    assert.match(dom.document.getElementById('workbench-progress').textContent, /6 \/ 7/);
    assert.equal(card.accept.disabled, true, '成功后按钮保持禁用');
  }, mock.fetchImpl, { 'tuling.conversationId': '5' });
});

test('P3 确认保存失败恢复：按钮恢复可重试，旧工作台摘要不被清空，重试成功后正常保存', async () => {
  const mock = makeFetch();
  mock.setConfirmFail(true);
  await withFrontend(async ({ dom, mods }) => {
    const card = attachConfirmCard(dom, mods);
    card.accept.dispatch('click');
    await waitForConfirm(card.card);
    assert.equal(card.accept.disabled, false, '失败后按钮应恢复可用');
    assert.match(card.status.textContent, /服务暂时不可用|确认失败/);
    assert.match(dom.document.getElementById('workbench-summary').innerHTML, /成都/, '失败不应清空已形成的工作台摘要');
    mock.setConfirmFail(false);
    card.accept.dispatch('click');
    await waitForConfirm(card.card);
    assert.equal(mock.confirmCalls, 2, '失败后应允许重试');
    assert.match(dom.document.getElementById('workbench-summary').innerHTML, /成都/);
    assert.match(dom.document.getElementById('workbench-progress').textContent, /6 \/ 7/);
  }, mock.fetchImpl, { 'tuling.conversationId': '5' });
});
