// 行程工作台：把原本分散的 OCR / 票据 / 规划 / 行李 / 提醒 / 日历 / 记忆 / 保存
// 串成一条共享状态链。工作台数据从 conversation_state.draft_json 与会话上下文派生，
// 不新增数据库表（保持 schema 稳定）。
const db = require('./db');
const memory = require('./memory');
const llm = require('./llm');
const slots = require('./slots');
const rules = require('./rules');
const sidebar = require('./sidebar');
const { safeJsonArray, safeJsonObject } = require('./json-safe');
const travelMode = require('./travel-mode');

/**
 * 把草稿里的城市名、日期口径统一成可计算的形态。
 * 票据常带站名后缀（成都东/广州南站），不清洗会让天气与景点检索直接查空。
 */
// ---------- P6：OCR 车票提醒（归属于会话草稿的 ticketReminders，不进全局/已保存行程表） ----------

function cleanReminderText(v, max = 60) {
  if (v == null) return null;
  const s = String(v).replace(/<[^>]*>/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
}

function normalizeReminderDate(v) {
  const s = String(v || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00`);
  return Number.isNaN(d.getTime()) ? null : s;
}

function normalizeReminderTime(v) {
  const s = String(v || '').trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : null;
}

/** 由票据解析结果构造一条行前提醒项（字段缺失保留 null，不编造） */
function buildTicketReminderEntry(ticket, meta = {}) {
  const t = ticket && typeof ticket === 'object' ? ticket : {};
  const m = meta && typeof meta === 'object' ? meta : {};
  const attachmentId = cleanReminderText(m.attachmentId, 60);
  const attachmentName = cleanReminderText(m.attachmentName, 100);
  const entry = {
    id: null,
    dedupeKey: null,
    type: cleanReminderText(t.type, 10) || '车票',
    code: cleanReminderText(t.code, 20),
    from: cleanReminderText(t.from, 20),
    to: cleanReminderText(t.destination || t.to, 20),
    fromStation: cleanReminderText(t.fromStation, 24) || cleanReminderText(t.from, 20),
    toStation: cleanReminderText(t.toStation, 24) || cleanReminderText(t.destination || t.to, 20),
    date: normalizeReminderDate(t.date),
    departTime: normalizeReminderTime(t.departTime),
    arriveTime: normalizeReminderTime(t.arriveTime),
    seat: cleanReminderText(t.seat, 24),
    seatClass: cleanReminderText(t.seatClass, 16),
    price: Number.isFinite(Number(t.price)) && Number(t.price) >= 0 ? Number(t.price) : null,
    attachmentId: attachmentId || null,
    attachmentName: attachmentName || null,
    createdAt: new Date().toISOString(),
  };
  const fieldKey = [entry.code || '', entry.date || '', entry.from || '', entry.to || entry.from || '', entry.departTime || ''].join('|');
  const hasIdentity = Boolean(entry.code || (entry.date && (entry.fromStation || entry.toStation)));
  entry.dedupeKey = hasIdentity
    ? fieldKey
    : `att:${entry.attachmentId || 'none'}:${entry.seat || ''}:${entry.price == null ? '' : entry.price}`;
  entry.id = `ticket:${entry.attachmentId || 'ocr'}:${entry.dedupeKey}`;
  return entry;
}

/**
 * 把车票解析结果加到草稿的行前提醒（仅修改传入 draft 的 ticketReminders，不写 trips/users/全局）。
 * 去重：同附件重复识别 或 同一张票（车次+日期+区间+时间）换附件再识别，均不重复追加。
 * @returns {{list: Array, added: boolean, duplicate: boolean, entry: object|null}}
 */
function attachTicketReminder(draft, ticket, meta = {}) {
  const base = draft && typeof draft === 'object' ? draft : {};
  const list = Array.isArray(base.ticketReminders)
    ? base.ticketReminders.filter((x) => x && typeof x === 'object')
    : [];
  const entry = buildTicketReminderEntry(ticket, meta);
  if (!entry.code && !entry.date && !entry.fromStation && !entry.toStation && !entry.seat) {
    return { list, added: false, duplicate: false, entry: null };
  }
  const dup = list.find((x) => (x.dedupeKey && x.dedupeKey === entry.dedupeKey)
    || (entry.attachmentId && x.attachmentId === entry.attachmentId
      && (x.code || '') === (entry.code || '') && (x.date || '') === (entry.date || '')
      && (x.departTime || '') === (entry.departTime || '')));
  if (dup) return { list, added: false, duplicate: true, entry: dup };
  const next = [...list, entry].slice(-10);
  return { list: next, added: true, duplicate: false, entry };
}

function normalizeDraft(draft) {
  if (!draft) return draft;
  const next = { ...draft };
  if (next.destination) {
    const city = slots.normalizeCityName(next.destination);
    if (city) next.destination = city;
  }
  if (next.origin) {
    const origin = slots.normalizeCityName(next.origin);
    if (origin) next.origin = origin;
  }
  // 起止日与天数必须三者自洽。规则按优先级：
  //   1) 用户明确给了区间（explicitEnd / spanDays）→ 以区间为准，反推天数
  //   2) 有 startDate + days → 以天数推算 endDate
  //   3) 只有 startDate → endDate 等于 startDate，绝不凭空编造天数
  const start = next.startDate ? new Date(`${next.startDate}T00:00:00`) : null;
  const validStart = start && !Number.isNaN(start.getTime()) ? start : null;
  if (validStart && next.explicitEnd && next.spanDays > 0) {
    // 用户说了「12月25日到12月27日」：天数必须服从区间
    const expectEnd = new Date(validStart.getTime());
    expectEnd.setDate(expectEnd.getDate() + Number(next.spanDays) - 1);
    next.endDate = slots.fmtDate(expectEnd);
    next.days = Number(next.spanDays);
  } else if (validStart && Number(next.days) > 0) {
    const expectEnd = new Date(validStart.getTime());
    expectEnd.setDate(expectEnd.getDate() + Number(next.days) - 1);
    next.endDate = slots.fmtDate(expectEnd);
  } else if (validStart && !next.endDate) {
    // 没说天数也没说结束日：不要编，结束日就等于出发日
    next.endDate = slots.fmtDate(validStart);
  }
  // dateRange 是“用户说法”，只在它明显和 startDate 冲突时改写，
  // 避免出现「2026-12-19 起 3 天」配 startDate=2026-12-25 这种自相矛盾。
  if (next.startDate && next.dateRange) {
    const m = /^(\d{4}-\d{2}-\d{2})\s*起\s*(\d+)\s*天$/.exec(String(next.dateRange));
    if (m && (m[1] !== next.startDate || Number(m[2]) !== Number(next.days))) {
      next.dateRange = next.days
        ? `${next.startDate} 起 ${next.days} 天`
        : next.startDate;
    }
  }
  return next;
}

// ---------- 草稿增量合并：工作台跟随对话变化的唯一入口 ----------
//
// 问题背景：此前每个意图分支各自拼 newDraft，于是
//   「算了，改去西安吧」把预算清空、「我坐高铁」落进 unknown 什么都没写、
//   「我们是2个人」的人数从来没进过草稿、「从北京出发」把出发地当成目的地。
// 现在所有分支只负责“给出本轮识别到的字段”，由 applyPatch 统一合并，
// 只覆盖用户明确说到的字段，其余一概保留。

/** 草稿里允许被增量合并的字段 */
const MERGEABLE_FIELDS = [
  'destination', 'origin', 'startDate', 'endDate', 'dateRange', 'days',
  'budget', 'transport', 'people', 'ticketCode', 'departTime', 'arriveTime', 'seat', 'ticketPrice',
  'source', 'dayPart',
  // 日期口径元信息：告诉 normalizeDraft 该服从区间还是服从天数
  'explicitEnd', 'spanDays',
];

// 切换类清理字段（换目的地/换交通/改出发日）已收拢到 rules.SWITCH_CLEAR，
// 由 clearBySwitch 统一应用，本文件不再单独维护字段清单。

/**
 * 把本轮识别到的字段合并进草稿。
 *
 * @param {object|null} draft 当前草稿
 * @param {object} patch 本轮识别到的字段（slots.extractPatch 的结果，或票据映射）
 * @param {object} [opts]
 * @param {string[]} [opts.fields] 允许写入的字段（默认 MERGEABLE_FIELDS）
 * @param {number} [opts.reasonDetail] 记录到 lastChange 的说明
 * @returns {{ draft: object, changed: string[], added: string[], kept: boolean }}
 *   changed/added 用于生成“本次变更”话术，kept 表示是否实际有字段变化
 */
function applyPatch(draft, patch, opts = {}) {
  const base = draft ? { ...draft } : { createdAt: new Date().toISOString() };
  const allowed = Array.isArray(opts.fields) ? opts.fields : MERGEABLE_FIELDS;
  const changed = [];
  const added = [];

  for (const key of allowed) {
    if (!Object.prototype.hasOwnProperty.call(patch || {}, key)) continue;
    let value = patch[key];
    if (value === null || value === undefined || value === '') continue;
    // 城市名统一清洗，避免「成都东」污染天气/景点检索
    if (key === 'destination' || key === 'origin') {
      value = slots.normalizeCityName(value) || value;
    }
    const before = base[key];
    if (before === value) continue;
    // 内部口径标记不写进“本轮更新”话术，只更新值
    const label = FIELD_LABELS[key];
    if (label) {
      const had = before !== null && before !== undefined && before !== '';
      if (had) changed.push(`${label} ${before} → ${value}`);
      else added.push(`${label}：${value}`);
    }
    base[key] = value;
  }

  // 偏好是集合语义：合并而不是覆盖，并支持“取消某偏好”
  if (Array.isArray(patch && patch.preferences) && patch.preferences.length) {
    const prev = Array.isArray(base.preferences) ? base.preferences : [];
    const next = [...new Set([...prev, ...patch.preferences])];
    const fresh = next.filter((p) => !prev.includes(p));
    if (fresh.length) added.push(`偏好：${fresh.join('、')}`);
    base.preferences = next;
  }
  if (Array.isArray(patch && patch.removePreferences) && patch.removePreferences.length) {
    const prev = Array.isArray(base.preferences) ? base.preferences : [];
    const drop = patch.removePreferences.filter((p) => prev.includes(p));
    if (drop.length) {
      base.preferences = prev.filter((p) => !drop.includes(p));
      changed.push(`移除偏好 ${drop.join('、')}`);
    }
  }
  // 时段：本轮新说的时段按角色分派到不同字段。
  // 这是「出发时间」与「游玩时间」不再混淆的关键：
  //   depart  → departTime（交通出发时刻）
  //   arrive  → arriveTime（到达时刻）
  //   return  → returnTime（返程时刻，不属于当天游玩）
  //   其它    → dayTimes（当天游玩/用餐等安排）
  // timeWindows 保留完整清单（含角色），供前端与上下文统一读取。
  if (Array.isArray(patch && patch.timeWindows) && patch.timeWindows.length) {
    const split = splitTimeWindowsByRole(patch.timeWindows);
    base.timeWindows = patch.timeWindows;
    if (split.depart) {
      base.departTime = split.depart.time;
      added.push(`出发时间：${split.depart.time}${split.depart.date ? `（${split.depart.date}）` : ''}`);
    }
    if (split.arrive) {
      base.arriveTime = split.arrive.time;
      added.push(`到达时间：${split.arrive.time}${split.arrive.date ? `（${split.arrive.date}）` : ''}`);
    }
    if (split.returnTrip) {
      base.returnTime = split.returnTrip.time;
      added.push(`返程时间：${split.returnTrip.time}${split.returnTrip.date ? `（${split.returnTrip.date}）` : ''}`);
    }
    if (split.dayTimes.length) {
      // 与已有安排合并：用户可能分多轮补「第一天…」「第二天…」，不能互相覆盖
      base.dayTimes = mergeDayTimes(base.dayTimes, split.dayTimes);
      const text = split.dayTimes
        .map((w) => `${w.dayIndex ? `Day${w.dayIndex} ` : ''}${slots.describeTimeWindow(w)}${w.roleLabel ? `（${w.roleLabel}）` : ''}`)
        .join('、');
      added.push(`当天安排：${text}`);
    }
    // 只说了游玩时段、没提交通时刻时，不能顺手把 departTime 也占掉
    if (!split.depart && !split.arrive && !split.dayTimes.length) {
      added.push(`时段：${patch.timeWindows.map((w) => slots.describeTimeWindow(w)).join('、')}`);
    }
  }

  const kept = changed.length === 0 && added.length === 0;
  const merged = normalizeDraft(base);
  merged.updatedAt = new Date().toISOString();

  // 行程关键信息变了（日期/天数/目的地/人数），之前生成的提醒与日历就过期了，
  // 必须把这两个「已完成」标记清掉，否则工作台会一直显示 7/7，
  // 而用户手里的 ICS 还是旧日期。
  const KEY_FIELDS = ['destination', 'startDate', 'endDate', 'days', 'people'];
  const keyChanged = KEY_FIELDS.some((k) => {
    const before = draft ? draft[k] : null;
    const after = merged[k];
    return (before || null) !== (after || null);
  });
  if (keyChanged && !patch.keepDerived) {
    if (merged.calendarReady) {
      merged.calendarReady = false;
      added.push('行程有变动，日历需要重新导出');
    }
    if (merged.reminderReady) {
      merged.reminderReady = false;
    }
  }

  // 统一的切换清理：字段清单由 rules.SWITCH_CLEAR 提供，
  // 换目的地/换交通/改出发日三处共用，不再各写一遍。
  // 只清非空字段并记录被清的字段名，返回 dropped 供话术使用。
  const clearBySwitch = (target, kind) => {
    const patch = rules.switchClearPatch(kind);
    const dropped = [];
    for (const key of Object.keys(patch)) {
      const cur = target[key];
      if (cur === null || cur === undefined || cur === '' || (Array.isArray(cur) && !cur.length)) continue;
      target[key] = patch[key];
      dropped.push(FIELD_LABELS[key] || key);
    }
    if (target.source === 'ticket' || target.source === 'ocr') target.source = 'chat';
    return dropped;
  };

  // 目的地换了，原行程的交通信息就全作废了。
  // 截图里的问题：目的地从成都改成重庆，车次 G1012、出发地长沙、
  // 出发 08:30 到达 11:05 都还挂在工作台上——那是去成都的车，不是去重庆的。
  const destSwitched = Boolean(
    draft && draft.destination && merged.destination
    && draft.destination !== merged.destination,
  );
  // 换交通方式（高铁 → 飞机）时，旧那趟车的票信息同样作废。
  // 真实截图：用户说「我走错飞机票了」，草稿里还挂着 G1012、出发 08:30、
  // 到达 11:05、二等座——那是走错的高铁票，不该冒充飞机的信息。
  // 注意不清 places/weather/itinerary：换了交通工具，去成都玩什么并不变。
  const transportSwitched = Boolean(
    draft && draft.transport && merged.transport
    && draft.transport !== merged.transport,
  );
  if (transportSwitched) {
    const dropped = clearBySwitch(merged, 'transport');
    if (dropped.length) {
      added.push(`交通方式改为${merged.transport}，原${draft.transport}票的${dropped.join('、')}已清空，需要重新填写`);
    }
  }

  // 出发日变更 + 草稿里有票 —— 这张票作废。
  //
  // 真实截图：用票据建了 11-30 的高铁行程（G1012 08:30→11:05），
  // 用户接着提新需求「成都5天、预算8000、今天出发」。出发日从 11-30 改成今天，
  // 那张 11-30 的票显然不适用了，工作台却还挂着 G1012、08:30→11:05、二等座。
  //
  // 票是按「某一天某一趟车」绑定的，改了出发日就等于换了出行日期；
  // 连交通方式也一起失效——用户需要重新说坐高铁还是飞机。
  // origin（出发地）和 people（人数）是"人"的属性，保留。
  const startDateSwitched = Boolean(
    draft && draft.startDate && patch.startDate
    && draft.startDate !== patch.startDate
    && (draft.ticketCode || draft.source === 'ticket' || draft.source === 'ocr'),
  );
  if (startDateSwitched && !destSwitched) {
    const dropped = clearBySwitch(merged, 'startDate');
    if (dropped.length) {
      added.push(`出发日期改到 ${merged.startDate}，原 ${draft.startDate} 那趟票的${dropped.join('、')}已清空，需要重新填写`);
    }
  }

  if (destSwitched) {
    // 换城市：票 + 按旧城市算的派生数据（景点/天气/日程/行李/时段）+ 日历提醒标记
    // 全部作废，字段清单由 rules.SWITCH_CLEAR.destination 统一提供。
    const dropped = clearBySwitch(merged, 'destination');
    if (dropped.length) {
      added.push(`目的地已改，原行程的${dropped.join('、')}已清空，需要重新填写`);
    }
  }

  if (!kept) {
    // 记录变更来源，供 context 的【本次变更】与 diff 使用
    merged.lastChange = {
      from: snapshot(draft || {}, opts.reason || '本轮更新'),
      at: merged.updatedAt,
      changed: [...changed, ...added],
    };
  }
  return { draft: merged, changed, added, kept };
}

/**
 * 按时段角色拆分，供草稿写入不同字段。
 * 出发/到达各取第一条（后续的可能是返程，留在 dayTimes 里保留信息）；
 * 其余按日期排序进 dayTimes。
 */
function splitTimeWindowsByRole(windows = []) {
  const list = Array.isArray(windows) ? windows.filter(Boolean) : [];
  const depart = list.find((w) => w.role === 'depart' && w.time) || null;
  const arrive = list.find((w) => w.role === 'arrive' && w.time) || null;
  const returnTrip = list.find((w) => w.role === 'return' && w.time) || null;
  const dayTimes = list
    .filter((w) => w !== depart && w !== arrive && w !== returnTrip)
    // 同一时刻既被判成出发又出现在游玩里的情况已排除；这里只保留有时刻或有时段词的
    .filter((w) => w.time || w.dayPart)
    .sort((a, b) => {
      const da = String(a.date || '');
      const db2 = String(b.date || '');
      if (da !== db2) return da < db2 ? -1 : 1;
      const ta = String(a.time || '99:99');
      const tb = String(b.time || '99:99');
      return ta < tb ? -1 : ta > tb ? 1 : 0;
    });
  return { depart, arrive, returnTrip, dayTimes };
}

/**
 * 把新解析出的当天安排合并进已有列表。
 * 同一个「日期 + 时刻」视为同一条，用新值覆盖旧值（角色可能被改写）；
 * 只有时段词没有时刻的（如“下午”），同日期同 dayPart 覆盖即可。
 * 不能直接整体替换，否则用户分段说的「第一天上午…」会被后一句「第二天…」冲掉。
 */
function mergeDayTimes(prev = [], next = []) {
  const keyOf = (w) => {
    if (!w) return '';
    if (w.time) return `${w.date || ''}#${w.time}`;
    return `${w.date || ''}#${w.dayPart || ''}`;
  };
  const map = new Map();
  for (const w of Array.isArray(prev) ? prev : []) {
    if (w) map.set(keyOf(w), w);
  }
  for (const w of Array.isArray(next) ? next : []) {
    if (!w) continue;
    map.set(keyOf(w), w);
  }
  // 只在“同一轮新给出的数据内部”去冗余：新一轮明确说「下午」就是新信息，不能因为
  // 之前的 15:00 落在下午区间就把它删掉。
  const nextList = Array.isArray(next) ? next.filter(Boolean) : [];
  const partRanges = {
    凌晨: [0, 5], 清晨: [5, 7], 早上: [6, 9], 上午: [8, 12],
    中午: [11, 14], 下午: [13, 18], 傍晚: [17, 20], 晚上: [19, 23], 深夜: [22, 24],
  };
  const redundantKeys = new Set();
  for (const w of nextList) {
    if (w.time || !w.dayPart) continue;
    const range = partRanges[w.dayPart];
    if (!range) continue;
    const covered = nextList.some((other) => {
      if (!other.time || other === w) return false;
      if ((other.date || '') !== (w.date || '')) return false;
      const h = Number(String(other.time).slice(0, 2));
      return h >= range[0] && h < range[1];
    });
    if (covered) redundantKeys.add(keyOf(w));
  }
  // 历史脏数据清理：旧版本曾把「下午」这类粗粒度和「下午15:00」并列存进草稿，
  // 同一日期下若已有具体时刻落在该区间内，这条无时刻的旧记录就是冗余的。
  // 注意只清 prev 里已有的（本轮新说的已在上面判过），避免误删用户刚补充的信息。
  const nextKeys = new Set(nextList.map(keyOf));
  for (const w of Array.isArray(prev) ? prev : []) {
    if (!w || w.time || !w.dayPart) continue;
    if (nextKeys.has(keyOf(w))) continue;
    const range = partRanges[w.dayPart];
    if (!range) continue;
    const covered = [...(Array.isArray(prev) ? prev : []), ...nextList].some((other) => {
      if (!other || !other.time || other === w) return false;
      if ((other.date || '') !== (w.date || '')) return false;
      const h = Number(String(other.time).slice(0, 2));
      return h >= range[0] && h < range[1];
    });
    if (covered) redundantKeys.add(keyOf(w));
  }
  let list = [...map.values()].filter((w) => !redundantKeys.has(keyOf(w)));
  return list.sort((a, b) => {
    const da = String(a.date || '');
    const db2 = String(b.date || '');
    if (da !== db2) return da < db2 ? -1 : 1;
    const ta = String(a.time || '99:99');
    const tb = String(b.time || '99:99');
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  });
}

const FIELD_LABELS = {
  destination: '目的地',
  origin: '出发地',
  startDate: '出发日期',
  endDate: '返回日期',
  dateRange: '日期说法',
  days: '天数',
  budget: '预算',
  transport: '交通',
  people: '人数',
  ticketCode: '票据',
  departTime: '出发时刻',
  arriveTime: '到达时刻',
  seat: '座位',
  ticketPrice: '票价',
  // 这两项是内部口径标记，不需要出现在“本轮更新”话术里
  explicitEnd: null,
  spanDays: null,
};

/**
 * 判断本轮是否真的有信息可写进草稿（用于 unknown 分支兜底）。
 * 仅凭“识别到了槽位”就写会把「成都天气」的成都写进草稿，所以要求：
 * 存在 destination/origin/days/budget/transport/people/preferences/日期 中任意一项，
 * 且不是纯天气/知识检索类提问。
 */
function hasDraftableInfo(patch) {
  if (!patch) return false;
  const keys = ['destination', 'origin', 'startDate', 'days', 'budget', 'transport', 'people'];
  if (keys.some((k) => patch[k] !== null && patch[k] !== undefined && patch[k] !== '')) return true;
  if (Array.isArray(patch.preferences) && patch.preferences.length) return true;
  // 用户只回「下午3点出发」这种纯时间补充：意图判不出，但槽位层解析出了
  // timeWindows。以前这里不认它，于是答「没太理解」，工作台也不记时间。
  if (Array.isArray(patch.timeWindows) && patch.timeWindows.length) return true;
  return false;
}

// 从票据解析结果提取可写入草稿的字段
// existingDraft：当前会话已有草稿时传入，票据只补充日期/交通等信息，不覆盖原行程天数
function ticketToDraft(ticket, existingDraft = null) {
  if (!ticket) return {};
  // 正常票据带 parsed=true；但 API 调用方（或旧前端）可能直接传解析好的字段
  // 却漏了标记，以前会静默返回空、只报"票据中没有可写入行程的字段"。
  // 只要字段齐全就当已解析处理，避免调用方踩这个隐形契约。
  const looksParsed = ticket.parsed === true || Boolean(ticket.code && (ticket.date || ticket.destination));
  if (!looksParsed) return {};
  const patch = {};
  const cleanCity = (v) => v ? String(v).replace(/<[^>]*>/g, '').replace(/[\x00-\x1f\x7f]/g, '').trim() : null;
  const destination = ticket.destination ? slots.normalizeCityName(cleanCity(ticket.destination)) : null;
  const from = ticket.from ? slots.normalizeCityName(cleanCity(ticket.from)) : null;
  if (destination) patch.destination = destination;
  // 日期校验：外部传入的畸形日期不能落草稿（否则下游 buildItinerary 得到 null 日期）
  const dateStr = String(ticket.date || '');
  // 严格日期校验：JS 的 new Date('2026-02-30') 会自动滚动到 3 月，必须回比对年月日
  let validDate = /^\d{4}-\d{2}-\d{2}$/.test(dateStr);
  if (validDate) {
    const [yy, mm, dd] = dateStr.split('-').map(Number);
    const probe = new Date(yy, mm - 1, dd);
    validDate = probe.getFullYear() === yy && probe.getMonth() === mm - 1 && probe.getDate() === dd;
  }
  if (validDate) patch.startDate = dateStr;
  if (from && from !== destination) patch.origin = from;
  // 票据只有出发日，没有停留天数：新草稿默认 2 天；已有草稿时，
  // 只有弱解析结果（没有车次/时刻/座位/票价，仅凭日期/目的地）不能把原天数覆盖成 2 天。
  // 真实票据仍保持既有语义（默认 2 天），用户可随时调整。
  const hasTicketFields = Boolean(ticket.code || ticket.departTime || ticket.arriveTime || ticket.seat || ticket.price != null);
  const existingDays = existingDraft && !hasTicketFields
    ? Number(existingDraft.days)
    : NaN;
  const keptDays = Number.isFinite(existingDays) && existingDays > 0
    ? Math.max(1, Math.min(30, Math.round(existingDays)))
    : null;
  if (validDate) patch.days = keptDays || 2;
  // 票据号清洗：只保留字母数字与横杠，防 <script> 等注入
  if (ticket.code) patch.ticketCode = String(ticket.code).replace(/[^A-Za-z0-9\-]/g, '').slice(0, 20);
  if (ticket.price != null) patch.ticketPrice = ticket.price;
  if (ticket.departTime) patch.departTime = ticket.departTime;
  if (ticket.arriveTime) patch.arriveTime = ticket.arriveTime;
  if (ticket.seat) patch.seat = ticket.seat;
  // 票据日期 + 选定的天数，先算出一个自洽的区间，避免摘要里日期自相矛盾
  if (patch.startDate) {
    const d = new Date(`${patch.startDate}T00:00:00`);
    if (!Number.isNaN(d.getTime())) {
      d.setDate(d.getDate() + (patch.days || 2) - 1);
      patch.endDate = slots.fmtDate(d);
      patch.dateRange = `${patch.startDate} 至 ${patch.endDate}`;
    }
  }
  if (ticket.type === '机票') patch.transport = '飞机';
  else if (ticket.type === '车票') patch.transport = /飞机/.test(ticket.code || '') ? '飞机' : '高铁';
  return patch;
}

// 从 OCR 文本中猜测票据信息（复用 tools.ticketParse 在 agent 层完成，这里只做字段归并）
function ocrToDraft(ocrText, parsedTicket, existingDraft = null) {
  const patch = ticketToDraft(parsedTicket, existingDraft);
  if (!patch.destination && ocrText) {
    // 轻量兜底：识别「XX到YY / YY游 / 去YY」中的目的地
    const m = String(ocrText).match(/(?:到|去|前往|目的地[:：]?)\s*([\u4e00-\u9fa5]{2,6})(?:市|站|机场)?/);
    if (m && !/(哪里|哪儿|这个|那个)/.test(m[1])) {
      const city = slots.normalizeCityName(m[1]);
      if (city) patch.destination = city;
    }
  }
  return patch;
}

// 把票据/偏好写入长期记忆，供后续对话复用
function rememberFromLink(userId, ticket, patch) {
  const updates = [];
  if (patch.destination) {
    memory.rememberDestination(userId, patch.destination);
    updates.push(`目的地：${patch.destination}`);
  }
  if (patch.transport) {
    memory.rememberTransport(userId, patch.transport);
    updates.push(`交通：${patch.transport}`);
  }
  if (ticket && ticket.price != null) {
    // 长期记忆不记录预算（单次行程硬约束）
    updates.push(`票价：¥${ticket.price}（可作为预算参考）`);
  }
  if (updates.length) memory.addEvent(userId, 'workbench_link', `票据/OCR 联动写入：${updates.join('、')}`);
  return updates;
}

// 计算工作台阶段与下一步建议
const STAGES = [
  { key: 'source', label: '信息来源', hint: '文字描述 / 图片 OCR / 票据' },
  { key: 'draft', label: '行程草稿', hint: '目的地、天数、预算' },
  { key: 'itinerary', label: '行程安排', hint: '景点、天气、预算' },
  { key: 'packing', label: '行李清单', hint: '按天气与偏好生成' },
  { key: 'reminder', label: '出发提醒', hint: '倒计时与行前清单' },
  { key: 'calendar', label: '日历导出', hint: 'ICS 文件' },
  { key: 'saved', label: '保存行程', hint: '确认后写入行程库' },
];

/**
 * 草稿相对已保存快照是否有未保存修改（借鉴线上旅行产品「草稿与已保存分离」）。
 * 保存前草稿是独立副本，不能让工作台显示「已保存 #N」却展示着改动后的内容。
 */
function unsavedChanges(draft) {
  const d = draft || {};
  const snap = d.savedSnapshot;
  if (!d.savedTripId || !snap) return false;
  const keys = ['destination', 'days', 'budget', 'startDate', 'endDate', 'people', 'transport'];
  return keys.some((k) => (d[k] ?? null) !== (snap[k] ?? null))
    || JSON.stringify(d.preferences || []) !== JSON.stringify(snap.preferences || [])
    || JSON.stringify(d.ticketReminders || []) !== JSON.stringify(snap.ticketReminders || []);
}

function stages(draft, extras = {}) {
  const d = draft || {};
  const done = {
    // 有目的地/票据/来源标记任一，都说明“信息来源”已就绪（规划生成的草稿常无显式 source）
    source: Boolean(d.source || d.ticketCode || d.ocrText || d.origin || d.destination),
    // 草稿要“能排日程”才算完成：目的地 + 天数，或目的地 + 明确日期
    draft: Boolean(d.destination && (d.days || d.startDate)),
    itinerary: Array.isArray(d.itinerary) && d.itinerary.length > 0,
    packing: Array.isArray(d.packItems) && d.packItems.length > 0,
    reminder: Boolean(extras.reminderReady || d.reminderReady),
    calendar: Boolean(extras.calendarReady || d.calendarReady),
    saved: Boolean(extras.savedTripId || d.savedTripId) && !unsavedChanges(d),
  };
  return STAGES.map((s) => {
    // 每个阶段都带一条“可执行消息”：用户点工作台阶段时直接发送它，
    // 能真正触发对应动作（而不是点了没反应）。未完成阶段用它补齐；
    // 已完成阶段给一个“查看/重做”类话术，保持点击有意义。
    const build = ACTION_TEMPLATES[s.key];
    const act = build ? build(d) : null;
    return {
      ...s,
      done: Boolean(done[s.key]),
      message: act ? act.message : '',
      actionLabel: act ? act.label : '',
    };
  });
}

/** 每个阶段只对应一件事，message 必须让用户“发出去就能执行该阶段” */
const ACTION_TEMPLATES = {
  source: (d) => ({
    label: '提供行程线索',
    message: d.destination
      ? `我打算去${d.destination}，帮我规划一下`
      : '我想去旅行，帮我规划一下（可以说目的地、天数，也可以上传票据截图）',
  }),
  draft: (d) => {
    const dest = d.destination || '';
    const days = d.days ? `${d.days} 天` : '';
    if (!dest) return { label: '补全行程草稿', message: '我想出去玩两天，帮我规划一下行程' };
    if (!days && !d.startDate) return { label: '补全行程草稿', message: `去${dest}玩，具体的日期和天数我再说，先帮我看看哪天去合适` };
    return { label: '补全行程草稿', message: `去${dest}${days ? `玩${days}` : ''}${d.budget ? `，预算 ${d.budget} 元` : ''}，帮我规划` };
  },
  itinerary: (d) => {
    const bits = [d.destination, d.days ? `${d.days} 天` : '', d.startDate || d.dateRange || '',
      d.budget ? `预算 ${d.budget} 元` : '', d.transport ? `交通 ${d.transport}` : ''].filter(Boolean);
    const prefs = Array.isArray(d.preferences) && d.preferences.length ? `，偏好${d.preferences.join('、')}` : '';
    return {
      label: '生成行程安排',
      message: bits.length ? `按${bits.join('，')}安排具体行程${prefs}` : '帮我规划具体行程安排',
    };
  },
  packing: (d) => {
    const dest = d.destination || '';
    const days = d.days ? `${d.days} 天` : '';
    const prefs = Array.isArray(d.preferences) && d.preferences.length ? `，偏好${d.preferences.join('、')}` : '';
    return {
      label: '生成行李清单',
      message: dest
        ? `帮我列一下去${dest}${days ? `玩${days}` : ''}要带什么${prefs}`
        : '帮我列一下这次要带什么',
    };
  },
  reminder: (d) => {
    const dest = d.destination || '';
    const when = d.startDate || d.dateRange || '';
    return {
      label: '生成出发提醒',
      message: dest ? `为${dest}${when ? `（${when}）` : ''}的行程做出发提醒` : '帮我做出发提醒',
    };
  },
  calendar: (d) => ({
    label: '导出日历',
    message: d.destination ? `把${d.destination}的行程导出到日历` : '把行程导出到日历',
  }),
  saved: (d) => ({
    label: '保存行程',
    message: Array.isArray(d.itinerary) && d.itinerary.length ? '就按这个行程保存' : '保存行程',
  }),
};

/**
 * 上下文感知的下一步动作（离线规则版）：不再使用固定模板，
 * 而是根据草稿里的目的地/日期/预算/偏好/已完成内容动态拼出贴合的建议话术。
 */
function nextActions(draft, extras = {}) {
  const list = stages(draft, extras);
  const d = draft || {};
  const next = list.find((s) => !s.done);
  if (!next) return [{ key: 'done', label: '行程已完整', message: '行程已保存，可直接生成出发提醒或导出日历。' }];

  const dest = d.destination || '';
  const days = d.days ? `${d.days} 天` : '';
  const budget = d.budget ? `预算 ${d.budget} 元` : '';
  const transport = d.transport ? `交通 ${d.transport}` : '';
  const datePart = d.dateRange || d.startDate || '';
  const tripCtx = [dest, days, datePart, budget, transport].filter(Boolean).join('，');

  const build = ACTION_TEMPLATES[next.key];
  if (!build) return [{ key: next.key, label: next.label, message: next.hint, context: tripCtx || null }];
  return [{ key: next.key, ...build(d), context: tripCtx || null }];
}

/**
 * 校验模型给出的建议是否“落在当前阶段上”。
 * 模型经常把“带伞防雨”这种聊天式回复塞进 packing 阶段，点一下就跑偏了；
 * 这里要求 message 里出现该阶段的关键动作词，否则回退规则版。
 */
const STAGE_KEYWORDS = {
  source: /规划|行程|线索|想.*去|票/,
  draft: /规划|安排|去|天数|日期|预算/,
  itinerary: /安排|行程|规划|路线|怎么玩/,
  // 行李阶段必须出现“清单/行李/打包”这类动作词；
  // 只写“记得带伞”是天气叮嘱，不是可执行的行李步骤，要拒掉
  packing: /行李|清单|打包|收拾|带什么|要带/,
  // 出发提醒必须包含能真正触发 reminder 意图的动作说法（与 agent.js 的
  // TOOL_INTENT_RULES.reminder 对齐）。以前只要求包含“出发”，
  // 导致“请确认已带好…12月26日出发…”被当成出发提醒建议；点下去
  // 实际执行的是行李清单，reminderReady 永远不会置位，工作台卡在 4/7。
  reminder: /(?:出发前|行前).{0,10}(?:提醒|准备|清单)|出发提醒|提醒我.{0,8}(?:出发|行程)|行前清单|(?:做|建|设|生成|来)个?(?:出发)?提醒|提醒(?:一下|我)?$|要(?:个)?提醒/,
  // 日历阶段同样要求能真正触发 calendar_export 的动作说法（与 agent.js 的
  // TOOL_INTENT_RULES.calendar_export 对齐）。允许“导出成都5天行程（12月27日-31日）的ICS日历文件”
  // 这类带行程修饰的长句，但“只写成都5天行程”不能当成导出日历。
  calendar: /(?:导出|下载|生成|加到|同步|弄|用|搞).{0,40}(?:日历|ics)|(?:日历|ics).{0,20}(?:导出|下载|怎么|如何|弄|加|同步|生成)|(?:手机|系统|电脑).{0,4}日历/i,
  // 保存阶段同理：不能因为句子里有“确认已带好”里的“确认”就当成保存动作
  saved: /保存|存行程|写入行程库/,
};

// 这些是“聊天/查询”式的说法，任何阶段都不该成为下一步动作
const OFF_TOPIC_LABEL = /天气|查|问|看看|了解一下|关心|安慰|建议休息|注意安全/;

function validateSmartAction(key, data, fallback) {
  if (!data || typeof data.label !== 'string' || typeof data.message !== 'string') return null;
  const label = data.label.trim();
  const message = data.message.trim();
  if (!label || !message || message.length > 120) return null;
  if (OFF_TOPIC_LABEL.test(label)) return null;
  const re = STAGE_KEYWORDS[key];
  if (re && !re.test(message)) return null;
  // 不能与规则版完全没有共同点（防止模型跑题到别的话题）
  const dest = fallback && fallback[0] ? fallback[0].message : '';
  if (dest && /^去|^我想去/.test(dest)) {
    const city = (dest.match(/去([\u4e00-\u9fa5]{2,6})/) || [])[1];
    if (city && !message.includes(city) && key !== 'source') return null;
  }
  return { key, label: label.slice(0, 12), message };
}

/**
 * 上下文感知的智能建议：把当前草稿、已完成阶段、历史对话交给大模型识别，
 * 动态生成一条贴合「这次行程」的下一步建议；不再套用固定话术模板。
 * 模型不可用/失败/跑题时回退到 nextActions() 的规则版。
 */
async function smartActions(draft, extras = {}, history = []) {
  const fallback = nextActions(draft, extras);
  if (!llm.isEnabled()) return { actions: fallback, engine: 'rule' };

  const list = stages(draft, extras);
  const d = draft || {};
  const nextKey = fallback[0].key;
  if (nextKey === 'done') return { actions: fallback, engine: 'rule' };

  const doneLabels = list.filter((s) => s.done).map((s) => s.label).join('、') || '无';
  const ctxLines = [];
  if (d.destination) ctxLines.push(`目的地：${d.destination}`);
  if (d.origin) ctxLines.push(`出发地：${d.origin}`);
  if (d.days) ctxLines.push(`天数：${d.days} 天`);
  if (d.dateRange || d.startDate) ctxLines.push(`日期：${d.dateRange || d.startDate}`);
  if (d.budget) ctxLines.push(`预算：${d.budget} 元`);
  if (d.transport) ctxLines.push(`交通：${d.transport}`);
  if (d.ticketCode) ctxLines.push(`票据：${d.ticketCode}`);
  if (Array.isArray(d.timeWindows) && d.timeWindows.length) {
    ctxLines.push(`时段：${d.timeWindows.map((w) => slots.describeTimeWindow(w)).join('、')}`);
  }
  if (Array.isArray(d.preferences) && d.preferences.length) ctxLines.push(`偏好：${d.preferences.join('、')}`);
  if (Array.isArray(d.itinerary) && d.itinerary.length) {
    ctxLines.push(`已安排景点：${d.itinerary.slice(0, 4).map((day) => (day.items || []).map((i) => i.name).join('、')).join('；')}`);
  }
  if (Array.isArray(d.packItems) && d.packItems.length) ctxLines.push(`行李已含：${d.packItems.slice(0, 8).map((i) => i.name).join('、')}`);

  const recent = Array.isArray(history) ? history.slice(-6)
    .map((m) => `${m.role === 'user' ? '用户' : '途灵'}：${String(m.content || '').replace(/\s+/g, ' ').slice(0, 120)}`).join('\n') : '';

  const stageHint = STAGES.find((s) => s.key === nextKey);
  const system = `你是“途灵”行程工作台的下一步建议引擎。当前待完成阶段是「${stageHint ? stageHint.label : nextKey}」（${stageHint ? stageHint.hint : ''}）。
请阅读当前行程上下文，生成**恰好一条**最合适的下一步建议。

硬性要求：
1. 建议必须直接推进「${stageHint ? stageHint.label : nextKey}」这一步，不能是聊天、天气提醒或安慰话。
2. message 必须是让助手执行该阶段动作的祈使句，必须包含该阶段的动作词：
   - 出发提醒阶段：必须包含“出发提醒 / 行前提醒 / 提醒我…出发”；不能只写“12月26日出发…”或“请确认已带好…”这类确认清单句。
   - 行李阶段：必须包含“行李清单 / 带什么 / 打包”。
   - 日历阶段：必须是“把成都行程导出到日历 / 导出成都行程的 ICS 文件”这类导出请求，同时出现“导出/下载/生成”和“日历/ICS”。
3. 必须带上这次行程的具体信息（目的地/天数/日期/偏好），不要空泛。
4. label 简短（6 字以内）；message 是用户可直接发送的一句话，不超过 60 字。
5. 只输出 JSON：{"label":"...","message":"..."}，不要解释。

${rules.modelSystemRules('suggest')}`;
  const user = `当前阶段：${nextKey}\n已完成阶段：${doneLabels}\n\n【当前行程】\n${ctxLines.join('\n') || '（暂无行程信息）'}${recent ? `\n\n【最近对话】\n${recent}` : ''}`;

  try {
    const res = await llm.chatJSON([
      { role: 'system', content: system },
      { role: 'user', content: user },
    ], { temperature: 0.3, maxTokens: 200 });
    const action = validateSmartAction(nextKey, res && res.data, fallback);
    if (action) return { actions: [action], engine: 'llm' };
  } catch (_) { /* 回退规则版 */ }
  return { actions: fallback, engine: 'rule' };
}

// ---------- 行程版本历史：让“改行程”能接上之前的安排 ----------
// 不新增数据库表，版本历史存在 draft.revisions 内。

const MAX_REVISIONS = 5;

/** 提取一个可用于对比/复用的行程快照 */
function snapshot(draft, reason = '') {
  if (!draft) return null;
  return {
    at: new Date().toISOString(),
    reason: String(reason || '').slice(0, 60),
    destination: draft.destination || null,
    origin: draft.origin || null,
    days: draft.days || null,
    dateRange: draft.dateRange || null,
    startDate: draft.startDate || null,
    endDate: draft.endDate || null,
    budget: draft.budget || null,
    transport: draft.transport || null,
    people: draft.people || null,
    preferences: Array.isArray(draft.preferences) ? draft.preferences.slice(0, 10) : [],
    // 已安排景点保留名字与展示信息：time/note 也要带上，
    // 否则调整天数后 nearbyPlan 基于 snapshot 重建会把时间与备注丢掉
    // （侧边栏行程表只剩景点名，时间列空掉）。
    itinerary: Array.isArray(draft.itinerary)
      ? draft.itinerary.map((d) => ({
        day: d.day,
        date: d.date || null,
        title: d.title || '',
        items: (d.items || []).map((i) => ({
          name: i.name, time: i.time || '', note: i.note || '',
          indoor: Boolean(i.indoor), duration: i.duration || null,
          travelMode: i.travelMode || '', travelLabel: i.travelLabel || '', travelReason: i.travelReason || '',
        })),
      }))
      : [],
    packItems: Array.isArray(draft.packItems) ? draft.packItems.map((i) => i.name).slice(0, 20) : [],
    // 候选景点池：延长天数时用来补“还没安排过”的同城景点
    places: Array.isArray(draft.places)
      ? draft.places.slice(0, 20).map((p) => ({
        name: p.name, area: p.area || '', indoor: Boolean(p.indoor),
        duration: p.duration || null, tags: p.tags || [],
      }))
      : [],
  };
}

/** 把当前草稿压入历史（去重：内容相同不重复记录） */
function pushRevision(draft, reason = '') {
  const snap = snapshot(draft, reason);
  if (!snap) return draft;
  const prev = Array.isArray(draft.revisions) ? draft.revisions.slice() : [];
  const last = prev[prev.length - 1];
  const same = last
    && last.destination === snap.destination
    && last.days === snap.days
    && last.startDate === snap.startDate
    && JSON.stringify(last.itinerary) === JSON.stringify(snap.itinerary);
  if (same) return draft;
  prev.push(snap);
  return { ...draft, revisions: prev.slice(-MAX_REVISIONS) };
}

/** 取上一版（用于变更时做基线） */
function lastRevision(draft) {
  const list = draft && Array.isArray(draft.revisions) ? draft.revisions : [];
  return list.length ? list[list.length - 1] : null;
}

/** 从历史里找与当前目的地相同的最近一版，作为“相近方案”的参考 */
function findComparable(draft) {
  const list = draft && Array.isArray(draft.revisions) ? draft.revisions : [];
  const dest = draft && draft.destination;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (!dest || list[i].destination === dest) return list[i];
  }
  return null;
}

