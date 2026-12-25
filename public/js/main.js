// 途灵前端入口（ES module）：全局刷新、知识库检索、欢迎/会话恢复、AI 设置、事件绑定与初始化。
// 模块划分：utils.js（共享工具/常量）、state.js（状态与 localStorage）、api.js（请求/SSE）、
// render-sidebar.js（侧栏/面板渲染）、render-chat.js（消息与确认卡片渲染）、render-debug.js（调试面板渲染）。
// 由 index.html 以 <script type="module" src="/js/main.js"> 加载。
import {
  renderMemory, renderTrips, renderConversations, renderPacking, renderWorkbench, renderSystem, updateModeBadge, clearConversationPanels,
} from './render-sidebar.js?v=20261227a';
import {
  $, escapeHtml, SEARCH_MODE_LABELS, messagesEl, formEl, inputEl, resizeInput, toast,
} from './utils.js?v=20261227a';
import { STORAGE_KEY, appState, setCurrentTripId, setActivePage, workbenchUrl } from './state.js?v=20261227a';
import {
  addMessage, stagedFiles, renderStage, stageFiles, renderMsgAttachments, fileInputEl, sendMessage,
} from './render-chat.js?v=20261227a';
import {
  fetchAiStatusAndProviders, saveAiConfigRequest, testAiConfigRequest,
  reindexKnowledgeRequest, resetAiConfigRequest,
} from './api.js?v=20261227a';
import { initMapNav, refreshNavigationMap, syncNavigationFromTrip, updateWeatherForTrip } from './render-map.js?v=20261227a';

function remeasurePlanningMap() {
  const run = () => {
    try { refreshNavigationMap(); } catch (_) {}
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(run));
    return;
  }
  if (typeof setTimeout === 'function') setTimeout(run, 0);
}

function switchPage(pageValue, options = {}) {
  const pages = ['planning', 'conversations', 'trips'];
  const page = pages.includes(pageValue) ? pageValue : 'planning';
  const changed = appState.activePage !== page;
  const planning = $('planning-page');
  const conversations = $('conversations-page');
  const saved = $('saved-trips-page');
  const planningTab = $('page-tab-planning');
  const conversationsTab = $('page-tab-conversations');
  const tripsTab = $('page-tab-trips');
  setActivePage(page);

  if (planning) {
    planning.hidden = page !== 'planning';
    planning.setAttribute('aria-hidden', String(page !== 'planning'));
  }
  if (conversations) {
    conversations.hidden = page !== 'conversations';
    conversations.setAttribute('aria-hidden', String(page !== 'conversations'));
  }
  if (saved) {
    saved.hidden = page !== 'trips';
    saved.setAttribute('aria-hidden', String(page !== 'trips'));
  }
  [
    [planningTab, page === 'planning'],
    [conversationsTab, page === 'conversations'],
    [tripsTab, page === 'trips'],
  ].forEach(([tab, active]) => {
    if (!tab) return;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    if (options.focus && active && typeof tab.focus === 'function') tab.focus();
  });
  if (document.body && document.body.dataset) document.body.dataset.page = page;
  if (page === 'planning' && changed && options.remeasure !== false) remeasurePlanningMap();
  return page;
}

async function chooseCurrentTrip(id) {
  if (appState.sending) {
    toast('正在回复中，请稍候再切换行程');
    return null;
  }
  try {
    const resp = await fetch('/api/current-trip', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tripId: id }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) throw new Error(data.error || '设置失败');
    const selectedId = Number(data.currentTripId != null ? data.currentTripId : id);
    setCurrentTripId(data.currentTripId != null ? data.currentTripId : id);
    // 已保存行程要成为当前展示对象：保留旧会话及其草稿，界面切到一段新的选中行程上下文。
    // 这样既不会破坏用户未保存的规划，也不会被旧会话草稿/会话行程优先级覆盖。
    refreshSeq += 1;
    conversationSwitchSeq += 1;
    clearConversationPanels();
    try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    appState.conversationId = null;
    appState.lastMeta = null;
    appState.lastDone = null;
    appState.debugTools = [];
    appState.debugRefs = [];
    messagesEl.innerHTML = '';
    $('conv-label').textContent = '新会话';
    $('latency-label').textContent = '就绪';
    $('dbg-json').textContent = '{}';
    $('dbg-intent').textContent = '—';
    $('dbg-confidence').textContent = '—';
    $('dbg-source').textContent = '—';
    $('dbg-latency').textContent = '—';
    $('dbg-slots').innerHTML = '<span class="muted">等待第一条消息…</span>';
    $('dbg-tools').innerHTML = '<span class="muted">暂无</span>';
    $('dbg-refs').innerHTML = '<span class="muted">暂无</span>';
    welcome();
    const refreshed = await refreshState();
    switchPage('planning');
    const chosen = ((refreshed && refreshed.trips) || []).find((x) => Number(x.id) === selectedId);
    const label = chosen
      ? `${chosen.destination || '行程'}${chosen.days ? ` · ${chosen.days} 天` : ''}`
      : `行程 #${selectedId}`;
    if (refreshed) toast(`当前行程已切换为「${label}」`);
    return refreshed;
  } catch (e) {
    toast(`设置当前行程失败：${e.message}`);
    return null;
  }
}

