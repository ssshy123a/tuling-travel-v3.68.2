// 会话上下文构建：把「历史对话 + 行程草稿 + 长期记忆 + 工作台进度 + 跨会话行程
// + 本轮附件正文 + 时间时段线索」串成一段连贯背景，供大模型理解追问、代词指代与跨轮信息。
'use strict';

const slots = require('./slots');

/** 清理消息内容：去掉附件标记、压缩空白 */
function cleanContent(content, maxLen = 500) {
  let s = String(content || '')
    .replace(/<!--ATTACH:[^>]*-->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > maxLen) s = `${s.slice(0, maxLen)}…`;
  return s;
}

/** 判断一条消息是否包含“关键实体”，这类消息即使较早也要保留更多细节 */
const ENTITY_HINT = /目的地|去|到|出发|预算|天数|日期|月\d+日|高铁|飞机|酒店|门票|景点|Day\d|改成|调整|保存|人数|老人|小孩|不吃辣|早起|点|上午|下午|晚上/;

/**
 * 分层历史压缩：近期保留细节，较早的做摘要，更早的只留一句概括。
 * 这样长对话也不会因为“只取最近 7 轮”而丢掉早期确认的关键信息。
 * @param {Array<{role,content}>} messages 按时间升序（不含当前问题）
 * @param {object} opts turns 近期轮数；olderTurns 中期轮数
 */
function historyText(messages, opts = {}) {
  if (!Array.isArray(messages) || !messages.length) return '';
  const isNumber = typeof opts === 'number';
  const turns = isNumber ? opts : (opts.turns || 6);
  // 传数字时保持“只保留最近 N 轮”的旧语义；
  // 传对象/不传时启用分层压缩：近期 6 轮保留细节，中期再往前 10 轮保留主干，
  // 更早的压成一句“更早的约定摘要”，避免长对话丢掉早期确认的信息。
  const olderTurns = isNumber ? turns : Math.max(turns, opts.olderTurns || 10);

  const recentCount = turns * 2;
  const midCount = olderTurns * 2;
  const total = messages.length;

  const recent = messages.slice(-recentCount);
  const mid = total > recentCount ? messages.slice(-midCount, -recentCount) : [];
  const earliest = total > midCount ? messages.slice(0, -midCount) : [];

  const lines = [];

  // 最早的一段：压成“早期约定”摘要，保留实体与结论，避免整段丢失
  if (earliest.length) {
    const facts = [];
    for (const m of earliest) {
      if (m.role !== 'user') continue;
      const t = cleanContent(m.content, 120);
      if (t && ENTITY_HINT.test(t)) facts.push(t);
    }
    if (facts.length) {
      lines.push(`〔更早的约定摘要〕${facts.slice(-4).join(' / ')}`);
    }
  }

  // 中期：每条只留主干信息
  for (const m of mid) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = cleanContent(m.content, m.role === 'assistant' ? 100 : 120);
    if (!text) continue;
    lines.push(`${m.role === 'user' ? '用户' : '途灵'}：${text}`);
  }

  // 近期：保留更多细节（用户 240 / 助手 420）
  for (const m of recent) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = cleanContent(m.content, m.role === 'assistant' ? 420 : 240);
    if (!text) continue;
    lines.push(`${m.role === 'user' ? '用户' : '途灵'}：${text}`);
  }

  return lines.join('\n');
}

