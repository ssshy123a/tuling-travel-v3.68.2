// 途灵前端 · 调试面板渲染：槽位、意图元信息、工具调用、知识引用与本轮 JSON 快照。
import {
  $, escapeHtml, formatMs, TOOL_LABELS, MATCH_LABELS, intentLabel, sourceLabel,
} from './utils.js?v=20261227a';
import { appState, setConversation } from './state.js?v=20261227a';

/* ---------- 调试面板 ---------- */

function renderSlots(slots) {
  const box = $('dbg-slots');
  if (!slots) { box.innerHTML = '<span class="muted">本轮未抽取到槽位</span>'; return; }
  const fields = [
    ['destination', '目的地'], ['dateRange', '日期'], ['startDate', '出发'], ['endDate', '返程'],
    ['days', '天数'], ['budget', '预算'], ['transport', '交通'], ['people', '人数'], ['preferences', '偏好'],
  ];
  const chips = [];
  for (const [key, label] of fields) {
    const value = slots[key];
    if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) continue;
    const text = Array.isArray(value) ? value.join('、') : String(value);
    chips.push(`<span class="slot-chip"><em>${label}</em>${escapeHtml(text)}</span>`);
  }
  box.innerHTML = chips.length ? chips.join('') : '<span class="muted">本轮未抽取到槽位</span>';
}

function renderDebugMeta(meta) {
  if (!meta) return;
  appState.lastMeta = meta;
  const label = intentLabel(meta.intent);
  $('dbg-intent').textContent = label;
  $('dbg-confidence').textContent = meta.confidence != null ? `${(meta.confidence * 100).toFixed(0)}%` : '—';
  $('dbg-source').textContent = sourceLabel(meta.source);
  // 折叠摘要：只显示最关键的意图，保持侧栏清爽
  const summaryEl = $('debug-summary');
  if (summaryEl) summaryEl.textContent = label;
  renderSlots(meta.slots);
  if (meta.conversationId) setConversation(meta.conversationId);
}

function renderDebugTools(tools) {
  appState.debugTools = tools || [];
  const box = $('dbg-tools');
  if (!appState.debugTools.length) { box.innerHTML = '<span class="muted">暂无</span>'; return; }
  box.innerHTML = appState.debugTools.map((t) => {
    const status = t.status === 'running' ? 'running' : t.status === 'error' ? 'error' : 'ok';
    const right = t.status === 'running' ? '运行中' : (t.status === 'error' ? '失败' : formatMs(t.latencyMs));
    const detail = t.summary || t.error || '';
    return `<div class="tool-row ${status}" title="${escapeHtml(detail)}">
      <span class="tool-name">${escapeHtml(TOOL_LABELS[t.name] || t.name)}</span>
      <span class="tool-meta">${right}</span>
    </div>`;
  }).join('');
}

function renderDebugRefs(refs) {
  appState.debugRefs = refs || [];
  const box = $('dbg-refs');
  if (!appState.debugRefs.length) { box.innerHTML = '<span class="muted">暂无</span>'; return; }
  box.innerHTML = appState.debugRefs.map((r) => {
    const match = MATCH_LABELS[r.match] || r.match || '';
    const meta = [match, r.source].filter(Boolean).join(' · ');
    const score = r.vector != null
      ? ` · ${r.score}（B ${r.bm25} / V ${r.vector}）`
      : (r.score != null ? ` · ${r.score}` : '');
    return `
    <div class="ref-row">
      <span class="ref-title">${escapeHtml(r.title)}</span>
      <span class="ref-source">${escapeHtml(meta + score)}</span>
    </div>`;
  }).join('');
}

function updateDebugJson() {
  const meta = appState.lastMeta || {};
  const done = appState.lastDone || {};
  $('dbg-json').textContent = JSON.stringify({
    requestId: done.requestId || meta.requestId,
    conversationId: done.conversationId || meta.conversationId,
    intent: done.intent || meta.intent,
    confidence: done.confidence ?? meta.confidence,
    source: meta.source,
    mode: done.mode || meta.mode,
    model: done.model || meta.model,
    latencyMs: done.latencyMs,
    slots: meta.slots,
    action: done.action,
    toolTrace: (done.toolTrace || []).map((t) => ({ tool: t.tool, ok: t.ok, latencyMs: t.latencyMs, summary: t.summary, error: t.error })),
    knowledgeRefs: (done.knowledgeRefs || []).map((r) => ({ id: r.id, title: r.title, source: r.source, score: r.score, match: r.match, bm25: r.bm25, vector: r.vector })),
    knowledgeSearch: done.knowledgeSearch,
  }, null, 2);
}

// 选择当前行程：以服务端 users.current_trip_id 为准，本地只做缓存

export { renderSlots, renderDebugMeta, renderDebugTools, renderDebugRefs, updateDebugJson };