/* ---------- 状态刷新 ---------- */


let refreshSeq = 0;
// 会话恢复/切换的请求令牌：快速切换或新建会话时，旧请求的结果必须丢弃，不能改动新会话的界面。
let restoreSeq = 0;
let conversationSwitchSeq = 0;
// B4-T4/B6-T2：会话列表分页状态（稳定 cursor：createdAt + id；refresh 时重置回首页 20 条）。
let conversationNextCursor = null;
let conversationHasMore = false;
let conversationLoadingMore = false;
let healthCache = null;
let healthFetchedAt = 0;

async function getHealthSnapshot(force = false) {
  if (!force && healthCache && Date.now() - healthFetchedAt < 60 * 1000) return healthCache;
  const response = await fetch('/api/health');
  const data = await response.json();
  if (response.ok !== false) {
    healthCache = data;
    healthFetchedAt = Date.now();
  }
  return data;
}

async function refreshState(options = {}) {
  // 并发请求序号：点击工作台阶段/连续对话时可能同时发出多次状态刷新，
  // 后返回的旧响应不能覆盖更新的工作台状态（否则界面会“倒退”）。
  const seq = ++refreshSeq;
  const conversationIdAtStart = appState.conversationId || null;
  const workbenchSnapshot = options.workbench && typeof options.workbench === 'object'
    ? options.workbench : null;
  try {
    const [stateResp, healthData, wbResp, convResp] = await Promise.all([
      fetch('/api/state'),
      getHealthSnapshot(Boolean(options.forceHealth)),
      workbenchSnapshot ? Promise.resolve(null) : fetch(workbenchUrl()),
      fetch('/api/conversations?limit=20'),
    ]);
    const s = await stateResp.json();
    const h = healthData;
    let wb = workbenchSnapshot || await wbResp.json().catch(() => null);
    const convData = await convResp.json().catch(() => null);
    const conversations = convResp.ok !== false && convData && Array.isArray(convData.conversations)
      ? convData.conversations : [];
    const conversationsHasMore = convResp.ok !== false && convData ? Boolean(convData.hasMore) : false;
    const nextCursor = convResp.ok !== false && convData && convData.nextCursor ? convData.nextCursor : null;
    if (seq !== refreshSeq || conversationIdAtStart !== (appState.conversationId || null)) return; // 已有更新的刷新/已切换会话，丢弃本次
    const trips = Array.isArray(s.trips) ? s.trips : [];
    // 当前行程选择以服务端 users.current_trip_id 为准（localStorage 仅作缓存）
    if (s.currentTripId !== undefined) {
      const rawSid = Number(s.currentTripId);
      const serverId = Number.isInteger(rawSid) && rawSid > 0 ? rawSid : null;
      if (serverId !== appState.currentTripId) {
        setCurrentTripId(serverId);
        const again = await fetch(workbenchUrl());
        wb = await again.json().catch(() => wb);
        if (seq !== refreshSeq || conversationIdAtStart !== (appState.conversationId || null)) return;
      }
    }
    // 选中的行程已被删除（或重置）：清掉本地选择并重新取工作台，让后端按优先级回退
    if (appState.currentTripId && !trips.some((t) => Number(t.id) === appState.currentTripId)) {
      setCurrentTripId(null);
      const again = await fetch(workbenchUrl());
      wb = await again.json().catch(() => wb);
      if (seq !== refreshSeq || conversationIdAtStart !== (appState.conversationId || null)) return;
    }
    appState.state = s;
    conversationNextCursor = nextCursor;
    conversationHasMore = conversationsHasMore && Boolean(conversationNextCursor);
    conversationLoadingMore = false;
    appState.conversations = conversations;
    renderMemory(s.memory);
    renderTrips(trips);
    renderConversations(conversations, { hasMore: conversationHasMore, loading: conversationLoadingMore });
    if ((workbenchSnapshot || wbResp.ok !== false) && wb && typeof wb === 'object') {
      renderWorkbench(wb);
      renderPacking(wb);
      const currentTrip = wb.currentTrip || {};
      const destination = currentTrip.destination || wb.destination || '';
      updateWeatherForTrip(destination, false, {
        date: currentTrip.startDate || wb.startDate || '',
        time: currentTrip.arriveTime || wb.arriveTime || '',
      });
      syncNavigationFromTrip({
        transport: currentTrip.transport || wb.transport || '',
        destination,
        startDate: currentTrip.startDate || wb.startDate || '',
        departTime: currentTrip.departTime || wb.departTime || '',
        ticketCode: currentTrip.ticketCode || wb.ticketCode || '',
      });
    } else {
      clearConversationPanels();
      toast('行程面板加载失败，已清空旧内容');
    }
    renderSystem(s);
    updateModeBadge(h.mode || s.mode, h.model || s.model, h.provider || s.provider);
    // 顶部版本号从 /api/health 动态写入：以前写死在 index.html 里，
    // 逐版升级后页面一直显示 v3.3，和实际版本（config.js）脱节。
    const verEl = $('app-version');
    if (verEl && h.version) verEl.textContent = `v${h.version}`;
    // 返回最新快照：chooseCurrentTrip 用它判断“选中是否被草稿/会话行程覆盖”，给出提示（Q3=A）
    return { wb, state: s, trips };
  } catch (e) {
    if (seq !== refreshSeq || conversationIdAtStart !== (appState.conversationId || null)) return null;
    clearConversationPanels();
    toast(`状态刷新失败：${e.message}`);
    return null;
  }
}

