// 前端行为测试（轻量 DOM 桩 + 真实 import ES module）：
// 替代原先对 frontend 源码的脆弱静态断言，覆盖确认卡片过期/渲染转义/数组判空/弹窗焦点/灯箱/本地状态清洗。
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createBrowserStub, installBrowserGlobals, loadFrontendModules, loadFrontendModuleOnly, defaultFetch,
} = require('./helpers/frontend-dom');

async function withFrontend(fn, { localStorage, fetchImpl } = {}) {
  const dom = createBrowserStub({ localStorage });
  const restore = installBrowserGlobals(dom, fetchImpl);
  let mods;
  try {
    mods = await loadFrontendModules();
    await new Promise((r) => setTimeout(r, 20)); // 等入口 init 的异步刷新完成，避免测试结束后仍有活动
    await fn({ dom, mods });
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
}

const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const addDays = (n) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + n);
  return d;
};

test('确认卡片堆积防护：新卡片出现时旧卡片标记 expired、按钮禁用并提示"已由新的确认替代"', async () => {
  await withFrontend(async ({ dom, mods }) => {
    const oldCard = dom.createElement('div');
    const btn1 = dom.createElement('button');
    const btn2 = dom.createElement('button');
    const status = dom.createElement('div');
    oldCard.querySelectorAll = (sel) => (sel === 'button' ? [btn1, btn2] : []);
    oldCard.querySelector = (sel) => (sel === '.confirm-status' ? status : null);
    dom.document.querySelectorAll = (sel) => (sel === '.confirm-card:not(.expired)' ? [oldCard] : []);

    const wrap = dom.createElement('div');
    mods.chat.addConfirmCard(wrap, { token: 't1', header: '待确认 · 保存行程', summary: '成都 3 天', note: '确认后写库', confirmLabel: '确认保存' });

    assert.ok(oldCard.classList.contains('expired'), '旧卡片应被标记 expired');
    assert.equal(btn1.disabled, true, '旧按钮应禁用');
    assert.equal(btn2.disabled, true);
    assert.equal(status.textContent, '已由新的确认替代');
    assert.equal(oldCard.style.opacity, '0.55');
    assert.equal(wrap.children.length, 1, '新确认卡片应追加到消息气泡');
    assert.match(wrap.children[0].innerHTML, /待确认 · 保存行程/, '确认卡片支持自定义 header');
  });
});

test('renderMemory：facts 中的 null/非对象被过滤，不抛错，有效项仍渲染', async () => {
  await withFrontend(async ({ dom, mods }) => {
    mods.sidebar.renderMemory({
      facts: [null, 'bad', { kind: 'preference', value: '不早起', source: 'user_explicit', confidence: 0.9 }],
      preferences: ['不早起'], recentEvents: [],
    });
    assert.equal(dom.document.getElementById('memory-count').textContent, '3 条');
    const html = dom.document.getElementById('memory-box').innerHTML;
    assert.match(html, /不早起/);
    assert.doesNotMatch(html, /bad/);
  });
});

test('decorateMessage：toolTrace 中的 null/非对象被过滤，不抛错，有效工具 chip 仍渲染', async () => {
  await withFrontend(async ({ dom, mods }) => {
    const wrap = dom.createElement('div');
    mods.chat.decorateMessage(wrap, null, {
      toolTrace: [null, 'bad', { tool: 'weather.get_forecast', ok: true, latencyMs: 5 }],
      knowledgeRefs: [],
    });
    const row = wrap.children.find((c) => c.className === 'msg-tools');
    assert.ok(row, '应生成 .msg-tools 行');
    assert.match(row.innerHTML, /天气查询/);
    assert.match(row.innerHTML, /5ms/);
  });
});

test('renderSidebarReminder：packGroups 缺 names 时按空数组处理，不抛错', async () => {
  await withFrontend(async ({ dom, mods }) => {
    mods.sidebar.renderSidebarReminder({
      currentTrip: {
        source: 'selected_trip', destination: '成都', days: 3,
        startDate: ymd(addDays(2)), endDate: ymd(addDays(4)),
        reminder: {
          countdownText: '还有 2 天出发', tips: ['带伞'], packCount: 1,
          packGroups: [{ category: '证件' }, { category: '衣物', names: ['外套'] }],
        },
      },
    });
    const html = dom.document.getElementById('sidebar-reminder-box').innerHTML;
    assert.match(html, /证件/);
    assert.match(html, /外套/);
    assert.equal(dom.document.getElementById('sidebar-reminder-countdown').textContent, '还有 2 天出发');
  });
});

