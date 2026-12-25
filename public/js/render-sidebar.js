// 途灵前端 · 侧栏与面板渲染：renderMemory / renderTrips / renderPacking / renderWorkbench /
// renderItinerary / renderSidebarReminder / renderSuggestion / renderSystem / updateModeBadge。
// 与入口 main.js 存在运行时互相调用（sendMessage / refreshState / chooseCurrentTrip）；
// ES module 的函数声明在实例化阶段已初始化，模块顶层不访问对方导出，循环引用安全。
import {
  $, escapeHtml, scrollBottom, formatTime, messagesEl,
  MEMORY_KIND_LABELS, MEMORY_SOURCE_LABELS, SEARCH_MODE_LABELS,
  isAiMode, providerLabel, toast,
} from './utils.js?v=20261227a';
import { appState } from './state.js?v=20261227a';
import {
  currentTripSourceText, groupPackItems, packingEmptyState, reminderCountdown, reminderDateHint,
} from './pure.js?v=20261227a';
import { refreshState, chooseCurrentTrip, switchConversation, deleteConversationById, deleteTripById } from './main.js?v=20261227a';
import { sendMessage } from './render-chat.js?v=20261227a';
import { navigateToPlace, openPlaceDetail } from './render-map.js?v=20261227a';

/* ---------- 侧边栏 ---------- */

function renderMemory(mem, trips) {
  const box = $('memory-box');
  if (!mem) { box.innerHTML = '<span class="muted">暂无记忆</span>'; return; }
  const facts = mem.facts || [];
  $('memory-count').textContent = `${facts.length} 条`;

  if (!facts.length) {
    box.innerHTML = '<span class="muted">暂无记忆。告诉它“不想早起”“喜欢博物馆”或完成一次保存，就会写入长期记忆。</span>';
    return;
  }

  const prefs = (mem.preferences || []).map((p) => `<span class="memory-chip">${escapeHtml(p)}</span>`).join('');
  const factsHtml = facts.filter((f) => f && typeof f === 'object').map((f) => {
    const key = `${f.kind}:${f.value}`;
    const label = MEMORY_KIND_LABELS[f.kind] || f.kind;
    const src = MEMORY_SOURCE_LABELS[f.source] || f.source || '';
    return `<div class="memory-fact">
      <div class="mf-main">
        <span class="mf-kind">${escapeHtml(label)}</span>
        <span class="mf-value">${escapeHtml(f.value)}</span>
        <button type="button" class="mf-del" data-key="${escapeHtml(key)}" title="删除这条记忆">×</button>
      </div>
      <div class="mf-meta">${escapeHtml(src)}${f.confidence != null ? ` · 置信度 ${(f.confidence * 100).toFixed(0)}%` : ''}${f.updatedAt ? ` · ${formatTime(f.updatedAt)}` : ''}</div>
    </div>`;
  }).join('');

  const events = (mem.recentEvents || []).slice(0, 4).map((e) =>
    `<div class="memory-event"><span>${escapeHtml(e.summary || e.type)}</span><em>${formatTime(e.created_at || e.createdAt)}</em></div>`
  ).join('');

  box.innerHTML = `
    ${prefs ? `<div class="memory-chips">${prefs}</div>` : ''}
    <div class="memory-facts">${factsHtml}</div>
    ${events ? `<details class="memory-events"><summary>最近记忆事件</summary>${events}</details>` : ''}
  `;

  box.querySelectorAll('.mf-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.key;
      btn.disabled = true;
      try {
        const resp = await fetch('/api/memory/forget', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key }),
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || '删除失败');
        toast('已删除这条记忆');
        await refreshState();
      } catch (e) {
        toast(`删除失败：${e.message}`);
        btn.disabled = false;
      }
    });
  });
}