/* ---------- 知识库检索 ---------- */

async function searchKnowledge(query) {
  const box = $('kb-results');
  if (!query.trim()) { box.innerHTML = '<span class="muted">请输入关键词</span>'; return; }
  box.innerHTML = '<span class="muted">检索中…</span>';
  try {
    const r = await fetch(`/api/knowledge/search?q=${encodeURIComponent(query.trim())}`);
    const data = await r.json();
    const modeLabel = SEARCH_MODE_LABELS[data.mode] || data.mode || '检索';
    $('kb-mode').textContent = `${modeLabel}${data.fallback ? ' · 已回退' : ''}`;
    if (!data.results || !data.results.length) {
      box.innerHTML = '<span class="muted">没有命中条目</span>';
      return;
    }
    box.innerHTML = data.results.map((x) => {
      const scoreDetail = x.vector != null
        ? `混合 ${x.score} · 向量 ${x.vector} · BM25 ${x.bm25}`
        : `BM25 ${x.score}`;
      return `
      <div class="kb-item">
        <div class="kb-head"><b>${escapeHtml(x.title)}</b><span title="${escapeHtml(scoreDetail)}">${escapeHtml(x.city)} · ${x.score}</span></div>
        <div class="kb-snippet">${escapeHtml(x.snippet || '')}</div>
        <div class="kb-source">${escapeHtml(x.source || '')}</div>
      </div>`;
    }).join('');
  } catch (e) {
    box.innerHTML = `<span class="error-text">检索失败：${escapeHtml(e.message)}</span>`;
  }
}

/* ---------- 其他 ---------- */

function welcome() {
  const { wrap } = addMessage('assistant',
    '你好，我是**途灵**，你的旅行规划与行李清单助手。\n\n' +
    '你可以直接说：\n' +
    '- “下周末去长沙，两天，预算 800，不想太早起”\n' +
    '- “长沙周末下雨吗”\n' +
    '- “帮我列一下要带什么”\n' +
    '- 规划完成后说“就按这个保存”，我会先让你确认再写入行程库。\n\n' +
    '左栏是当前行程表与行李清单，右栏是行程工作台、地图导航、景点与长期记忆；会话和已保存行程可从顶部切换查看。');
  return wrap;
}

async function restoreConversation() {
  if (!appState.conversationId) { welcome(); return false; }
  const cid = Number(appState.conversationId);
  const token = ++restoreSeq;
  // 请求开始时锁定目标会话：响应回来时若用户已切换/新建会话，或响应不属于该会话，
  // 直接丢弃，不触碰 DOM 与状态（避免旧会话的消息/欢迎语写进当前会话）。
  const stillCurrent = () => token === restoreSeq && Number(appState.conversationId) === cid;
  try {
    const r = await fetch(`/api/messages?conversationId=${cid}`);
    if (!r.ok) throw new Error('会话不存在');
    const data = await r.json();
    if (!stillCurrent()) return false;
    const conv = data && data.conversation;
    if (!conv || Number(conv.id) !== cid) return false;
    $('conv-label').textContent = `会话 #${cid}`;
    if (!data.messages || !data.messages.length) { welcome(); return false; }
    const divider = document.createElement('div');
    divider.className = 'session-divider';
    divider.textContent = '已恢复上次会话';
    messagesEl.appendChild(divider);
    for (const m of data.messages) {
      const raw = String(m.content || '');
      const attachMatch = raw.match(/\n?<!--ATTACH:([^>]*)-->\s*$/);
      const text = attachMatch ? raw.replace(/\n?<!--ATTACH:[^>]*-->\s*$/, '') : raw;
      const { bubble } = addMessage(m.role === 'user' ? 'user' : 'assistant', text, {
        plain: m.role === 'user',
      });
      if (attachMatch && m.role === 'user') {
        const ids = attachMatch[1].split(',').filter(Boolean);
        fetch(`/api/attachments/info?ids=${encodeURIComponent(ids.join(','))}`)
          .then((r) => r.json())
          .then((d) => { if (d.ok && d.attachments) renderMsgAttachments(bubble, d.attachments); })
          .catch(() => {});
      }
    }
    $('conv-label').textContent = `会话 #${cid}`;
    return true;
  } catch (_) {
    // 网络失败/非 2xx：只有仍停留在发起请求的会话时才清理；已切走则不误清新会话。
    if (!stillCurrent()) return false;
    localStorage.removeItem(STORAGE_KEY);
    appState.conversationId = null;
    $('conv-label').textContent = '新会话';
    messagesEl.innerHTML = '';
    welcome();
    return false;
  }
}