/** 把行程草稿整理成自然语言摘要（信息串联的核心） */
function draftSummary(draft) {
  if (!draft) return '';
  const parts = [];
  if (draft.destination) parts.push(`目的地 ${draft.destination}`);
  if (draft.origin) parts.push(`出发地 ${draft.origin}`);
  if (draft.dateRange || draft.startDate) parts.push(`日期 ${draft.dateRange || draft.startDate}${draft.endDate && !draft.dateRange ? ` 至 ${draft.endDate}` : ''}`);
  if (draft.days) parts.push(`${draft.days} 天`);
  if (draft.people && draft.people > 1) parts.push(`${draft.people} 人`);
  if (draft.transport) parts.push(`交通 ${draft.transport}`);
  if (draft.ticketCode) parts.push(`票据 ${draft.ticketCode}`);
  if (draft.budget) parts.push(`预算 ${draft.budget} 元`);
  if (Array.isArray(draft.timeWindows) && draft.timeWindows.length) {
    parts.push(`时段 ${draft.timeWindows.map((w) => slots.describeTimeWindow(w)).join('、')}`);
  }
  if (Array.isArray(draft.preferences) && draft.preferences.length) parts.push(`偏好 ${draft.preferences.join('、')}`);
  if (Array.isArray(draft.itinerary) && draft.itinerary.length) {
    const days = draft.itinerary.slice(0, 6).map((d) => {
      const items = (d.items || []).slice(0, 5).map((i) => i.name).join('、');
      return `Day${d.day}${d.date ? `(${d.date})` : ''}${items ? `：${items}` : ''}`;
    }).join('；');
    parts.push(`已安排 ${days}`);
  }
  if (Array.isArray(draft.packItems) && draft.packItems.length) {
    parts.push(`行李 ${draft.packItems.slice(0, 10).map((i) => i.name).join('、')}`);
  }
  return parts.join('；');
}

/** 当前时间锚点：让模型理解“下个月/下周/明天/下午3点”这类相对时间与时刻 */
function nowAnchor(now = new Date()) {
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  // 零点整时不带时分，避免“（周五 00:00）”这种噪声
  const clock = hh === '00' && mm === '00' ? '' : ` ${hh}:${mm}`;
  return `${y}-${m}-${d}（${weekdays[now.getDay()]}${clock}）`;
}

/**
 * 话题焦点：从最近对话里推断“现在在聊什么”，帮助模型接住追问。
 * 例如用户问“那里门票多少”，焦点可能是某个景点；问“第三天呢”，焦点是 Day3。
 */
function topicFocus(messages = [], draft = null) {
  const list = Array.isArray(messages) ? messages : [];
  const focus = { day: null, place: null, topic: null, timeWindow: null };

  // 最近 6 条里找“第N天 / DayN”
  for (let i = list.length - 1; i >= Math.max(0, list.length - 6); i -= 1) {
    const text = String(list[i].content || '');
    const dayMatch = /第\s*([一二三四五六七八九十\d]+)\s*天|Day\s*(\d+)/i.exec(text);
    if (dayMatch) {
      const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
      const n = Number(dayMatch[1] || dayMatch[2]) || map[dayMatch[1]];
      if (n) { focus.day = n; break; }
    }
  }

  // 最近几句里提到的具体时段（下午3点/晚上7点半），接住“那会儿”“这个点”
  for (let i = list.length - 1; i >= Math.max(0, list.length - 4); i -= 1) {
    const text = String(list[i].content || '');
    const windows = slots.extractTimeWindows(text);
    if (windows.length) { focus.timeWindow = windows[0]; break; }
  }

  // 从草稿已安排景点 + 最近对话里找景点名
  const placeNames = [];
  if (draft && Array.isArray(draft.itinerary)) {
    for (const d of draft.itinerary) {
      for (const it of (d.items || [])) {
        if (it.name && !/午餐|晚餐|返程准备|自由活动|降雨提醒|提示/.test(it.name)) placeNames.push(it.name);
      }
    }
  }
  if (draft && Array.isArray(draft.places)) {
    for (const p of draft.places) if (p.name) placeNames.push(p.name);
  }
  const uniqPlaces = [...new Set(placeNames)];
  for (let i = list.length - 1; i >= Math.max(0, list.length - 8); i -= 1) {
    const text = String(list[i].content || '');
    const hit = uniqPlaces.find((p) => text.includes(p));
    if (hit) { focus.place = hit; break; }
  }

  // 话题关键词（时段类话题要排在天气前面，“下午下雨吗”仍是天气）
  const topicRules = [
    { key: '天气', re: /天气|下雨|气温|温度|几度|风大|紫外线/ },
    { key: '时段', re: /几点|什么时候|上午|下午|晚上|早上|中午|傍晚|赶得上|来得及/ },
    { key: '预算', re: /预算|花费|多少钱|贵|便宜|省钱/ },
    { key: '交通', re: /高铁|飞机|车票|机票|怎么去|交通/ },
    { key: '住宿', re: /酒店|民宿|住哪|住宿/ },
    { key: '美食', re: /吃什么|美食|餐厅|小吃|口味/ },
    { key: '门票', re: /门票|预约|票价|开放时间/ },
    { key: '行李', re: /行李|带什么|清单|打包/ },
  ];
  for (let i = list.length - 1; i >= Math.max(0, list.length - 4); i -= 1) {
    const text = String(list[i].content || '');
    const hit = topicRules.find((t) => t.re.test(text));
    if (hit) { focus.topic = hit.key; break; }
  }

  return focus;
}