test('renderTrips：目的地/预算转义、行程 id 编码、当前行程高亮徽标', async () => {
  await withFrontend(async ({ dom, mods }) => {
    mods.state.appState.currentTripId = 7;
    mods.sidebar.renderTrips([
      { id: 7, destination: '<img src=x onerror=alert(1)>', days: 2, budget: '<script>', preferences: ['<b>x</b>'], itinerary: [] },
    ]);
    const html = dom.document.getElementById('trip-box').innerHTML;
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/, '目的地应被 HTML 转义');
    assert.doesNotMatch(html, /<img src=x/);
    assert.match(html, /&lt;script&gt;/, '预算应被转义');
    assert.match(html, /href="\/api\/trips\/7\/calendar\.ics"/, '行程 id 经 encodeURIComponent 拼接');
    assert.match(html, /trip-current-badge/);
    assert.match(html, /当前行程/);
    assert.equal(dom.document.getElementById('page-trip-count').textContent, '1 个', '页面切换器同步显示行程数量');
  });
});

test('主页面切换：按钮与方向键即时切换、无额外请求、状态持久化且快捷栏可折叠', async () => {
  const calls = [];
  await withFrontend(async ({ dom, mods }) => {
    const planningPage = dom.document.getElementById('planning-page');
    const conversationsPage = dom.document.getElementById('conversations-page');
    const savedPage = dom.document.getElementById('saved-trips-page');
    const planningTab = dom.document.getElementById('page-tab-planning');
    const conversationsTab = dom.document.getElementById('page-tab-conversations');
    const tripsTab = dom.document.getElementById('page-tab-trips');
    const before = calls.length;

    tripsTab.click();
    assert.equal(planningPage.hidden, true, '进入已保存页后规划页隐藏');
    assert.equal(savedPage.hidden, false, '已保存页显示');
    assert.equal(tripsTab.getAttribute('aria-selected'), 'true');
    assert.equal(planningTab.tabIndex, -1);
    assert.equal(dom.localStorage.getItem('tuling.active_page'), 'trips', '当前页面写入本地持久化');
    assert.equal(calls.length, before, '切换页面不重复请求状态与工作台');

    tripsTab.dispatch('keydown', { key: 'ArrowLeft' });
    assert.equal(conversationsPage.hidden, false, '方向键在三页之间循环');
    assert.equal(planningPage.hidden, true);
    assert.equal(savedPage.hidden, true);
    assert.equal(dom.document.activeElement, conversationsTab, '键盘切换后焦点跟随标签');

    conversationsTab.dispatch('keydown', { key: 'ArrowLeft' });
    assert.equal(planningPage.hidden, false, '继续向左返回规划页');
    assert.equal(savedPage.hidden, true);
    assert.equal(dom.document.activeElement, planningTab, '键盘切换后焦点跟随标签');

    planningTab.dispatch('keydown', { key: 'End' });
    assert.equal(savedPage.hidden, false, 'End 键直达已保存页');
    const quickMore = dom.document.getElementById('quick-more');
    const quickChips = dom.document.getElementById('quick-chips');
    quickMore.click();
    assert.equal(quickChips.classList.contains('is-expanded'), true, '更多按钮展开次级快捷操作');
    assert.equal(quickMore.textContent, '收起');
    assert.equal(quickMore.getAttribute('aria-expanded'), 'true');
    quickMore.click();
    assert.equal(quickChips.classList.contains('is-expanded'), false);
    assert.equal(quickMore.textContent, '更多');

    dom.document.getElementById('btn-saved-back').click();
    assert.equal(planningPage.hidden, false, '继续规划按钮返回主工作区');
    assert.equal(calls.length, before, '连续切换与折叠快捷栏均不触发网络请求');

    const healthBefore = calls.filter((url) => url.startsWith('/api/health')).length;
    await mods.main.refreshState();
    await mods.main.refreshState();
    assert.equal(
      calls.filter((url) => url.startsWith('/api/health')).length,
      healthBefore,
      '短时间内重复刷新复用健康状态，减少重复请求',
    );
    await mods.main.refreshState({ forceHealth: true });
    assert.equal(
      calls.filter((url) => url.startsWith('/api/health')).length,
      healthBefore + 1,
      'AI 配置变化可强制刷新健康状态',
    );
  }, {
    fetchImpl: async (url, options) => {
      calls.push(String(url));
      return defaultFetch()(url, options);
    },
  });
});