/* ---------- 新建会话（T17a / BE-5） ---------- */

// 顶栏「新会话」：清掉 localStorage 旧 conversationId 与内存态，消息区回欢迎语；
// 下一条消息不带 conversationId 发给服务端，由服务端创建新会话并把 id 写回。
async function startNewConversation() {
  if (appState.sending) { toast('正在回复中，请稍候再新建会话'); return; }
  refreshSeq += 1;
  conversationSwitchSeq += 1; // 作废在途的会话恢复/切换收尾
  clearConversationPanels();
  try {
    localStorage.removeItem(STORAGE_KEY);
    appState.conversationId = null;
    appState.lastMeta = null;
    appState.lastDone = null;
    appState.debugTools = [];
    appState.debugRefs = [];
    messagesEl.innerHTML = '';
    $('conv-label').textContent = '新会话';
    $('latency-label').textContent = '就绪';
    $('dbg-json').textContent = '{}';
    $('dbg-intent').textContent = '—';
    $('dbg-confidence').textContent = '—';
    $('dbg-source').textContent = '—';
    $('dbg-latency').textContent = '—';
    $('dbg-slots').innerHTML = '<span class="muted">等待第一条消息…</span>';
    $('dbg-tools').innerHTML = '<span class="muted">暂无</span>';
    $('dbg-refs').innerHTML = '<span class="muted">暂无</span>';
    welcome();
    await refreshState();
    switchPage('planning');
    toast('已开始新会话');
  } catch (e) {
    toast(`新建会话失败：${e.message}`);
  }
}

/* ---------- 会话切换与删除（B3-T2 / O4） ---------- */

async function switchConversation(id) {
  const cid = Number(id);
  if (!Number.isInteger(cid) || cid <= 0) return false;
  if (appState.sending) { toast('正在回复中，请稍候再切换会话'); return false; }
  if (Number(appState.conversationId) === cid) {
    switchPage('planning');
    return true;
  }
  const switchToken = ++conversationSwitchSeq;
  refreshSeq += 1; // 使上一个会话尚在途的 refreshState 结果失效
  clearConversationPanels(); // 切换瞬间先清空三块旧会话内容
  try {
    appState.conversationId = cid;
    localStorage.setItem(STORAGE_KEY, String(cid));
  } catch (_) { /* ignore */ }
  appState.lastMeta = null;
  appState.lastDone = null;
  appState.debugTools = [];
  appState.debugRefs = [];
  messagesEl.innerHTML = '';
  $('conv-label').textContent = `会话 #${cid}`;
  $('latency-label').textContent = '就绪';
  const ok = await restoreConversation();
  // 恢复期间用户已切到别的会话/新建/删除/重置：丢弃本次切换的收尾提示与刷新，不能污染当前会话。
  if (switchToken !== conversationSwitchSeq) return false;
  if (appState.conversationId !== null && Number(appState.conversationId) !== cid) return false;
  if (!ok && appState.conversationId === null) {
    // 恢复失败（网络/会话不存在）：restoreConversation 已回落新会话；不拉全局 workbench，避免旧内容回流。
    clearConversationPanels();
    toast(`会话 #${cid} 加载失败，已回到新会话`);
    return false;
  }
  if (ok) {
    toast(`已切换到会话 #${cid}`);
  } else {
    toast(`已切换到会话 #${cid}（暂无消息）`);
  }
  await refreshState().catch(() => {});
  switchPage('planning');
  return ok;
}