/**
 * 生成“与之前行程相差不大”的调整方案：
 * 保留原有景点顺序与已定交通，只改动用户明确要变的部分（天数/预算/日期）。
 */
function nearbyPlan(draft, changes = {}) {
  // 基线优先用“当前草稿”（信息最全：有 places/weather），
  // 只有当前草稿缺关键字段时才退回历史版本。
  const current = draft && (draft.destination || draft.itinerary) ? snapshot(draft) : null;
  const base = current || findComparable(draft) || snapshot(draft);
  if (!base) return null;
  const next = { ...base, ...changes, at: new Date().toISOString(), reason: '相近方案' };

  // 天数变化时：延长则复用原景点循环填充，缩短则保留前 N 天
  const oldDays = Number(base.days) || 0;
  const newDays = Number(next.days) || oldDays;
  const oldItin = Array.isArray(base.itinerary) ? base.itinerary : [];
  if (newDays && oldItin.length && newDays !== oldDays) {
    const usedNames = new Set(oldItin.flatMap((d) => (d.items || []).map((i) => i.name)));
    // 优先用候选池里“还没安排过”的景点，保持与原行程同一城市、同一偏好；
    // 候选池不够时才复用已用景点，并标注“备选”。
    const pool = Array.isArray(base.places) ? base.places : [];
    const fresh = pool.filter((p) => p && p.name && !usedNames.has(p.name));
    const reusedPool = pool.filter((p) => p && p.name && usedNames.has(p.name));
    const rebuilt = [];
    for (let day = 1; day <= newDays; day += 1) {
      if (day <= oldItin.length) {
        rebuilt.push({ ...oldItin[day - 1], day, items: (oldItin[day - 1].items || []).slice() });
      } else {
        const picked = [];
        while (picked.length < 2 && fresh.length) {
          const p = fresh.shift();
          picked.push({
            name: p.name, area: p.area || '', tags: p.tags || [],
            indoor: Boolean(p.indoor), duration: p.duration || null, reused: false,
          });
          usedNames.add(p.name);
        }
        while (picked.length < 2 && reusedPool.length) {
          const p = reusedPool.shift();
          if (picked.some((x) => x.name === p.name)) continue;
          picked.push({
            name: p.name, area: p.area || '', tags: p.tags || [],
            indoor: Boolean(p.indoor), duration: p.duration || null, reused: true,
          });
        }
        // 新补的天也要有时间与备注，否则侧边栏行程表时间列为空
        const startTime = (draft && (draft.preferences || []).includes('不早起')) ? '10:30' : '09:00';
        picked.forEach((p, idx) => {
          p.time = idx === 0 ? startTime : (idx === 1 ? '14:00' : '16:30');
          p.note = `建议 ${p.duration || 2} 小时 · ${p.reused ? '沿用原行程景点' : '新补景点'}`;
          const arrival = travelMode.recommendArrivalMode(picked[idx - 1] || null, p, idx === 0);
          p.travelMode = arrival.mode;
          p.travelLabel = arrival.label;
          p.travelReason = arrival.reason;
        });
        rebuilt.push({ day, items: picked });
      }
    }
    next.itinerary = rebuilt;
  }
  // 日期变更：以用户最后说的时间为准，重排 Day1..N 的日期，不沿用旧日期
  if (next.startDate && next.startDate !== base.startDate) {
    const rebuildDates = (days, startDate) => {
      const out = [];
      const start = parseIsoDate(startDate);
      if (!start) return days;
      for (const d of days) {
        const copy = new Date(start.getTime());
        copy.setDate(copy.getDate() + (Number(d.day) - 1));
        out.push({ ...d, date: slots.fmtDate(copy) });
      }
      return out;
    };
    next.itinerary = rebuildDates(Array.isArray(next.itinerary) ? next.itinerary : [], next.startDate);
  }
  // 结束日：用户明确给了区间时以区间为准，否则跟随 起始日 + 天数。
  // 关键：以前这里无条件用 startDate + days - 1 覆盖 endDate，
  // 用户说“改到1月1日到1月5日”（5天）会被旧天数改回 3 天。
  if (changes && changes.explicitEnd && changes.endDate) {
    next.endDate = changes.endDate;
    if (changes.spanDays) next.days = Number(changes.spanDays);
  } else if (next.startDate && newDays) {
    const start = parseIsoDate(next.startDate);
    if (start) {
      start.setDate(start.getDate() + newDays - 1);
      next.endDate = slots.fmtDate(start);
    }
  }
  // 天数变了但日期没变时，Day1..N 的 date 要按新天数补齐/截断
  if (newDays && Array.isArray(next.itinerary) && next.startDate) {
    const start = parseIsoDate(next.startDate);
    if (start) {
      next.itinerary = next.itinerary.map((d) => {
        const copy = new Date(start.getTime());
        copy.setDate(copy.getDate() + (Number(d.day) - 1));
        return { ...d, date: slots.fmtDate(copy) };
      });
    }
  }

  return next;
}