test('主页面持久化：刷新后直接恢复上次停留的已保存行程页', async () => {
  await withFrontend(async ({ dom, mods }) => {
    assert.equal(mods.state.appState.activePage, 'trips');
    assert.equal(dom.document.getElementById('planning-page').hidden, true);
    assert.equal(dom.document.getElementById('saved-trips-page').hidden, false);
    assert.equal(dom.document.getElementById('page-tab-trips').getAttribute('aria-selected'), 'true');
  }, { localStorage: { 'tuling.active_page': 'trips' } });
});

test('主页面持久化：刷新后可直接恢复会话档案页', async () => {
  await withFrontend(async ({ dom, mods }) => {
    assert.equal(mods.state.appState.activePage, 'conversations');
    assert.equal(dom.document.getElementById('planning-page').hidden, true);
    assert.equal(dom.document.getElementById('conversations-page').hidden, false);
    assert.equal(dom.document.getElementById('page-tab-conversations').getAttribute('aria-selected'), 'true');
  }, { localStorage: { 'tuling.active_page': 'conversations' } });
});

test('AI 设置弹窗：打开记录 opener，Tab 焦点陷阱循环，关闭后焦点还原', async () => {
  await withFrontend(async ({ dom, mods }) => {
    const opener = dom.createElement('button');
    let focused = 0;
    opener.focus = () => { focused += 1; dom.document.activeElement = opener; };
    dom.document.activeElement = opener;
    const modal = dom.document.getElementById('ai-modal');

    mods.main.openAiModal();
    await new Promise((r) => setTimeout(r, 20)); // 等弹窗内 loadAiConfig 的异步请求结束
    assert.equal(dom.window.__aiModalOpener, opener, '应记录打开弹窗的元素');
    assert.equal(modal.classList.contains('hidden'), false);

    const firstEl = dom.createElement('button');
    const lastEl = dom.createElement('button');
    modal.querySelectorAll = () => [firstEl, lastEl];
    dom.document.activeElement = lastEl;
    const ev = modal.dispatch('keydown', { key: 'Tab', shiftKey: false });
    assert.equal(ev.defaultPrevented, true, 'Tab 到末尾应 preventDefault');
    assert.equal(dom.document.activeElement, firstEl, '焦点应循环到第一个可聚焦元素');

    mods.main.closeAiModal();
    assert.equal(modal.classList.contains('hidden'), true);
    assert.ok(focused >= 1, '关闭后应把焦点还给 opener');
  });
});

test('openLightbox：点遮罩或按 Esc 关闭预览', async () => {
  await withFrontend(async ({ dom, mods }) => {
    mods.chat.openLightbox('https://example.com/a.png');
    const box = dom.document.body.children[dom.document.body.children.length - 1];
    assert.ok(box, '应创建 lightbox');
    assert.equal(box.className, 'lightbox');
    dom.document.dispatch('keydown', { key: 'Escape' });
    assert.equal(box.removed, true, 'Esc 应关闭灯箱');
  });
});

test('appState：localStorage 中的非法会话/当前行程 id 被清洗，合法正整数被读取', async () => {
  // 只加载 state 模块（不加载 main，避免入口 refreshState 用服务端值覆盖本地初始值）
  const run = async (localStorage, fn) => {
    const dom = createBrowserStub({ localStorage });
    const restore = installBrowserGlobals(dom);
    let loaded;
    try {
      loaded = await loadFrontendModuleOnly('state');
      fn(dom, loaded.module);
    } finally {
      if (loaded) loaded.cleanup();
      restore();
    }
  };

  await run({ 'tuling.conversationId': 'abc', 'tuling_current_trip_id': '-3' }, (dom, state) => {
    assert.equal(state.appState.conversationId, null);
    assert.equal(state.appState.currentTripId, null);
    assert.equal(dom.store.has('tuling.conversationId'), false, '非法会话 id 应被移除');
    assert.equal(dom.store.has('tuling_current_trip_id'), false, '非法当前行程 id 应被移除');
  });

  await run({ 'tuling.conversationId': '7', 'tuling_current_trip_id': '42' }, (dom, state) => {
    assert.equal(state.appState.conversationId, 7);
    assert.equal(state.appState.currentTripId, 42);
  });
});