function renderTrips(trips) {
  const box = $('trip-box');
  const list = trips || [];
  $('trip-count').textContent = `${list.length} 个`;
  const pageCount = $('page-trip-count');
  if (pageCount) pageCount.textContent = `${list.length} 个`;
  if (!list.length) {
    box.innerHTML = '<span class="muted">暂无行程。规划完成后说“就按这个保存”，确认后写入。</span>';
    return;
  }

  box.innerHTML = list.filter((t) => t && typeof t === 'object').map((t) => {
    const isCurrent = Number(t.id) === appState.currentTripId;
    const days = (t.itinerary || []).filter((d) => d && typeof d === 'object').map((d) => `
      <div class="trip-day">
        <b>Day${d.day}${d.date ? ` · ${escapeHtml(d.date)}` : ''}</b>
        ${(d.items || []).filter(Boolean).map((it) => `<div class="trip-item"><span class="trip-item-time">${escapeHtml(it.time || '')}</span><span class="trip-item-name">${escapeHtml(it.name || '')}</span></div>`).join('')}
      </div>`).join('');
    return `<div class="trip-card${isCurrent ? ' current is-current' : ''}" data-trip-id="${escapeHtml(String(t.id))}">
      <div class="trip-head">
        <b>${escapeHtml(t.destination)}</b>
        <span>${t.days || 2} 天${isCurrent ? ' · <em class="trip-current-badge">当前</em>' : ''}</span>
      </div>
      <div class="trip-meta">
        ${t.dateRange ? `<span>${escapeHtml(t.dateRange)}</span>` : ''}
        ${t.budget ? `<span>预算 ${escapeHtml(String(t.budget))} 元</span>` : ''}
        ${t.transport ? `<span>${escapeHtml(t.transport)}</span>` : ''}
        <span>#${escapeHtml(String(t.id))}</span>
      </div>
      ${t.preferences && t.preferences.length ? `<div class="trip-prefs">${t.preferences.map((p) => `<span>${escapeHtml(p)}</span>`).join('')}</div>` : ''}
      <div class="trip-actions">
        <button class="mini-btn trip-current-btn${isCurrent ? ' is-current' : ''}" type="button" data-trip-id="${escapeHtml(String(t.id))}" aria-pressed="${isCurrent ? 'true' : 'false'}" title="${isCurrent ? '回到主界面并展示这段当前行程' : '设为当前行程并回到主界面'}">${isCurrent ? '查看当前行程' : '设为当前行程'}</button>
        <a class="mini-btn" href="/api/trips/${encodeURIComponent(String(t.id))}/calendar.ics" download>下载日历</a>
        <button class="mini-btn trip-delete-btn" type="button" data-trip-id="${escapeHtml(String(t.id))}" title="删除这段已保存行程" aria-label="删除行程 #${escapeHtml(String(t.id))}">删除</button>
        <details class="trip-details"><summary>查看行程</summary>${days || '<div class="muted">暂无日程明细</div>'}</details>
      </div>
    </div>`;
  }).join('');

  box.querySelectorAll('.trip-current-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.tripId);
      if (!Number.isInteger(id) || id <= 0) return;
      chooseCurrentTrip(id);
    });
  });
  box.querySelectorAll('.trip-delete-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.tripId);
      if (!Number.isInteger(id) || id <= 0) return;
      deleteTripById(id);
    });
  });
}

/* ---------- 会话列表（B3-T2 / O4）：列表 + 切换 + 删除 ---------- */

function renderConversations(convs, opts = {}) {
  const box = $('conv-list');
  if (!box) return;
  const list = (Array.isArray(convs) ? convs : [])
    .filter((c) => c && typeof c === 'object' && Number(c.id) > 0);
  const countEl = $('conv-count');
  if (countEl) countEl.textContent = `${list.length} 个`;
  const pageCount = $('page-conv-count');
  if (pageCount) pageCount.textContent = `${list.length} 个`;
  const moreBtn = $('conv-load-more');
  if (moreBtn) {
    const hasMore = Boolean(opts && opts.hasMore);
    const loading = Boolean(opts && opts.loading);
    if (moreBtn.classList) moreBtn.classList.toggle('hidden', !hasMore);
    moreBtn.disabled = loading || !hasMore;
    moreBtn.textContent = loading ? '加载中…' : '加载更多';
  }
  if (!list.length) {
    box.innerHTML = '<span class="muted">暂无历史会话。发送一条消息后会自动创建，可在这里切换或删除。</span>';
    return;
  }
  box.innerHTML = list.map((c) => {
    const id = Number(c.id);
    const isCurrent = id === Number(appState.conversationId);
    const title = c.title ? String(c.title) : `会话 #${id}`;
    const when = c.updatedAt ? String(c.updatedAt).replace('T', ' ').slice(0, 16) : '';
    const msgCount = Number(c.messageCount) || 0;
    return `<article class="trip-card conv-card${isCurrent ? ' current is-current' : ''}" data-conv-id="${escapeHtml(String(id))}">
      <div class="trip-head">
        <b>${escapeHtml(title)}</b>
        <span>${isCurrent ? '<em class="trip-current-badge">当前</em> · ' : ''}#${escapeHtml(String(id))}</span>
      </div>
      <div class="trip-meta">
        ${when ? `<span>${escapeHtml(when)}</span>` : ''}
        <span>${msgCount} 条消息</span>
      </div>
      <div class="trip-actions">
        <button class="mini-btn conv-switch-btn${isCurrent ? ' is-current' : ''}" type="button" data-conv-id="${escapeHtml(String(id))}" aria-pressed="${isCurrent ? 'true' : 'false'}"${isCurrent ? ' disabled' : ''}>${isCurrent ? '当前会话' : '打开会话'}</button>
        <button class="mini-btn conv-delete-btn" type="button" data-conv-id="${escapeHtml(String(id))}" title="删除该会话">删除</button>
      </div>
    </article>`;
  }).join('');
  box.querySelectorAll('.conv-switch-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.convId);
      if (!Number.isInteger(id) || id <= 0) return;
      if (id === Number(appState.conversationId)) return;
      switchConversation(id);
    });
  });
  box.querySelectorAll('.conv-delete-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.convId);
      if (!Number.isInteger(id) || id <= 0) return;
      deleteConversationById(id);
    });
  });
}

