// T17a / BE-5（Q8 未答复 → 先做「新建会话」最小实现，不做列表/切换/删除）
//
// 目标：
// 1) 会话页有「新会话」按钮（#btn-new-conv，文本「新会话」），顶栏不再占位；
// 2) 点击后：localStorage 里的旧 conversationId 被清除、内存 appState.conversationId = null、
//    消息区回欢迎语（旧消息清空）、#conv-label 变「新会话」；
// 3) 新会话里发消息不带旧 conversationId → 服务端返回新会话 id 后写回 appState/localStorage。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createBrowserStub, installBrowserGlobals, loadFrontendModules } = require('./helpers/frontend-dom');

const ROOT = path.join(__dirname, '..');

async function withFrontend(fn, { localStorage, fetchImpl } = {}) {
  const dom = createBrowserStub({ localStorage });
  const restore = installBrowserGlobals(dom, fetchImpl);
  let mods;
  try {
    mods = await loadFrontendModules();
    await new Promise((r) => setTimeout(r, 20));
    await fn({ dom, mods });
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
}

test('静态接线：会话页有「新会话」按钮（#btn-new-conv），main.js 绑定 startNewConversation', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const topbar = html.match(/<header class="topbar">[\s\S]*?<\/header>/);
  const conversations = html.match(/<section[^>]*id="conversations-page"[\s\S]*?<\/section>/);
  assert.ok(topbar && conversations, '应能定位顶栏与会话页');
  assert.doesNotMatch(topbar[0], /btn-new-conv/, '顶栏不应继续占用新会话入口');
  assert.match(conversations[0], /id="btn-new-conv"[^>]*>新会话</, '会话页应有「新会话」按钮');
  assert.match(html, /<button[^>]*id="btn-new-conv"[^>]*type="button"/, '按钮应为 type=button');
  const main = fs.readFileSync(path.join(ROOT, 'public', 'js', 'main.js'), 'utf8');
  assert.match(main, /function startNewConversation\(\)/, '应有 startNewConversation');
  assert.match(main, /\$\('btn-new-conv'\)\.addEventListener\('click', startNewConversation\)/, '按钮应绑定新建会话');
  assert.match(main, /localStorage\.removeItem\(STORAGE_KEY\)/, '新会话应清除 localStorage 旧会话 id');
  assert.match(main, /appState\.conversationId = null/, '新会话应清空内存态 conversationId');
  assert.match(main, /messagesEl\.innerHTML = ''[\s\S]*?welcome\(\)/, '消息区应清空并回到欢迎语');
});