// ---------- F1 后续：行李清单 / 行前提醒 体验打磨（来源可视化 / 空态 / 倒计时 / 快速切换） ----------

test('两个面板显示同一来源标签与「目的地 · 天数」（同读 wb.currentTrip）', async () => {
  await withFrontend(async ({ dom, mods }) => {
    const wb = {
      currentTrip: {
        source: 'selected_trip', tripId: 7, destination: '成都', days: 3,
        startDate: ymd(addDays(5)), endDate: ymd(addDays(7)),
        packItems: [{ category: '证件', name: '身份证' }],
        reminder: {
          countdownText: '旧快照', ready: true, tips: [], packCount: 1,
          packGroups: [{ category: '证件', names: ['身份证'] }],
        },
      },
    };
    mods.sidebar.renderPacking(wb);
    mods.sidebar.renderSidebarReminder(wb);
    const p = dom.document.getElementById('packing-source').textContent;
    const r = dom.document.getElementById('sidebar-reminder-source').textContent;
    assert.equal(p, '当前选中行程 · 已保存行程 #7 · 成都 3 天');
    assert.equal(r, p, '两个面板来源必须一致');
    assert.match(dom.document.getElementById('packing-box').innerHTML, /身份证/);
  });
});

test('行李清单空态：有当前行程时显示「当前行程（成都 3 天）还没有行李清单」+ 生成按钮，点击走 /api/chat/stream', async () => {
  const calls = [];
  const base = require('./helpers/frontend-dom').defaultFetch();
  const fetchSpy = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url) === '/api/chat/stream') {
      return new Response('event: done\ndata: {"ok":true,"intent":"chitchat","reply":"ok"}\n\n', {
        status: 200, headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return base(url, opts);
  };
  await withFrontend(async ({ dom, mods }) => {
    const box = dom.document.getElementById('packing-box');
    const cta = dom.createElement('button');
    cta.dataset.text = '帮我列个行李清单';
    box.querySelectorAll = (sel) => (sel === '.pack-empty-cta' ? [cta] : []);
    mods.sidebar.renderPacking({
      currentTrip: {
        source: 'selected_trip', tripId: 7, destination: '成都', days: 3, packItems: [],
        reminder: { countdownText: '日期待定', tips: [], packCount: 0, packGroups: [] },
      },
    });
    const html = box.innerHTML;
    assert.match(html, /当前行程（成都 3 天）还没有行李清单/);
    assert.match(html, /pack-empty-cta/);
    assert.match(html, /data-text="帮我列个行李清单"/);
    cta.dispatch('click');
    await new Promise((r) => setTimeout(r, 30));
    const call = calls.find((c) => c.url === '/api/chat/stream');
    assert.ok(call, '点击空态按钮应触发 sendMessage → /api/chat/stream');
    assert.match(String(call.opts && call.opts.body), /帮我列个行李清单/);
  }, { fetchImpl: fetchSpy, localStorage: { 'tuling.conversationId': '77' } });
});

test('行李清单空态：完全没有行程/草稿时保留原有引导语', async () => {
  await withFrontend(async ({ dom, mods }) => {
    mods.sidebar.renderPacking({ currentTrip: { source: 'none', packItems: [] } });
    const html = dom.document.getElementById('packing-box').innerHTML;
    assert.match(html, /说「帮我列个行李清单」，我会按目的地天气和你的偏好生成/);
    assert.doesNotMatch(html, /pack-empty-cta/);
  });
});