// 当前行程来源标注（行李清单与行前提醒共用）
/**
 * Q3=A（BE-2）：保留现有优先级（草稿 > 会话行程 > 选中）。
 * 用户手动选了另一条行程、但当前来源被草稿/会话行程盖住时，返回一句原因；
 * 无冲突返回 ''（不改变原有来源文案）。
 */
function tripPriorityNote(ct) {
  if (!ct || !ct.source) return '';
  if (ct.source !== 'draft' && ct.source !== 'session_trip') return '';
  const sel = Number(appState.currentTripId) || 0;
  if (!sel) return '';
  if (Number(ct.tripId) === sel) return ''; // 草稿基于所选行程 / 会话行程就是所选
  const which = ct.source === 'draft' ? '当前草稿' : '当前会话行程';
  return `已选 #${sel}，但${which}优先`;
}

function currentTripSourceWithNote(ct) {
  const base = currentTripSourceText(ct);
  const note = tripPriorityNote(ct);
  return note ? (base ? `${base} · ${note}` : note) : base;
}

// 左栏「行李清单」：数据源为 wb.currentTrip（与行前提醒同一份当前行程）
function renderPacking(wb) {
  const box = $('packing-box');
  const hint = $('packing-count');
  const srcEl = $('packing-source');
  if (!box) return;
  const ct = wb && wb.currentTrip ? wb.currentTrip : null;
  if (srcEl) srcEl.textContent = currentTripSourceWithNote(ct);
  // A3b：只读服务端 workbench.currentTrip，不再回退顶层 wb.packItems
  const items = ct ? (Array.isArray(ct.packItems) ? ct.packItems : []) : [];
  if (hint) hint.textContent = `${items.length} 项`;
  const overviewPacking = document.getElementById('ov-packing');
  if (overviewPacking) overviewPacking.textContent = String(items.length);
  if (!items.length) {
    if (packingEmptyState(wb).kind === 'trip-no-pack') {
      const brief = [ct.destination, ct.days ? `${ct.days} 天` : ''].filter(Boolean).join(' ');
      const label = brief ? `当前行程（${escapeHtml(brief)}）` : '当前行程';
      box.innerHTML = `<span class="muted">${label}还没有行李清单。</span>
        <div class="panel-empty-actions"><button class="chip pack-empty-cta" type="button" data-text="帮我列个行李清单" aria-label="为${escapeHtml(brief || '当前行程')}生成行李清单">帮我列个行李清单</button></div>`;
      // 复用顶部 chip 的 data-text + sendMessage 机制（按钮由本函数动态渲染，需单独绑定）
      box.querySelectorAll('.pack-empty-cta').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (appState.sending) return;
          sendMessage(btn.dataset.text || btn.textContent);
        });
      });
    } else {
      box.innerHTML = '<span class="muted">说「帮我列个行李清单」，我会按目的地天气和你的偏好生成。</span>';
    }
    return;
  }
  // 按 category 分组（纯函数 groupPackItems，无原型容器防 __proto__/constructor 分类名崩溃）
  const groups = groupPackItems(items);
  box.innerHTML = Object.keys(groups).map((cat) => `
    <div class="pack-group">
      <b>${escapeHtml(cat)}</b>
      <div class="pack-items">${groups[cat].map((n) => `<span class="pack-item">${escapeHtml(n)}</span>`).join('')}</div>
    </div>`).join('');
}