/**
 * 按天替换当前行程中的主要景点，其余日期保持原样。
 * 只替换活动项，保留午餐、返程准备和提醒等流程项，避免更新某一天时丢掉整天结构。
 */
function applyDaySpotChange(draft, change) {
  const dayNo = Number(change && change.day);
  const place = String(change && change.place || '').trim();
  const list = Array.isArray(draft && draft.itinerary) ? draft.itinerary : [];
  if (!Number.isInteger(dayNo) || dayNo < 1 || !place) return null;
  const index = list.findIndex((day) => Number(day && day.day) === dayNo);
  if (index < 0) return null;

  const target = list[index] || {};
  const oldItems = Array.isArray(target.items) ? target.items.filter(Boolean) : [];
  const logistics = /^(?:早餐|午餐|晚餐|返程准备|降雨提醒|路线已优化)$/;
  const activityItems = oldItems.filter((item) => !logistics.test(String(item.name || '').trim()));
  const already = activityItems.length === 1 && String(activityItems[0].name || '').trim() === place;
  if (already) return { draft, changed: false, day: dayNo, place, itinerary: list };

  const timedActivity = activityItems.find((item) => /^\d{2}:\d{2}$/.test(String(item.time || '')));
  const fallbackTime = (draft.preferences || []).includes('不早起') ? '10:30' : '09:00';
  const time = timedActivity ? timedActivity.time : fallbackTime;
  const arrival = travelMode.recommendArrivalMode(null, { name: place }, true);
  const placeItem = {
    time,
    name: place,
    note: '按你的要求安排 · 建议提前确认开放时间',
    travelMode: arrival ? arrival.mode : '',
    travelLabel: arrival ? arrival.label : '',
    travelReason: arrival ? arrival.reason : '',
  };
  const kept = oldItems
    .filter((item) => logistics.test(String(item.name || '').trim()))
    .map((item) => ({ ...item }));
  const items = [...kept, placeItem].sort((a, b) => {
    const ta = /^\d{2}:\d{2}$/.test(String(a.time || '')) ? a.time : '99:99';
    const tb = /^\d{2}:\d{2}$/.test(String(b.time || '')) ? b.time : '99:99';
    return ta.localeCompare(tb);
  });
  const itinerary = list.map((day, i) => (i === index
    ? { ...day, title: `${place}主题游`, items }
    : day));
  return {
    draft: { ...draft, itinerary },
    changed: true,
    day: dayNo,
    place,
    itinerary,
  };
}

function parseIsoDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 对比两版行程，列出“没变/变了”的部分，供回复中说明 */
function diffRevisions(prev, curr) {
  if (!prev || !curr) return { kept: [], changed: [], added: [] };
  const kept = [];
  const changed = [];
  if (prev.destination && prev.destination === curr.destination) kept.push(`目的地仍是${curr.destination}`);
  if (prev.transport && prev.transport === curr.transport) kept.push(`交通仍是${curr.transport}`);
  if (prev.startDate && prev.startDate === curr.startDate) kept.push(`出发日期仍是${curr.startDate}`);
  if (prev.days !== curr.days) changed.push(`天数 ${prev.days || '?'} → ${curr.days || '?'}`);
  if (prev.budget !== curr.budget) changed.push(`预算 ${prev.budget || '未定'} → ${curr.budget || '未定'}`);
  if (prev.startDate !== curr.startDate && curr.startDate) changed.push(`日期 ${prev.startDate || '未定'} → ${curr.startDate}`);
  if (prev.destination !== curr.destination) changed.push(`目的地 ${prev.destination || '?'} → ${curr.destination || '?'}`);

  const prevNames = new Set((prev.itinerary || []).flatMap((d) => (d.items || []).map((i) => i.name)));
  const currNames = (curr.itinerary || []).flatMap((d) => (d.items || []).map((i) => i.name));
  const added = currNames.filter((n) => !prevNames.has(n));
  const keptSpots = currNames.filter((n) => prevNames.has(n));
  if (keptSpots.length) kept.push(`保留 ${keptSpots.length} 个原安排景点（${keptSpots.slice(0, 3).join('、')}）`);
  return { kept, changed, added };
}

