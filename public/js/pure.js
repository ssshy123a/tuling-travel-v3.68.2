// 途灵前端 · 纯函数模块（不依赖 DOM / 浏览器全局；浏览器以 ESM 加载，Node 测试可直接 import）。
// 保护点：safeUrl 的协议白名单、renderRich 的 HTML 转义、行李分组/空态判断与当前行程来源标注。
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}


/** URL 协议白名单：只放行相对路径与 http/https，阻断 javascript:/data:/vbscript: 注入 */
function safeUrl(value) {
  let u = String(value == null ? '' : value).trim();
  if (!u) return '#';
  // 去掉 Tab/换行/回车/空字节后再判定：浏览器会 strip 这些字符解释 javascript: URI
  const stripped = u.replace(/[\x00-\x20]/g, '');
  if (/^(?:javascript|data|vbscript|file):/i.test(stripped)) return '#';
  // 提取 scheme，只允许 http/https（相对路径无 scheme 也放行）
  const m = stripped.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (m && !/^(?:https?)$/i.test(m[1])) return '#';
  return u;
}

function inline(s) {
  return escapeHtml(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

function renderRich(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let list = null;
  const closeList = () => {
    if (list) { out.push(`</${list}>`); list = null; }
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) {
      closeList();
      out.push('<div class="gap"></div>');
      continue;
    }

    let m = line.match(/^\s*[-•]\s+(.*)$/);
    if (m) {
      if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; }
      out.push(`<li>${inline(m[1])}</li>`);
      continue;
    }

    m = line.match(/^\s*(\d+)[.、]\s+(.*)$/);
    if (m) {
      if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; }
      out.push(`<li>${inline(m[2])}</li>`);
      continue;
    }

    closeList();
    // Markdown 标题（### 小标题）：模型偶尔会输出 #/##/###，
    // 以前没有对应规则，直接以字面量显示成“### 📦 已保存内容概览:”，
    // 很难看。这里统一渲染成小标题样式。
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) out.push(`<div class="md-heading h${heading[1].length}">${inline(heading[2])}</div>`);
    else if (/^Day\s*\d+/i.test(line.trim())) out.push(`<div class="day-title">${inline(line.trim())}</div>`);
    else if (/^【.+】/.test(line.trim())) out.push(`<div class="pack-group">${inline(line.trim())}</div>`);
    else out.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  return out.join('');
}


/**
 * 行李清单按 category 分组（兼容 packGroups 结构：{category, names}）。
 * 无原型容器：分类名若为 __proto__/constructor，普通 {} 会拿到原型值导致 .push 崩溃。
 */
function groupPackItems(items) {
  const groups = Object.create(null);
  for (const it of Array.isArray(items) ? items : []) {
    const cat = (it && it.category) || '其他';
    const name = (it && it.name) || (typeof it === 'string' ? it : '');
    if (!name) continue;
    (groups[cat] = groups[cat] || []).push(name);
  }
  return groups;
}

/** 行李清单空态判定：'trip-no-pack'（当前行程还没生成清单）/ 'no-trip'（完全没有行程或草稿） */
function packingEmptyState(wb) {
  const ct = wb && wb.currentTrip ? wb.currentTrip : null;
  if (ct && ct.source && ct.source !== 'none') {
    return { kind: 'trip-no-pack', destination: ct.destination || null, days: ct.days || null };
  }
  return { kind: 'no-trip', destination: null, days: null };
}

/**
 * 行前提醒倒计时：按浏览器本地当前日期（now 可注入）从 currentTrip 的 startDate/endDate 计算，
 * 不依赖服务端渲染时刻；已结束行程返回「已结束」，无日期返回「日期待定」。
 */
function reminderCountdown(ct, now = new Date()) {
  const startRaw = ct && ct.startDate ? String(ct.startDate).slice(0, 10) : '';
  if (!startRaw) return '日期待定';
  const start = new Date(`${startRaw}T00:00:00`);
  if (Number.isNaN(start.getTime())) return '日期待定';
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const s = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const DAY = 86400000;
  const n = Math.round((s - today) / DAY);
  if (n > 1) return `还有 ${n} 天出发`;
  if (n === 1) return '明天出发';
  if (n === 0) return '今天出发';
  const endRaw = ct && ct.endDate ? String(ct.endDate).slice(0, 10) : startRaw;
  const endDate = new Date(`${endRaw}T00:00:00`);
  const e = Number.isNaN(endDate.getTime())
    ? s
    : new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
  if (e >= today) return '行程进行中';
  return '已结束';
}

/** 当前行程没有出发日期时给出行前提醒的补日期提示；有日期时返回空串 */
function reminderDateHint(ct) {
  const hasTrip = Boolean(ct && ct.source && ct.source !== 'none');
  if (!hasTrip) return '';
  const start = ct.startDate ? String(ct.startDate).slice(0, 10) : '';
  if (start && !Number.isNaN(new Date(`${start}T00:00:00`).getTime())) return '';
  return '出发日期还没定，告诉我「几月几号出发」，我帮你算倒计时。';
}

function currentTripSourceText(ct) {
  if (!ct || !ct.source || ct.source === 'none') return '';
  const detail = [ct.destination, ct.days ? `${ct.days} 天` : ''].filter(Boolean).join(' ');
  let base;
  if (ct.source === 'draft') base = ct.tripId ? `当前草稿 · 已保存行程 #${ct.tripId}` : '当前草稿';
  else if (ct.source === 'session_trip') base = `当前会话行程 · 已保存行程 #${ct.tripId}`;
  else if (ct.source === 'selected_trip') base = `当前选中行程 · 已保存行程 #${ct.tripId}`;
  else if (ct.source === 'only_trip') base = `唯一行程 · 已保存行程 #${ct.tripId}`;
  else if (ct.source === 'recent_trip') base = '最近保存行程 · 可切换';
  else base = ct.sourceLabel || ct.source;
  return detail ? `${base} · ${detail}` : base;
}

export {
  escapeHtml, safeUrl, inline, renderRich, groupPackItems, packingEmptyState, currentTripSourceText,
  reminderCountdown, reminderDateHint,
};
