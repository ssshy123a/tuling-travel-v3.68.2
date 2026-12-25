// 途灵前端 · 对话渲染与发送：消息气泡、附件暂存/上传/预览、工具结果卡片、确认卡片、
// 消息元信息（decorateMessage）以及 sendMessage（SSE 流式对话）。
// 与 render-sidebar.js 互相调用渲染函数（函数声明在实例化阶段已初始化，模块顶层不访问对方导出）。
import {
  $, escapeHtml, safeUrl, renderRich, scrollBottom, formatMs, formatSize, isImageFile,
  TOOL_LABELS, MATCH_LABELS, intentLabel, sourceLabel,
  messagesEl, inputEl, sendBtn, resizeInput, toast,
} from './utils.js?v=20261227a';
import { appState, setConversation } from './state.js?v=20261227a';
import { readSSE } from './api.js?v=20261227a';
import { renderWorkbench, renderSuggestion } from './render-sidebar.js?v=20261227a';
import { refreshState } from './main.js?v=20261227a';
import { renderDebugMeta, renderDebugTools, renderDebugRefs, updateDebugJson } from './render-debug.js?v=20261227a';

function addMessage(role, text = '', options = {}) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}${options.system ? ' system' : ''}`;

  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  if (role === 'user' || options.plain) bubble.textContent = text;
  else bubble.innerHTML = renderRich(text);
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  scrollBottom();
  return { wrap, bubble };
}

function addSystem(text) {
  return addMessage('assistant', text, { system: true, plain: true });
}

function addTyping() {
  const { wrap, bubble } = addMessage('assistant', '');
  bubble.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
  return { wrap, bubble };
}

/* ---------- 附件与 OCR ---------- */

const attachmentStageEl = $('attachment-stage');
const fileInputEl = $('file-input');
const stagedFiles = []; // { file, previewUrl, kind }

function renderStage() {
  attachmentStageEl.innerHTML = '';
  stagedFiles.forEach((item, i) => {
    const el = document.createElement('div');
    el.className = 'attach-item';
    if (item.previewUrl) {
      el.innerHTML = `<img src="${item.previewUrl}" alt="预览" />`;
    } else {
      el.innerHTML = '<div class="ai-icon">📄</div>';
    }
    const info = document.createElement('div');
    info.innerHTML = `<div class="ai-name">${escapeHtml(item.file.name)}</div><div class="ai-size">${formatSize(item.file.size)}</div>`;
    el.appendChild(info);
    const rm = document.createElement('button');
    rm.className = 'ai-remove'; rm.type = 'button'; rm.textContent = '×'; rm.title = '移除附件';
    rm.addEventListener('click', () => {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      stagedFiles.splice(i, 1);
      renderStage();
    });
    el.appendChild(rm);
    attachmentStageEl.appendChild(el);
  });
}

function stageFiles(fileList, imageOnly = false) {
  let added = 0;
  for (const file of Array.from(fileList || [])) {
    const image = isImageFile(file);
    if (imageOnly && !image) continue;
    if (file.size > 20 * 1024 * 1024) { toast(`「${file.name}」超过 20MB，已跳过`); continue; }
    stagedFiles.push({ file, image, previewUrl: image ? URL.createObjectURL(file) : null });
    added++;
  }
  if (added) renderStage();
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

async function uploadStaged() {
  const uploaded = [];
  for (const item of stagedFiles) {
    const base64 = await fileToBase64(item.file);
    const body = { name: item.file.name, mime: item.file.type || '', base64 };
    if (item.image) body.kind = 'image';
    const r = await fetch('/api/attachments', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.ok) throw new Error(data.error || `「${item.file.name}」上传失败`);
    uploaded.push(data.attachment);
  }
  return uploaded;
}

function openLightbox(url) {
  const box = document.createElement('div');
  box.className = 'lightbox';
  const img = document.createElement('img');
  img.src = url; img.alt = '图片预览';
  box.appendChild(img);
  const lightboxEsc = (ev) => { if (ev.key === 'Escape') { box.remove(); document.removeEventListener('keydown', lightboxEsc); } };
  document.addEventListener('keydown', lightboxEsc);
  box.addEventListener('click', () => box.remove());
  document.body.appendChild(box);
}

// 在消息气泡里渲染附件（图片缩略图 + 文件下载链接 + OCR 标记）
function renderMsgAttachments(bubble, items) {
  if (!items || !items.length) return;
  const row = document.createElement('div');
  row.className = 'msg-attachments';
  items.forEach((a) => {
    if (a.isImage) {
      const img = document.createElement('img');
      img.className = 'msg-attach-img'; img.src = safeUrl(a.url); img.alt = a.name; img.title = a.name;
      img.addEventListener('click', () => openLightbox(a.url));
      row.appendChild(img);
    } else {
      const link = document.createElement('a');
      link.className = 'msg-attach-file'; link.href = safeUrl(a.url);
      link.setAttribute('download', a.name || '');
      link.target = '_blank'; link.rel = 'noopener';
      link.innerHTML = `📎 ${escapeHtml(a.name || '文件')}`;
      row.appendChild(link);
    }
  });
  bubble.appendChild(row);
  // 识别/抽取结果用徽标说明，避免用户以为“文件没读进去”
  const badges = [];
  const ocrItems = items.filter((a) => a.ocrOk === true);
  if (ocrItems.length) badges.push(`✓ OCR 已识别 ${ocrItems.length} 张图片`);
  const fileTexts = items.filter((a) => !a.isImage && a.text);
  if (fileTexts.length) {
    const total = fileTexts.reduce((sum, a) => sum + String(a.text || '').length, 0);
    const kinds = [...new Set(fileTexts.map((a) => a.extKind).filter(Boolean))];
    const encodings = [...new Set(fileTexts.map((a) => a.encoding).filter((e) => e && e !== 'utf-8'))];
    badges.push(`✓ 已读取 ${fileTexts.length} 个文件正文（${total} 字${kinds.length ? `，${kinds.join('/')}` : ''}${encodings.length ? `，${encodings.join('/')} 编码` : ''}）`);
  }
  const failures = items.filter((a) => !a.isImage && !a.text && a.note);
  for (const f of failures.slice(0, 2)) {
    badges.push(`⚠ ${f.name}：${f.note}`);
  }
  for (const text of badges) {
    const badge = document.createElement('span');
    badge.className = 'ocr-badge';
    badge.textContent = text;
    bubble.appendChild(badge);
  }
}

function setSending(value) {
  appState.sending = value;
  sendBtn.disabled = value;
  sendBtn.textContent = value ? '生成中…' : '发送';
  document.querySelectorAll('.chip').forEach((c) => { c.disabled = value; });
}


function decorateMessage(wrap, meta, done) {
  const toolTrace = (done && done.toolTrace) || [];
  if (toolTrace.length) {
    let row = wrap.querySelector('.msg-tools');
    if (!row) {
      row = document.createElement('div');
      row.className = 'msg-tools';
      wrap.appendChild(row);
    }
    row.innerHTML = toolTrace.filter((t) => t && typeof t === 'object').map((t) => {
      const ok = t.ok !== false;
      return `<span class="tool-chip ${ok ? 'ok' : 'error'}" title="${escapeHtml(t.summary || t.error || '')}">
        <i></i>${escapeHtml(TOOL_LABELS[t.tool] || t.tool)}
        <em>${ok ? formatMs(t.latencyMs) : '失败'}</em>
      </span>`;
    }).join('');
  }

  if (meta) {
    const row = document.createElement('div');
    row.className = 'meta-row';
    const conf = meta.confidence != null ? `${(meta.confidence * 100).toFixed(0)}%` : '';
    row.innerHTML = `
      <span class="tag intent-tag">${escapeHtml(intentLabel(done?.intent || meta.intent))}</span>
      ${conf ? `<span class="tag">置信度 ${conf}</span>` : ''}
      <span class="tag subtle">${escapeHtml(sourceLabel(meta.source))}</span>
      <span class="tag subtle">${done?.mode && done.mode !== 'local' ? escapeHtml(done.model || 'AI') : '本地推理'}</span>
      ${done?.latencyMs != null ? `<span class="tag subtle">${formatMs(done.latencyMs)}</span>` : ''}
    `;
    wrap.appendChild(row);
  }

  const refs = (done && done.knowledgeRefs) || [];
  if (refs.length) {
    const details = document.createElement('details');
    details.className = 'refs';
    details.innerHTML = `
      <summary>参考了 ${refs.length} 条知识</summary>
      ${refs.map((r) => {
        const match = MATCH_LABELS[r.match] || '';
        const source = [match, r.source].filter(Boolean).join(' · ');
        return `<div class="ref-row"><span class="ref-title">${escapeHtml(r.title)}</span><span class="ref-source">${escapeHtml(source)}</span></div>`;
      }).join('')}
    `;
    wrap.appendChild(details);
  }
}

/* ---------- 聊天内工具结果卡片 ---------- */

function renderReminderCard(data) {
  const trip = data.trip || {};
  const sections = (data.sections || []).filter((sec) => sec && typeof sec === 'object').map((section) => `
    <div class="tool-card-section">
      <b>${escapeHtml(section.title)}</b>
      <ul>${(section.items || []).map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
    </div>`).join('');
  return `
    <div class="tool-card-head">
      <b>出发提醒 · ${escapeHtml(trip.destination || '行程')}</b>
      <span class="tool-card-badge">${escapeHtml(data.countdownText || '')}</span>
    </div>
    <div class="tool-card-meta">${escapeHtml(trip.dateRange || '日期待定')} · ${trip.days || 2} 天${trip.budget ? ` · 预算 ${trip.budget} 元` : ''}</div>
    ${sections}
    ${data.calendarUrl ? `<a class="tool-card-link" href="${escapeHtml(safeUrl(data.calendarUrl))}" download>下载日历</a>` : ''}
  `;
}

function renderTicketCard(data) {
  const rows = [
    ['类型', data.typeLabel],
    ['编号', data.code],
    ['路线', [data.from, data.destination].filter(Boolean).join(' → ')],
    ['日期', data.date],
    ['时间', [data.departTime, data.arriveTime].filter(Boolean).join(' - ')],
    ['座位/舱位', data.seat],
    ['票价', data.price != null ? `¥${data.price}` : ''],
  ].filter(([, value]) => value);
  const warnings = (data.warnings || []).filter((w) => typeof w === 'string' || typeof w === 'number').map((warning) => `<li>${escapeHtml(warning)}</li>`).join('');
  return `
    <div class="tool-card-head">
      <b>票据解析</b>
      <span class="tool-card-badge">${Math.round((data.confidence || 0) * 100)}%</span>
    </div>
    <div class="tool-card-kv">${rows.map(([key, value]) => `<div><span>${key}</span><b>${escapeHtml(value)}</b></div>`).join('')}</div>
    ${warnings ? `<div class="tool-card-warn"><b>需要核对</b><ul>${warnings}</ul></div>` : ''}
    <div class="tool-card-note">${escapeHtml(data.note || '')}</div>
  `;
}

function renderMergeCard(data) {
  const merged = (data.merged || []).map((pref) => `<span class="tag">${escapeHtml(pref)}</span>`).join('');
  const conflicts = (data.conflicts || []).filter((c) => c && typeof c === 'object').map((conflict) => {
    const owners = (conflict.owners || []).filter((o) => o && typeof o === 'object').map((owner) => `${owner.name}：${owner.preference}`).join(' / ');
    return `
      <div class="tool-card-conflict">
        <b>${escapeHtml(conflict.preference)}</b> 与 <b>${escapeHtml(conflict.conflictsWith)}</b>
        <span>${escapeHtml(owners)}</span>
        ${conflict.suggestion ? `<em>${escapeHtml(conflict.suggestion)}</em>` : ''}
      </div>`;
  }).join('');
  const people = (data.people || []).filter((p) => p && typeof p === 'object').map((person) => `
    <div class="tool-card-person"><b>${escapeHtml(person.name)}</b><span>${escapeHtml((person.preferences || []).join('、') || '未填写偏好')}</span></div>`).join('');
  return `
    <div class="tool-card-head">
      <b>多人偏好合并</b>
      <span class="tool-card-badge">${data.peopleCount || 0} 人</span>
    </div>
    <div class="tool-card-meta">${escapeHtml(data.summary || '')}</div>
    ${merged ? `<div class="tool-card-tags">${merged}</div>` : ''}
    ${conflicts}
    ${people}
  `;
}

function renderKnowledgeCard(data) {
  const results = (data.results || []).map((item, index) => `
    <div class="tool-card-knowledge">
      <b>${index + 1}. ${escapeHtml(item.title)}</b>
      <span>${escapeHtml([item.city, item.source].filter(Boolean).join(' · '))}</span>
      <p>${escapeHtml(item.snippet || '')}</p>
    </div>`).join('');
  return `
    <div class="tool-card-head">
      <b>知识库检索</b>
      <span class="tool-card-badge">命中 ${data.count || 0} 条</span>
    </div>
    ${results || '<div class="tool-card-note">没有找到匹配内容，可以换一个关键词或城市再试。</div>'}
  `;
}

function renderCalendarCard(data) {
  return `
    <div class="tool-card-head"><b>行程日历</b><span class="tool-card-badge">ICS</span></div>
    <div class="tool-card-meta">${escapeHtml(data.filename || '行程日历')}</div>
    ${data.downloadUrl ? `<a class="tool-card-link" href="${escapeHtml(safeUrl(data.downloadUrl))}" download>下载 ${escapeHtml(data.filename || '日历文件')}</a>` : '<div class="tool-card-note">暂无可下载的行程。</div>'}
  `;
}

function addArtifactCards(wrap, artifacts) {
  if (!Array.isArray(artifacts) || !artifacts.length) return;
  for (const artifact of artifacts) {
    const data = artifact && artifact.data;
    if (!data) continue;
    let html = '';
    if (artifact.type === 'reminder') html = renderReminderCard(data);
    else if (artifact.type === 'ticket') html = renderTicketCard(data);
    else if (artifact.type === 'merge') html = renderMergeCard(data);
    else if (artifact.type === 'knowledge') html = renderKnowledgeCard(data);
    else if (artifact.type === 'calendar') html = renderCalendarCard(data);
    if (!html) continue;
    const card = document.createElement('div');
    card.className = `tool-card tool-card-${artifact.type}`;
    card.innerHTML = html;
    wrap.appendChild(card);
  }
}

/* ---------- 确认卡片 ---------- */

function addConfirmCard(wrap, confirmation) {
  if (!confirmation || !confirmation.token) return;
  // 线上产品的确认对话框不应堆积：新的确认出现时，把旧的卡片标记为已过期并移除按钮，
  // 避免用户点到旧的已禁用卡片，也避免页面出现多张"确认保存"造成困惑。
  document.querySelectorAll('.confirm-card:not(.expired)').forEach((oldCard) => {
    oldCard.classList.add('expired');
    oldCard.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    const note = oldCard.querySelector('.confirm-status');
    if (note && !note.textContent) note.textContent = '已由新的确认替代';
    oldCard.style.opacity = '0.55';
  });
  const card = document.createElement('div');
  card.className = 'confirm-card';
  card.innerHTML = `
    <div class="confirm-head"><span class="confirm-icon">!</span>${escapeHtml(confirmation.header || "待确认操作 · 保存行程")}</div>
    <div class="confirm-summary">${escapeHtml(confirmation.summary || '请确认是否写入行程库')}</div>
    <div class="confirm-note">${escapeHtml(confirmation.note || "确认后才会写入数据库；取消不会保存，草稿仍可继续调整。")}</div>
    <div class="confirm-actions">
      <button type="button" class="primary-btn" data-decision="accept">${escapeHtml(confirmation.confirmLabel || "确认保存")}</button>
      <button type="button" class="ghost-btn" data-decision="reject">取消</button>
    </div>
    <div class="confirm-status"></div>
  `;
  wrap.appendChild(card);
  card.setAttribute('aria-busy', 'false');

  let confirmBusy = false;
  card.querySelectorAll('button[data-decision]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      // P3：连续点击/慢响应时只允许一次确认请求；失败时再解除保护允许重试。
      if (confirmBusy) return;
      confirmBusy = true;
      card.setAttribute('aria-busy', 'true');
      const decision = btn.dataset.decision;
      card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      const status = card.querySelector('.confirm-status');
      status.className = 'confirm-status';
      status.textContent = decision === 'accept' ? '正在写入行程库…' : '正在取消…';
      try {
        const resp = await fetch('/api/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: confirmation.token, decision }),
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || '确认失败');
        card.classList.add(data.decision === 'accepted' ? 'accepted' : 'rejected');
        status.textContent = data.message || (data.decision === 'accepted' ? '已保存' : '已取消');
        if (data.decision === 'accepted' && data.trip) {
          toast(`行程已保存：#${data.trip.id} ${data.trip.destination}`);
        }
        await refreshState();
        card.setAttribute('aria-busy', 'false');
      } catch (e) {
        confirmBusy = false;
        card.setAttribute('aria-busy', 'false');
        status.classList.add('error');
        status.textContent = e.message;
        card.querySelectorAll('button').forEach((b) => { b.disabled = false; });
      }
      scrollBottom();
    });
  });
}



