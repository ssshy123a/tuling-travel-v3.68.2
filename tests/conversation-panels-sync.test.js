// P1：切换/新建/删除会话时，行李清单、当前行程表、行前提醒必须跟随当前会话 currentTrip，
// 不保留上一个会话的内容；网络失败时清空旧内容且不白屏。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBrowserStub, installBrowserGlobals, loadFrontendModules } = require('./helpers/frontend-dom');

async function withFrontend(fn, { localStorage, fetchImpl } = {}) {
  const dom = createBrowserStub({ localStorage });
  const restore = installBrowserGlobals(dom, fetchImpl);
  let mods;
  try {
    mods = await loadFrontendModules();
    await new Promise((r) => setTimeout(r, 50));
    await fn({ dom, mods });
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
}

function makeWb(dest, pack, itineraryName, tip) {
  return {
    completed: 3, total: 7, stages: [], next: [], destination: null, itinerary: [],
    currentTrip: {
      source: 'session_trip', sourceLabel: '当前会话行程', tripId: dest === '成都' ? 11 : 12,
      destination: dest, days: 2, packItems: [{ category: '证件', name: pack }],
      itinerary: [{ day: 1, date: '2027-01-01', title: dest, items: [{ time: '09:00', name: itineraryName }] }],
      reminder: { countdownText: '还有 3 天', tips: [tip], packCount: 1, packGroups: [{ category: '证件', names: [pack] }] },
    },
  };
}

function makeFetch() {
  const base = require('./helpers/frontend-dom').defaultFetch();
  const jsonResp = (obj) => ({ ok: true, status: 200, body: null, json: async () => obj, text: async () => JSON.stringify(obj) });
  const emptyWb = {
    completed: 0, total: 7, stages: [], next: [], destination: null, itinerary: [],
    currentTrip: { source: 'none', sourceLabel: '暂无当前行程', destination: null, days: null, packItems: [], itinerary: [], reminder: null },
  };
  const wbA = makeWb('成都', 'A-PACK', 'A-ITIN', 'A-REMIND');
  const wbB = makeWb('西安', 'B-PACK', 'B-ITIN', 'B-REMIND');
  const calls = [];
  let failWorkbenchConv = null;
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('/api/workbench')) {
      if (failWorkbenchConv && u.includes(`conversationId=${failWorkbenchConv}`)) throw new Error('network down');
      if (u.includes('conversationId=1')) return jsonResp(wbA);
      if (u.includes('conversationId=2')) return jsonResp(wbB);
      if (u.includes('conversationId=3')) return jsonResp(emptyWb);
      return jsonResp(emptyWb);
    }
    if (u.startsWith('/api/conversations/') && opts.method === 'DELETE') {
      return jsonResp({ ok: true, deleted: true, id: 1 });
    }
    if (u.startsWith('/api/conversations')) {
      if (u.includes('conversationId=1')) return jsonResp({ conversation: { id: 1 }, messages: [{ role: 'user', content: 'A message' }] });
      if (u.includes('conversationId=2')) return jsonResp({ conversation: { id: 2 }, messages: [{ role: 'user', content: 'B message' }] });
      if (u.includes('conversationId=3')) return jsonResp({ conversation: { id: 3 }, messages: [{ role: 'user', content: 'C message' }] });
      return jsonResp({ conversation: null, messages: [] });
    }
    if (u.startsWith('/api/conversations')) {
      return jsonResp({ ok: true, conversations: [{ id: 2, title: 'B', createdAt: '2027-01-02T00:00:00.000Z', updatedAt: '2027-01-02T00:00:00.000Z', messageCount: 1 }, { id: 1, title: 'A', createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z', messageCount: 1 }], hasMore: false, nextCursor: null });
    }
    if (u.startsWith('/api/state')) {
      return jsonResp({ mode: 'local', version: '3.68.2', currentTripId: null, trips: [], memory: { facts: [], preferences: [], recentEvents: [] }, knowledge: {}, stats: {}, knowledgeSearch: {} });
    }
    return base(url, opts);
  };
  return { fetchImpl, calls, setFailWorkbench: (id) => { failWorkbenchConv = id; } };
}

test('P1 A/B 切换：三块面板同源读取 currentTrip（含 currentTrip.itinerary），切回与刷新保持', async () => {
  const mock = makeFetch();
  await withFrontend(async ({ dom, mods }) => {
    const packing = () => dom.document.getElementById('packing-box').innerHTML;
    const itinerary = () => dom.document.getElementById('itinerary-box').innerHTML;
    const reminder = () => dom.document.getElementById('sidebar-reminder-box').innerHTML;
    assert.match(packing(), /A-PACK/);
    assert.match(itinerary(), /A-ITIN/, '当前行程表必须读取 currentTrip.itinerary');
    assert.match(reminder(), /A-REMIND/);

    await mods.main.switchConversation(2);
    assert.match(packing(), /B-PACK/);
    assert.doesNotMatch(packing(), /A-PACK/);
    assert.match(itinerary(), /B-ITIN/);
    assert.doesNotMatch(itinerary(), /A-ITIN/);
    assert.match(reminder(), /B-REMIND/);
    assert.doesNotMatch(reminder(), /A-REMIND/);
    assert.ok(mock.calls.some((u) => u.includes('/api/workbench?conversationId=2')), '切换应请求新会话 workbench');

    // B 无内容（currentTrip.source=none）：三块不能残留 A 或 B 的旧内容
    await mods.main.switchConversation(3);
    for (const [id, html] of [['packing-box', packing()], ['itinerary-box', itinerary()], ['sidebar-reminder-box', reminder()]]) {
      assert.doesNotMatch(html, /A-PACK|A-ITIN|A-REMIND|B-PACK|B-ITIN|B-REMIND/, `${id} 无数据时应清空旧内容`);
    }

    await mods.main.switchConversation(1);
    assert.match(packing(), /A-PACK/);
    assert.match(itinerary(), /A-ITIN/);
    assert.match(reminder(), /A-REMIND/);
    assert.doesNotMatch(packing(), /B-PACK/);
  }, { localStorage: { 'tuling.conversationId': '1' }, fetchImpl: mock.fetchImpl });

  // 刷新页面（重新加载模块）后仍按 localStorage 中的会话恢复 A 的三块内容
  await withFrontend(async ({ dom }) => {
    assert.match(dom.document.getElementById('packing-box').innerHTML, /A-PACK/);
    assert.match(dom.document.getElementById('itinerary-box').innerHTML, /A-ITIN/);
    assert.match(dom.document.getElementById('sidebar-reminder-box').innerHTML, /A-REMIND/);
  }, { localStorage: { 'tuling.conversationId': '1' }, fetchImpl: makeFetch().fetchImpl });
});

test('P1 切换网络失败：不保留旧会话三块内容、不白屏、toast 提示', async () => {
  const mock = makeFetch();
  await withFrontend(async ({ dom, mods }) => {
    assert.match(dom.document.getElementById('packing-box').innerHTML, /A-PACK/);
    mock.setFailWorkbench('2');
    await mods.main.switchConversation(2);
    for (const id of ['packing-box', 'itinerary-box', 'sidebar-reminder-box']) {
      const html = dom.document.getElementById(id).innerHTML;
      assert.doesNotMatch(html, /A-PACK|A-ITIN|A-REMIND/, `${id} 不应保留 A 的旧内容`);
    }
    assert.match(dom.document.getElementById('toast').textContent, /状态刷新失败|刷新失败|网络/, '失败应有 toast 提示');
    assert.ok(dom.document.getElementById('messages').innerHTML !== undefined, '页面仍存在（不白屏）');
  }, { localStorage: { 'tuling.conversationId': '1' }, fetchImpl: mock.fetchImpl });
});

test('P1 新建/删除当前会话：不残留旧会话三块内容', async () => {
  const mock = makeFetch();
  await withFrontend(async ({ dom, mods }) => {
    assert.match(dom.document.getElementById('packing-box').innerHTML, /A-PACK/);
    await mods.main.startNewConversation();
    for (const id of ['packing-box', 'itinerary-box', 'sidebar-reminder-box']) {
      assert.doesNotMatch(dom.document.getElementById(id).innerHTML, /A-PACK|A-ITIN|A-REMIND/, `新建后 ${id} 不应残留 A`);
    }
    assert.equal(mods.state.appState.conversationId, null);

    // 重新恢复 A 后删除当前会话
    await mods.main.switchConversation(1);
    assert.match(dom.document.getElementById('packing-box').innerHTML, /A-PACK/);
    await mods.main.deleteConversationById(1);
    for (const id of ['packing-box', 'itinerary-box', 'sidebar-reminder-box']) {
      assert.doesNotMatch(dom.document.getElementById(id).innerHTML, /A-PACK|A-ITIN|A-REMIND/, `删除当前会话后 ${id} 不应残留 A`);
    }
    assert.equal(dom.store.has('tuling.conversationId'), false);
  }, { localStorage: { 'tuling.conversationId': '1' }, fetchImpl: mock.fetchImpl });
});