function summary(draft, extras = {}, options = {}) {
  const d = normalizeDraft(draft) || {};
  // 工作台进度回退：无草稿时（如刚保存成功、或删除草稿后仍有已保存行程），
  // 允许调用方传 stageDraft 用「已保存行程」的形态计算阶段进度；
  // summary 的草稿字段（hasDraft/destination/itinerary…）仍以真实草稿为准，口径不变。
  const stageDraft = (options && options.stageDraft) || d;
  const list = stages(stageDraft, extras);
  const next = (options && options.next) || nextActions(stageDraft, extras);
  return {
    ok: true,
    hasDraft: Boolean(d.destination),
    destination: d.destination || null,
    days: d.days || null,
    dateRange: d.dateRange || null,
    startDate: d.startDate || null,
    endDate: d.endDate || null,
    budget: d.budget || null,
    transport: d.transport || null,
    origin: d.origin || null,
    people: d.people || null,
    ticketCode: d.ticketCode || null,
    departTime: d.departTime || null,
    arriveTime: d.arriveTime || null,
    returnTime: d.returnTime || null,
    seat: d.seat || null,
    preferences: d.preferences || [],
    // 侧边栏「当前行程表」：每日安排明细（草稿与已保存行程同源，随对话实时变化）。
    itinerary: (Array.isArray(d.itinerary) ? d.itinerary : []).map((day) => ({
      day: day.day,
      date: day.date || null,
      title: day.title || '',
      items: Array.isArray(day.items) ? day.items.map((it) => ({
        time: it.time || '', name: it.name || '', note: it.note || '',
        travelMode: it.travelMode || '', travelLabel: it.travelLabel || '', travelReason: it.travelReason || '',
      })) : [],
    })),
    // 侧边栏「清单」：行李清单（按类别分组，空则 null；只有生成过才有）
    packItems: Array.isArray(d.packItems) ? d.packItems : [],
    // P6：随草稿返回的车票行前提醒（草稿字段原样带出，供 response.currentTrip 与刷新后同源渲染）
    ticketReminders: Array.isArray(d.ticketReminders) ? d.ticketReminders : [],
    // 天气原始数据：侧边栏提醒预览用
    weather: d.weather && (d.weather.condition || d.weather.tempLow != null)
      ? { condition: d.weather.condition || null, tempLow: d.weather.tempLow ?? null, tempHigh: d.weather.tempHigh ?? null, rain: Boolean(d.weather.rain), source: d.weather.source || null }
      : null,
    // 已保存行程编号：切分「当前草稿」与「已保存」的归属，侧边栏用来高亮
    savedTripId: d.savedTripId || extras.savedTripId || null,
    // 工作台三态：无 savedTripId=草稿；有且无改动=已保存 #N；有改动=基于 #N 的未保存修改
    unsavedChanges: unsavedChanges(d),
    // 侧边栏「行前提醒」摘要：倒计时 + 要点 + 行李清单是否已生成，随草稿实时变化
    reminder: sidebar.reminderSummary(d, { now: options.now }),
    // 游玩/用餐等当天安排（不含出发到达），带角色与所属天，前端可分组展示
    dayTimes: (Array.isArray(d.dayTimes) ? d.dayTimes : []).map((w) => ({
      ...w, text: slots.describeTimeWindow(w),
    })),
    // 本次变更：让前端能直接提示“刚改了哪些字段”，体现工作台跟随对话
    lastChange: (d.lastChange && Array.isArray(d.lastChange.changed) && d.lastChange.changed.length)
      ? { at: d.lastChange.at || null, changed: d.lastChange.changed }
      : null,
    // 时段：让前端能直接显示「12月14日 下午15:00」这类具体安排
    timeWindows: (Array.isArray(d.timeWindows) ? d.timeWindows : []).map((w) => ({
      ...w, text: slots.describeTimeWindow(w),
    })),
    stages: list,
    completed: list.filter((s) => s.done).length,
    total: list.length,
    next,
    nextEngine: (options && options.nextEngine) || 'rule',
  };
}