/**
 * 本轮附件正文：只在附件很新（本轮或上轮）时注入，避免每轮重复塞长文。
 * @param {Array<{name,text,kind,note,encoding}>} attachments
 */
function attachmentContext(attachments = [], opts = {}) {
  const list = Array.isArray(attachments) ? attachments.filter((a) => a && a.name) : [];
  if (!list.length) return '';
  const perFile = Math.max(400, Math.min(4000, opts.perFile || 2500));
  const blocks = [];
  for (const a of list.slice(0, 5)) {
    const body = String(a.text || '').replace(/\s+/g, ' ').trim();
    if (body) {
      const clipped = body.length > perFile ? `${body.slice(0, perFile)}…（共 ${body.length} 字）` : body;
      const kindText = a.kind && a.kind !== 'text' ? `${a.kind} 文档` : '文本';
      blocks.push(`· ${a.name}（${kindText}${a.encoding && a.encoding !== 'utf-8' ? `，${a.encoding} 编码` : ''}）：${clipped}`);
    } else if (a.note) {
      blocks.push(`· ${a.name}：未能提取正文（${a.note}）`);
    }
  }
  return blocks.length ? blocks.join('\n') : '';
}

/**
 * 构建完整上下文块（注入 system prompt）
 * @param {object} opts
 * @param {Array} opts.messages 历史消息
 * @param {object} opts.draft 行程草稿
 * @param {string} opts.memory 长期记忆摘要
 * @param {object} opts.workbench 工作台
 * @param {string} opts.currentMessage 当前问题
 * @param {Array} opts.otherTrips 同一用户的其他会话/已保存行程（跨会话参考）
 * @param {Array} opts.attachments 本轮附件（含抽取的正文）
 * @param {object} opts.slots 本轮已识别槽位
 */