test('行为：点击「新会话」→ 旧会话 id/消息清空回欢迎语；再发消息创建新会话并写回 id', async () => {
  const base = require('./helpers/frontend-dom').defaultFetch();
  const chatCalls = [];
  const fetchSpy = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('/api/messages')) {
      return {
        ok: true, status: 200, body: null, text: async () => '',
        json: async () => ({
          conversation: { id: 42, title: '旧会话' },
          messages: [{ role: 'user', content: '旧会话里的消息' }],
        }),
      };
    }
    if (u.startsWith('/api/chat/stream')) {
      chatCalls.push(JSON.parse(opts.body || '{}'));
      const sse = [
        'event: meta',
        'data: {"conversationId":99}',
        '',
        'event: delta',
        'data: {"text":"好的"}',
        '',
        'event: done',
        'data: {"ok":true,"conversationId":99,"reply":"好的"}',
        '',
        '',
      ].join('\n');
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return base(url, opts);
  };
  await withFrontend(async ({ dom, mods }) => {
    // init 已恢复旧会话
    assert.equal(mods.state.appState.conversationId, 42, '初始应恢复 localStorage 里的旧会话');
    assert.match(dom.document.getElementById('conv-label').textContent, /会话 #42/);
    const msgsEl = dom.document.getElementById('messages');
    const textOf = (el) => [el.textContent || '', el.innerHTML || '', ...(el.children || []).map(textOf)].join(' ');
    const rendered = () => (msgsEl.children || []).map(textOf).join('\n');
    assert.match(rendered(), /旧会话里的消息/, '旧会话消息应渲染在消息区');

    // 让 DOM 桩的 innerHTML='' 像真实 DOM 一样清空 children（桩默认只记录字符串）
    Object.defineProperty(msgsEl, 'innerHTML', {
      configurable: true,
      get() { return this._innerHTML || ''; },
      set(v) { this._innerHTML = String(v); if (String(v) === '') this.children.length = 0; },
    });

    const btn = dom.document.getElementById('btn-new-conv');
    btn.dispatch('click');
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(dom.store.has('tuling.conversationId'), false, '旧 conversationId 应从 localStorage 清除');
    assert.equal(mods.state.appState.conversationId, null, '内存态 conversationId 应清空');
    assert.equal(dom.document.getElementById('conv-label').textContent, '新会话');
    const msgs = rendered();
    assert.match(msgs, /你好，我是/, '消息区应回到欢迎语');
    assert.doesNotMatch(msgs, /旧会话里的消息/, '旧消息应被清空');

    // 新会话里发消息：不带旧 conversationId；done 返回新 id 后写回
    await mods.chat.sendMessage('我想去成都玩3天');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(chatCalls.length, 1);
    assert.equal(chatCalls[0].conversationId, undefined, '新会话首条消息不应带旧 conversationId');
    assert.equal(mods.state.appState.conversationId, 99, '应写入服务端返回的新会话 id');
    assert.equal(dom.store.get('tuling.conversationId'), '99', 'localStorage 应同步新会话 id');
    assert.match(dom.document.getElementById('conv-label').textContent, /会话 #99/);
  }, { localStorage: { 'tuling.conversationId': '42' }, fetchImpl: fetchSpy });
});

async function withFrontendPrepared(fn, { localStorage, fetchImpl, beforeLoad } = {}) {
  const dom = createBrowserStub({ localStorage });
  if (beforeLoad) beforeLoad(dom);
  const restore = installBrowserGlobals(dom, fetchImpl);
  let mods;
  try {
    mods = await loadFrontendModules();
    await new Promise((r) => setTimeout(r, 60));
    await fn({ dom, mods });
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
}

test('B3-T2 静态接线：会话列表面板、切换/删除按钮、确认框与渲染函数', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /id="conversations-panel"/, '会话页应有会话面板');
  assert.match(html, /id="page-tab-conversations"/, '顶栏应有会话页切换按钮');
  assert.match(html, /id="conversations-page"/, '会话应拥有独立页面容器');
  assert.match(html, /id="conv-list"/, '应有会话列表容器 #conv-list');
  assert.match(html, /id="conv-count"/, '应有会话数量提示 #conv-count');
  const main = fs.readFileSync(path.join(ROOT, 'public', 'js', 'main.js'), 'utf8');
  assert.match(main, /renderConversations/, 'main 应调用/导出 renderConversations');
  assert.match(main, /async function switchConversation\(/, '应有 switchConversation');
  assert.match(main, /async function deleteConversationById\(/, '应有 deleteConversationById');
  assert.match(main, /window\.confirm\(/, '删除会话应二次确认');
  assert.match(main, /\/api\/conversations\/\$\{cid\}/, '删除应请求 /api/conversations/{id}');
  assert.match(main, /method:\s*'DELETE'/, '删除应使用 DELETE');
  const sidebar = fs.readFileSync(path.join(ROOT, 'public', 'js', 'render-sidebar.js'), 'utf8');
  assert.match(sidebar, /function renderConversations\(/, 'render-sidebar 应有 renderConversations');
  assert.match(sidebar, /conv-switch-btn/, '会话项应有切换按钮');
  assert.match(sidebar, /conv-delete-btn/, '会话项应有删除按钮');
  assert.match(sidebar, /暂无历史会话/, '空列表应有明确空态');
});

test('B3-T2 行为：渲染会话列表、切换到 #43 同步 localStorage/消息区；删除二次确认，取消不删、确认后回新会话', async () => {
  const base = require('./helpers/frontend-dom').defaultFetch();
  const calls = [];
  const messagesFor = {
    42: [{ role: 'user', content: '旧会话里的消息' }],
    43: [{ role: 'user', content: '成都会话的新消息' }],
  };
  const jsonResp = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj), body: null });
  const fetchSpy = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    calls.push({ url: u, method });
    if (u.startsWith('/api/conversations') && method === 'GET') {
      return jsonResp({ ok: true, conversations: [
        { id: 43, title: '成都规划', updatedAt: '2026-12-22T10:00:00.000Z', messageCount: 2 },
        { id: 42, title: '旧会话', updatedAt: '2026-12-22T09:00:00.000Z', messageCount: 1 },
      ] });
    }
    if (u.startsWith('/api/conversations/43') && method === 'DELETE') {
      return jsonResp({ ok: true, deleted: true, id: 43 });
    }
    if (u.startsWith('/api/messages')) {
      const m = u.match(/conversationId=(\d+)/);
      const cid = m ? Number(m[1]) : null;
      if (messagesFor[cid]) return jsonResp({ conversation: { id: cid, title: 't' }, messages: messagesFor[cid] });
      return jsonResp({ conversation: null, messages: [] });
    }
    return base(url, opts);
  };
  let latest = {};
  await withFrontendPrepared(async ({ dom, mods }) => {
    const convList = dom.document.getElementById('conv-list');
    assert.match(convList.innerHTML, /成都规划/, '会话列表应渲染标题');
    assert.match(convList.innerHTML, /旧会话/);
    assert.match(convList.innerHTML, /conv-card current is-current" data-conv-id="42"/, '当前会话应高亮');
    assert.match(dom.document.getElementById('conv-count').textContent, /2 个/);
    assert.equal(dom.document.getElementById('page-conv-count').textContent, '2 个', '顶部会话按钮同步显示数量');

    const msgsEl = dom.document.getElementById('messages');
    Object.defineProperty(msgsEl, 'innerHTML', {
      configurable: true,
      get() { return this._innerHTML || ''; },
      set(v) { this._innerHTML = String(v); if (String(v) === '') this.children.length = 0; },
    });
    const rendered = () => (msgsEl.children || []).map((el) => [el.textContent || '', el.innerHTML || '', ...(el.children || []).map((x) => x.textContent || x.innerHTML || '')].join(' ')).join('\n');
    assert.match(rendered(), /旧会话里的消息/);

    // 切换 #43
    const sw = latest['.conv-switch-btn'].find((b) => b.dataset.convId === '43');
    assert.ok(sw, '应渲染切换按钮');
    sw.dispatch('click');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mods.state.appState.conversationId, 43, '切换后 appState 会话应更新');
    assert.equal(dom.store.get('tuling.conversationId'), '43', 'localStorage 应同步 43');
    assert.match(dom.document.getElementById('conv-label').textContent, /会话 #43/);
    assert.match(rendered(), /成都会话的新消息/, '消息区应渲染 #43 消息');
    assert.doesNotMatch(rendered(), /旧会话里的消息/, '旧会话消息不应残留');
    assert.ok(calls.some((c) => c.url.startsWith('/api/messages?conversationId=43')), '应请求 #43 消息');
    assert.equal(dom.document.getElementById('planning-page').hidden, false, '打开会话后自动回到规划主页');
    assert.equal(dom.document.getElementById('conversations-page').hidden, true, '会话页随即收起');

    // 删除：取消不删
    let confirmCalls = 0;
    dom.window.confirm = () => { confirmCalls += 1; return false; };
    const del43 = () => latest['.conv-delete-btn'].find((b) => b.dataset.convId === '43');
    del43().dispatch('click');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(confirmCalls, 1, '删除应弹确认');
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0, '取消确认不应发 DELETE');
    assert.equal(mods.state.appState.conversationId, 43, '取消后当前会话不变');

    // 确认删除当前会话 → 回新会话/空态
    dom.window.confirm = () => true;
    del43().dispatch('click');
    await new Promise((r) => setTimeout(r, 100));
    const dels = calls.filter((c) => c.method === 'DELETE' && c.url.startsWith('/api/conversations/43'));
    assert.equal(dels.length, 1, '确认后应 DELETE #43 一次');
    assert.equal(mods.state.appState.conversationId, null, '删除当前会话后 appState 应清空');
    assert.equal(dom.store.has('tuling.conversationId'), false, 'localStorage 应清除当前会话');
    assert.equal(dom.document.getElementById('conv-label').textContent, '新会话');
    assert.match(rendered(), /你好，我是/, '应回到欢迎语');
    assert.doesNotMatch(rendered(), /成都会话的新消息|旧会话里的消息/, '不应残留旧消息');
  }, {
    localStorage: { 'tuling.conversationId': '42' },
    fetchImpl: fetchSpy,
    beforeLoad: (dom) => {
      const el = dom.document.getElementById('conv-list');
      el.querySelectorAll = (sel) => {
        if (sel === '.conv-switch-btn' || sel === '.conv-delete-btn') {
          const arr = ['43', '42'].map((id) => { const b = dom.createElement('button'); b.dataset.convId = id; return b; });
          latest[sel] = arr;
          return arr;
        }
        return [];
      };
    },
  });
});