// ---------- 当前行程解析（行李清单 / 行前提醒共用同一份数据源） ----------

const CURRENT_TRIP_LABELS = {
  draft: '当前草稿',
  session_trip: '当前会话行程',
  selected_trip: '当前选中行程',
  only_trip: '唯一行程',
  recent_trip: '最近保存行程',
  none: '暂无行程',
};

/** 已保存行程行 → 与草稿同形的对象（JSON 字段容错解析，坏数据退回空值） */
function tripRowToDraft(row) {
  if (!row) return null;
  const preferences = safeJsonArray(row.preferences_json);
  const itinerary = safeJsonArray(row.itinerary_json);
  const packItems = safeJsonArray(row.pack_items_json);
  const weather = safeJsonObject(row.weather_json, null);
  return {
    destination: row.destination,
    dateRange: row.date_range,
    startDate: row.start_date,
    endDate: row.end_date,
    days: row.days,
    budget: row.budget,
    people: row.people || null,
    transport: row.transport,
    preferences,
    itinerary,
    packItems,
    weather,
    places: [],
    saved: true,
    reminderReady: true,
    calendarReady: true,
    savedTripId: row.id,
  };
}

/** 草稿是否包含有效行程信息（空对象、只有 createdAt 之类的不算） */
function hasTripInfo(draft) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) return false;
  if (typeof draft.destination === 'string' && draft.destination.trim()) return true;
  if (Number(draft.days) > 0) return true;
  if (draft.startDate || draft.endDate || draft.dateRange) return true;
  if (Array.isArray(draft.itinerary) && draft.itinerary.length) return true;
  if (Array.isArray(draft.packItems) && draft.packItems.length) return true;
  if (draft.weather && typeof draft.weather === 'object'
    && (draft.weather.condition || draft.weather.tempLow != null || draft.weather.tempHigh != null || draft.weather.rain)) return true;
  if (Array.isArray(draft.preferences) && draft.preferences.length) return true;
  if (draft.budget != null && draft.budget !== '' && Number(draft.budget) > 0) return true;
  if (draft.transport) return true;
  if (draft.people && Number(draft.people) > 0) return true;
  return false;
}