async function loadMoreConversations() {
  if (conversationLoadingMore || !conversationHasMore || !conversationNextCursor) return false;
  // 与 refreshState 并发时丢弃过期页，避免把旧页追加到已刷新的首屏之后。
  const requestSeq = refreshSeq;
  conversationLoadingMore = true;
  renderConversations(appState.conversations || [], { hasMore: conversationHasMore, loading: true });
  try {
    const resp = await fetch(`/api/conversations?limit=20&beforeCreatedAt=${encodeURIComponent(conversationNextCursor.beforeCreatedAt)}&beforeId=${conversationNextCursor.beforeId}`);
    const data = await resp.json().catch(() => ({}));
    if (requestSeq !== refreshSeq) { conversationLoadingMore = false; return false; }
    if (resp.ok === false || data.ok === false) throw new Error(data.error || `加载失败（${resp.status || '网络错误'}）`);
    const incoming = Array.isArray(data.conversations) ? data.conversations : [];
    const existing = Array.isArray(appState.conversations) ? appState.conversations : [];
    const seen = new Set(existing.map((c) => Number(c.id)));
    const appended = incoming.filter((c) => c && Number(c.id) > 0 && !seen.has(Number(c.id)));
    appState.conversations = existing.concat(appended);
    const nextCursor = data.nextCursor || null;
    conversationNextCursor = nextCursor;
    conversationHasMore = Boolean(data.hasMore) && Boolean(nextCursor) && incoming.length > 0;
    conversationLoadingMore = false;
    renderConversations(appState.conversations, { hasMore: conversationHasMore, loading: false });
    return true;
  } catch (e) {
    if (requestSeq !== refreshSeq) { conversationLoadingMore = false; return false; }
    conversationLoadingMore = false;
    renderConversations(appState.conversations || [], { hasMore: conversationHasMore, loading: false });
    toast(`加载更多会话失败：${e.message}`);
    return false;
  }
}

async function deleteConversationById(id) {
  const cid = Number(id);
  if (!Number.isInteger(cid) || cid <= 0) return false;
  if (appState.sending) { toast('正在回复中，请稍候再删除会话'); return false; }
  const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
    ? window.confirm(`确定删除会话 #${cid} 吗？删除后该会话的消息及仅被它引用的附件会被清理，且无法恢复。`)
    : false;
  if (!confirmed) return false;
  try {
    const resp = await fetch(`/api/conversations/${cid}`, { method: 'DELETE' });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok === false || data.ok === false) throw new Error(data.error || `删除失败（${resp.status || '网络错误'}）`);
    if (Number(appState.conversationId) === cid) {
      // 删除当前会话：先作废在途刷新并清空旧面板，再回到空态/新会话。
      refreshSeq += 1;
      conversationSwitchSeq += 1; // 作废在途的会话恢复/切换收尾
      clearConversationPanels();
      try { localStorage.removeItem(STORAGE_KEY); } catch (_) { /* ignore */ }
      appState.conversationId = null;
      appState.lastMeta = null;
      appState.lastDone = null;
      appState.debugTools = [];
      appState.debugRefs = [];
      messagesEl.innerHTML = '';
      $('conv-label').textContent = '新会话';
      $('latency-label').textContent = '就绪';
      $('dbg-json').textContent = '{}';
      $('dbg-intent').textContent = '—';
      $('dbg-confidence').textContent = '—';
      $('dbg-source').textContent = '—';
      $('dbg-latency').textContent = '—';
      $('dbg-slots').innerHTML = '<span class="muted">等待第一条消息…</span>';
      $('dbg-tools').innerHTML = '<span class="muted">暂无</span>';
      $('dbg-refs').innerHTML = '<span class="muted">暂无</span>';
      welcome();
    }
    await refreshState().catch(() => {});
    toast(data.deleted ? `会话 #${cid} 已删除` : `会话 #${cid} 不存在或已删除`);
    return true;
  } catch (e) {
    toast(`删除会话失败：${e.message}`);
    return false;
  }
}

// P4：删除已保存行程（二次确认 → DELETE /api/trips/:id → refreshState 全量对齐）。
// 删除当前行程后由 refreshState 以服务端 currentTripId（null）为准清 localStorage 并重取工作台。
async function deleteTripById(id) {
  const tid = Number(id);
  if (!Number.isInteger(tid) || tid <= 0) return false;
  if (appState.sending) { toast('正在回复中，请稍候再删除行程'); return false; }
  const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
    ? window.confirm(`确定删除已保存行程 #${tid} 吗？删除后无法恢复；当前会话草稿与聊天记录不会被删除。`)
    : false;
  if (!confirmed) return false;
  try {
    const resp = await fetch(`/api/trips/${tid}`, { method: 'DELETE' });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok === false || data.ok === false || data.deleted === false) {
      throw new Error(data.error || `删除失败（${resp.status || '网络错误'}）`);
    }
    await refreshState().catch(() => {});
    toast(`行程 #${tid} 已删除`);
    return true;
  } catch (e) {
    toast(`删除行程失败：${e.message}`);
    return false;
  }
}

