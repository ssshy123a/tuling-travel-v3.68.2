// 长期记忆：SQLite 中的显式偏好画像 + 历史行程 + 记忆事件，跨会话复用
const db = require('./db');

const PREFERENCE_KINDS = new Set(['preference', 'pace', 'dietary']);

function normalizeValue(value) {
  // 去除零宽/不可见字符，避免同义事实分裂与 forget 失败
  return String(value || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().replace(/\s+/g, ' ');
}

function classifyKind(pref) {
  const v = String(pref || '');
  if (v === '偏好轻松行程' || v === '喜欢慢节奏') return 'pace';
  // 忌口/饮食约束归为 dietary（硬约束），不能当普通偏好
  if (/^(?:不吃|忌|避免|不要|过敏|素食|清真|纯素)/.test(v) || /(?:过敏|忌口|不吃|素食)$/.test(v)) return 'dietary';
  return 'preference';
}

function remember(userId, { kind, value, confidence = 0.8, source = 'user_explicit', evidence = '' }) {
  // confidence 必须有限且在 [0,1]：NaN 会让 SQLite NOT NULL 约束崩溃
  const conf = Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.8;
  const v = normalizeValue(value);
  if (!v) return null;
  // 无歧义 key：长度前缀，避免 (kind='a:b',value='c') 与 (kind='a',value='b:c') 碰撞
  const key = `${String(kind).length}:${kind}:${v}`;
  const ts = new Date().toISOString();
  db.run(
    `INSERT INTO user_memory (user_id, kind, key, value, confidence, source, evidence, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET
       confidence = MAX(user_memory.confidence, excluded.confidence),
        source = CASE WHEN excluded.confidence >= user_memory.confidence THEN excluded.source ELSE user_memory.source END,
        evidence = CASE WHEN excluded.confidence >= user_memory.confidence AND excluded.evidence != '' THEN excluded.evidence ELSE user_memory.evidence END,
       updated_at = excluded.updated_at`,
    userId, kind, key, v, conf, source, evidence, ts, ts,
  );
  const _row = db.get('SELECT confidence FROM user_memory WHERE user_id = ? AND key = ?', userId, key);
  return { kind, value: v, confidence: _row ? _row.confidence : conf, source };
}

function rememberPreference(userId, value, options = {}) {
  return remember(userId, {
    kind: classifyKind(value),
    value,
    confidence: options.confidence ?? 0.85,
    source: options.source || 'user_explicit',
    evidence: options.evidence || '',
  });
}

function rememberBudget(userId, budget, options = {}) {
  // 长期记忆不记录预算：预算是单次行程的硬约束，不进用户画像（借鉴 TravelAgent 论文的分层）
  return null;
}
function rememberTransport(userId, transport, options = {}) {
  if (!transport) return null;
  return remember(userId, {
    kind: 'transport',
    value: transport,
    confidence: options.confidence ?? 0.8,
    source: options.source || 'inferred',
    evidence: options.evidence || '',
  });
}

function rememberDestination(userId, destination) {
  if (!destination) return null;
  return remember(userId, {
    kind: 'destination',
    value: destination,
    confidence: 0.6,
    source: 'trip_history',
    evidence: '历史行程目的地',
  });
}

function rememberFromSlots(userId, slots, source = 'user_explicit') {
  if (!slots || typeof slots !== 'object') return [];
  const updates = [];
  for (const pref of slots.preferences || []) {
    const r = rememberPreference(userId, pref, { source, confidence: 0.9 });
    if (r) updates.push(r);
  }
  if (slots.transport) {
    const r = rememberTransport(userId, slots.transport, { source, confidence: 0.8 });
    if (r) updates.push(r);
  }
  if (slots.budget) {
    const r = rememberBudget(userId, slots.budget, { source: 'inferred', confidence: 0.65 });
    if (r) updates.push(r);
  }
  return updates;
}

function addEvent(userId, type, summary, payload = null) {
  db.run(
    'INSERT INTO memory_events (user_id, type, summary, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
    userId, type, summary, payload ? JSON.stringify(payload) : null, new Date().toISOString(),
  );
}

const PREFERENCE_REPLACEMENTS = [
  {
    when: (text, prefs) => prefs.includes('不吃辣') || /不吃辣|不能吃辣|忌辣|怕辣|清淡/.test(text),
    remove: ['偏好辣', '喜欢辣', '爱吃辣', '无辣不欢', '偏好重辣'],
  },
  {
    when: (text, prefs) => prefs.includes('喜欢自然风景') || /自然风景|自然风光|大自然/.test(text),
    remove: ['喜欢博物馆', '偏好购物', '偏好夜生活'],
  },
];

function removePreferenceValues(userId, values) {
  let changes = 0;
  for (const value of values || []) {
    changes += db.run(
      "DELETE FROM user_memory WHERE user_id = ? AND value = ? AND kind IN ('preference', 'pace', 'dietary')",
      userId, value,
    ).changes;
  }
  return changes;
}

function preferenceRemovalsForChange(text, prefs = []) {
  const t = String(text || '');
  const list = Array.isArray(prefs) ? prefs : [];
  const out = new Set();
  for (const rule of PREFERENCE_REPLACEMENTS) {
    if (rule.when(t, list)) rule.remove.forEach((v) => { if (!list.includes(v)) out.add(v); });
  }
  return [...out];
}

/** 用户明确改偏好：删除被替换的旧偏好，再写入新偏好；用于新规划/调整/否定边界。 */
function applyPreferenceChange(userId, text, prefs = []) {
  const list = (Array.isArray(prefs) ? prefs : []).map(normalizeValue).filter(Boolean);
  const removals = preferenceRemovalsForChange(text, list);
  const removed = removePreferenceValues(userId, removals);
  const updates = rememberFromSlots(userId, { preferences: list }, 'user_explicit');
  if (removed || updates.length) {
    addEvent(userId, 'preference_changed', `偏好变更：新增 ${list.join('、') || '无'}${removals.length ? `；移除 ${removals.join('、')}` : ''}`, { text, removals, added: list });
  }
  return { added: updates, removed: removals, removedCount: removed };
}

function applyFeedback(userId, text) {
  const updates = [];
  const add = (pref, reason) => {
    if (updates.some((u) => u.value === pref)) return;
    const r = rememberPreference(userId, pref, { source: 'feedback', confidence: 0.9, evidence: text });
    updates.push({ ...r, reason });
  };

  if (/太赶|太累|很累|行程.*满|赶死/.test(text)) add('偏好轻松行程', '下次降低每日景点数量');
  if (/不[^，。]{0,4}早起|睡懒觉|自然醒/.test(text)) add('不早起', '行程从上午晚些时候开始');
  if (/博物馆|博物院|看展/.test(text)) add('喜欢博物馆', '优先安排博物馆类景点');
  if (/太辣|不吃辣|清淡/.test(text)) add('不吃辣', '推荐餐厅时避开重辣');
  if (/自然风景|自然风光|大自然/.test(text)) add('喜欢自然风景', '优先安排自然风景类景点');
  if (/海边|海岛|沙滩/.test(text) && /下次|以后|喜欢|想/.test(text)) add('偏好海滨', '优先推荐滨海目的地');
  if (/高铁|动车/.test(text) && /以后|下次|都|还是/.test(text)) {
    const r = rememberTransport(userId, '高铁', { source: 'feedback', confidence: 0.9 });
    updates.push({ ...r, reason: '后续行程默认按高铁估算' });
  }
  if (/预算.*(超|不够|太高)|太贵|省钱/.test(text)) {
    const r = remember(userId, { kind: 'preference', value: '控制预算', confidence: 0.85, source: 'feedback', evidence: text });
    updates.push({ ...r, reason: '后续推荐更省钱的方案' });
  }
  // 反馈里明确否定/替换旧偏好时，不以「追加」结束：旧偏好必须退出记忆。
  if (updates.some((u) => u.value === '不吃辣')) removePreferenceValues(userId, preferenceRemovalsForChange(text, ['不吃辣']));
  if (updates.some((u) => u.value === '喜欢自然风景')) removePreferenceValues(userId, preferenceRemovalsForChange(text, ['喜欢自然风景']));

  if (updates.length) {
    addEvent(userId, 'feedback', `从反馈中更新 ${updates.length} 条记忆`, { text, updates });
  } else if (/满意|开心|不错|失望|一般|体验/.test(text)) {
    addEvent(userId, 'feedback', '记录一次行程感受反馈（未产生新偏好）', { text });
  }
  return updates.map((u) => `已记住：${u.value}（${u.reason}）`);
}

/**
 * 记录一次行程变更：写入记忆事件，并把“这次改动”沉淀为可复用的历史，
 * 让下次改行程时能回忆起“上一版是什么样、改过什么”。
 */
function rememberRevision(userId, { destination, from, to, changes, conversationId }) {
  if (!destination) return null;
  const parts = [];
  if (from && to) {
    if (from.days !== to.days) parts.push(`${from.days || '?'} 天→${to.days || '?'} 天`);
    if (from.budget !== to.budget) parts.push(`预算 ${from.budget || '未定'}→${to.budget || '未定'}`);
    if (from.startDate !== to.startDate) parts.push(`日期 ${from.startDate || '未定'}→${to.startDate || '未定'}`);
    if (from.destination !== to.destination) parts.push(`目的地 ${from.destination || '?'}→${to.destination || '?'}`);
  }
  if (Array.isArray(changes) && changes.length) parts.push(...changes);
  const summary = parts.length
    ? `调整行程：${destination}（${parts.join('，')}）`
    : `调整行程：${destination}`;
  addEvent(userId, 'trip_revised', summary, {
    destination,
    conversationId: conversationId || null,
    from: from ? { days: from.days, budget: from.budget, startDate: from.startDate, destination: from.destination } : null,
    to: to ? { days: to.days, budget: to.budget, startDate: to.startDate, destination: to.destination } : null,
  });
  return summary;
}

function rememberTrip(userId, trip) {
  if (!trip || typeof trip !== 'object') return null;
  // 长期记忆只保留偏好/忌口/节奏等画像，不记录预算、目的地、出行方式等具体行程字段
  const ev = `trip:${trip.id}`;
  for (const pref of trip.preferences || []) rememberPreference(userId, pref, { source: 'trip', confidence: 0.9, evidence: ev });
  addEvent(userId, 'trip_saved', `保存行程：${trip.destination} ${trip.days || 2} 天`, {
    tripId: trip.id, destination: trip.destination, days: trip.days, budget: trip.budget,
  });
}

/** 删除行程时清理该行程写入的偏好与事件，避免"删了行程记忆还在" */
function forgetTrip(userId, trip) {
  if (!trip) return 0;
  let n = 0;
  // 行程保存时写入的偏好都带 evidence='行程保存'
  // 预算是全局画像（budget:current），删除单个行程不应清空当前预算；其余行程沉淀的记忆精确删除
  n += db.run("DELETE FROM user_memory WHERE user_id = ? AND evidence = ? AND kind != 'budget:current'", userId, `trip:${trip.id}`).changes;
  // 删除 payload_json 里 tripId 匹配的事件（node:sqlite 支持 json_extract）
  try {
    n += db.run("DELETE FROM memory_events WHERE user_id = ? AND json_extract(payload_json, '$.tripId') = ?", userId, trip.id || 0).changes;
  } catch (_) {
    // 老版本 SQLite 无 json_extract 时退化为按 summary 匹配
    n += db.run('DELETE FROM memory_events WHERE user_id = ? AND summary LIKE ?', userId, `%${trip.destination || ''}%`).changes;
  }
  return n;
}

function recall(userId, query = '') {
  const facts = db.all('SELECT * FROM user_memory WHERE user_id = ? ORDER BY updated_at DESC', userId);
  const trips = db.all(
    'SELECT id, destination, date_range, days, budget, transport, created_at FROM trips WHERE user_id = ? ORDER BY id DESC LIMIT 8',
    userId,
  );
  const events = db.all(
    'SELECT type, summary, created_at FROM memory_events WHERE user_id = ? ORDER BY id DESC LIMIT 8',
    userId,
  );
  const revisions = db.all(
    "SELECT summary, payload_json, created_at FROM memory_events WHERE user_id = ? AND type = 'trip_revised' ORDER BY id DESC LIMIT 5",
    userId,
  );

  const byKind = (kind) => facts.filter((f) => f.kind === kind).map((f) => f.value);
  const dietary = byKind('dietary');
  const preferences = [...byKind('preference'), ...byKind('pace')];
  const mem = {
    preferences,
    dietary,
    // 过滤历史遗留的预算/交通/目的地记忆，不再展示在用户画像中
    facts: facts.filter((f) => !['budget', 'budget:current', 'transport', 'destination'].includes(f.kind)).map((f) => ({
      id: f.id, kind: f.kind, value: f.value, confidence: f.confidence,
      source: f.source, evidence: f.evidence, updatedAt: f.updated_at,
    })),
    historyTrips: trips.map((t) => ({
      id: t.id, destination: t.destination, dateRange: t.date_range, days: t.days,
      budget: t.budget, transport: t.transport, createdAt: t.created_at,
    })),
    recentEvents: events,
    recentRevisions: revisions.map((r) => ({ summary: r.summary, at: r.created_at })),
    query,
  };
  mem.summary = formatForPrompt(mem);
  return mem;
}

function formatForPrompt(mem) {
  const lines = [];
  if (mem.preferences.length) lines.push(`- 偏好：${mem.preferences.join('、')}`);
  if (mem.dietary && mem.dietary.length) lines.push(`- 忌口（硬约束，必须满足）：${mem.dietary.join('、')}`);
  if (mem.historyTrips.length) {
    const trips = mem.historyTrips.slice(0, 3).map((t) => `${t.destination}${t.days || ''}天`);
    lines.push(`- 历史行程：${trips.join('；')}`);
  }
  if (mem.recentRevisions && mem.recentRevisions.length) {
    const revs = mem.recentRevisions.slice(0, 3).map((r) => r.summary.replace(/^调整行程：/, ''));
    lines.push(`- 最近行程调整：${revs.join('；')}`);
  }
  return lines.length ? lines.join('\n') : '（暂无长期记忆）';
}

function mergeIntoSlots(slots, mem) {
  const merged = { ...slots };
  const memoryPrefs = [...(mem.preferences || []), ...(mem.dietary || [])].filter((p) => p && p !== '控制预算');
  if ((!merged.preferences || !merged.preferences.length) && memoryPrefs.length) {
    merged.preferences = [...new Set(memoryPrefs)];
    merged.memoryFilledPreferences = true;
  }
  return merged;
}

function forget(userId, key) {
  // 兼容旧格式 key（preference:xxx）：新格式是 "长度:kind:value"
  let changes = db.run('DELETE FROM user_memory WHERE user_id = ? AND key = ?', userId, key).changes;
  if (!changes && String(key || '').includes(':')) {
    // 旧格式 preference:xxx：尝试所有冒号分割点，兼容 kind 含冒号/数字的情况
    const str = String(key);
    for (let i = 1; i < str.length; i++) {
      if (str[i] !== ':') continue;
      const kind = str.slice(0, i);
      const value = str.slice(i + 1);
      changes = db.run('DELETE FROM user_memory WHERE user_id = ? AND kind = ? AND value = ?', userId, kind, value).changes;
      if (changes) break;
    }
  }
  return changes;
}

function panel(userId) {
  const mem = recall(userId);
  return {
    preferences: mem.preferences,
    dietary: mem.dietary,
    facts: mem.facts,
    historyTrips: mem.historyTrips,
    recentEvents: mem.recentEvents,
    recentRevisions: mem.recentRevisions,
    summary: mem.summary,
  };
}

module.exports = {
  forgetTrip,
  recall, panel, remember, rememberPreference, rememberBudget, rememberTransport, rememberDestination,
  rememberFromSlots, rememberTrip, rememberRevision, applyFeedback, addEvent, mergeIntoSlots,
  preferenceRemovalsForChange, applyPreferenceChange, removePreferenceValues,
  formatForPrompt, forget,
};