test('行前提醒：倒计时按本地日期动态计算（覆盖旧快照）；无日期显示日期待定+补日期提示；已结束显示已结束', async () => {
  await withFrontend(async ({ dom, mods }) => {
    const mk = (s, e, reminderText = '旧快照 99 天') => ({
      currentTrip: {
        source: 'only_trip', tripId: 1, destination: '成都', days: 3,
        startDate: ymd(addDays(s)), endDate: ymd(addDays(e)),
        reminder: { countdownText: reminderText, tips: [], packCount: 0, packGroups: [] },
      },
    });
    const cd = () => dom.document.getElementById('sidebar-reminder-countdown').textContent;

    mods.sidebar.renderSidebarReminder(mk(5, 7));
    assert.equal(cd(), '还有 5 天出发', '按本地当前日期重新计算，不用服务端旧快照');
    mods.sidebar.renderSidebarReminder(mk(1, 3));
    assert.equal(cd(), '明天出发');
    mods.sidebar.renderSidebarReminder(mk(0, 2));
    assert.equal(cd(), '今天出发');
    mods.sidebar.renderSidebarReminder(mk(-2, 2));
    assert.equal(cd(), '行程进行中');
    mods.sidebar.renderSidebarReminder(mk(-5, -2));
    assert.equal(cd(), '已结束');
    assert.match(dom.document.getElementById('sidebar-reminder-box').innerHTML, /srem-badge ended[^>]*>已结束/);

    mods.sidebar.renderSidebarReminder({
      currentTrip: {
        source: 'selected_trip', tripId: 2, destination: '成都', days: 3, startDate: null, endDate: null,
        reminder: { countdownText: '还有 9 天出发', tips: [], packCount: 0, packGroups: [] },
      },
    });
    assert.equal(cd(), '日期待定');
    const html = dom.document.getElementById('sidebar-reminder-box').innerHTML;
    assert.match(html, /日期待定/);
    assert.match(html, /出发日期还没定/);
  });
});

test('renderTrips：当前卡显示「当前」徽标与 aria-pressed/is-current；点击另一张设为当前后两个面板即时更新', async () => {
  const trips = [
    { id: 7, destination: '成都', days: 2, preferences: [], itinerary: [] },
    { id: 8, destination: '西安', days: 3, preferences: [], itinerary: [] },
  ];
  let serverTrip = 7;
  const base = require('./helpers/frontend-dom').defaultFetch();
  const fetchSpy = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('/api/current-trip')) {
      serverTrip = JSON.parse(opts.body).tripId;
      return { ok: true, status: 200, body: null, json: async () => ({ ok: true, currentTripId: serverTrip }), text: async () => '' };
    }
    if (u.startsWith('/api/state')) {
      return {
        ok: true, status: 200, body: null, text: async () => '',
        json: async () => ({
          mode: 'local', version: '3.68.2', currentTripId: serverTrip, trips,
          memory: { facts: [], preferences: [], recentEvents: [] }, knowledge: {}, stats: {}, knowledgeSearch: {},
        }),
      };
    }
    if (u.startsWith('/api/workbench')) {
      const t = trips.find((x) => x.id === serverTrip) || trips[0];
      return {
        ok: true, status: 200, body: null, text: async () => '',
        json: async () => ({
          completed: 0, total: 7, stages: [], next: [], destination: t.destination,
          currentTrip: {
            source: 'selected_trip', sourceLabel: '当前选中行程', tripId: t.id,
            destination: t.destination, days: t.days, startDate: null, endDate: null, packItems: [],
            reminder: { countdownText: '日期待定', ready: false, tips: [], packCount: 0, packGroups: [] },
          },
        }),
      };
    }
    return base(url, opts);
  };
  await withFrontend(async ({ dom, mods }) => {
    mods.state.appState.currentTripId = 7;
    const box = dom.document.getElementById('trip-box');
    const btn7 = dom.createElement('button');
    const btn8 = dom.createElement('button');
    btn7.dataset.tripId = '7';
    btn8.dataset.tripId = '8';
    box.querySelectorAll = (sel) => (sel === '.trip-current-btn' ? [btn7, btn8] : []);
    mods.sidebar.renderTrips(trips);
    const html = box.innerHTML;
    assert.match(html, /trip-current-badge">当前</, '当前卡显示「当前」徽标');
    assert.match(html, /aria-pressed="true"/);
    assert.match(html, /aria-pressed="false"/);
    assert.match(html, /is-current/);
    assert.match(html, /设为当前行程/);

    btn8.dispatch('click');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(serverTrip, 8, '点击应调用 PUT /api/current-trip');
    assert.equal(mods.state.appState.currentTripId, 8);
    const p = dom.document.getElementById('packing-source').textContent;
    const r = dom.document.getElementById('sidebar-reminder-source').textContent;
    assert.equal(p, '当前选中行程 · 已保存行程 #8 · 西安 3 天');
    assert.equal(r, p, '切换后两个面板即时更新且来源一致');
  }, { fetchImpl: fetchSpy });
});