/* ---------- AI 设置 ---------- */

const aiState = { providers: [], status: null };

function aiLine(text, isError = false) {
  const el = $('ai-status-line');
  el.className = `ai-status-line ${isError ? 'err' : 'muted'}`;
  el.textContent = text;
}

function aiBusy(busy) {
  for (const id of ['ai-save', 'ai-test', 'ai-reset', 'ai-close', 'ai-reindex']) {
    const el = $(id);
    if (!el) continue;
    if (id === 'ai-reindex' && !busy) {
      el.disabled = $('ai-provider').value === 'local';
    } else {
      el.disabled = busy;
    }
  }
}

function applyAiPreset(providerId) {
  const provider = aiState.providers.find((p) => p.id === providerId);
  const status = aiState.status || {};
  const same = status.provider === providerId;
  $('ai-base-url').value = same ? (status.baseUrl || '') : (provider?.baseUrl || '');
  $('ai-model').value = same ? (status.model || '') : (provider?.model || '');
  $('ai-embedding-model').value = same
    ? ((status.embedding && status.embedding.model) || '')
    : (provider?.embeddingModel || '');
  $('ai-api-key').value = '';
  const local = providerId === 'local';
  for (const id of ['ai-base-url', 'ai-model', 'ai-api-key', 'ai-embedding-model']) $(id).disabled = local;
  $('ai-test').disabled = local;
  $('ai-reindex').disabled = local;
  $('ai-api-key').placeholder = same && status.hasKey
    ? `已配置 ${status.keyMasked || ''}，留空沿用`
    : '输入 API Key';
  if (local) {
    aiLine('本地规则模式：不调用大模型，知识库使用 BM25，完全离线可演示。');
  } else if (provider && provider.free) {
    const vision = provider.visionModel ? `视觉 OCR：${provider.visionModel}` : '视觉 OCR：不支持（用系统内置）';
    aiLine(`✓ 免费方案：${provider.label}。${provider.freeNote || ''} ${vision}`);
  } else {
    const needKey = provider?.requiresKey ? '需要 API Key' : '可免 Key（本地服务或自建接口）';
    const emb = provider?.embeddingModel
      ? `向量检索：${provider.embeddingModel}`
      : '未内置向量模型，可手动填写';
    aiLine(`${provider?.label || providerId} · ${needKey} · ${emb}`);
  }
}

async function loadAiConfig() {
  const { statusResp, status, providers } = await fetchAiStatusAndProviders();
  if (!statusResp.ok) throw new Error(status.error || '读取 AI 状态失败');
  aiState.status = status;
  aiState.providers = (providers.providers || status.providers || []);
  $('ai-provider').innerHTML = aiState.providers
    .map((p) => {
      const tag = p.smart ? ' · 免费·更智能' : (p.free ? ' · 免费' : (p.requiresKey ? ' · 需 Key' : ' · 可免 Key'));
      return `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}${tag}</option>`;
    })
    .join('');
  const current = aiState.providers.some((p) => p.id === status.provider) ? status.provider : 'local';
  $('ai-provider').value = current;
  applyAiPreset(current);
  if (status.enabled) {
    const emb = status.embedding || {};
    const index = (status.knowledgeSearch && status.knowledgeSearch.embedding) || {};
    const embText = emb.enabled
      ? `向量 ${emb.model}${index.ready ? ` · ${index.indexed}/${index.docs} 条` : ' · 待索引'}`
      : 'BM25 关键词';
    aiLine(`当前已启用：${status.providerLabel || status.provider} · ${status.model}${status.hasKey ? ` · Key ${status.keyMasked}` : ''} · ${embText}`, false);
    $('ai-status-line').className = 'ai-status-line ok';
  }
}

function openAiModal() {
  $('ai-modal').classList.remove('hidden');
  window.__aiModalOpener = document.activeElement;
  const firstEl = $('ai-modal').querySelector('button, input, select');
  if (firstEl) firstEl.focus();
  // Tab 焦点陷阱：只在模态框内循环
  if (!$('ai-modal').__trapBound) {
    $('ai-modal').__trapBound = true;
    $('ai-modal').addEventListener('keydown', (ev) => {
      if (ev.key !== 'Tab') return;
      const els = [...$('ai-modal').querySelectorAll('button, input, select, a[href]')].filter((x) => !x.disabled);
      if (!els.length) return;
      if (ev.shiftKey && document.activeElement === els[0]) { ev.preventDefault(); els[els.length - 1].focus(); }
      else if (!ev.shiftKey && document.activeElement === els[els.length - 1]) { ev.preventDefault(); els[0].focus(); }
    });
  }
  aiLine('正在读取配置…');
  loadAiConfig().catch((e) => aiLine(`读取失败：${e.message}`, true));
}