function buildContext({
  messages = [], draft = null, memory = '', workbench = null, currentMessage = '',
  otherTrips = [], attachments = [], slots: slotData = null, now = new Date(),
  invalidDateHint = null, rejectedDaysHint = null,
} = {}) {
  const history = historyText(messages);
  const trip = draftSummary(draft);
  const focus = topicFocus(messages, draft);
  const wb = workbench && workbench.completed != null
    ? `行程进度 ${workbench.completed}/${workbench.total}${workbench.next && workbench.next[0] ? `，下一步：${workbench.next[0].label}` : ''}`
    : '';
  const blocks = [];
  blocks.push(`【当前时间】今天是 ${nowAnchor(now)}。用户说“明天/下周/下个月/这个周末/下午3点”等相对时间时，请以此为准换算，不要沿用历史对话里的旧日期。`);
  // 用户说的日期在日历上不存在时，必须主动指出，不能装作收到了有效日期
  if (invalidDateHint) blocks.push(`【日期问题】${invalidDateHint}`);
  // 用户说的天数超出可规划范围时，也要指出，否则工作台与回复会对不上
  if (rejectedDaysHint) blocks.push(`【天数问题】${rejectedDaysHint}`);
  blocks.push('');
  blocks.push('【当前行程（跨轮共享，回答要与它保持一致）】');
  blocks.push(trip || '（尚未建立行程草稿；若用户提到“那里/这边/行程”等，结合历史对话判断指代）');

  // 时间与时段：日期口径 + 具体时刻，两者分开说清，避免模型把“下午3点”读成“3号”
  if (draft && (draft.startDate || draft.dateRange || draft.endDate)) {
    blocks.push('');
    blocks.push('【行程时间（以用户最后一次确认的时间为准）】');
    blocks.push(`出发 ${draft.startDate || '未定'}${draft.endDate ? `，返回 ${draft.endDate}` : ''}${draft.days ? `，共 ${draft.days} 天` : ''}${draft.dateRange ? `（用户表述：${draft.dateRange}）` : ''}`);
    blocks.push('如果用户改了口径的时间，行程日期要按新时间整体重排，不能保留旧日期。');
  }
  const windows = (draft && Array.isArray(draft.timeWindows) && draft.timeWindows.length)
    ? draft.timeWindows
    : (slotData && Array.isArray(slotData.timeWindows) ? slotData.timeWindows : []);
  if (windows.length) {
    blocks.push('');
    blocks.push('【已识别的具体时段（按角色分开，不要混为一谈）】');
    // 按角色分组陈述：出发时刻 ≠ 到达时刻 ≠ 游玩时刻。
    // 不分开说，模型会把“下午3点出发”当成“下午3点开始玩”。
    const byRole = { depart: [], arrive: [], returnTrip: [], other: [] };
    for (const w of windows.slice(0, 10)) {
      if (w.role === 'depart') byRole.depart.push(w);
      else if (w.role === 'arrive') byRole.arrive.push(w);
      else if (w.role === 'return') byRole.returnTrip.push(w);
      else byRole.other.push(w);
    }
    const fmt = (w) => {
      const when = slots.describeTimeWindow(w);
      const kind = w.kind === 'span' ? '时间区间' : (w.roleLabel || '');
      return `${when}${kind ? `（${kind}）` : ''}`;
    };
    if (byRole.depart.length) blocks.push(`- 出发时刻：${byRole.depart.map(fmt).join('、')}`);
    if (byRole.arrive.length) blocks.push(`- 到达时刻：${byRole.arrive.map(fmt).join('、')}`);
    if (byRole.returnTrip.length) blocks.push(`- 返程时刻：${byRole.returnTrip.map(fmt).join('、')}（这是离开，不是当天游玩）`);
    if (byRole.other.length) blocks.push(`- 当天安排：${byRole.other.map(fmt).join('、')}`);
    blocks.push('这是一天里的时间点，不要读成“某月某日”。回答时按角色区分：出发时刻用于交通衔接，当天安排用于景点/用餐顺序，两者不能互换。');
    // 用户常把行程出发日说成“今晚8点出发”，这里的“今晚”指行程当天，不是今天。
    // 不点明的话，模型会把两者混为一谈（例：行程在 12-19，却回答“今晚 12-12 出发没问题”）。
    const tripStart = draft && draft.startDate;
    if (tripStart && windows.some((w) => w.date === tripStart)) {
      blocks.push(`注意：这里的「今晚/明天下午」等相对说法指的是行程当天（${tripStart}）的时刻，不是今天 ${nowAnchor(now)}。回答时要按行程日期说“${tripStart} 晚上…”，不要说成今晚。`);
    }
  }

  // 本轮槽位：让模型知道这轮新说了什么，避免重复追问
  if (slotData) {
    const bits = [];
    if (slotData.destination) bits.push(`目的地 ${slotData.destination}`);
    if (slotData.startDate) bits.push(`日期 ${slotData.startDate}${slotData.endDate && slotData.endDate !== slotData.startDate ? `~${slotData.endDate}` : ''}`);
    if (slotData.days) bits.push(`${slotData.days} 天`);
    if (slotData.budget) bits.push(`预算 ${slotData.budget} 元`);
    if (slotData.transport) bits.push(`交通 ${slotData.transport}`);
    if (slotData.people) bits.push(`${slotData.people} 人`);
    if (Array.isArray(slotData.preferences) && slotData.preferences.length) bits.push(`偏好 ${slotData.preferences.join('、')}`);
    if (bits.length) {
      blocks.push('');
      blocks.push('【本轮用户新说到的信息（已完成识别，不要再追问这些）】');
      blocks.push(bits.join('；'));
    }
  }

  // 话题焦点：让模型知道“现在正在聊哪一天/哪个景点/哪个话题”，接住省略式追问
  if (focus.day || focus.place || focus.topic || focus.timeWindow) {
    const bits = [];
    if (focus.day) bits.push(`正在讨论第 ${focus.day} 天（Day${focus.day}）`);
    if (focus.place) bits.push(`焦点景点是「${focus.place}」`);
    if (focus.topic) bits.push(`话题是「${focus.topic}」`);
    if (focus.timeWindow) bits.push(`提到的时间点是「${slots.describeTimeWindow(focus.timeWindow)}」`);
    blocks.push('');
    blocks.push('【当前话题焦点（用于接住省略式追问）】');
    blocks.push(`${bits.join('；')}。用户追问时默认指这个对象，不要重新问一遍。`);
  }

  const attachBlock = attachmentContext(attachments);
  if (attachBlock) {
    blocks.push('');
    blocks.push('【本轮附件正文（已从文件中提取，可直接引用，不要再说“看不到附件内容”）】');
    blocks.push(attachBlock);
  }

  if (history) {
    blocks.push('');
    blocks.push('【最近对话历史（用于理解“它/那里/改成…”等指代与追问）】');
    blocks.push(history);
  }
  if (memory) {
    blocks.push('');
    blocks.push('【用户长期偏好】');
    blocks.push(String(memory).slice(0, 600));
  }

  // 跨会话参考：同一用户其他行程，避免换个会话就“失忆”
  if (Array.isArray(otherTrips) && otherTrips.length) {
    const lines = otherTrips.slice(0, 3).map((t) => {
      const bits = [t.destination];
      if (t.days) bits.push(`${t.days} 天`);
      if (t.dateRange || t.startDate) bits.push(t.dateRange || t.startDate);
      if (t.budget) bits.push(`预算 ${t.budget} 元`);
      return bits.filter(Boolean).join('，');
    }).filter(Boolean);
    if (lines.length) {
      blocks.push('');
      blocks.push('【用户的其他行程（可参考，但当前以本次行程为准）】');
      blocks.push(lines.join('；'));
    }
  }

  // 变更历史：让模型知道“这版是从哪版改来的”
  if (draft && draft.lastChange && draft.lastChange.from) {
    const from = draft.lastChange.from;
    const bits = [];
    if (from.days && draft.days && from.days !== draft.days) bits.push(`天数 ${from.days}→${draft.days}`);
    if (from.budget && draft.budget && from.budget !== draft.budget) bits.push(`预算 ${from.budget}→${draft.budget}`);
    if (from.startDate && draft.startDate && from.startDate !== draft.startDate) bits.push(`日期 ${from.startDate}→${draft.startDate}`);
    if (bits.length) {
      blocks.push('');
      blocks.push('【本次变更】');
      blocks.push(`由上一版调整而来：${bits.join('，')}。回答时可以说明保留了哪些原安排。`);
    }
  }

  if (wb) {
    blocks.push('');
    blocks.push('【联动进度】');
    blocks.push(wb);
  }
  return blocks.join('\n');
}

module.exports = {
  buildContext, historyText, draftSummary, cleanContent, nowAnchor, topicFocus, attachmentContext,
};