test('已保存行程：设为当前行程后自动回到规划页，以新会话上下文展示所选行程', async () => {
  const trips = [
    { id: 7, destination: '成都', days: 2, preferences: [], itinerary: [] },
    { id: 8, destination: '西安', days: 3, preferences: [], itinerary: [] },
  ];
  let serverTrip = 7;
  const workbenchCalls = [];
  const base = require('./helpers/frontend-dom').defaultFetch();
  const fetchSpy = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('/api/current-trip')) {
      serverTrip = JSON.parse(opts.body).tripId;
      return { ok: true, status: 200, body: null, text: async () => '', json: async () => ({ ok: true, currentTripId: serverTrip }) };
    }
    if (u.startsWith('/api/state')) {
      return {
        ok: true, status: 200, body: null, text: async () => '',
        json: async () => ({
          mode: 'local', version: '3.68.2', currentTripId: serverTrip, trips,
          memory: { facts: [], preferences: [], recentEvents: [] }, knowledge: {}, stats: {}, knowledgeSearch: {},
        }),
      };
    }
    if (u.startsWith('/api/messages')) {
      return {
        ok: true, status: 200, body: null, text: async () => '',
        json: async () => ({
          conversation: { id: 77, title: '旧会话' },
          messages: [{ role: 'user', content: '旧会话中尚未保存的草稿' }],
        }),
      };
    }
    if (u.startsWith('/api/workbench')) {
      workbenchCalls.push(u);
      const query = new URL(u, 'http://localhost').searchParams;
      const oldConversation = query.get('conversationId');
      if (oldConversation) {
        return {
          ok: true, status: 200, body: null, text: async () => '',
          json: async () => ({
            completed: 3, total: 7, stages: [], next: [], destination: '成都',
            currentTrip: {
              source: 'draft', sourceLabel: '当前草稿', tripId: null, destination: '成都', days: 3,
              startDate: null, endDate: null, packItems: [],
              reminder: { countdownText: '日期待定', ready: false, tips: [], packCount: 0, packGroups: [] },
            },
          }),
        };
      }
      const selectedId = Number(query.get('currentTripId')) || serverTrip;
      const selectedTrip = trips.find((trip) => trip.id === selectedId) || trips[0];
      return {
        ok: true, status: 200, body: null, text: async () => '',
        json: async () => ({
          completed: 0, total: 7, stages: [], next: [],
          destination: selectedTrip.destination, days: selectedTrip.days,
          currentTrip: {
            source: 'selected_trip', sourceLabel: '当前选中行程', tripId: selectedTrip.id,
            destination: selectedTrip.destination, days: selectedTrip.days,
            startDate: null, endDate: null, packItems: [],
            reminder: { countdownText: '日期待定', ready: false, tips: [], packCount: 0, packGroups: [] },
          },
        }),
      };
    }
    return base(url, opts);
  };
  await withFrontend(async ({ dom, mods }) => {
    assert.equal(mods.state.appState.conversationId, 77, '旧会话在切换前保持打开');
    mods.state.appState.currentTripId = 7;
    mods.main.switchPage('trips');
    const messages = dom.document.getElementById('messages');
    Object.defineProperty(messages, 'innerHTML', {
      configurable: true,
      get() { return this._innerHTML || ''; },
      set(value) { this._innerHTML = String(value); if (String(value) === '') this.children.length = 0; },
    });
    const box = dom.document.getElementById('trip-box');
    const btn7 = dom.createElement('button');
    const btn8 = dom.createElement('button');
    btn7.dataset.tripId = '7';
    btn8.dataset.tripId = '8';
    box.querySelectorAll = (sel) => (sel === '.trip-current-btn' ? [btn7, btn8] : []);
    mods.sidebar.renderTrips(trips);

    btn8.dispatch('click');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(serverTrip, 8, '点击调用 PUT /api/current-trip');
    assert.equal(mods.state.appState.currentTripId, 8);
    assert.equal(mods.state.appState.conversationId, null, '旧会话及草稿保留在会话档案，界面切换为选中行程上下文');
    assert.equal(dom.store.has('tuling.conversationId'), false, '旧的会话本地缓存已解除');
    assert.equal(dom.document.getElementById('saved-trips-page').hidden, true, '设置后自动离开已保存页');
    assert.equal(dom.document.getElementById('planning-page').hidden, false, '自动回到对话规划主界面');
    const selectedCall = workbenchCalls[workbenchCalls.length - 1];
    assert.doesNotMatch(selectedCall, /conversationId=\d+/, '新上下文不再带上旧会话草稿');
    assert.match(selectedCall, /currentTripId=8/, '工作台请求明确携带所选行程');
    const p = dom.document.getElementById('packing-source').textContent;
    const r = dom.document.getElementById('sidebar-reminder-source').textContent;
    assert.equal(p, '当前选中行程 · 已保存行程 #8 · 西安 3 天');
    assert.equal(r, p, '行李清单与行前提醒同步展示所选行程');
    assert.equal(dom.document.getElementById('ov-destination').textContent, '西安 · 3 天');
    assert.match(dom.document.getElementById('toast').textContent, /西安 · 3 天/);
    const collectText = (item) => [
      item.textContent || '', item.innerHTML || '',
      ...(item.children || []).map(collectText),
    ].join(' ');
    const messageText = messages.children.map(collectText).join('\n');
    assert.match(messageText, /你好，我是/);
    assert.doesNotMatch(messageText, /旧会话中尚未保存的草稿/);
  }, { fetchImpl: fetchSpy, localStorage: { 'tuling.conversationId': '77' } });
});