function closeAiModal() {
  $('ai-modal').classList.add('hidden');
  if (window.__aiModalOpener && window.__aiModalOpener.focus) window.__aiModalOpener.focus();
}

async function saveAiConfig() {
  const provider = $('ai-provider').value;
  const body = { provider };
  if (provider !== 'local') {
    body.baseUrl = $('ai-base-url').value.trim();
    body.model = $('ai-model').value.trim();
    body.embeddingModel = $('ai-embedding-model').value.trim();
    const apiKey = $('ai-api-key').value.trim();
    if (apiKey) body.apiKey = apiKey;
  }
  aiBusy(true);
  try {
    const { resp: r, data } = await saveAiConfigRequest(body);
    if (!r.ok) throw new Error(data.error || '保存失败');
    aiState.status = data;
    toast(data.enabled ? `已启用 ${data.providerLabel || data.provider}` : '已切换到本地模式');
    await refreshState({ forceHealth: true });
    closeAiModal();
  } catch (e) {
    aiLine(`保存失败：${e.message}`, true);
  } finally {
    aiBusy(false);
  }
}

async function testAiConfig() {
  const provider = $('ai-provider').value;
  if (provider === 'local') return;
  const body = {
    provider,
    baseUrl: $('ai-base-url').value.trim(),
    model: $('ai-model').value.trim(),
    embeddingModel: $('ai-embedding-model').value.trim(),
  };
  const apiKey = $('ai-api-key').value.trim();
  if (apiKey) body.apiKey = apiKey;
  aiBusy(true);
  aiLine('正在测试连接…');
  try {
    const { resp: r, data } = await testAiConfigRequest(body);
    if (!r.ok) throw new Error(data.error || '连接失败');
    const emb = data.embedding;
    let embText = '';
    if (emb && emb.ok) embText = ` · 向量 ${emb.dim} 维 ${emb.latencyMs}ms`;
    else if (emb && emb.skipped) embText = ` · ${emb.reason}`;
    else if (emb && emb.error) embText = ` · 向量不可用：${emb.error}`;
    aiLine(`连接成功：${data.providerLabel || data.provider} · ${data.model} · ${data.latencyMs} ms${embText} · ${data.sample || ''}`, false);
    $('ai-status-line').className = 'ai-status-line ok';
  } catch (e) {
    aiLine(`连接失败：${e.message}`, true);
  } finally {
    aiBusy(false);
  }
}

async function reindexKnowledge() {
  aiBusy(true);
  aiLine('正在重建知识向量索引…');
  try {
    const { resp: r, data } = await reindexKnowledgeRequest();
    if (!r.ok || data.ok === false) throw new Error(data.error || data.reason || '重建失败');
    aiLine(`索引完成：${data.indexed}/${data.docs} 条 · ${data.dim || '—'} 维 · ${data.model || ''}`, false);
    $('ai-status-line').className = 'ai-status-line ok';
    await refreshState({ forceHealth: true });
  } catch (e) {
    aiLine(`重建失败：${e.message}`, true);
  } finally {
    aiBusy(false);
  }
}

async function resetAiConfig() {
  if (!window.confirm('回退本地模式会清空 AI 配置并停止调用大模型，确定继续吗？')) return;
  aiBusy(true);
  try {
    const { resp: r, data } = await resetAiConfigRequest();
    if (!r.ok) throw new Error(data.error || '回退失败');
    aiState.status = data;
    toast('已回退到本地规则模式');
    await refreshState({ forceHealth: true });
    closeAiModal();
  } catch (e) {
    aiLine(`回退失败：${e.message}`, true);
  } finally {
    aiBusy(false);
  }
}

/* ---------- 事件绑定 ---------- */

formEl.addEventListener('submit', (e) => {
  e.preventDefault();
  sendMessage();
});

$('btn-attach-image').addEventListener('click', () => {
  fileInputEl.accept = 'image/png,image/jpeg,image/gif,image/webp,image/bmp';
  fileInputEl.click();
});
$('btn-attach-file').addEventListener('click', () => {
  fileInputEl.accept = '.png,.jpg,.jpeg,.gif,.webp,.bmp,.txt,.md,.json,.csv,.log,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip';
  fileInputEl.click();
});
fileInputEl.addEventListener('change', () => {
  stageFiles(fileInputEl.files);
  fileInputEl.value = '';
});
inputEl.addEventListener('input', resizeInput);
inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendMessage();
  }
});