// 左栏「注意事项」：倒计时 + 行前要点（来自 wb.reminder.tips）
function renderWorkbench(wb) {
  if (!wb) { clearConversationPanels(); return; }
  $('workbench-progress').textContent = `${wb.completed || 0} / ${wb.total || 7}`;

  // 进度条：比纯文字更能一眼看出“走到第几步”
  const pct = wb.total ? Math.round(((wb.completed || 0) / wb.total) * 100) : 0;
  const bar = document.getElementById('workbench-bar');
  if (bar) {
    bar.style.width = `${pct}%`;
    bar.parentElement.title = `已完成 ${wb.completed || 0} / ${wb.total || 7} 步`;
  }

  // P3：确认保存后服务端会清空草稿顶层 destination（hasDraft=false），
  // 但 currentTrip 仍是已保存行程；摘要以 currentTrip 兜底，避免显示回「尚未确定目的地」。
  const ct = wb.currentTrip && wb.currentTrip.source && wb.currentTrip.source !== 'none' ? wb.currentTrip : null;
  const view = wb.destination ? wb : (ct ? {
    ...wb,
    destination: ct.destination || '',
    days: ct.days != null ? ct.days : wb.days,
    startDate: ct.startDate || wb.startDate,
    endDate: ct.endDate || wb.endDate,
  } : wb);
  const dest = view.destination ? `${escapeHtml(view.destination)}${view.days ? ` · ${view.days} 天` : ''}` : '尚未确定目的地';
  // 时间口径：优先显示起止日，其次才是用户的说法（dateRange）
  let when = '';
  if (view.startDate) {
    when = view.endDate && view.endDate !== view.startDate ? `${view.startDate} → ${view.endDate}` : view.startDate;
    if (view.dateRange && !/^\d{4}-\d{2}-\d{2}/.test(view.dateRange)) when += `（${view.dateRange}）`;
  } else if (view.dateRange) {
    when = view.dateRange;
  }
  const meta = [
    when,
    view.budget ? `预算 ${view.budget} 元` : '',
    view.transport || '',
    view.people && view.people > 1 ? `${view.people} 人` : '',
    view.origin ? `从${view.origin}出发` : '',
    view.ticketCode || '',
  ].filter(Boolean).map(escapeHtml).join(' · ');
  const overviewDestination = document.getElementById('ov-destination');
  if (overviewDestination) {
    overviewDestination.textContent = view.destination
      ? `${view.destination}${view.days ? ` · ${view.days} 天` : ''}`
      : '等待生成行程';
  }
  const overviewDates = document.getElementById('ov-dates');
  if (overviewDates) {
    overviewDates.textContent = when
      || (view.origin ? `从${view.origin}出发` : '目的地的行程概览会显示在这里');
  }
  const overviewDays = document.getElementById('ov-days');
  if (overviewDays) {
    const itineraryDays = ct && Array.isArray(ct.itinerary) ? ct.itinerary.length : 0;
    overviewDays.textContent = String(Number(view.days || itineraryDays) || itineraryDays || 0);
  }
  const overviewProgress = document.getElementById('ov-progress');
  if (overviewProgress) overviewProgress.textContent = `${pct}%`;
  const overviewCountdown = document.getElementById('ov-countdown');
  if (overviewCountdown) {
    overviewCountdown.textContent = ct ? reminderCountdown(ct, new Date()) : '待定';
  }

  // 偏好单独一行，避免和日期/预算挤在一行看不清
  const prefs = Array.isArray(view.preferences) ? view.preferences : [];
  const prefLine = prefs.length
    ? `<div class="wb-prefs">${prefs.slice(0, 6).map((p) => `<span>${escapeHtml(p)}</span>`).join('')}</div>`
    : '';

  // P5：工作台摘要不再展示「本轮更新」提示（lastChange 仍由服务端返回，供测试/调试与兼容使用）

  // 时段按角色分开展示：出发/到达（交通）与当天安排（游玩/用餐）不能混在一行，
  // 否则用户看到「08:00；15:00」分不清哪个是出发、哪个是开始玩。
  const times = Array.isArray(view.timeWindows) ? view.timeWindows : [];
  const dayTimes = Array.isArray(view.dayTimes) ? view.dayTimes : [];
  const timeRows = [];
  if (view.departTime || view.arriveTime || view.returnTime) {
    const bits = [];
    if (view.departTime) bits.push(`出发 ${escapeHtml(view.departTime)}`);
    if (view.arriveTime) bits.push(`到达 ${escapeHtml(view.arriveTime)}`);
    if (view.returnTime) bits.push(`返程 ${escapeHtml(view.returnTime)}`);
    timeRows.push(`<div class="wb-time-row"><span class="wb-time-tag tag-transport">交通</span>${bits.join(' → ')}</div>`);
  }
  if (dayTimes.length) {
    const items = dayTimes.slice(0, 4).map((w) => {
      const dayTag = w.dayIndex ? `D${w.dayIndex} ` : '';
      const role = w.roleLabel ? `<span class="wb-time-role">${escapeHtml(w.roleLabel)}</span>` : '';
      return `${escapeHtml(dayTag)}${escapeHtml(w.text || w.label || '')}${role}`;
    });
    timeRows.push(`<div class="wb-time-row"><span class="wb-time-tag tag-plan">安排</span>${items.join('；')}</div>`);
  }
  // 兜底：既没有角色化时段、也没有 dayTimes 时，仍把原始时段显示出来
  if (!timeRows.length && times.length) {
    timeRows.push(`<div class="wb-time-row"><span class="wb-time-tag tag-plan">时段</span>${times.slice(0, 3).map((w) => escapeHtml(w.text || w.label || '')).join('；')}</div>`);
  }
  const timeLine = timeRows.length ? `<div class="wb-times">${timeRows.join('')}</div>` : '';
  const nextKey = wb.next && wb.next[0] && wb.next[0].key;
  const ring = $('workbench-ring');
  if (ring && ring.style) {
    ring.style.background = `conic-gradient(#fff ${pct}%, rgba(255, 255, 255, 0.18) ${pct}% 100%)`;
    ring.dataset.progress = String(pct);
    ring.classList.toggle('complete', pct >= 100);
  }
  const ringValue = $('workbench-ring-value');
  if (ringValue) ringValue.textContent = `${pct}%`;
  const workbenchTitle = $('workbench-title');
  if (workbenchTitle) {
    workbenchTitle.textContent = pct >= 100
      ? '行程蓝图已完成'
      : (view.destination ? `正在完善「${view.destination}」` : '准备构建行程');
  }
  const workbenchCaption = $('workbench-caption');
  if (workbenchCaption) {
    const nextItem = wb.next && wb.next[0];
    workbenchCaption.textContent = nextItem && nextItem.key !== 'done'
      ? `下一步 · ${nextItem.label}`
      : `已完成 ${wb.completed || 0} / ${wb.total || 7} 步`;
  }

  $('workbench-summary').innerHTML = `<b>${dest}</b>${meta ? `<br><span class="muted">${meta}</span>` : ''}${prefLine}${timeLine}`;
  // 未保存修改提示：草稿与已保存行程分离，提醒用户「要保存才生效」
  const dirtyNote = $('workbench-dirty-note');
  if (dirtyNote) {
    if (wb && wb.savedTripId && wb.unsavedChanges) {
      dirtyNote.innerHTML = '当前修改<b>尚未保存</b>，已保存的行程仍是旧版本。说「保存行程」才会更新。';
      dirtyNote.classList.remove('hidden');
    } else {
      dirtyNote.innerHTML = '';
      dirtyNote.classList.add('hidden');
    }
  }
  // 侧边栏：当前行程表 + 行前提醒（与工作台同源，随每轮对话重绘）
  renderItinerary(wb);
  renderSidebarReminder(wb);
  // 行李清单与行前提醒都读 wb.currentTrip；SSE workbench 事件也经这里立即刷新
  renderPacking(wb);

  // 工作台阶段直接可点：点任一阶段 → 发送该阶段对应的动作消息（后端 stages[i].message），
  // 这样用户边聊天边点工作台也能及时跟上流程；正在发送时不重复触发。
  $('workbench-stages').innerHTML = (wb.stages || []).map((s, index) => {
    const cls = s.done ? 'done' : (s.key === nextKey ? 'next' : '');
    const act = s.done ? (s.actionLabel ? `重做/${s.actionLabel}` : '已完成') : (s.message || '');
    const hint = s.hint ? `<small>${escapeHtml(s.hint)}</small>` : '';
    return `<button class="wb-stage ${cls}" type="button" data-step="${index + 1}" data-stage="${escapeHtml(s.key)}" data-msg="${escapeHtml(s.message || '')}" title="${escapeHtml(act || s.hint || '')}"><span class="wb-stage-marker">${s.done ? '✓' : String(index + 1).padStart(2, '0')}</span><span class="wb-stage-copy"><span class="wb-stage-label">${escapeHtml(s.label)}</span>${hint}</span><span class="wb-stage-arrow">→</span></button>`;
  }).join('');
  $('workbench-stages').querySelectorAll('.wb-stage').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (appState.sending) return;
      const msg = e.currentTarget.dataset.msg;
      if (!msg) return;
      sendMessage(msg, appState.conversationId ? { conversationId: appState.conversationId } : {});
    });
  });

  const next = wb.next && wb.next[0];
  if (next && next.key !== 'done') {
    const ctxId = wb.conversationId || appState.conversationId || '';
    // 模型给出的建议标注来源，便于判断是「理解上下文」还是「规则兜底」
    const engineTag = wb.nextEngine === 'llm' ? '' : ' <span class="wb-engine">规则</span>';
    $('workbench-next').innerHTML = `<button class="wb-next-btn" type="button" data-ctx="${escapeHtml(String(ctxId))}" title="${escapeHtml(next.message || '')}">下一步：${escapeHtml(next.label)} →${engineTag}</button>`;
    $('workbench-next').querySelector('button').addEventListener('click', (e) => {
      if (appState.sending) return;
      const id = e.currentTarget.dataset.ctx;
      sendMessage(next.message, id ? { conversationId: Number(id) } : {});
    });
  } else {
    $('workbench-next').innerHTML = '<span class="muted">行程已完成全部步骤</span>';
  }
}