test('B3-T2 空态/网络错误：空会话列表显示空态；会话接口失败不白屏（toast 提示，页面仍在）', async () => {
  const base = require('./helpers/frontend-dom').defaultFetch();
  let failConversations = false;
  const jsonResp = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj), body: null });
  const fetchSpy = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('/api/conversations')) {
      if (failConversations) throw new Error('network down');
      return jsonResp({ ok: true, conversations: [] });
    }
    return base(url, opts);
  };
  await withFrontendPrepared(async ({ dom, mods }) => {
    assert.match(dom.document.getElementById('conv-list').innerHTML, /暂无历史会话/, '空列表应有明确空态');
    assert.equal(dom.document.getElementById('conv-count').textContent, '0 个');
    failConversations = true;
    const r = await mods.main.refreshState();
    assert.equal(r, null, '会话接口失败时 refreshState 应捕获并返回 null');
    assert.match(dom.document.getElementById('toast').textContent, /状态刷新失败/, '应 toast 提示而非白屏');
    const msgsEl = dom.document.getElementById('messages');
    const textOf = (el) => [el.textContent || '', el.innerHTML || '', ...(el.children || []).map(textOf)].join(' ');
    assert.match((msgsEl.children || []).map(textOf).join('\n'), /你好，我是|你好/, '页面欢迎内容仍存在（或至少未崩溃）');
  }, { fetchImpl: fetchSpy });
});