document.querySelectorAll('.chip[data-text]').forEach((chip) => {
  chip.addEventListener('click', () => {
    if (appState.sending) return;
    sendMessage(chip.dataset.text || chip.textContent);
  });
});
$('quick-more').addEventListener('click', () => {
  const chips = $('quick-chips');
  const expanded = chips.classList.toggle('is-expanded');
  const button = $('quick-more');
  button.setAttribute('aria-expanded', String(expanded));
  button.textContent = expanded ? '收起' : '更多';
});

$('page-tab-planning').addEventListener('click', () => switchPage('planning'));
$('page-tab-conversations').addEventListener('click', () => switchPage('conversations'));
$('page-tab-trips').addEventListener('click', () => switchPage('trips'));
$('btn-saved-back').addEventListener('click', () => switchPage('planning', { focus: true }));
$('btn-conv-back').addEventListener('click', () => switchPage('planning', { focus: true }));
function handlePageTabKeydown(event, currentPage) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const pages = ['planning', 'conversations', 'trips'];
  const index = pages.indexOf(currentPage);
  const target = event.key === 'Home'
    ? pages[0]
    : event.key === 'End'
      ? pages[pages.length - 1]
      : pages[(index + (event.key === 'ArrowRight' ? 1 : -1) + pages.length) % pages.length];
  switchPage(target, { focus: true });
}
$('page-tab-planning').addEventListener('keydown', (event) => handlePageTabKeydown(event, 'planning'));
$('page-tab-conversations').addEventListener('keydown', (event) => handlePageTabKeydown(event, 'conversations'));
$('page-tab-trips').addEventListener('keydown', (event) => handlePageTabKeydown(event, 'trips'));

$('btn-new-conv').addEventListener('click', startNewConversation);
$('conv-load-more').addEventListener('click', loadMoreConversations);

$('btn-debug').addEventListener('click', () => {
  const panel = $('debug-panel');
  panel.classList.toggle('hidden');
  $('btn-debug').classList.toggle('active', !panel.classList.contains('hidden'));
});

$('btn-reset').addEventListener('click', async () => {
  if (appState.sending) return;
  if (!window.confirm('重置演示会清空当前用户的会话、行程与长期记忆，知识库会保留。确定继续吗？')) return;
  try {
    const r = await fetch('/api/demo/reset', { method: 'POST' });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || '重置失败');
    conversationSwitchSeq += 1; // 作废在途的会话恢复/切换收尾
    localStorage.removeItem(STORAGE_KEY);
    setCurrentTripId(null);
    stagedFiles.forEach((item) => { if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); });
    stagedFiles.length = 0;
    renderStage();
    appState.conversationId = null;
    appState.lastMeta = null;
    appState.lastDone = null;
    appState.debugTools = [];
    appState.debugRefs = [];
    messagesEl.innerHTML = '';
    $('dbg-json').textContent = '{}';
    $('dbg-intent').textContent = '—';
    $('dbg-confidence').textContent = '—';
    $('dbg-source').textContent = '—';
    $('dbg-latency').textContent = '—';
    $('dbg-slots').innerHTML = '<span class="muted">等待第一条消息…</span>';
    $('dbg-tools').innerHTML = '<span class="muted">暂无</span>';
    $('dbg-refs').innerHTML = '<span class="muted">暂无</span>';
    $('conv-label').textContent = '新会话';
    $('latency-label').textContent = '就绪';
    welcome();
    await refreshState();
    toast('演示数据已重置');
  } catch (e) {
    toast(`重置失败：${e.message}`);
  }
});

$('kb-form').addEventListener('submit', (e) => {
  e.preventDefault();
  searchKnowledge($('kb-input').value);
});

$('btn-ai').addEventListener('click', openAiModal);
$('ai-close').addEventListener('click', closeAiModal);
$('ai-modal').addEventListener('click', (e) => {
  if (e.target === $('ai-modal')) closeAiModal();
});
$('ai-provider').addEventListener('change', (e) => applyAiPreset(e.target.value));
$('ai-save').addEventListener('click', saveAiConfig);
$('ai-test').addEventListener('click', testAiConfig);
$('ai-reset').addEventListener('click', resetAiConfig);
$('ai-reindex').addEventListener('click', reindexKnowledge);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('ai-modal').classList.contains('hidden')) closeAiModal();
});

/* ---------- 启动 ---------- */

const ready = (async function init() {
  resizeInput();
  initMapNav();
  switchPage(appState.activePage, { remeasure: false });
  await refreshState();
  await restoreConversation();
  $('btn-debug').classList.add('active');
})();


export {
  refreshState, chooseCurrentTrip, startNewConversation, switchConversation, loadMoreConversations,
  deleteConversationById, deleteTripById,
  openAiModal, closeAiModal, switchPage, ready,
};