// 侧边栏「当前行程表」：每日安排明细，跟随草稿/已保存行程实时变化
function renderItinerary(wb) {
  const box = $('itinerary-box');
  const hint = $('itinerary-hint');
  if (!box) return;
  // P1：当前行程表与行李清单/行前提醒同源读取 wb.currentTrip；
  // 无 currentTrip 时保留 top-level wb.itinerary 兼容旧响应（如草稿聊天流）。
  const ct = wb && wb.currentTrip ? wb.currentTrip : null;
  const list = ct
    ? (Array.isArray(ct.itinerary) ? ct.itinerary : [])
    : (Array.isArray(wb && wb.itinerary) ? wb.itinerary : []);
  if (hint) {
    // 三态：草稿 / 已保存 #N / 基于 #N 的未保存修改（借鉴线上产品「草稿与已保存分离」）
    if (wb && wb.savedTripId && wb.unsavedChanges) hint.textContent = `未保存的修改 · 基于 #${wb.savedTripId}`;
    else if (ct && ct.source === 'session_trip') hint.textContent = `当前会话行程${ct.tripId ? ` #${ct.tripId}` : ''}`;
    else if (ct && ['selected_trip', 'only_trip', 'recent_trip'].includes(ct.source)) hint.textContent = `当前行程${ct.tripId ? ` #${ct.tripId}` : ''}`;
    else if (wb && wb.savedTripId) hint.textContent = `已保存 #${wb.savedTripId}`;
    else hint.textContent = (wb && wb.destination ? '草稿（未保存）' : '草稿');
  }
  if (!list.length) {
    box.innerHTML = '<span class="muted">还没有行程。说一句“我想去成都玩3天”，这里会跟着实时变化。</span>';
    return;
  }
  box.innerHTML = list.map((day) => {
    const items = (day.items || []).filter(Boolean).map((it) => {
      const nm = it.name || '';
      // 非地点的流程项（午餐/提示等）不做地图链接
      const clickable = !['午餐', '晚餐', '早餐', '自由活动', '返程准备', '路线已优化', '降雨提醒'].includes(nm);
      const arrivalModes = ['walking', 'biking', 'transit', 'subway', 'driving', 'rail', 'flight'];
      const travelMode = arrivalModes.includes(it.travelMode) ? it.travelMode : '';
      const travelLabel = String(it.travelLabel || '').trim();
      const travelReason = String(it.travelReason || '').trim();
      const nameHtml = clickable
        ? `<button class="itin-name itin-link" type="button" data-place="${escapeHtml(nm)}" data-travel-mode="${escapeHtml(travelMode)}" data-travel-label="${escapeHtml(travelLabel)}" data-travel-reason="${escapeHtml(travelReason)}" title="点击查看景点详情，并按当前位置推荐方式导航">${escapeHtml(nm)}</button>`
        : `<span class="itin-name">${escapeHtml(nm)}</span>`;
      const arrivalChip = clickable
        ? (travelMode
          ? `<span class="itin-travel-chip mode-${escapeHtml(travelMode)}" title="${escapeHtml(travelReason || `建议${travelLabel}前往`)}"><i></i>${escapeHtml(travelLabel || '智能推荐')}</span>`
          : '<span class="itin-travel-chip mode-auto" title="点击后结合当前位置与距离推荐出行方式"><i></i>智能推荐</span>')
        : '';
      return `
      <li class="itin-item">
        <span class="itin-time">${escapeHtml(it.time || '')}</span>
        ${nameHtml}
        ${arrivalChip}
        ${it.note ? `<span class="itin-note">${escapeHtml(String(it.note).split(' · ')[0])}</span>` : ''}
      </li>`;
    }).join('');
    return `<div class="itin-day">
      <div class="itin-day-head"><b>Day${escapeHtml(String(day.day))}</b>${day.date ? `<span>${escapeHtml(day.date)}</span>` : ''}${day.title ? `<em>${escapeHtml(day.title)}</em>` : ''}</div>
      <ul class="itin-list">${items || '<li class="itin-item"><span class="muted">暂无安排</span></li>'}</ul>
    </div>`;
  }).join('');
  // 地图联动：点行程安排里的地点 → 打开景点详情（含照片）并从当前位置导航到目的地
  const cityForMap = (ct && ct.destination) || (wb && wb.destination) || '';
  if (box.querySelectorAll) {
    box.querySelectorAll('.itin-link').forEach((btn) => {
      btn.addEventListener('click', () => {
        const place = (btn.dataset && btn.dataset.place) || btn.textContent || '';
        if (!place) return;
        const recommendation = btn.dataset && btn.dataset.travelMode
          ? {
            mode: btn.dataset.travelMode,
            label: btn.dataset.travelLabel || '',
            reason: btn.dataset.travelReason || '',
          }
          : null;
        openPlaceDetail(place, cityForMap);
        navigateToPlace(place, cityForMap, { autoRecommend: true, recommendation });
      });
    });
  }
}