/* ---------- 发送消息 ---------- */

async function sendMessage(rawText, options = {}) {
  if (appState.sending) return;
  // contextId：一键执行时指定产生该建议的会话。只允许与当前会话一致；当前为新会话空态时
  // 才允许绑定（options.conversationId）；不一致直接阻断，不再静默切会话。
  const currentCid = appState.conversationId ? Number(appState.conversationId) : null;
  const requestedRaw = options.conversationId != null ? Number(options.conversationId) : null;
  const requestedCid = Number.isInteger(requestedRaw) && requestedRaw > 0 ? requestedRaw : null;
  if (requestedCid && currentCid && requestedCid !== currentCid) {
    toast('当前会话已切换，请重新操作');
    return;
  }
  if (requestedCid && !currentCid) setConversation(requestedCid);
  let message = String(rawText || inputEl.value || '').trim();
  const hasFiles = stagedFiles.length > 0;
  if (!message && !hasFiles) return;
  if (!message) message = '请识别并总结我发送的附件';

  inputEl.value = '';
  resizeInput();
  const userMsg = addMessage('user', message, { plain: true });
  const { wrap, bubble } = addTyping();
  setSending(true);
  $('latency-label').textContent = hasFiles ? '上传附件中…' : '生成中…';

  // 上传附件，获得 id 列表后随对话请求发送（服务端自动 OCR/提取文本）
  let attachmentIds = [];
  let attachmentInfos = [];
  // 附件超限/截断提示来自 SSE（meta，done 兜底）：每条消息重置，且只提示一次
  let attachmentOmitted = 0;
  let attachmentTruncated = false;
  let attachmentLimitNotified = false;
  const notifyAttachmentLimits = () => {
    if (attachmentLimitNotified) return;
    if (!(attachmentOmitted > 0) && !attachmentTruncated) return;
    attachmentLimitNotified = true;
    const notices = [];
    if (attachmentOmitted > 0) notices.push(`还有 ${attachmentOmitted} 个附件未纳入本轮，请分批发送`);
    if (attachmentTruncated) notices.push('部分附件内容过长已截断');
    toast(notices.join('；'));
  };
  try {
    if (hasFiles) {
      attachmentInfos = await uploadStaged();
      attachmentIds = attachmentInfos.map((a) => a.id);
      stagedFiles.forEach((item) => { if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); });
      stagedFiles.length = 0;
      renderStage();
      renderMsgAttachments(userMsg.bubble, attachmentInfos);
    }
  } catch (e) {
    toast(`附件上传失败：${e.message}`);
    setSending(false);
    return;
  }
  $('latency-label').textContent = '生成中…';

  let reply = '';
  let started = false;
  let confirmData = null;
  let doneData = null;
  let streamError = null;
  let requestMeta = null;
  const toolEls = [];
  let streamRafPending = false; // 本条消息的 rAF 节流标志（独立于其他消息）

  // 本次发送锁定的会话：SSE 回写前校验用户仍停留在该会话（或已采纳服务端确认的新会话），
  // 避免旧请求的 meta/done/workbench 覆盖用户当前正在看的另一个会话。
  let streamConversationId = appState.conversationId || null;
  const canAdoptConversation = (id) => {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) return false;
    const current = appState.conversationId || null;
    return current === streamConversationId || current === n;
  };
  const adoptConversation = (id) => {
    if (!canAdoptConversation(id)) return false;
    const n = Number(id);
    if (Number(appState.conversationId) !== n) setConversation(n);
    streamConversationId = n;
    return true;
  };
  const responseBelongsToCurrent = () => (appState.conversationId || null) === streamConversationId;

  const updateToolChip = (data) => {
    let chip = toolEls.find((x) => x.name === data.name);
    if (!chip) {
      const el = document.createElement('span');
      el.className = 'tool-chip running';
      el.innerHTML = `<i></i><span class="tc-label">${escapeHtml(TOOL_LABELS[data.name] || data.name)}</span><em>运行中</em>`;
      let row = wrap.querySelector('.msg-tools');
      if (!row) {
        row = document.createElement('div');
        row.className = 'msg-tools';
        wrap.appendChild(row);
      }
      row.appendChild(el);
      chip = { name: data.name, el };
      toolEls.push(chip);
    }
    const stateEl = chip.el.querySelector('em');
    if (data.status === 'ok') {
      chip.el.className = 'tool-chip ok';
      stateEl.textContent = formatMs(data.latencyMs);
      if (data.summary) chip.el.title = data.summary;
    } else if (data.status === 'error') {
      chip.el.className = 'tool-chip error';
      stateEl.textContent = '失败';
      chip.el.title = data.error || '';
    }
  };

  try {
    const resp = await fetch('/api/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message, conversationId: appState.conversationId || undefined,
        attachments: attachmentIds.length ? attachmentIds : undefined,
        currentTripId: appState.currentTripId || undefined,
      }),
    });

    if (!resp.ok || !resp.body) {
      const data = await resp.json().catch(() => ({}));
      throw new Error(data.error || `服务返回 ${resp.status}`);
    }

    await readSSE(resp, {
      meta(msg) {
        requestMeta = msg;
        attachmentOmitted = Number(msg.attachmentOmitted) > 0 ? Number(msg.attachmentOmitted) : 0;
        attachmentTruncated = Boolean(msg.attachmentTruncated);
        notifyAttachmentLimits();
        if (msg.conversationId) {
          // 只在用户仍停留于本次发送的会话（或当前为新会话空态）时回写会话 id / 调试面板
          if (adoptConversation(msg.conversationId)) {
            renderDebugMeta(msg);
          }
        } else {
          renderDebugMeta(msg);
        }
        if (msg.attachments && msg.attachments.length && !attachmentInfos.length) {
          attachmentInfos = msg.attachments;
          renderMsgAttachments(userMsg.bubble, attachmentInfos);
        }
        if (responseBelongsToCurrent()) $('latency-label').textContent = '工具调用中…';
      },
      workbench(data) {
        // A3b：只渲染服务端 workbench，不再本地拼 conversationId；
        // 用户已切走时丢弃旧会话的 workbench 事件，避免覆盖当前三块面板。
        if (data.workbench && responseBelongsToCurrent()) {
          renderWorkbench(data.workbench);
        }
      },
      suggestion(data) {
        if (data.suggestion && responseBelongsToCurrent()) renderSuggestion(data.suggestion, data.conversationId);
      },
      tool(data) {
        if (!responseBelongsToCurrent()) return;
        const list = appState.debugTools.filter((t) => t.name !== data.name);
        list.push(data);
        renderDebugTools(list);
        updateToolChip(data);
      },
      delta(data) {
        if (!started) {
          bubble.innerHTML = '';
          started = true;
        }
        reply += data.chunk || '';
        // rAF 节流：每条消息独立的标志（避免全局标志跨消息竞态），每帧最多重绘一次
        if (streamRafPending) return;
        streamRafPending = true;
        requestAnimationFrame(() => {
          streamRafPending = false;
          bubble.innerHTML = renderRich(reply);
          scrollBottom();
        });
      },
      confirm(data) {
        confirmData = data;
      },
      done(data) {
        doneData = data;
        // meta 没送达这两个字段时，用 done 里的同名字段兜底；已提示过则不重复
        if (!attachmentLimitNotified) {
          if (doneData.attachmentOmitted !== undefined) {
            attachmentOmitted = Number(doneData.attachmentOmitted) > 0 ? Number(doneData.attachmentOmitted) : 0;
          }
          if (doneData.attachmentTruncated !== undefined) {
            attachmentTruncated = Boolean(doneData.attachmentTruncated);
          }
          notifyAttachmentLimits();
        }
        if (data.workbench && responseBelongsToCurrent()) renderWorkbench(data.workbench);
        if (!reply && data.reply) {
          reply = data.reply;
          bubble.innerHTML = renderRich(reply);
          started = true;
        }
        // 内容被长度截断时明确告知，并提供“继续”入口，避免用户以为到此为止
        if (data.truncated) {
          const note = document.createElement('div');
          note.className = 'stream-warning';
          note.innerHTML = '内容较长，已达单次输出上限。'
            + '<button class="mini-btn" type="button" style="margin-left:8px">继续输出</button>';
          note.querySelector('button').addEventListener('click', () => {
            if (appState.sending) return;
            sendMessage('请接着上面的内容继续写，不要重复已写过的部分。');
            note.remove();
          });
          wrap.appendChild(note);
        }
      },
      error(data) {
        streamError = data.message || '生成失败';
      },
    });
  } catch (e) {
    streamError = e.message;
  }

  if (!started && !reply) {
    bubble.classList.add('error-bubble');
    bubble.textContent = streamError ? `出错了：${streamError}` : '没有收到回复，请稍后重试。';
  } else if (streamError) {
    const warn = document.createElement('div');
    warn.className = 'stream-warning';
    warn.textContent = `生成中断：${streamError}`;
    wrap.appendChild(warn);
  }

  if (doneData) {
    // 用户已切到其它会话时，旧请求的 done 不回写当前会话的状态/调试面板/面板。
    if (responseBelongsToCurrent()) {
      appState.lastDone = doneData;
      if (doneData.conversationId) adoptConversation(doneData.conversationId);
      // 后端任何一条返回路径漏了字段，都不该让整条消息崩成「出错了」。
      // 以前这里直接 doneData.toolTrace.map(...)，后端少一个字段就抛
      // Cannot read properties of undefined (reading 'map')，
      // 用户看到的是红色报错，而回复内容其实是好的。
      const doneTools = Array.isArray(doneData.toolTrace) ? doneData.toolTrace : [];
      renderDebugTools(doneTools.map((t) => ({ ...t, status: t.ok ? 'ok' : 'error', name: t.tool })));
      renderDebugRefs(Array.isArray(doneData.knowledgeRefs) ? doneData.knowledgeRefs : []);
      $('dbg-latency').textContent = formatMs(doneData.latencyMs);
      $('latency-label').textContent = `完成 · ${formatMs(doneData.latencyMs)}`;
      updateDebugJson();
    }
  } else if (streamError) {
    if (responseBelongsToCurrent()) $('latency-label').textContent = '出错';
  }

  if (responseBelongsToCurrent()) {
    if (confirmData || (doneData && doneData.confirmation)) {
      addConfirmCard(wrap, confirmData || doneData.confirmation);
    }
    decorateMessage(wrap, requestMeta, doneData || null);
    if (doneData && doneData.artifacts) addArtifactCards(wrap, doneData.artifacts);
    scrollBottom();
  }
  setSending(false);
  await refreshState({
    workbench: doneData && responseBelongsToCurrent() && doneData.workbench
      ? doneData.workbench : undefined,
  }).catch(() => {});
}

/* ---------- 发送消息结束 ---------- */

export {
  addMessage, addSystem, addTyping, stagedFiles, attachmentStageEl, fileInputEl,
  renderStage, stageFiles, renderMsgAttachments, setSending, decorateMessage,
  addArtifactCards, addConfirmCard, sendMessage, openLightbox,
};