function toTripId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function buildCurrentTrip(source, draftLike, tripId, now) {
  const d = normalizeDraft(draftLike) || {};
  return {
    source,
    sourceLabel: CURRENT_TRIP_LABELS[source] || source,
    tripId: tripId == null ? null : Number(tripId),
    destination: d.destination || null,
    days: d.days || null,
    startDate: d.startDate || null,
    endDate: d.endDate || null,
    // P3：currentTrip 与草稿同口径，补齐预算/人数/偏好，避免面板与 state.draft 对不上
    budget: d.budget ?? null,
    people: d.people ?? null,
    origin: d.origin || null,
    transport: d.transport || null,
    ticketCode: d.ticketCode || null,
    departTime: d.departTime || null,
    arriveTime: d.arriveTime || null,
    preferences: Array.isArray(d.preferences) ? d.preferences : [],
    itinerary: Array.isArray(d.itinerary) ? d.itinerary : [],
    packItems: Array.isArray(d.packItems) ? d.packItems : [],
    reminder: sidebar.reminderSummary(d, { now }),
  };
}

/**
 * 解析「当前行程」：行李清单与行前提醒统一从这里取值。
 * 优先级：当前草稿 > 当前会话关联的已保存行程 > 前端显式 currentTripId >
 *         服务端 users.current_trip_id > 无。
 * 不再自动回退到唯一/最近已保存行程；新会话只能通过显式「设为当前行程」关联。
 * 所有 trips / users 查询都带 user_id 校验，绝不返回他人数据；非法/不存在的 id 直接忽略。
 */