// 侧边栏「行前提醒」：数据源为 wb.currentTrip.reminder（与行李清单同一份当前行程）
function renderSidebarReminder(wb) {
  const box = $('sidebar-reminder-box');
  const cdEl = $('sidebar-reminder-countdown');
  const srcEl = $('sidebar-reminder-source');
  if (!box) return;
  const ct = wb && wb.currentTrip && wb.currentTrip.source !== 'none' ? wb.currentTrip : null;
  // A3b：只读服务端 workbench.currentTrip，不回退顶层 wb.reminder；source=none 也不渲染通用提醒徽标/空清单。
  const r = ct ? ct.reminder : null;
  if (srcEl) srcEl.textContent = currentTripSourceWithNote(ct);
  // 倒计时按浏览器本地当前日期动态计算（覆盖服务端摘要里的渲染时刻快照）；无当前行程时退回摘要值
  const cdText = ct ? reminderCountdown(ct, new Date()) : ((r && r.countdownText) || '日期待定');
  if (cdEl) cdEl.textContent = cdText;
  const dateHint = reminderDateHint(ct);
  if (!r) {
    box.innerHTML = `<span class="muted">生成行程后会自动给出倒计时与提醒。</span>${dateHint ? `<p class="srem-date-hint">${escapeHtml(dateHint)}</p>` : ''}`;
    return;
  }
  const tips = (r.tips || []).map((t) => `<li>${escapeHtml(t)}</li>`).join('');
  const groups = (r.packGroups || []).map((g) =>
    `<div class="pack-group-row"><b>${escapeHtml(g.category)}</b><span>${(g.names || []).map(escapeHtml).join('、')}</span></div>`).join('');
  box.innerHTML = `
    <div class="srem-head">
      <span class="srem-badge${cdText === '已结束' ? ' ended' : ''}">${escapeHtml(cdText)}</span>
      <span class="muted">${r.packCount ? `清单 ${r.packCount} 项` : '清单待生成'}</span>
    </div>
    ${dateHint ? `<p class="srem-date-hint">${escapeHtml(dateHint)}</p>` : ''}
    ${tips ? `<ul class="srem-tips">${tips}</ul>` : ''}
    ${groups ? `<details class="srem-pack"><summary>查看行李清单（${r.packCount} 项）</summary>${groups}</details>` : ''}
  `;
}