test('A3b：前端只渲染服务端 workbench（无本地拼 conversationId / 无顶层回退字段）', async () => {
  const fs = require('fs');
  const path = require('path');
  const app = ['main.js', 'render-chat.js', 'render-sidebar.js']
    .map((f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8')).join('\n');
  assert.doesNotMatch(app, /\.\.\.data\.workbench/, 'render-chat 不应本地展开 data.workbench');
  assert.match(app, /renderWorkbench\(data\.workbench\)/, 'render-chat 应直接渲染服务端 workbench');
  assert.doesNotMatch(app, /wb && wb\.reminder/, '行前提醒不应回退 wb.reminder（只读 wb.currentTrip）');
  assert.doesNotMatch(app, /wb && wb\.packItems/, '行李清单不应回退 wb.packItems（只读 wb.currentTrip）');

  await withFrontend(async ({ dom, mods }) => {
    // 顶层旧字段不渲染（不再本地拼接/回退）
    mods.sidebar.renderPacking({ packItems: [{ category: '证件', name: '顶层旧字段' }] });
    assert.doesNotMatch(dom.document.getElementById('packing-box').innerHTML, /顶层旧字段/,
      '没有 wb.currentTrip 时不应回退顶层 packItems');
    mods.sidebar.renderSidebarReminder({ reminder: { countdownText: '顶层旧快照', tips: ['顶层提示'], packCount: 0, packGroups: [] } });
    assert.doesNotMatch(dom.document.getElementById('sidebar-reminder-box').innerHTML, /顶层旧提示|顶层提示/,
      '没有 wb.currentTrip 时不应回退顶层 reminder');
    assert.equal(dom.document.getElementById('sidebar-reminder-countdown').textContent, '日期待定');

    // 服务端 workbench 没有 conversationId 字段时，下一步按钮用 appState.conversationId 即可
    mods.state.appState.conversationId = 77;
    const nextEl = dom.document.getElementById('workbench-next');
    const btnStub = dom.createElement('button');
    nextEl.querySelector = (sel) => (sel === 'button' ? btnStub : null);
    mods.sidebar.renderWorkbench({
      completed: 4, total: 7, stages: [], destination: '成都', days: 3,
      next: [{ key: 'packing', message: '帮我列个行李清单' }],
      currentTrip: {
        source: 'selected_trip', tripId: 7, destination: '成都', days: 3,
        packItems: [], reminder: { countdownText: '日期待定', tips: [], packCount: 0, packGroups: [] },
      },
    });
    assert.match(String(nextEl.innerHTML), /data-ctx="77"/, '下一步按钮的会话 id 应取 appState，而非本地拼进 wb');
  });
});

test('B3-T3 行为：refreshState 以服务端 currentTripId 为准并写回本地缓存（覆盖 localStorage 旧值）', async () => {
  const trips = [
    { id: 7, destination: '成都', days: 2, preferences: [], itinerary: [] },
    { id: 8, destination: '西安', days: 3, preferences: [], itinerary: [] },
  ];
  const base = require('./helpers/frontend-dom').defaultFetch();
  const jsonResponse = (obj) => ({
    ok: true, status: 200, body: null, json: async () => obj, text: async () => JSON.stringify(obj),
  });
  const fetchSpy = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('/api/state')) {
      return jsonResponse({
        mode: 'local', version: '3.68.2', currentTripId: 8, trips,
        memory: { facts: [], preferences: [], recentEvents: [] }, knowledge: {}, stats: {}, knowledgeSearch: {},
      });
    }
    if (u.startsWith('/api/health')) return jsonResponse({ mode: 'local', model: 'rule-only', version: '3.68.2' });
    if (u.startsWith('/api/workbench')) {
      return jsonResponse({
        completed: 0, total: 7, stages: [], next: [], destination: '西安',
        currentTrip: {
          source: 'selected_trip', tripId: 8, destination: '西安', days: 3,
          packItems: [], reminder: { countdownText: '日期待定', tips: [], packCount: 0, packGroups: [] },
        },
      });
    }
    if (u.startsWith('/api/conversations')) return jsonResponse({ ok: true, conversations: [] });
    return base(url, opts);
  };
  await withFrontend(async ({ dom, mods }) => {
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(mods.state.appState.currentTripId, 8, '应采纳服务端 currentTripId=8（覆盖本地旧值 7）');
    assert.equal(dom.store.get('tuling_current_trip_id'), '8', 'localStorage 应写回服务端值 8');
    assert.match(dom.document.getElementById('packing-source').textContent, /西安/, '面板应跟随服务端当前行程');
  }, { localStorage: { 'tuling_current_trip_id': '7' }, fetchImpl: fetchSpy });
});