function resolveCurrentTripContextDetailed({ userId, conversationId, draft, state, selectedTripId, now } = {}) {
  const uid = toTripId(userId) || 1;
  const clock = now || new Date();
  const st = state && typeof state === 'object' ? state : null;
  const rawDraft = draft || (st && st.draft) || null;

  // 1) 当前会话草稿（含未保存修改）
  if (hasTripInfo(rawDraft)) {
    // P4：草稿残留的 savedTripId 可能指向已删除/他人的行程；仅当仍能在 trips 中按 id+user_id 查到本人行程时
    // 才作为 currentTrip.tripId 带出，否则按 null 处理，避免已删行程编号继续悬空显示
    let draftTripId = toTripId(rawDraft.savedTripId);
    if (draftTripId) {
      const still = db.get('SELECT id FROM trips WHERE id = ? AND user_id = ?', draftTripId, uid);
      if (!still) draftTripId = null;
    }
    return { currentTrip: buildCurrentTrip('draft', rawDraft, draftTripId, clock), tripRow: null };
  }

  // 2) 当前会话关联的已保存行程（draft.savedTripId / state.savedTripId / state.lastSavedTripId）
  let sessionTripId = toTripId(
    (rawDraft && rawDraft.savedTripId)
    || (st && (st.savedTripId || st.lastSavedTripId || st.last_saved_trip_id)),
  );
  if (!sessionTripId && conversationId) {
    const cid = toTripId(conversationId);
    if (cid) {
      const owned = db.get('SELECT id FROM conversations WHERE id = ? AND user_id = ?', cid, uid);
      if (owned) {
        const stRow = db.get('SELECT last_saved_trip_id FROM conversation_state WHERE conversation_id = ?', cid);
        sessionTripId = toTripId(stRow && stRow.last_saved_trip_id);
      }
    }
  }
  if (sessionTripId) {
    const row = db.get('SELECT * FROM trips WHERE id = ? AND user_id = ?', sessionTripId, uid);
    if (row) return { currentTrip: buildCurrentTrip('session_trip', tripRowToDraft(row), row.id, clock), tripRow: row };
  }

  // P2：新会话/空会话不再自动回退到唯一/最近已保存行程。
  // 只有用户通过前端显式 currentTripId 或 PUT /api/current-trip 持久化的
  // users.current_trip_id 才进入 selected_trip；没有则空态。
  // 前端显式传入的当前行程（必须属于当前用户）
  const selId = toTripId(selectedTripId);
  if (selId) {
    const row = db.get('SELECT * FROM trips WHERE id = ? AND user_id = ?', selId, uid);
    if (row) return { currentTrip: buildCurrentTrip('selected_trip', tripRowToDraft(row), row.id, clock), tripRow: row };
  }

  // 服务端持久化的当前行程（users.current_trip_id，单一事实来源；同样校验归属）
  const userRow = db.get('SELECT current_trip_id FROM users WHERE id = ?', uid);
  const storedId = toTripId(userRow && userRow.current_trip_id);
  if (storedId) {
    const row = db.get('SELECT * FROM trips WHERE id = ? AND user_id = ?', storedId, uid);
    if (row) return { currentTrip: buildCurrentTrip('selected_trip', tripRowToDraft(row), row.id, clock), tripRow: row };
  }

  return { currentTrip: buildCurrentTrip('none', {}, null, clock), tripRow: null };
}

function resolveCurrentTripContext(options = {}) {
  return resolveCurrentTripContextDetailed(options).currentTrip;
}

/**
 * 工作台回退草稿（T01/D1）：统一「聊天响应 workbench」与「GET /api/workbench」的无草稿回退口径。
 * - 有草稿 → 用草稿；
 * - 无草稿 → 按 resolveCurrentTripContext 解析到的当前行程（会话行程/显式选中）读取已保存行程，
 *   返回 tripRowToDraft(row) 作为 stages 进度来源（不改变 summary 的草稿字段口径）。
 */
function resolveWorkbenchDraft({ userId, conversationId, draft, state, selectedTripId, now } = {}) {
  const resolved = resolveCurrentTripContextDetailed({
    userId, conversationId, draft, state, selectedTripId, now,
  });
  const currentTrip = resolved.currentTrip;
  const ownDraft = draft || (state && state.draft) || null;
  if (hasTripInfo(ownDraft)) return { draft: ownDraft, currentTrip, fromSavedTrip: false };
  const tripId = toTripId(currentTrip && currentTrip.tripId);
  const row = tripId && resolved.tripRow && Number(resolved.tripRow.id) === tripId ? resolved.tripRow : null;
  if (!row) return { draft: null, currentTrip, fromSavedTrip: false };
  return { draft: tripRowToDraft(row), currentTrip, fromSavedTrip: true };
}

/**
 * A3a：聊天响应与 GET /api/workbench 共用的「响应草稿 / 阶段草稿」出口。
 * 统一无草稿回退（resolveWorkbenchDraft）与 currentTrip 解析，避免两处各写一遍导致口径漂移。
 * - state：会话状态（{ draft, lastSavedTripId, ... }）或 null
 * - options：{ userId, selectedTripId, now, draftOverride, draftCleared }
 * 返回 { baseDraft, stageDraft, currentTrip, fromSavedTrip }
 */
function effectiveDraftForResponse(state, conversationId, options = {}) {
  const rawState = state && typeof state === 'object' ? state : null;
  // 删除草稿（D8）：本轮 state 里可能还带着旧 draft，统一按空草稿看，避免把旧草稿回填进阶段进度。
  const st = options.draftCleared && rawState ? { ...rawState, draft: null } : rawState;
  const uid = toTripId(options.userId) || 1;
  const selectedTripId = options.selectedTripId !== undefined ? options.selectedTripId : null;
  const now = options.now || new Date();
  const ownDraft = options.draftCleared
    ? null
    : (options.draftOverride !== undefined ? (options.draftOverride || null) : ((st && st.draft) || null));
  const resolved = resolveCurrentTripContextDetailed({
    userId: uid, conversationId, draft: ownDraft, state: st, selectedTripId, now,
  });
  const currentTrip = resolved.currentTrip;
  if (hasTripInfo(ownDraft)) {
    return { baseDraft: ownDraft, stageDraft: ownDraft, currentTrip, fromSavedTrip: false };
  }
  const tripId = toTripId(currentTrip && currentTrip.tripId);
  const row = tripId && resolved.tripRow && Number(resolved.tripRow.id) === tripId ? resolved.tripRow : null;
  return {
    baseDraft: ownDraft,
    stageDraft: row ? tripRowToDraft(row) : null,
    currentTrip,
    fromSavedTrip: Boolean(row),
  };
}

module.exports = {
  normalizeDraft, applyPatch, hasDraftableInfo, unsavedChanges, MERGEABLE_FIELDS, FIELD_LABELS,
  ticketToDraft, ocrToDraft, rememberFromLink, buildTicketReminderEntry, attachTicketReminder,
  stages, nextActions, smartActions,
  summary, validateSmartAction,
  tripRowToDraft, hasTripInfo, resolveCurrentTripContext, resolveWorkbenchDraft, effectiveDraftForResponse,
  snapshot, pushRevision, lastRevision, findComparable, nearbyPlan, applyDaySpotChange, diffRevisions,
};