// P1：切换/新建/删除会话或拉取失败时，立即清空上一个会话的三块面板与工作台遗留内容。
function clearConversationPanels() {
  renderItinerary(null);
  renderSidebarReminder(null);
  renderPacking(null);
  const summary = $('workbench-summary');
  if (summary) summary.innerHTML = '<span class="muted">当前会话暂无行程内容。</span>';
  const progress = $('workbench-progress');
  if (progress) progress.textContent = '0 / 7';
  const stages = $('workbench-stages');
  if (stages) stages.innerHTML = '';
  const next = $('workbench-next');
  if (next) next.innerHTML = '';
  const bar = $('workbench-bar');
  if (bar && bar.style) bar.style.width = '0%';
  const ring = $('workbench-ring');
  if (ring) {
    if (ring.style) ring.style.background = 'conic-gradient(rgba(255, 255, 255, 0.35) 0%, rgba(255, 255, 255, 0.18) 100%)';
    ring.classList.remove('complete');
  }
  const ringValue = $('workbench-ring-value');
  if (ringValue) ringValue.textContent = '0%';
  const title = $('workbench-title');
  if (title) title.textContent = '准备构建行程';
  const caption = $('workbench-caption');
  if (caption) caption.textContent = '每一步都会实时同步到左侧行程表';
  const dirtyNote = $('workbench-dirty-note');
  if (dirtyNote) {
    dirtyNote.innerHTML = '';
    dirtyNote.classList.add('hidden');
  }
}