test('B4-T2 行为：并发 refreshState 时旧响应不会覆盖新状态（refreshSeq 防倒退）', async () => {
  const base = require('./helpers/frontend-dom').defaultFetch();
  const jsonResponse = (obj) => ({
    ok: true, status: 200, body: null, json: async () => obj, text: async () => JSON.stringify(obj),
  });
  const statePayload = (id, dest, days) => ({
    mode: 'local', version: '3.68.2', currentTripId: null,
    trips: [{ id, destination: dest, days, preferences: [], itinerary: [] }],
    memory: { facts: [], preferences: [], recentEvents: [] }, knowledge: {}, stats: {}, knowledgeSearch: {},
  });
  let stateCalls = 0;
  let releaseFirst = null;
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('/api/state')) {
      stateCalls += 1;
      if (stateCalls === 1) {
        await new Promise((resolve) => { releaseFirst = resolve; });
        return jsonResponse(statePayload(1, '旧状态', 1));
      }
      return jsonResponse(statePayload(2, '新状态', 2));
    }
    if (u.startsWith('/api/health')) return jsonResponse({ mode: 'local', model: 'rule-only', version: '3.68.2' });
    if (u.startsWith('/api/workbench')) return jsonResponse({ completed: 0, total: 7, stages: [], next: [], destination: null });
    if (u.startsWith('/api/conversations')) return jsonResponse({ ok: true, conversations: [] });
    if (u.startsWith('/api/messages')) return jsonResponse({ conversation: null, messages: [] });
    return base(url, opts);
  };
  await withFrontend(async ({ mods }) => {
    for (let i = 0; i < 50 && !releaseFirst; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(releaseFirst, 'init 应已发出第一次 /api/state 请求');
    const newer = mods.main.refreshState();
    await newer;
    releaseFirst();
    await new Promise((r) => setTimeout(r, 80));
    const trips = mods.state.appState.state && mods.state.appState.state.trips;
    assert.ok(Array.isArray(trips) && trips.length === 1, '应保留最新状态（不被旧响应覆盖）');
    assert.equal(trips[0].destination, '新状态', '旧 refreshState 响应必须被丢弃');
  }, { fetchImpl });
});