test('B4-T4 / B6-T2 静态接线：会话面板有加载更多按钮，main 绑定 loadMoreConversations 并请求 created_at cursor', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /id="conv-load-more"[^>]*>加载更多</, '会话面板应有加载更多按钮');
  const main = fs.readFileSync(path.join(ROOT, 'public', 'js', 'main.js'), 'utf8');
  assert.match(main, /async function loadMoreConversations\(/, '应有 loadMoreConversations');
  assert.match(main, /\/api\/conversations\?limit=20&beforeCreatedAt=\$\{encodeURIComponent\(conversationNextCursor\.beforeCreatedAt\)\}&beforeId=\$\{conversationNextCursor\.beforeId\}/, '加载更多应带 created_at cursor 请求');
  assert.match(main, /\$\('conv-load-more'\)\.addEventListener\('click', loadMoreConversations\)/, '按钮应绑定 loadMoreConversations');
});

test('B4-T4 / B6-T2 行为：cursor 加载更多追加去重、无更多隐藏；refresh 回首页 20 条且当前会话/localStorage 保持', async () => {
  const base = require('./helpers/frontend-dom').defaultFetch();
  const page1 = Array.from({ length: 20 }, (_, i) => ({
    id: i + 1, title: `会话${i + 1}`, createdAt: `2027-01-01T00:00:${String(i).padStart(2, '0')}.000Z`, updatedAt: `2027-01-01T00:00:${String(i).padStart(2, '0')}.000Z`, messageCount: 1,
  }));
  // 第二页故意带一条已加载的 id=20，验证前端仍按 id 去重（服务端 cursor 正常不会重复）
  const page2 = [
    { id: 20, title: '会话20（重复）', createdAt: '2027-01-01T00:00:19.000Z', updatedAt: '2027-01-01T00:00:19.000Z', messageCount: 1 },
    ...Array.from({ length: 5 }, (_, i) => ({
      id: 21 + i, title: `会话${21 + i}`, createdAt: `2027-01-01T00:01:${String(i).padStart(2, '0')}.000Z`, updatedAt: `2027-01-01T00:01:${String(i).padStart(2, '0')}.000Z`, messageCount: 1,
    })),
  ];
  const calls = [];
  const jsonResp = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj), body: null });
  const cursor = { beforeCreatedAt: page1[19].createdAt, beforeId: 20 };
  const fetchSpy = async (url, opts = {}) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('/api/conversations') && (opts.method || 'GET') === 'GET') {
      if (u.includes('beforeCreatedAt=')) return jsonResp({ ok: true, conversations: page2, limit: 20, offset: 0, hasMore: false, nextCursor: null });
      return jsonResp({ ok: true, conversations: page1, limit: 20, offset: 0, hasMore: true, nextCursor: cursor });
    }
    if (u.startsWith('/api/messages')) {
      return jsonResp({ conversation: { id: 7, title: '当前' }, messages: [{ role: 'user', content: '当前会话消息' }] });
    }
    return base(url, opts);
  };
  await withFrontendPrepared(async ({ dom, mods }) => {
    const list = dom.document.getElementById('conv-list');
    const btn = dom.document.getElementById('conv-load-more');
    assert.match(list.innerHTML, /data-conv-id="20"/);
    assert.doesNotMatch(list.innerHTML, /data-conv-id="21"/);
    assert.equal(btn.classList.contains('hidden'), false, '首屏有更多时应显示加载更多');
    assert.equal(btn.disabled, false);
    assert.equal(btn.textContent, '加载更多');

    btn.dispatch('click');
    await new Promise((r) => setTimeout(r, 80));
    assert.match(list.innerHTML, /data-conv-id="25"/, '第二页应追加到列表');
    assert.match(dom.document.getElementById('conv-count').textContent, /25 个/);
    assert.equal((list.innerHTML.match(/conv-card" data-conv-id="20"/g) || []).length, 1, '前端应按 id 去重，不重复渲染 20');
    assert.equal(btn.classList.contains('hidden'), true, '没有更多时按钮应隐藏');
    assert.equal(btn.disabled, true, '没有更多时按钮应禁用');
    const moreCall = calls.find((u) => u.includes('beforeCreatedAt='));
    assert.ok(moreCall, '应请求 cursor 分页');
    assert.ok(moreCall.includes(`beforeCreatedAt=${encodeURIComponent(cursor.beforeCreatedAt)}`) && moreCall.includes('beforeId=20'), '应发送 createdAt + id 游标');
    assert.equal(mods.state.appState.conversationId, 7, '加载更多不应丢当前会话');
    assert.equal(dom.store.get('tuling.conversationId'), '7', '加载更多不应丢 localStorage');
    assert.match(list.innerHTML, /conv-card current is-current" data-conv-id="7"/, '当前卡片高亮应保留');

    await mods.main.refreshState();
    assert.doesNotMatch(list.innerHTML, /data-conv-id="21"/, 'refresh 后应回首页 20 条');
    assert.match(list.innerHTML, /data-conv-id="20"/);
    assert.equal(btn.classList.contains('hidden'), false, '刷新后首屏有更多时按钮应恢复显示');
    assert.equal(btn.disabled, false);
    assert.equal(mods.state.appState.conversationId, 7);
    assert.equal(dom.store.get('tuling.conversationId'), '7');
    assert.ok(calls.some((u) => u === '/api/conversations?limit=20'), 'refresh 应请求首屏（不带 offset）');
  }, { localStorage: { 'tuling.conversationId': '7' }, fetchImpl: fetchSpy });
});

test('B4-T4 / B6-T2 行为：加载更多失败时 toast 提示、列表与当前会话保留、按钮恢复可用且不白屏', async () => {
  const base = require('./helpers/frontend-dom').defaultFetch();
  const page1 = Array.from({ length: 20 }, (_, i) => ({
    id: i + 1, title: `会话${i + 1}`, createdAt: `2027-01-01T00:00:${String(i).padStart(2, '0')}.000Z`, updatedAt: `2027-01-01T00:00:${String(i).padStart(2, '0')}.000Z`, messageCount: 1,
  }));
  const jsonResp = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj), body: null });
  const fetchSpy = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('/api/conversations') && (opts.method || 'GET') === 'GET') {
      if (u.includes('beforeCreatedAt=')) {
        return { ok: false, status: 500, json: async () => ({ ok: false, error: '服务暂时不可用' }), text: async () => '{"ok":false,"error":"服务暂时不可用"}', body: null };
      }
      return jsonResp({ ok: true, conversations: page1, limit: 20, offset: 0, hasMore: true, nextCursor: { beforeCreatedAt: page1[19].createdAt, beforeId: 20 } });
    }
    if (u.startsWith('/api/messages')) {
      return jsonResp({ conversation: { id: 7, title: '当前' }, messages: [{ role: 'user', content: '当前会话消息' }] });
    }
    return base(url, opts);
  };
  await withFrontendPrepared(async ({ dom, mods }) => {
    const list = dom.document.getElementById('conv-list');
    const btn = dom.document.getElementById('conv-load-more');
    btn.dispatch('click');
    await new Promise((r) => setTimeout(r, 80));
    assert.match(dom.document.getElementById('toast').textContent, /加载更多会话失败/, '失败应明确 toast 提示');
    assert.match(list.innerHTML, /data-conv-id="20"/, '失败不应清空列表');
    assert.doesNotMatch(list.innerHTML, /data-conv-id="21"/, '失败不应追加脏数据');
    assert.equal(btn.classList.contains('hidden'), false, '失败后按钮应保留可重试');
    assert.equal(btn.disabled, false, '失败后按钮应恢复可用');
    assert.equal(btn.textContent, '加载更多');
    assert.equal(mods.state.appState.conversationId, 7, '失败不应丢当前会话');
    assert.equal(dom.store.get('tuling.conversationId'), '7');
  }, { localStorage: { 'tuling.conversationId': '7' }, fetchImpl: fetchSpy });
});