function renderSuggestion(data, conversationId) {
  const box = document.createElement('div');
  box.className = 'suggestion-card';
  const ctxId = conversationId || data.conversationId || appState.conversationId || '';
  box.innerHTML = `
    <div class="suggestion-head">${escapeHtml(data.title || '下一步建议')} · ${escapeHtml(data.step || '')}</div>
    <div class="suggestion-body">${escapeHtml(data.label || '')}：${escapeHtml(data.message || '')}</div>
    <button class="suggestion-btn" type="button" data-ctx="${escapeHtml(String(ctxId))}">一键执行 →</button>
  `;
  box.querySelector('button').addEventListener('click', (e) => {
    if (appState.sending) return;
    const id = e.currentTarget.dataset.ctx;
    sendMessage(data.message, id ? { conversationId: Number(id) } : {});
    box.remove();
  });
  const last = messagesEl.querySelector('.msg.assistant:last-child');
  if (last) last.appendChild(box);
  else messagesEl.appendChild(box);
  scrollBottom();
}

function renderSystem(s) {
  const k = s.knowledge || {};
  const m = s.intentModel || {};
  const stats = s.stats || {};
  const ks = s.knowledgeSearch || {};
  const emb = ks.embedding || {};
  const ai = isAiMode(s.mode);
  const searchLabel = SEARCH_MODE_LABELS[ks.mode] || ks.mode || 'BM25';
  const searchDetail = emb.enabled
    ? `${searchLabel} · ${emb.indexed || 0}/${emb.docs || 0} 条已索引`
    : `${searchLabel} · 本地关键词`;
  $('system-hint').textContent = ai ? `${providerLabel(s.provider)} 在线` : '本地模式';
  $('system-box').innerHTML = `
    <div class="sys-row"><span>运行模式</span><b>${ai ? `${providerLabel(s.provider)} · ${escapeHtml(s.model || '')}` : '本地规则模式'}</b></div>
    <div class="sys-row"><span>模型</span><b>${escapeHtml(s.model || '—')}</b></div>
    <div class="sys-row"><span>知识库</span><b>${k.total || 0} 条 / ${k.cities || 0} 城市 / ${k.categories || 0} 类</b></div>
    <div class="sys-row"><span>知识检索</span><b>${escapeHtml(searchDetail)}</b></div>
    <div class="sys-row"><span>意图小模型（展示用）</span><b>${m.samples || 0} 条训练 / 词表 ${m.vocabSize || 0} · 不参与决策</b></div>
    <div class="sys-row"><span>对话与工具</span><b>${stats.messages || 0} 消息 / ${stats.toolCalls || 0} 次工具调用</b></div>
    <div class="sys-row"><span>版本</span><b>v${escapeHtml(s.version || '2.3.0')}</b></div>
    <div class="sys-note">外部天气不可用时自动回退到气候估计，并在回复中标注来源；未配置 AI 或向量模型时自动回退本地规则与 BM25，不影响演示。</div>
  `;
}

function updateModeBadge(mode, model, provider) {
  const badge = $('mode-badge');
  const ai = isAiMode(mode);
  badge.className = `mode-badge ${ai ? 'glm' : 'local'}`;
  const label = ai ? `${providerLabel(provider)} · ${model || 'AI'}` : '本地模式 · 离线可演示';
  badge.innerHTML = `<i></i><span>${escapeHtml(label)}</span>`;
  badge.title = ai
    ? `已启用 ${providerLabel(provider)}，低置信意图与回复改写由模型兜底`
    : '未配置 AI Key，使用本地规则 + 模板回复';
}

export {
  renderMemory, renderTrips, renderConversations, currentTripSourceText, renderPacking, renderWorkbench,
  renderItinerary, renderSidebarReminder, clearConversationPanels, renderSuggestion, renderSystem, updateModeBadge,
};
