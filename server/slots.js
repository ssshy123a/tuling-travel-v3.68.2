// 槽位抽取：中文数字、日期、时段、预算、偏好、交通方式等规则解析
//
// 解析顺序是“先保护、再识别”：先把时刻/时间区间（09:30-11:05、下午3点）从文本里
// 挖掉并单独记录，再解析日期，避免车票时间被当成月日、人数被当成日期。
const { CITY_META } = require('./seed/places');
const rules = require('./rules');

const CITY_NAMES = Object.keys(CITY_META).sort((a, b) => b.length - a.length);
const CN_NUM = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

const PREFERENCE_RULES = [
  { value: '不早起', patterns: [/不[^，。]{0,4}早起/, /睡懒觉/, /自然醒/, /晚点出门/] },
  { value: '喜欢早起', patterns: [/喜欢早起/, /习惯早起/, /早点出发/, /想看日出/] },
  { value: '喜欢博物馆', patterns: [/博物馆/, /博物院/, /展馆/, /看展/] },
  { value: '偏好美食', patterns: [/美食/, /小吃/, /吃遍/, /探店/, /好吃的/] },
  { value: '偏好辣', patterns: [/喜欢吃辣/, /爱吃辣/, /无辣不欢/, /偏好辣/, /喜欢辣/] },
  { value: '喜欢自然风景', patterns: [/自然风景/, /自然风光/, /山水/, /大自然/, /森林公园/, /看山/, /看水/, /风景/] },
  { value: '喜欢徒步', patterns: [/徒步/, /爬山/, /登山/, /hiking/i] },
  { value: '偏好轻松行程', patterns: [/轻松/, /慢节奏/, /不要太赶/, /不想太赶/, /不想太累/, /休闲/, /躺平/, /佛系/, /节奏[^，。]{0,4}慢/, /慢一点/, /放慢/] },
  { value: '偏好购物', patterns: [/购物/, /逛街/, /买买买/, /免税店/] },
  { value: '偏好海滨', patterns: [/海边/, /沙滩/, /海岛/, /看海/] },
  { value: '偏好拍照', patterns: [/拍照/, /出片/, /摄影/, /打卡/] },
  { value: '偏好夜生活', patterns: [/夜生活/, /酒吧/, /夜市/, /夜景/] },
  { value: '偏好小众', patterns: [/小众/, /人少/, /冷门/, /不挤/] },
  { value: '不吃辣', patterns: [/不吃辣/, /不能吃辣/, /忌辣/, /怕辣/, /清淡/, /口味清淡/] },
  { value: '亲子出行', patterns: [/带孩子/, /亲子/, /小朋友/, /娃/] },
];

const TRANSPORT_RULES = [
  { value: '高铁', patterns: [/高铁/, /动车/] },
  { value: '飞机', patterns: [/飞机/, /航班/, /机票/] },
  { value: '火车', patterns: [/火车/, /卧铺/, /硬座/] },
  { value: '自驾', patterns: [/自驾/, /开车/] },
  { value: '大巴', patterns: [/大巴/, /客车/, /长途车/] },
  { value: '地铁', patterns: [/地铁/] },
  { value: '公交', patterns: [/公交/, /巴士/] },
  { value: '骑行', patterns: [/骑行/, /自行车/, /单车/] },
  { value: '步行', patterns: [/步行(?!街)/, /徒步/] },
];

const WEEKDAY_CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0, 七: 0 };

// 时段词：既用于“上午/下午”这类粗粒度，也可与具体时刻组合（下午3点）
const DAY_PARTS = [
  { key: '凌晨', range: [0, 5], patterns: [/凌晨/] },
  { key: '清晨', range: [5, 7], patterns: [/清晨/, /一大早/] },
  { key: '早上', range: [6, 9], patterns: [/早上/, /早晨/, /上午早些/] },
  { key: '上午', range: [8, 12], patterns: [/上午/, /早饭?后/] },
  { key: '中午', range: [11, 14], patterns: [/中午/, /午饭?时/, /正午/] },
  { key: '下午', range: [13, 18], patterns: [/下午/, /午后/] },
  { key: '傍晚', range: [17, 20], patterns: [/傍晚/, /日落/] },
  { key: '晚上', range: [19, 23], patterns: [/晚上/, /晚间/, /夜里/, /夜晚/, /今晚/, /明晚/, /昨?晚(?!上)/], guard: (t) => !/\d+晚/.test(t) },
  { key: '深夜', range: [22, 24], patterns: [/深夜/, /半夜/] },
];

function normalize(text) {
  return String(text || '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .trim();
}

function parseCnNumber(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.includes('十')) {
    const [a, b] = s.split('十');
    const tens = a ? CN_NUM[a] : 1;
    const ones = b ? CN_NUM[b] : 0;
    if (tens == null || ones == null) return null;
    return tens * 10 + ones;
  }
  if (s.length === 1 && CN_NUM[s] != null) return CN_NUM[s];
  // “二三”这类不常见写法按逐位拼
  if ([...s].every((c) => CN_NUM[c] != null)) {
    return Number([...s].map((c) => CN_NUM[c]).join(''));
  }
  return null;
}

function fmtDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addDays(d, n) {
  const copy = new Date(d.getTime());
  copy.setDate(copy.getDate() + n);
  return copy;
}

function mondayOfWeek(d) {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = copy.getDay(); // 0 周日
  const diff = day === 0 ? -6 : 1 - day;
  return addDays(copy, diff);
}

/** 两个 YYYY-MM-DD 之间相差的天数（含跨月跨年，b - a） */
function daysBetween(a, b) {
  const parse = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  };
  const da = parse(a);
  const db = parse(b);
  if (!da || !db) return 0;
  return Math.round((db.getTime() - da.getTime()) / 86400000);
}

function dayOfMonth(year, month, day) {
  // month 允许越界（13 = 次年 1 月），先归一化再校验日期是否合法
  const y = year + Math.floor((month - 1) / 12);
  const m = (((month - 1) % 12) + 12) % 12 + 1;
  const d = new Date(y, m - 1, day);
  // 越界（如 2 月 30 日）时 new Date 会滚到下个月，这里回退 null
  return d.getMonth() === m - 1 && d.getDate() === day ? d : null;
}

function monthEnd(base, offsetMonths = 0) {
  return new Date(base.getFullYear(), base.getMonth() + offsetMonths + 1, 0);
}

/**
 * 把「只有月日、没有年份」的日期落到一个合理的年份上。
 * 规则：不早于今天；早于今天则顺延到下一年。
 * @param {Date} base 今天（零点）
 * @param {number} month 1-12
 * @param {number} day 1-31
 * @param {number} [year] 明确给出的年份，给了就不做回绕
 */
function resolveYear(base, month, day, year) {
  if (year != null) return dayOfMonth(year, month, day);
  let d = dayOfMonth(base.getFullYear(), month, day);
  if (!d) return null;
  if (d < base) d = dayOfMonth(base.getFullYear() + 1, month, day) || d;
  return d;
}

/**
 * 统一构造日期解析结果。
 *
 * explicitEnd 是本轮修复的核心：它告诉上层「用户是否真的说了结束日」。
 * 以前所有结果都只有 startDate/endDate，agent 层无法区分
 * 「12月25日到12月27日」（用户说了三天）和「12月25日」（只说了出发日），
 * 于是对两者都套用「没说天数就默认 2 天」，把用户明确的三天区间压成两天。
 */
function dateResult(start, end, label, granularity, explicitEnd) {
  const s = fmtDate(start);
  const e = end ? fmtDate(end) : s;
  return {
    label,
    startDate: s,
    endDate: e,
    granularity,
    explicitEnd: Boolean(explicitEnd),
    // 只有用户明确给了起止两端时，才认为天数可由区间反推
    spanDays: explicitEnd ? daysBetween(s, e) + 1 : null,
  };
}

/** 常见公历节日（情人节/圣诞等固定日期，用于补全“圣诞”“圣诞前”这类说法） */
const FIXED_HOLIDAYS = [
  { key: '圣诞', month: 12, day: 25, span: 0, patterns: [/圣诞(?!前|后)/] },
  { key: '平安夜', month: 12, day: 24, span: 0, patterns: [/平安夜/] },
  { key: '情人节', month: 2, day: 14, span: 0, patterns: [/情人节/] },
  { key: '劳动节', month: 5, day: 1, span: 0, patterns: [/劳动节/] },
  { key: '儿童节', month: 6, day: 1, span: 0, patterns: [/儿童节/] },
  { key: '教师节', month: 9, day: 10, span: 0, patterns: [/教师节/] },
];

/** 今年 / 明年 / 后年 前缀 */
function yearOffsetOf(text) {
  if (/后年/.test(text)) return 2;
  if (/明年|次年|来年/.test(text)) return 1;
  if (/今年|本年/.test(text)) return 0;
  return null;
}

// ---------------- 时段 / 时刻 ----------------

/** 把“三点半 / 8点 / 15:30 / 8时20分”解析成 HH:MM */
function parseClock(raw, dayPart) {
  const s = normalize(String(raw || ''));
  const colon = /(\d{1,2})\s*[:：]\s*(\d{2})/.exec(s);
  if (colon) {
    const h = Number(colon[1]);
    const mi = Number(colon[2]);
    if (h <= 23 && mi <= 59) return { time: `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`, hour: h };
  }
  const point = /([一二两三四五六七八九十\d]{1,3})\s*[点时]\s*(半|一刻|三刻|(\d{1,2})\s*分?)?/.exec(s);
  if (!point) return null;
  let hour = parseCnNumber(point[1]);
  if (hour == null || hour > 24) return null;
  let minute = 0;
  if (point[2] === '半') minute = 30;
  else if (point[2] === '一刻') minute = 15;
  else if (point[2] === '三刻') minute = 45;
  else if (point[3]) minute = Math.min(59, Number(point[3]));
  // “下午三点”这类需要按半天推算 24 小时制
  const range = dayPart ? DAY_PARTS.find((p) => p.key === dayPart) : null;
  if (range) {
    const [lo] = range.range;
    if (lo >= 12 && hour < 12) hour += 12;
    else if (lo < 12 && hour === 12 && dayPart === '凌晨') hour = 0;
  } else {
    // 未显式传 dayPart 时，从文本推断时段（如「晚上7点到晚上9点」区间分支）
    const inferred = detectDayPart(s);
    const ir = inferred ? DAY_PARTS.find((pp) => pp.key === inferred) : null;
    if (ir) {
      const [lo] = ir.range;
      if (lo >= 12 && hour < 12) hour += 12;
      else if (inferred === '凌晨' && hour === 12) hour = 0;
      else if ((inferred === '晚上' || inferred === '夜里') && hour === 12) hour += 12;
    }
  }
  if (hour === 24) hour = 0;
  if (hour > 24) hour -= 24;
  return { time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`, hour };
}

function detectDayPart(text) {
  // 「住两晚/玩两晚」是晚数，不是「晚上」时段
  // 「住两晚/玩两晚」是晚数；但「下周三晚上」的「三晚」是星期三，要排除
  const _nt = String(text || '');
  if (!/周|星期|礼拜/.test(_nt) && /\d+晚|[一二两三四五六七八九十]+晚/.test(_nt)) return null;
  for (const p of DAY_PARTS) {
    if (p.patterns.some((re) => re.test(text))) return p.key;
  }
  return null;
}

// ---------------- 时段角色：出发 / 到达 / 游玩 / 用餐 / 入住 / 休息 ----------------
//
// 同样是「下午3点」，在「下午3点出发」里是出发时刻，在「下午3点去灵隐寺」里是游玩时刻，
// 在「下午3点到成都」里是到达时刻。识别时只看时刻本身无法区分，必须读它周围的动词。
// 这个分类直接决定工作台把它写进 departTime 还是 Day 日程。

// 顺序即优先级：越具体的角色越靠前。
// 「入住」必须先于「到达」，否则“下午3点入住酒店”会被当成到达（“到”在 arrive 规则里）。
const TIME_ROLE_RULES = [
  {
    role: 'return',
    label: '返程',
    // 返程必须最先判：「下午2点返程」里的“返程”不能被后面的“去/到”抢走
    // 「回酒店」是当天休息，不是返程，交给 rest 规则处理
    patterns: [/返程|返回|回来|回程|回家|返航|离开|结束行程/],
  },
  {
    role: 'checkin',
    label: '入住',
    patterns: [/入住|退房|办入住|check\s*in/i],
  },
  {
    role: 'meal',
    label: '用餐',
    patterns: [/吃(?:饭|午饭|晚饭|早餐|午餐|晚餐|夜宵|东西|火锅|烧烤|面|粉|米|菜|餐)|用餐|午饭|晚饭|早餐|午餐|晚餐|夜宵|餐厅|吃饭|喝茶|咖啡|聚餐|宴/],
  },
  {
    role: 'rest',
    label: '休息',
    patterns: [/休息|午休|回酒店|睡觉|躺一会|小憩/],
  },
  {
    role: 'depart',
    label: '出发',
    // 出发类动词：出发/启程/动身/起飞/上车/开车/乘…
    patterns: [/出发|启程|动身|起飞|上车|登机|开车走|离店|离开|走人|启航|发车|坐(?:上)?(?:车|高铁|飞机|动车)/],
  },
  {
    role: 'arrive',
    label: '到达',
    // 到达类动词：到达/抵达/落地/到站/下车。
    // 注意不要包含“入住”——那是 checkin 角色，放在这里会抢先匹配掉。
    // 「9点到12点游览」里的“到”后接时刻，是区间连接词，不算到达；
    // 「下午3点到」的“到”在末尾，才是到达表达，交给 classifyTimeRole 的末尾判断处理。
    patterns: [/到达|抵达|落地|到站|下车|返程到家|到(?:成都|酒店|机场|饭店|民宿|目的地|北京|上海|广州|深圳|杭州|重庆|西安|厦门|三亚|长沙|武汉|南京|青岛|昆明|大理|丽江|哈尔滨|苏州|天津)/],
  },
  {
    role: 'visit',
    label: '游玩',
    // 游玩类动词：去/逛/游/参观/爬/玩/看/打卡/演出…
    patterns: [/去|逛|游|参观|爬|玩|看|打卡|游览|步行|散步|拍照|体验|坐船|骑行|登山|徒步/],
  },
];

/**
 * 判断某个时刻在句子里扮演什么角色。
 * @param {string} sentence 包含该时刻的整个分句
 * @param {string} before   时刻之前的一段（最多 12 字），用于判断“出发”这类前置动词
 * @param {string} after    时刻之后的一段（最多 16 字）
 * @returns {{ role: string, label: string }}
 */
function classifyTimeRole(sentence, before = '', after = '') {
  const ctx = `${before} ${after} ${sentence}`;
  // 交通语境优先：句子里出现车次/航班时，时刻属于交通行程，不算游玩安排
  if (TRANSPORT_CONTEXT.test(ctx) && !/到达|抵达|落地|到站/.test(ctx)) {
    return { role: 'depart', label: '出发' };
  }
  // 时刻后紧跟一个孤立的「到」：「下午3点到」「11点到」是到达；
  // 「9点到12点」里的“到”后面还是时刻，是区间连接词，不能算到达。
  if (/^\s*到\s*(?:了|[，,。！!？?\s]|$)/.test(after)) {
    return { role: 'arrive', label: '到达' };
  }
  // 「8点出发」的动词在后，「出发前8点」的动词在前，两段都要看，但后段权重更高
  for (const rule of TIME_ROLE_RULES) {
    // 优先用紧邻的后文判断（“8点出发”里的“出发”）
    if (rule.patterns.some((re) => re.test(after))) return { role: rule.role, label: rule.label };
  }
  for (const rule of TIME_ROLE_RULES) {
    if (rule.patterns.some((re) => re.test(before))) return { role: rule.role, label: rule.label };
    if (rule.patterns.some((re) => re.test(ctx))) return { role: rule.role, label: rule.label };
  }
  return { role: 'visit', label: '游玩' };
}

/** 交通语境：句子在说车次/机票时，时刻属于交通而非游玩 */
const TRANSPORT_CONTEXT = /航班|车次|高铁|动车|飞机|机票|车票|登机|二等座|一等座|G\d|D\d|C\d|K\d|T\d|Z\d|[A-Z]{2}\d{3,4}/;

/** 把一句话按标点切成若干分句，便于给每个时刻定位上下文 */
function splitClauses(text) {
  return String(text || '')
    .split(/[，,。；;！!？?\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const CLOCK_LIKE = /(\d{1,2}\s*[:：]\s*\d{2}|[一二两三四五六七八九十\d]{1,3}\s*[点时](\s*(半|一刻|三刻|\d{1,2}\s*分?))?)/g;

/**
 * 抽取所有“时刻/时段”表达，并标注角色与归属日期。
 *
 * 与旧版的关键差别：
 *   1. 每个时段带 role（depart/arrive/visit/meal/checkin/rest），
 *      让工作台能把「出发时间」写进 departTime、「游玩时间」写进 Day 日程，不再混为一谈。
 *   2. 支持多个粗粒度时段（上午/中午/下午），不再只保留第一个。
 *   3. 日期归属按「第N天」与就近日期锚点推断，不再一律挂今天。
 *
 * @returns {Array<{kind,time,from,to,dayPart,role,roleLabel,label,text,date,dayIndex}>}
 */
function extractTimeWindows(text, today = new Date(), options = {}) {
  const t = normalize(text);
  const base = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const windows = [];

  // 1) 时间区间：09:30-11:05 / 8:00~9:30
  const spanRe = /(\d{1,2}\s*[:：]\s*\d{2})\s*(?:-|~|～|—|至|到)\s*(\d{1,2}\s*[:：]\s*\d{2})/g;
  let rest = t;
  let m;
  while ((m = spanRe.exec(t))) {
    const a = parseClock(m[1]);
    const b = parseClock(m[2]);
    if (!a || !b) continue;
    const ctx = clauseAround(t, m.index, m[0].length);
    const role = classifyTimeRole(ctx, '', ctx);
    windows.push({
      kind: 'span', from: a.time, to: b.time, dayPart: detectDayPart(ctx),
      role: role.role, roleLabel: role.label,
      label: `${a.time}-${b.time}`, text: m[0], index: m.index, clauseText: ctx,
    });
    rest = rest.replace(m[0], ' ');
  }

  // 2) 单点时刻：逐分句扫描，保证每个时刻拿到自己那一句的上下文
  const clauses = splitClauses(t);
  let cursor = 0;
  // 「第N天」是“从这句起生效”的：只有本分句出现、或之前最近一次出现，才套用。
  // 不能拿整句的第一个「第N天」套到所有时段，否则「晚上8点出发，第二天早上9点玩」
  // 会把前一条出发时间也算成第二天。
  const DAY_NO_RE = /第\s*(\d+|[一二三四五六七八九十]+)\s*天|Day\s*(\d+)/i;
  const DAY_NO_MAP = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const parseDayNo = (text) => {
    const dm = DAY_NO_RE.exec(String(text || ''));
    if (!dm) return null;
    return Number(dm[1] || dm[2]) || DAY_NO_MAP[dm[1]] || null;
  };
  // 「第二天」这种序数说法等价于「第2天」
  const ordinalDayNo = (text) => {
    const om = /第二天|次日|隔天/.exec(String(text || ''));
    if (om) return 2;
    return null;
  };
  /** 取 text 中 pos 之前最近一次出现的「第N天」，用于让后续分句继承同一天 */
  const dayIndexBefore = (text, pos) => {
    const re = /第\s*(\d+|[一二三四五六七八九十]+)\s*天|Day\s*(\d+)|第二天|次日|隔天/ig;
    let m;
    let best = null;
    let bestPos = -1;
    while ((m = re.exec(text))) {
      if (m.index >= pos) break;
      let n;
      if (/第二天|次日|隔天/.test(m[0])) n = 2;
      else n = Number(m[1] || m[2]) || DAY_NO_MAP[m[1]] || null;
      if (n && m.index > bestPos) { best = n; bestPos = m.index; }
    }
    return best;
  };
  let carriedDayIndex = null;
  for (const clause of clauses) {
    const clauseIdx = t.indexOf(clause, cursor);
    if (clauseIdx >= 0) cursor = clauseIdx + clause.length;
    const dayPart = detectDayPart(clause);
    const ownIdx = parseDayNo(clause) || ordinalDayNo(clause);
    if (ownIdx) carriedDayIndex = ownIdx;
    const idx = ownIdx || carriedDayIndex;

    CLOCK_LIKE.lastIndex = 0;
    let cm;
    // 按「位置」去重而不是按「文本」：同一句里出现两个「2点」是两条不同安排，
    // 按文本去重会把第二个吞掉（「中午12点吃饭，下午2点去春熙路」里的 14:00 就是这样丢的）。
    const seenPos = new Set();
    while ((cm = CLOCK_LIKE.exec(clause))) {
      const text0 = cm[0];
      if (!/[点时]/.test(text0) && !/\d{1,2}\s*[:：]\s*\d{2}/.test(text0)) continue;
      if (seenPos.has(cm.index)) continue;
      seenPos.add(cm.index);
      // 已被区间吃掉的跳过
      if (windows.some((w) => w.text && w.text.includes(text0) && w.kind === 'span')) continue;
      const before = clause.slice(Math.max(0, cm.index - 12), cm.index);
      const after = clause.slice(cm.index + text0.length, cm.index + text0.length + 16);
      const part = dayPart || detectDayPart(before + after);
      const c = parseClock(text0, part);
      if (!c) continue;
      const role = classifyTimeRole(clause, before, after);
      windows.push({
        kind: 'point', time: c.time, dayPart: part,
        role: role.role, roleLabel: role.label,
        label: `${part || ''}${c.time}`, text: text0,
        // index 用整句偏移，保证多分句时排序仍按原文顺序
        index: clauseIdx >= 0 ? clauseIdx + cm.index : cm.index,
        dayIndex: idx, clauseText: clause,
      });
    }
  }

  // 3) 多个粗粒度时段：上午/中午/下午/晚上（全部保留，不再只留第一个）
  const partHits = [];
  for (const p of DAY_PARTS) {
    for (const re of p.patterns) {
      const pm = re.exec(t);
      if (pm) { partHits.push({ key: p.key, index: pm.index, text: pm[0] }); break; }
    }
  }
  partHits.sort((a, b) => a.index - b.index);
  // 已经识别出具体时刻时，粗粒度只作为该时刻的 dayPart 补充，不单独成条；
  // 但如果某个粗粒度时段后面没有具体时刻（“上午逛博物馆”），要单独记一条。
  for (const hit of partHits) {
    const covered = windows.some((w) => w.dayPart === hit.key);
    if (covered) continue;
    // 同一句里已经有该 dayPart 的具体时刻时，粗粒度只是它的补充，别再单独记一条。
    // 否则「下午3点去熊猫基地」会额外产出一条没有时刻的“下午”，在面板里成为冗余项。
    const clauseOfHit = clauseAround(t, hit.index, hit.text.length);
    const sameClauseClock = windows.some((w) => w.time && w.clauseText === clauseOfHit);
    if (sameClauseClock) continue;
    const clause = clauseOfHit;
    // 继承「本分句或更早分句」最近一次出现的第N天：
    // 「第一天上午去熊猫基地，下午逛宽窄巷子」里的“下午”也属于第一天。
    const dayIndex = dayIndexBefore(t, hit.index) || parseDayNo(clause) || null;
    const after = t.slice(hit.index + hit.text.length, hit.index + hit.text.length + 16);
    const role = classifyTimeRole(clause, '', after);
    windows.push({
      kind: 'part', time: null, dayPart: hit.key,
      role: role.role, roleLabel: role.label,
      label: hit.key, text: hit.text, dayIndex, clauseText: clause,
    });
  }

  // 4) 日期归属：按「第N天」→ 行程起始日 + N-1；否则用该分句里的日期；
  //    再否则用整句日期；最后才用行程起始日或今天。
  //    这样「12月25日晚上8点出发，26日上午9点游览」两条分别挂 12-25 与 12-26。
  const dateRange = extractDateRange(t, today);
  const anchor = dateRange ? dateRange.startDate : null;
  const tripStart = options.tripStartDate || null;
  const fallbackBase = anchor || tripStart || fmtDate(base);
  return windows
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((w) => {
      // 先看这个时段自己那一分句里有没有日期（「26日上午9点」）
      let ownDate = null;
      if (w.clauseText) {
        const local = extractDateRange(w.clauseText, today);
        if (local && local.startDate) ownDate = local.startDate;
      }
      let date = ownDate || fallbackBase;
      if (w.dayIndex) {
        const from = tripStart || ownDate || anchor || fallbackBase;
        const d = new Date(`${from}T00:00:00`);
        if (!Number.isNaN(d.getTime())) date = fmtDate(addDays(d, Number(w.dayIndex) - 1));
      }
      return { ...w, date, dayIndex: w.dayIndex || null };
    });
}

/** 取某个位置所在的整句（用于给时段找上下文动词） */
function clauseAround(text, index, len) {
  const t = String(text || '');
  const start = Math.max(0, ...['，', ',', '。', '；', ';', '\n'].map((p) => t.lastIndexOf(p, index - 1) + 1));
  const ends = ['，', ',', '。', '；', ';', '\n']
    .map((p) => {
      const i = t.indexOf(p, index + len);
      return i < 0 ? t.length : i;
    });
  const end = Math.min(...ends);
  return t.slice(start, end).trim();
}

/** 把已识别的时刻片段从文本中抹掉，避免被日期规则二次误判 */
function stripTime(text) {
  return normalize(text)
    .replace(/\d{1,2}\s*[:：]\s*\d{2}\s*(?:-|~|～|—|至|到)\s*\d{1,2}\s*[:：]\s*\d{2}/g, ' ')
    .replace(/\d{1,2}\s*[:：]\s*\d{2}/g, ' ')
    .replace(/[一二两三四五六七八九十\d]{1,3}\s*[点时]\s*(半|一刻|三刻|\d{1,2}\s*分?)?/g, ' ');
}

// ---------------- 日期 ----------------

/** 中文月份/日期数字（十二月二十五日） */
function cnDateNumber(s) {
  const n = parseCnNumber(s);
  if (n != null) return n;
  return null;
}

/**
 * 返程动词：出现这些词的分句描述的是“回来/离开”，不是出发。
 *
 * 「回去」必须显式支持——真实用户最常说「明天回去」「后天就得回去」
 * 「12月15日回去」。以前的正则只认「回/回来/返程」，「回」后面跟「去」
 * 就匹配不上，于是「后天就得回去」被当成出发日，整条日期算错：
 * 用户说「今天13号，后天(15号)回去」，系统却把15号当成出发日，
 * 和已有行程的出发日20号冲突，最后压缩成「20号出发20号结束」的1天行程，
 * 完全丢了用户说的返回时间。
 *
 * 注意不能把所有含「去」的都当返程（「去成都」是出发），
 * 所以只匹配「回去」这个组合词及其口语变体。
 */
const RETURN_MARKER = /返程|返回|回来|回去|回程|回家|回酒店|回公司|离开|结束行程|末班|走的那天|返[航车]|回(?:成都|北京|上海|广州|深圳|杭州|重庆|西安|厦门|三亚|长沙|武汉|南京|青岛|昆明|大理|丽江|哈尔滨|苏州|天津)|(?:日|号|点)?\s*回[，,。！!？?\s]*$|返回?(?:日|号)?/;
/** 出发动词 */
const DEPART_MARKER = /出发|启程|动身|起飞|去|前往|到(?:达)?|抵达|开始/;

/**
 * 往返日期识别：「12月25日去成都，12月28日返程」。
 *
 * 关键：不能只用“文本里第一个日期”当出发、第二个当返程——
 *   「后天回来」只有返程日期、「元旦去成都，1月3日返程」两个日期都是绝对日期，
 *   「明天去北京，后天回来」两个都是相对日期。
 * 做法：按分句扫描，每个分句单独解析日期，再看这个分句里是出发动词还是返程动词。
 *
 * @returns {object|null} 与 dateResult 同结构，explicitEnd=true
 */
function extractRoundTrip(text, today) {
  const clauses = splitClauses(text);
  // 单分句「12月25日去成都28号回」：整句含返程词会让唯一日期被当成返程，
  // 单独识别「绝对日期 + 简写日号 + 回」模式，把前者当出发、后者当返程。
  if (clauses.length <= 1) {
    const m = String(text || '').match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号].{0,12}?(\d{1,2})\s*[日号]\s*(?:回|返|回来|返回)/);
    if (m) {
      // today 可能是 Date / 日期字符串 / 数字时间戳，统一取年份
      const todayDate = today instanceof Date ? today : (today ? new Date(today) : new Date());
      const y = Number.isNaN(todayDate.getTime()) ? new Date().getFullYear() : todayDate.getFullYear();
      const sd = `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
      const ed = `${y}-${String(m[1]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
      if (ed > sd) return { startDate: sd, endDate: ed, dateRange: `${sd} 至 ${ed}`, granularity: 'absolute' };
    }
  }
  // 单分句也尝试解析（如"12月25日去成都28号回"）
  const starts = [];
  const returns = [];
  for (const clause of clauses) {
    const dr = extractDateRangeSimple(clause, today);
    if (!dr || !dr.startDate) continue;
    if (RETURN_MARKER.test(clause)) {
      // 相对返程（「3天后回」「一周后返程」）要以出发日为基准，
      // 而不是以今天为基准，否则「12月25日出发，3天后回」会算出 12-15。
      if (dr.granularity === 'relative' && starts.length && starts[0].startDate) {
        const m = /(\d+|[一二两三四五六七八九十]+)\s*(天|周|个?星期|个?月)\s*(?:之?后|以后|过后)/.exec(clause);
        if (m) {
          const n = parseCnNumber(m[1]);
          const sd = new Date(`${starts[0].startDate}T00:00:00`);
          if (n && !Number.isNaN(sd.getTime())) {
            if (/天/.test(m[2])) sd.setDate(sd.getDate() + n);
            else if (/周|星期/.test(m[2])) sd.setDate(sd.getDate() + n * 7);
            else {
              // 自然月钳制：12月25日+1月=1月25日；1月31日+1月=2月28日
              const target = new Date(sd.getFullYear(), sd.getMonth() + n + 1, 0);
              sd.setDate(Math.min(sd.getDate(), target.getDate()));
              sd.setMonth(sd.getMonth() + n);
            }
            returns.push({ ...dr, startDate: fmtDate(sd) });
            continue;
          }
        }
      }
      returns.push(dr);
    } else if (DEPART_MARKER.test(clause)) starts.push(dr);
  }
  // 必须有明确的“返程分句”，否则交给普通区间规则
  if (!returns.length) return null;
  // 如果出发分句有明确动词就用它；没有的话取第一个不在返程里的日期
  let start = starts[0] || null;
  if (!start) {
    for (const clause of clauses) {
      if (RETURN_MARKER.test(clause)) continue;
      const dr = extractDateRangeSimple(clause, today);
      if (dr && dr.startDate) { start = dr; break; }
    }
  }
  if (!start) return null;
  const end = returns[returns.length - 1];
  if (!end || end.startDate === start.startDate) return null;
  let startDate = start.startDate;
  let endDate = end.startDate;
  if (endDate < startDate) {
    const sm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(startDate);
    const em = /^(\d{4})-(\d{2})-(\d{2})$/.exec(endDate);
    if (sm && em) {
      const sd0 = new Date(Number(sm[1]), Number(sm[2]) - 1, Number(sm[3]));
      const ed0 = new Date(Number(em[1]), Number(em[2]) - 1, Number(em[3]));
      const gap = Math.round((sd0 - ed0) / 86400000);
      if (gap > 0 && gap <= 10) {
        // 「周五去杭州，周日返程」在周六说：出发顺延到了下周五(12-18)，
        // 返程日周日(12-13)还在本周，应跟随整体顺延一周到 12-20。
        const shiftedEnd = new Date(ed0.getTime());
        shiftedEnd.setDate(shiftedEnd.getDate() + 7);
        endDate = fmtDate(shiftedEnd);
      } else {
        // 跨年：返程日顺延一年
        const shifted = new Date(sd0.getFullYear() + 1, em[2] - 1, em[3]);
        if (fmtDate(shifted) >= startDate) endDate = fmtDate(shifted);
      }
    }
  }
  // 天数：含头含尾
  const sd = new Date(`${startDate}T00:00:00`);
  const ed = new Date(`${endDate}T00:00:00`);
  const span = Math.max(1, Math.round((ed - sd) / 86400000) + 1);
  return {
    label: start.label,
    startDate,
    endDate,
    granularity: 'exact',
    explicitEnd: true,
    spanDays: span,
  };
}

/**
 * 解析日期区间。
 * 返回 { label, startDate, endDate, granularity, explicitEnd, spanDays }
 *   granularity: exact（明确日期）| week（周）| month（月）| relative（相对词）| holiday（节日）
 *   explicitEnd: 用户是否明确说了结束日（决定能否反推天数）
 *   spanDays:    仅当 explicitEnd 为真时给出区间天数
 */
/**
 * 用户在句子里声明了“今天”是哪天：「今天是13号」「现在13号了」「今天12月13日」。
 *
 * 为什么必须支持：用户坐在 13 号这天说「今天是13号，后天就得回去」，
 * 服务器时间却可能还是 12 号（时区/跨零点/用户随口校正）。若继续用系统时间做基准，
 * 「后天」会算成 12-14，而用户的意思是 12-15——整条行程和回复里的日期全错一天。
 *
 * @returns {Date|null} 用户声明的“今天”，解析不出来返回 null
 */
function parseStatedToday(text, systemToday = new Date()) {
  const t = String(text || '');
  // 必须紧跟在“今天/现在是/今日”之后，避免把“13号的票”当成今天。
  // 规则收拢：前缀词由 rules.js 统一声明，三条正则在此拼装，行为与收拢前一致。
  const prefix = rules.STATED_TODAY_PREFIX;
  const patterns = [
    new RegExp(`${prefix}\\s*(?:是|已经|都)?\\s*(\\d{4})\\s*[年/-]\\s*(\\d{1,2})\\s*[月/-]\\s*(\\d{1,2})\\s*[日号]?`),
    new RegExp(`${prefix}\\s*(?:是|已经|都)?\\s*(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*[日号]`),
    new RegExp(`${prefix}\\s*(?:是|已经|都)?\\s*(\\d{1,2})\\s*[日号]`),
  ];
  for (let i = 0; i < patterns.length; i++) {
    const m = t.match(patterns[i]);
    if (!m) continue;
    let y;
    let mo;
    let d;
    if (i === 0) {
      y = Number(m[1]); mo = Number(m[2]); d = Number(m[3]);
    } else if (i === 1) {
      y = systemToday.getFullYear(); mo = Number(m[1]); d = Number(m[2]);
    } else {
      y = systemToday.getFullYear(); mo = systemToday.getMonth() + 1; d = Number(m[1]);
    }
    if (!(mo >= 1 && mo <= 12) || !(d >= 1 && d <= 31)) continue;
    const candidate = new Date(y, mo - 1, d);
    if (Number.isNaN(candidate.getTime())) continue;
    if (candidate.getMonth() !== mo - 1) continue; // 2月30日这类非法日期
    // 只接受“贴近系统时间”的声明（±90 天），否则多半是在说别的日期
    const diff = Math.abs(candidate - new Date(systemToday.getFullYear(), systemToday.getMonth(), systemToday.getDate()));
    if (diff > 90 * 86400000) continue;
    return candidate;
  }
  return null;
}

/** 把「今天是13号」这类声明整段摘掉，避免它被当成真正的日期槽位 */
function stripStatedToday(rawText) {
  return String(rawText || '')
    .replace(/(?:今天|今日|现在是|现在|此刻)\s*(?:是|已经|都)?\s*\d{4}\s*[年/-]\s*\d{1,2}\s*[月/-]\s*\d{1,2}\s*[日号]?/g, ' ')
    .replace(/(?:今天|今日|现在是|现在|此刻)\s*(?:是|已经|都)?\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g, ' ')
    .replace(/(?:今天|今日|现在是|现在|此刻)\s*(?:是|已经|都)?\s*\d{1,2}\s*[日号]/g, ' ');
}

/** 对外入口：往返结构优先，其次连续区间/单日期 */
function extractDateRange(rawText, today = new Date()) {
  // 用户声明了“今天是几号”时，以他说的为准，并把该声明从待解析文本里摘掉
  const stated = parseStatedToday(rawText, today);
  const base = stated || today;
  const text = stripTime(stated ? stripStatedToday(rawText) : rawText);
  const roundTrip = extractRoundTrip(text, base);
  if (roundTrip) return roundTrip;
  return extractDateRangeSimple(stated ? stripStatedToday(rawText) : rawText, base);
}

function extractDateRangeSimple(rawText, today = new Date()) {
  const base = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const text = stripTime(rawText);
  // 相对周/周末的隐式区间（如「下周」→ 周一~周五 5 天）在用户明确说了天数时不能覆盖天数（D3）：
  // 返回“只给起始日、不给显式结束”的形态（explicitEnd=false），由 extractSlots 按明确天数推 endDate。
  const explicitDayCount = extractDays(text);
  const weekResult = (start, end, label) => {
    const span = daysBetween(fmtDate(start), fmtDate(end)) + 1;
    if (explicitDayCount != null && explicitDayCount !== span) {
      return dateResult(start, null, label, 'week', false);
    }
    return dateResult(start, end, label, 'week', true);
  };

  // 1) 明确两段区间，按顺序尝试几种常见写法（D5：支持带年份的两段区间；第二端点继承起始年，跨年 +1）：
  //    a. 2027年1月10日到1月12日 / 12月25日到12月27日 / 25号到27号（带日/号，最稳）
  //    b. 12-25~12-27 / 12/25-12/27 / 12.25-12.27（两侧都带月份）
  //    c. 12月25-27日（共用月份）
  //    d. 圣诞到元旦（节日区间）
  const pairPatterns = [
    { re: /(?:(\d{4})\s*年\s*)?(?:(\d{1,2})\s*月\s*)?(\d{1,2})\s*[日号]\s*(?:到|至|～|~|—|–|-)\s*(?:(\d{4})\s*年\s*)?(?:(\d{1,2})\s*月\s*)?(\d{1,2})\s*[日号]/, kind: 'full' },
    { re: /(\d{1,2})\s*[-/.]\s*(\d{1,2})\s*(?:～|~|—|–|-|至|到)\s*(\d{1,2})\s*[-/.]\s*(\d{1,2})(?![\d:])/, kind: 'slash' },
    { re: /(\d{1,2})\s*月\s*(\d{1,2})\s*[-~～—–至到]\s*(\d{1,2})\s*[日号]/, kind: 'sharedMonth' },
  ];
  for (const { re, kind } of pairPatterns) {
    const pair = text.match(re);
    if (!pair) continue;
    let y1 = null;
    let y2 = null;
    let m1;
    let d1;
    let m2;
    let d2;
    if (kind === 'sharedMonth') {
      // 12月25-27日：共用月份
      m1 = Number(pair[1]); d1 = Number(pair[2]); m2 = m1; d2 = Number(pair[3]);
    } else if (kind === 'slash') {
      // 12-25~12-27：两侧都有月
      m1 = Number(pair[1]); d1 = Number(pair[2]); m2 = Number(pair[3]); d2 = Number(pair[4]);
    } else {
      // “2027年1月10日到1月12日” / “12月25日到12月27日” / “25号到27号”
      y1 = pair[1] ? Number(pair[1]) : null;
      m1 = pair[2] ? Number(pair[2]) : base.getMonth() + 1;
      d1 = Number(pair[3]);
      y2 = pair[4] ? Number(pair[4]) : null;
      m2 = pair[5] ? Number(pair[5]) : m1;
      d2 = Number(pair[6]);
    }
    if (m1 == null || m1 < 1 || m1 > 12 || d1 < 1 || d1 > 31) continue;
    if (m2 == null || m2 < 1 || m2 > 12 || d2 < 1 || d2 > 31) continue;
    const start = y1 ? dayOfMonth(y1, m1, d1) : resolveYear(base, m1, d1);
    if (!start) continue;
    // 第二端点没写年份时继承起始年；若早于起始日，按跨年 +1 年（Q13 默认口径）。
    let end = y2 ? dayOfMonth(y2, m2, d2) : dayOfMonth(start.getFullYear(), m2, d2);
    if (!end) continue;
    if (!y2 && end < start) end = dayOfMonth(start.getFullYear() + 1, m2, d2) || end;
    return dateResult(start, end, `${start.getMonth() + 1}月${start.getDate()}日`, 'exact', true);
  }

  // 2) 完整年月日：2026-12-25 / 2026年12月25日
  const fullDate = text.match(/(20\d{2})\s*[年/-]\s*(\d{1,2})\s*[月/-]\s*(\d{1,2})\s*[日号]?/);
  if (fullDate) {
    const d = dayOfMonth(Number(fullDate[1]), Number(fullDate[2]), Number(fullDate[3]));
    if (d) return dateResult(d, null, `${Number(fullDate[2])}月${Number(fullDate[3])}日`, 'exact', false);
  }

  // 3) 单个“X月X日”，中文数字也认
  const explicit = text.match(/(?:(\d{4})\s*[年/-])?\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*月\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[日号]?/);
  if (explicit) {
    const mo = cnDateNumber(explicit[2]);
    const da = cnDateNumber(explicit[3]);
    if (mo != null && da != null && mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
      const start = explicit[1]
        ? dayOfMonth(Number(explicit[1]), mo, da)
        : resolveYear(base, mo, da);
      if (start) return dateResult(start, null, `${mo}月${da}日`, 'exact', false);
    }
  }

  // 4) 月-日简写：12-25 / 12/25 / 12.25（点号分隔在国内很常见）
  //    排除人数、天数、价格、电话、版本号等
  const shortPair = text.match(/(?:^|[^\d:])(\d{1,2})\s*[-/.]\s*(\d{1,2})(?![\d:./-])(?![个天晚人元块岁折％%倍号])/);
  if (shortPair) {
    const mo = Number(shortPair[1]);
    const da = Number(shortPair[2]);
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
      const start = resolveYear(base, mo, da);
      if (start) return dateResult(start, null, `${mo}月${da}日`, 'exact', false);
    }
  }

  // 5) 相对日（含“明早/今晚/明晚”这类带时段的说法，日期部分照常取）
  const simple = [
    { key: '大后天', offset: 3 },
    { key: '后天', offset: 2 },
    { key: '明天', offset: 1 },
    { key: '明日', offset: 1 },
    { key: '明早', offset: 1 },
    { key: '明晚', offset: 1 },
    { key: '今天', offset: 0 },
    { key: '今日', offset: 0 },
    { key: '今晚', offset: 0 },
    { key: '今早', offset: 0 },
  ];
  for (const item of simple) {
    if (text.includes(item.key)) {
      const d = addDays(base, item.offset);
      return dateResult(d, null, item.key, 'exact', false);
    }
  }

  // 6) N 天后 / N 周后 / N 个月后（“三天后”是出发日，不是行程天数）
  const later = text.match(/(\d+|[一二两三四五六七八九十]+)\s*(天|周|个?星期|个?月)\s*(?:之?后|以后|过后)/);
  if (later) {
    const n = parseCnNumber(later[1]);
    if (n && n > 0 && n <= 60) {
      const unit = later[2];
      let d;
      if (/天/.test(unit)) d = addDays(base, n);
      else if (/周|星期/.test(unit)) d = addDays(base, n * 7);
      else {
        // 自然月月末钳制：1月31日+1月=2月28日，而不是溢出到3月3日
        const target = new Date(base.getFullYear(), base.getMonth() + n + 1, 0);
        d = new Date(base.getFullYear(), base.getMonth() + n, Math.min(base.getDate(), target.getDate()));
      }
      return dateResult(d, null, `${later[1]}${unit}后`, 'relative', false);
    }
  }

  // 7) 下周X / 这周X / 周X（“下周三”必须早于“下周”判断）
  //    “下个礼拜”这种没有具体星期的，留给第 11 步按整周处理
  const weekday = text.match(/(下下|下个?|这|本|上个?)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天七])/);
  if (weekday) {
    const prefix = weekday[1] || '';
    const target = WEEKDAY_CN[weekday[2]];
    if (target != null) {
      let monday = mondayOfWeek(base);
      if (/^下下/.test(prefix)) monday = addDays(monday, 14);
      else if (/^下/.test(prefix)) monday = addDays(monday, 7);
      else if (/^上/.test(prefix)) monday = addDays(monday, -7);
      let d = addDays(monday, target === 0 ? 6 : target - 1);
      // 裸「周五/周日」说的是“即将到来的那个周X”：若本周这天已过，顺延一周。
      // 「周五去杭州，周日返程」在周六说时，周五应落到下周五，不能返回已过去的日子。
      if (!prefix && d < base) d = addDays(d, 7);
      const labelText = prefix ? `${prefix.replace('个', '')}周${weekday[2]}` : `周${weekday[2]}`;
      return dateResult(d, null, labelText, 'week', false);
    }
  }

  // 8) 周末（用户说周末等于明确给了两天，所以 explicitEnd=true；若同时明确说了天数，以天数为准）
  if (/下下周末/.test(text)) {
    const sat = addDays(mondayOfWeek(base), 19);
    return weekResult(sat, addDays(sat, 1), '下下周末');
  }
  if (/下个?周末|下周末/.test(text)) {
    const sat = addDays(mondayOfWeek(base), 12);
    return weekResult(sat, addDays(sat, 1), '下周末');
  }
  if (/这周末|本周末|这个周末|周末/.test(text)) {
    let sat = addDays(mondayOfWeek(base), 5);
    if (base.getDay() === 0) sat = addDays(base, -1); // 周日说“周末”按当前周末
    return weekResult(sat, addDays(sat, 1), '这周末');
  }

  // 9) 月内相对：下个月5号 / 这个月月底 / 月初
  // 注意“下个月5号”里的“5号”不能被第 3 步的“X月X日”吃掉，所以放在前面按整段匹配
  const nextMonthDay = text.match(/(下个?月|这个?月|本月|当月)\s*(?:的)?\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[日号]/);
  if (nextMonthDay) {
    const n = cnDateNumber(nextMonthDay[2]);
    const offset = /^下/.test(nextMonthDay[1]) ? 1 : 0;
    if (n && n >= 1 && n <= 31) {
      const d = dayOfMonth(base.getFullYear(), base.getMonth() + offset + 1, n);
      if (d) return dateResult(d, null, `${offset ? '下个月' : '本月'}${n}号`, 'month', false);
    }
  }
  if (/月底|月末|下个月底/.test(text)) {
    const offset = /下个?月/.test(text) ? 1 : 0;
    const d = monthEnd(base, offset);
    return dateResult(d, null, offset ? '下个月底' : '本月底', 'month', false);
  }
  if (/月初|下个月初/.test(text)) {
    const offset = /下个?月/.test(text) ? 1 : 0;
    const d = new Date(base.getFullYear(), base.getMonth() + offset, 1);
    return dateResult(d, null, offset ? '下个月初' : '本月初', 'month', false);
  }
  // “12月底”这类带月份的说法，走通用“只有月份”分支即可，这里只处理“年底”。
  // 年底 = 当年的 12-31；只有今天已经过了 12-31 才顺延（现实中不会发生，保留兜底）
  if (/年底|年末|岁末/.test(text)) {
    const thisYearEnd = dayOfMonth(base.getFullYear(), 12, 31);
    const y = thisYearEnd >= base ? base.getFullYear() : base.getFullYear() + 1;
    return dateResult(dayOfMonth(y, 12, 31), null, '年底', 'month', false);
  }

  // 10) 节日
  //    春节按公历近似，仅作规划参考；“圣诞到元旦”这类先按区间处理不了，各自返回单点
  const holidayYear = (month, day, span = 0) => {
    // 节日跨年判断：如果今年这天（或这段）已经过去，就顺延到明年
    const thisYear = dayOfMonth(base.getFullYear(), month, day);
    const lastDay = span ? dayOfMonth(base.getFullYear(), month, day + span) : thisYear;
    if (lastDay && lastDay >= base) return base.getFullYear();
    return base.getFullYear() + 1;
  };
  if (/国庆/.test(text)) {
    const y = holidayYear(10, 1, 6);
    return dateResult(dayOfMonth(y, 10, 1), dayOfMonth(y, 10, 7), '国庆', 'holiday', true);
  }
  if (/五一|劳动节/.test(text)) {
    const y = holidayYear(5, 1, 4);
    return dateResult(dayOfMonth(y, 5, 1), dayOfMonth(y, 5, 5), '五一', 'holiday', true);
  }
  if (/跨年(?:夜|那天|当晚|之夜|那晚)?/.test(text)) {
    // 跨年（Q4 方案 A，D6）：跨年 = 12-31 出发日；endDate 交给天数推（无天数按单日）；
    // 今年 12-31 已过去则顺延到下一年。不标 explicitEnd，避免压掉用户明确天数。
    const y = holidayYear(12, 31);
    return dateResult(dayOfMonth(y, 12, 31), null, '跨年', 'holiday', false);
  }
  if (/元旦/.test(text)) {
    // 元旦是 1 月 1 日：只有“今年元旦已过去”时才顺延到明年
    const y = holidayYear(1, 1, 2);
    return dateResult(dayOfMonth(y, 1, 1), dayOfMonth(y, 1, 3), '元旦', 'holiday', true);
  }
  if (/春节/.test(text)) {
    const y = holidayYear(2, 6, 6);
    return dateResult(dayOfMonth(y, 2, 6), dayOfMonth(y, 2, 12), '春节', 'holiday', true);
  }
  // 固定日期节日（圣诞、情人节等）
  // 先处理“X前/节前”这类表达：按前一天理解，便于用户说“圣诞前去成都”
  for (const h of FIXED_HOLIDAYS) {
    const beforeRe = new RegExp(`${h.key}\\s*(?:之)?前`);
    if (!beforeRe.test(text)) continue;
    const y = holidayYear(h.month, h.day);
    const d = addDays(dayOfMonth(y, h.month, h.day), -1);
    return dateResult(d, null, `${h.key}前`, 'holiday', false);
  }
  for (const h of FIXED_HOLIDAYS) {
    if (!h.patterns.some((re) => re.test(text))) continue;
    const y = holidayYear(h.month, h.day);
    const d = dayOfMonth(y, h.month, h.day);
    return dateResult(d, null, h.key, 'holiday', false);
  }

  // 11) 整周：下周 / 这周 / 下个礼拜（明确说了天数时，以天数为准：weekResult 不标 explicitEnd）
  if (/下下个?(?:周|星期|礼拜)/.test(text)) {
    const mon = addDays(mondayOfWeek(base), 14);
    return weekResult(mon, addDays(mon, 4), '下下周');
  }
  if (/下个?(?:周|星期|礼拜)/.test(text)) {
    const mon = addDays(mondayOfWeek(base), 7);
    return weekResult(mon, addDays(mon, 4), '下周');
  }
  if (/这(?:个)?(?:周|星期|礼拜)|本(?:周|星期)/.test(text)) {
    const mon = mondayOfWeek(base);
    return weekResult(mon, addDays(mon, 6), '本周');
  }

  // 12) 只有月份：12月 / 下个月 / 明年1月 → 落到该月 1 号起
  const monthOnly = text.match(/(明年|今年|来年)?\s*(下个?月|这个?月|本月|当月|(\d{1,2}|[一二三四五六七八九十]{1,3})\s*月)(?!\s*\d)/);
  if (monthOnly) {
    const yOffset = yearOffsetOf(text) || 0;
    let year = base.getFullYear() + yOffset;
    let month;
    if (monthOnly[2] === '下个月' || monthOnly[2] === '下月') {
      // 12 月 + 1 个月 = 次年 1 月：必须归一化 month/year，否则 label 会变成「13月」（D12）
      const next = new Date(base.getFullYear() + yOffset, base.getMonth() + 1, 1);
      year = next.getFullYear();
      month = next.getMonth() + 1;
    } else if (/这个?月|本月|当月/.test(monthOnly[2])) {
      month = base.getMonth() + 1;
      year = base.getFullYear() + yOffset;
    } else {
      month = cnDateNumber(monthOnly[3]);
      // “明年1月”已带年份；“1月”在年底说时按明年
      if (!yOffset && month && month < base.getMonth() + 1) year = base.getFullYear() + 1;
    }
    if (month && month >= 1 && month <= 12) {
      const first = dayOfMonth(year, month, 1);
      if (first) {
        // 跨年时把年份写进 label（Q11 默认口径：2026-12 的下个月 → 「2027年1月」）
        const label = year !== base.getFullYear() ? `${year}年${month}月` : `${month}月`;
        return dateResult(first, null, label, 'month', false);
      }
    }
  }

  // 13) 只有号数：25号 / 25日 / 5号 → 按“最近一个还没过去的该日”
  const dayOnly = text.match(/(?:^|[^\d:])(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[日号](?![楼线房间])/);
  if (dayOnly) {
    const d = cnDateNumber(dayOnly[1]);
    if (d && d >= 1 && d <= 31) {
      let target = dayOfMonth(base.getFullYear(), base.getMonth() + 1, d);
      // 本月该日已过（或不存在）就顺延到下个月
      if (!target || target < base) {
        const next = new Date(base.getFullYear(), base.getMonth() + 1, 1);
        target = dayOfMonth(next.getFullYear(), next.getMonth() + 1, d);
      }
      if (target) return dateResult(target, null, `${d}号`, 'month', false);
    }
  }

  return null;
}

const DAY_COUNT_RE = /(\d+|[一二两三四五六七八九十]+)\s*(?:天|日游|日行程)/;

function extractDays(rawText) {
  const text = normalize(rawText);
  // “第3天/第三天”指的是行程中的某一天，不是总天数，先剔除
  const cleaned = text
    .replace(/第\s*(?:\d+|[一二三四五六七八九十]+)\s*[天日]/g, ' ')
    // 星期表达整体剔除，避免“周三晚上”被当成“三晚”。
    // 只删“周X/星期X”这种指星期的说法；“一个星期”是时长，必须留着。
    .replace(/(?:下下|下个?|这|本|上个?)?\s*(?:周|星期|礼拜)[一二三四五六日天七](?![个])/g, ' ')
    .replace(/\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g, ' ')
    .replace(/\d{4}\s*[-/]\s*\d{1,2}\s*[-/]\s*\d{1,2}/g, ' ')
    .replace(/\d{1,2}\s*[:：]\s*\d{2}/g, ' ')
    // “三天后/两周后”是出发日，不是行程天数——必须整体剔除，
    // 否则「三天后去成都2天」会把出发间隔当成行程天数，得到错误的 3 天
    .replace(/(\d+|[一二两三四五六七八九十]+)\s*(?:天|周|个?星期|个?月)\s*(?:之?后|以后|过后)/g, ' ')
    // “提前一天返程”“推迟两天走”里的 N 天是返程日调整量，不是行程总天数。
    // 不剔除的话「提前一天返程」会被当成"行程1天"，把3天行程压成1天。
    .replace(/(?:提前|推迟|延后|提早)\s*(\d+|[一二两三四五六七八九十]+)\s*天/g, ' ')
    // “3-4人”“1-2天”：范围里的第一个数字不是总天数
    .replace(/(\d+)\s*[-~～]\s*\d+\s*(?:人|个|位|天|晚)/g, ' ');

  // “三天两晚”“5天4晚”
  const daysNights = cleaned.match(/(\d+|[一二两三四五六七八九十]+)\s*天\s*(\d+|[一二两三四五六七八九十]+)\s*晚/);
  if (daysNights) {
    const n = parseCnNumber(daysNights[1]);
    if (n && n > 0 && n <= 30) return n;
  }
  // 「四五天」「三五天」「两三天」：真实用户很少说精确数字，更常说范围。
  // 取上限更贴合意图——用户说「四五天」时，按 4 天排往往偏紧，按 5 天排更从容。
  const rangeMatch = cleaned.match(/([一二两三四五六七八九十])\s*[-~～到至]?\s*([一二两三四五六七八九十])\s*[天日]/);
  if (rangeMatch) {
    const lo = parseCnNumber(rangeMatch[1]);
    const hi = parseCnNumber(rangeMatch[2]);
    // 只在「后一个比前一个大、且差值合理」时按范围处理，
    // 避免把「三天两晚」这类表达误读
    if (lo && hi && hi > lo && hi - lo <= 4 && hi <= 30) return hi;
  }
  const m = cleaned.match(DAY_COUNT_RE);
  if (m) {
    const n = parseCnNumber(m[1]);
    if (n && n > 0 && n <= 30) return n;
  }
  // “一个星期 / 一周 / 两个礼拜”：用户用周作时长单位，换算成 7 的倍数。
  // 注意「周X」是星期几表达（周一周二…），这里要求「周/星期/礼拜」后面不能紧跟序数词。
  const weeks = cleaned.match(/(\d+|[一二两三四五六七八九十]+)\s*个?\s*(?:周|星期|礼拜)(?![一二三四五六日天七末])/);
  if (weeks) {
    const n = parseCnNumber(weeks[1]);
    if (n && n > 0 && n * 7 <= 60) return n * 7;
  }
  // “半个月 / 一个月 / 两个月”
  if (/半\s*个?\s*月/.test(cleaned)) return 15;
  const months = cleaned.match(/(\d+|[一二两三四五六七八九十]+)\s*个?\s*月(?![初底末份])/);
  if (months) {
    const n = parseCnNumber(months[1]);
    if (n && n > 0 && n * 30 <= 90) return n * 30;
  }
  // “N晚”：晚数 + 1 天。必须排除“周三晚上/周五晚高峰”这类星期表达
  const nights = cleaned.match(/(?<![周星期礼拜])(\d+|[一二两三四五六七八九十]+)\s*晚(?![上间饭餐])/);
  if (nights) {
    const n = parseCnNumber(nights[1]);
    if (n && n > 0 && n < 30) return n + 1;
  }
  if (/周末/.test(text)) return 2;
  return null;
}

// A1：天数 token 的统一解析出口（agent.detectRejectedDays / 天数守卫复用它）。
// 先剔除「2027年1月31日 / 1月31日 / 2027-01-31 / 1/31」这类日期片段，避免「31日」被当成 31 天。
const DAY_TOKEN_RE = /(\d+|[一二两三四五六七八九十百]+)\s*(?:天|日)(?!后|以后|之后)/;
function stripDateFragmentsForDays(text) {
  return String(text || '')
    .replace(/\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g, ' ')
    .replace(/\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g, ' ')
    .replace(/\d{4}[-/]\d{1,2}[-/]\d{1,2}/g, ' ')
    .replace(/\d{1,2}\/\d{1,2}(?!\d)/g, ' ');
}

const DAY_TOKEN_CN = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 百: 100 };

function extractDayToken(rawText) {
  const m = stripDateFragmentsForDays(rawText).match(DAY_TOKEN_RE);
  if (!m) return null;
  const raw = m[1];
  // 与旧 detectRejectedDays 口径一致：只认阿拉伯数字 / 单个中文数字 / 十X；
  // 「四五天」这类范围说法交给 extractDays 的范围逻辑，不在这里当 45 天。
  let n = null;
  if (/^\d+$/.test(raw)) n = Number(raw);
  else if (raw.length === 1 && DAY_TOKEN_CN[raw] != null) n = DAY_TOKEN_CN[raw];
  else if (/^十[一二三四五六七八九]$/.test(raw)) n = 10 + DAY_TOKEN_CN[raw[1]];
  if (n == null) return null;
  return { n, raw, matched: m[0] };
}

function extractBudget(text) {
  // 票价/门票不是总预算：「票价500元」「门票200元」不能当预算
  if (/票价|门票|机票|车票|单程|每人|押金/.test(String(text || ''))) return null;
  const patterns = [
    /预算\s*(?:是|为|大概|约|在)?\s*(\d+(?:\.\d+)?)\s*(千|k|K|万)?/,
    /(?:不超过|最多|控制在|人均|花费|带)\s*(\d+(?:\.\d+)?)\s*(千|k|K|万)?\s*(?:元|块|块钱)?/,
    /(\d+(?:\.\d+)?)\s*(千|k|K|万)?\s*(?:元|块|块钱)/,
    /预算\s*([一二两三四五六七八九十]+)\s*(千|万)?\s*(?:元|块|块钱)?/,
  ];
  // 「两千」「三千五」「一万」这类纯中文数字金额：
  // 用户说「预算一个人两千」时，「两千」前面隔了「一个人」，
  // 上面要求「预算」紧跟数字的规则匹配不到，这里单独兜一层。
  // 只认「中文数字 + 千/万」这种带量级的说法，避免把「三天」误当金额。
  const cnAmount = text.match(/([一二两三四五六七八九十]+)\s*(?:千|万)/);
  if (cnAmount) {
    const n0 = parseCnNumber(cnAmount[1]);
    if (n0) {
      const amount = /万/.test(cnAmount[0]) ? n0 * 10000 : n0 * 1000;
      if (amount >= 500 && amount <= 200000) return amount;
    }
  }
  for (const re of patterns) {
    const m = text.match(re);
    if (!m) continue;
    let n;
    if (/^[一二两三四五六七八九十]+$/.test(m[1])) n = parseCnNumber(m[1]);
    else n = Number(m[1]);
    if (!n) continue;
    const unit = m[2];
    if (unit === '千' || unit === 'k' || unit === 'K') n *= 1000;
    if (unit === '万') n *= 10000;
    if (n >= 50 && n <= 200000) return Math.round(n);
  }
  return null;
}

function extractPreferences(text) {
  const found = [];
  const hasNoSpicy = /不吃辣|不能吃辣|忌辣|怕辣/.test(text);
  for (const rule of PREFERENCE_RULES) {
    if (rule.value === '喜欢早起' && /不[^，。]{0,4}早起|睡懒觉/.test(text)) continue;
    if (rule.value === '偏好美食' && hasNoSpicy && !/美食|小吃|探店/.test(text)) continue;
    if (rule.patterns.some((re) => re.test(text)) && !found.includes(rule.value)) {
      found.push(rule.value);
    }
  }
  return found;
}

function extractTransport(text) {
  const t = String(text || '');
  // 「定错机票了」「买错车票了」「改签机票」里的"机票/车票"是在描述问题，
  // 不是在声明出行方式。若当成偏好写进草稿，用户明明没说坐飞机，
  // 工作台却变成"飞机"（截图里就是这样），还会影响预算估算。
  // 这类语境下不抽交通方式。
  // 注意：这里只拦「定/订/买错机票」这种"票订错了"的描述，
  // 不拦「走错飞机票」——历史用例把它当作"改坐飞机"的意图（用户已习惯）。
  if (/(?:定|订|买|抢|退|改签|弄错|搞错)\s*错?[^。！？]{0,4}(?:机票|车票|票)/.test(t)) return null;
  for (const rule of TRANSPORT_RULES) {
    if (rule.patterns.some((re) => re.test(t))) return rule.value;
  }
  return null;
}

// 车票/机票常见站名后缀：成都东 / 广州南 / 虹桥机场 / 北京南站
const STATION_SUFFIX = /(?:东|南|西|北|新|中央)?\s*(?:站|火车站|高铁站|机场|航站楼|码头|客运站)$/;
const CITY_SUFFIX = /(?:市|自治州|地区)$/;

/**
 * 清洗城市名：把“成都东/广州南站/虹桥机场”还原成“成都/广州/虹桥”。
 * 天气与景点检索只认得城市名，带站名后缀会直接查不到数据。
 */
/**
 * 常见错别字/同音字 → 正确城市名。
 * 真实用户用拼音输入法打城市名很容易错一两个字（成嘟/北金/杭洲），
 * 不做映射的话要么识别不出目的地，要么把错字当成一个真实城市存进草稿。
 */
const CITY_TYPO_MAP = {
  成嘟: '成都', 称都: '成都', 承都: '成都',
  北金: '北京', 北亰: '北京', 背京: '北京',
  上嗨: '上海', 上还: '上海', 尚海: '上海',
  广洲: '广州', 广周: '广州', 光州: '广州',
  深川: '深圳', 深镇: '深圳',
  杭洲: '杭州', 杭周: '杭州', 抗州: '杭州',
  重亲: '重庆', 崇庆: '重庆',
  西按: '西安', 西安: '西安',
  厦们: '厦门', 夏门: '厦门',
  三丫: '三亚', 三亚: '三亚',
  长纱: '长沙', 常沙: '长沙',
  武汗: '武汉', 五汉: '武汉',
  南金: '南京', 男京: '南京',
  青岛: '青岛', 清岛: '青岛',
  昆名: '昆明', 昆明市: '昆明',
  大里: '大理', 大力: '大理',
  丽姜: '丽江', 立江: '丽江',
  哈尔冰: '哈尔滨', 哈耳滨: '哈尔滨',
  苏洲: '苏州', 苏周: '苏州',
  天今: '天津', 天京: '天津',
  贵杨: '贵阳', 桂阳: '贵阳',
  南零: '南宁', 南拧: '南宁',
  合非: '合肥', 合肥: '合肥',
  福洲: '福州', 福周: '福州',
  郑洲: '郑州', 郑周: '郑州',
  济南市: '济南',
  石家莊: '石家庄', 石家庄市: '石家庄',
  太原市: '太原',
  沈阳: '沈阳', 沈洋: '沈阳',
  大连市: '大连',
  长春市: '长春',
  哈市: '哈尔滨',
};

function normalizeCityName(raw) {
  let name = String(raw || '').trim();
  if (!name) return null;
  name = name.replace(CITY_SUFFIX, '');
  if (CITY_NAMES.includes(name)) return name;
  // 错别字纠正（成嘟 → 成都）
  if (CITY_TYPO_MAP[name]) return CITY_TYPO_MAP[name];
  const stripped = name.replace(STATION_SUFFIX, '');
  if (stripped && CITY_NAMES.includes(stripped)) return stripped;
  if (stripped && CITY_TYPO_MAP[stripped]) return CITY_TYPO_MAP[stripped];
  if (stripped && stripped !== name) return stripped;
  // 去掉方向字再试一次（成都东 → 成都）
  const noDir = name.replace(/[东南西北新]$/, '');
  if (noDir && CITY_NAMES.includes(noDir)) return noDir;
  return name;
}

/**
 * 出发地：「从北京出发」「由上海飞成都」「出发地：广州」。
 * 必须先于目的地识别，否则“从北京出发”会把北京误当成目的地，
 * 把用户已经规划好的城市整个换掉。
 */
/**
 * 从“从/由 X”的 X 片段里取城市名。
 * 逐字截断匹配 CITY_NAMES，比正则的贪婪/惰性量词更稳：
 * 「从上海飞成都」能正确取到上海，而不是把动词一起吞掉。
 */
function pickCityFrom(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const head = s.replace(/^(?:从|由|在|到)?\s*(?:我|我们|本人|自己|打算|计划|准备|想|要|会|就|先)?\s*/, '');
  // 已知城市名：取出现位置最靠前的那个
  let best = null;
  let bestIdx = Infinity;
  for (const city of CITY_NAMES) {
    const idx = head.indexOf(city);
    if (idx >= 0 && idx < bestIdx) { best = city; bestIdx = idx; }
  }
  if (best) return best;
  // 未知城市：截到第一个动词/连接词之前
  const cut = head.split(/出发|启程|动身|去|到|飞|坐|乘|玩|旅游|旅行|出差|，|,|。|\s/)[0];
  if (!cut || cut.length < 2) return null;
  if (/城市|哪里|哪儿|国外|境外|附近|这里|那边|地方|家里|公司|学校|宿舍|个人|个人|人|位|天|号/.test(cut)) return null;
  return normalizeCityName(cut);
}

const ORIGIN_PATTERNS = [
  /(?:从|由)\s*([^\s，,。！？!?]{2,12})/,
  /出发地\s*[:：]?\s*([^\s，,。！？!?]{2,12})/,
  /([\u4e00-\u9fa5]{2,12})\s*(?:出发|启程|动身)/,
];

function extractOrigin(text) {
  const t = normalize(text);
  for (const re of ORIGIN_PATTERNS) {
    const m = t.match(re);
    if (!m) continue;
    const city = pickCityFrom(m[1]);
    if (!city || city.length < 2) continue;
    // 排除“明天/下午/下周”这类时间表达被当成城市。
    // 注意不能写成字符类含“上/下”，否则「上海」「厦门」会被整体误杀。
    if (/^(\d|[一二三四五六七八九十]\s*(?:天|日|点|月|号))/.test(city)) continue;
    if (/^(今天|明天|后天|大后天|昨天|这周|下周|上周|本周|周末|上午|下午|晚上|早上|中午)/.test(city)) continue;
    return city;
  }
  return null;
}

/** 目的地变更：「改去西安」「换成成都」「还是去西安吧」「不去杭州了，去西安」 */
const DEST_CHANGE_PATTERNS = [
  /(?:改|换|转)(?:成|去|到|为)?\s*(?:去)?\s*([\u4e00-\u9fa5]{2,8}?)(?:吧|了|玩|旅游|旅行|出差|，|,|。|$)/,
  /(?:还是|算了|不如|要不)\s*(?:就)?\s*(?:去|到)\s*([\u4e00-\u9fa5]{2,8}?)(?:吧|了|玩|旅游|旅行|，|,|。|$)/,
  /(?:不去|别去)\s*[\u4e00-\u9fa5]{2,8}\s*[了，,]?\s*(?:改|换)?\s*(?:去|到)\s*([\u4e00-\u9fa5]{2,8}?)(?:吧|了|玩|，|,|。|$)/,
];

// 交通工具词不能当目的地：用户说「改成飞机/高铁」是在改交通方式。
// 线上旅行产品也会把「交通方式变更」与「目的地变更」分开处理。
// 交通 / 偏好 / 时间 / 数量 / 泛词都不能当目的地
const NON_DEST_WORDS = /^(?:飞机|高铁|火车|动车|列车|地铁|公交|巴士|大巴|出租车|打车|网约车|自驾|轮渡|船|航班|机票|车票|直飞|转机|经济舱|商务舱|头等舱|二等座|一等座|硬座|软卧|美食|轻松|轻松点|不早起|早起|博物馆|海边|爬山|购物|美食街|酒店|民宿|青年旅舍|周一|周二|周三|周四|周五|周六|周日|星期[一二三四五六日]|明天|后天|今天|昨天|下周|这周|上午|下午|晚上|早上|中午|凌晨|元|块|元每人|个人|人|天|晚|日|小时|分钟|预算|天数|人数|时间|日期|交通|偏好|行程|计划|吧|了)$/;

function extractDestinationChange(text) {
  const t = normalize(text);
  // 「改签了/改票/改期」是在说票或时间，不是「改去某地」。
  // 不排除的话，“改签了明天就得回去”会被拆成 改+签了明天就得回去 这种假城市。
  if (/改\s*(?:签|票|期|时间|日期|航班|车次)/.test(t)) return null;
  for (const re of DEST_CHANGE_PATTERNS) {
    const m = t.match(re);
    if (!m) continue;
    const raw = m[1].replace(/(市|站|机场)$/, '').trim();
    if (!raw || raw.length < 2) continue;
    if (/城市|哪里|哪儿|国外|境外|附近|这里|那边|地方|别的|其他/.test(raw)) continue;
    // 候选里含“回去/返回/提前/结束”等动词的，是行程动作而不是城市名
    if (/回去|返回|回来|返程|提前|结束|明天|后天|今天|明天|就得|还得|签|退|走错|买错/.test(raw)) continue;
    if (NON_DEST_WORDS.test(raw)) continue;
    const city = normalizeCityName(raw);
    if (city && city.length >= 2) {
      // 关键防线：目的地变更必须是真城市/地点。
      // 线上旅行产品的自然语言解析都会把「改成X」按 X 的实体类型分派：
      // X 是城市 → 改目的地；X 是偏好/交通/时间 → 改对应字段。
      // 只有 CITY_NAMES 命中或带行政后缀才算目的地，「改成美食/轻松点/周一」都不算。
      const isCity = CITY_NAMES.includes(city) || /[市省区县委州盟]$/.test(city);
      if (isCity) return city;
    }
  }
  return null;
}

function extractCity(text) {
  const t = normalize(text);
  // 出发地不是目的地：先摘掉“从X出发”片段，避免把出发城市当成目的地
  const origin = extractOrigin(t);
  let scan = t;
  if (origin) {
    scan = t
      .replace(/(?:从|由)\s*[\u4e00-\u9fa5]{2,8}?\s*(?:出发|起飞|动身|启程|走|飞|坐|乘)/g, ' ')
      .replace(new RegExp(`(?:从|由)\\s*${origin}\\s*到`, 'g'), ' ');
  }

  // 明确的目的地变更说法优先：「改去西安」里的西安才是目的地
  const changed = extractDestinationChange(scan);
  if (changed) return changed;

  for (const city of CITY_NAMES) {
    if (scan.includes(city)) return city;
  }
  // 错别字：用户打「成嘟/北金」时，按正确城市名返回，而不是把错字当城市
  for (const [typo, correct] of Object.entries(CITY_TYPO_MAP)) {
    if (typo !== correct && scan.includes(typo)) return correct;
  }
  // 「改签了明天就得回去」里的“去”属于“回去”，不是“去某地”。
  // 这类句子里“去”前面是动词/助词，直接跳过兜底匹配，避免造出「签了明天就得回去」这种假城市。
  // “想/要”是表达出行意愿的常见前缀（我想去韶关/我要去韶关），不能按返程动作拦截。
  const returnLike = /(?:回|进|出|上|下|过|起|得|该|就)\s*去/.test(scan);
  if (!returnLike) {
    const m = scan.match(/去\s*([\u4e00-\u9fa5]{2,6}?)(?=玩|旅游|旅行|出差|两天|三天|四天|五天|，|,|。|$)/);
    if (m) {
      const candidate = normalizeCityName(m[1].replace(/市$/, ''));
      if (candidate
        && !/城市|海边|哪里|哪儿|国外|境外|附近|这里|那边/.test(candidate)
        // 明显是动词短语的，不当城市
        && !/^(?:签|改|退|走错|买错|订错|结束|提前|返回|回)/.test(candidate)
         // 「去哪玩/去玩两天/去旅游」是求推荐，不是指定城市
         && !/^(?:哪|哪里|哪儿|什么地方|啥地方|何处|玩|旅游|吃|逛|比较好|放松|好|不错)/.test(candidate)
         // 「去一个地方玩」是泛指，不是具体目的地
         && !/^(?:一个|这个|那个|某个|哪个)地方$/.test(candidate)
         && !NON_DEST_WORDS.test(candidate)
        // 「上午10点去熊猫基地」里的“熊猫基地”是景点，不是目的地城市
        && !looksLikePlace(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * 判断一个词是不是「景点/场所」而不是城市。
 *
 * 用户说「第一天上午10点去熊猫基地，下午2点去宽窄巷子」时，
 * 兜底的“去X”规则会把「熊猫基地」当成目的地城市写进草稿，
 * 于是整条行程的城市从「成都」变成「熊猫基地」，天气、景点检索全查不到。
 *
 * 城市名是短词且封闭集合（成都/北京），景点名带明显的场所后缀或特征词。
 */
const PLACE_SUFFIX = /(?:基地|公园|广场|古镇|古城|大街|巷|街|寺|庙|宫|殿|塔|楼|阁|桥|湖|山|岛|湾|海滩|温泉|博物馆|美术馆|纪念馆|展览馆|动物园|植物园|乐园|中心|车站|机场|码头|市场|夜市|商圈|步行街|大道|路|门|园|馆|院|祠|陵|窟|洞|峡|瀑布|草原|沙漠|湿地|保护区|风景区|景区|景点|遗址|会址|旧址|故居|书房|书院|教堂|清真寺|观|台|亭|榭|廊|坊|里|弄|村|镇|县)$/;
const PLACE_WORDS = /(?:熊猫|宽窄|锦里|武侯|杜甫|草堂|春熙|太古|天府|人民公园|大慈|文殊|青羊|金沙|三星堆|都江堰|青城|乐山|峨眉|九寨|黄龙|外滩|豫园|城隍|迪士尼|环球|天安门|故宫|长城|颐和|圆明|南锣|什刹|王府井|西湖|灵隐|拙政|狮子林|虎丘|秦淮|夫子庙|中山陵|鼓浪屿|曾厝|大雁塔|兵马俑|华清|回民街|洪崖洞|磁器口|宽窄巷子)/;

function looksLikePlace(word) {
  const w = String(word || '');
  if (!w) return false;
  // 人数表达不是地名：「少去一个人」里的「一个人」被当成城市，
  // 会让目的地从成都变成「一个人」。
  if (/^[一二两三四五六七八九十\d]+\s*(?:个)?人$/.test(w)) return true;
  // 已是合法城市名就不算景点（佛山/中山/景德镇 都带「山/镇」，必须先排除）
  if (CITY_NAMES.includes(w)) return false;
  if (PLACE_WORDS.test(w)) return true;
  // 与任一城市名互为前缀的，按城市处理，避免误杀
  if (CITY_NAMES.some((c) => w.startsWith(c) || c.startsWith(w))) return false;
  // 带「市/县/区」的行政区划，按城市处理
  if (/[市县区]$/.test(w)) return false;
  return PLACE_SUFFIX.test(w);
}

/**
 * 识别「天数增减」，返回增量（可正可负），不是增量则返回 null。
 *
 *   「加一天」「多待一天」「再玩两天」 → +1 / +1 / +2
 *   「少玩一天」「减一天」             → -1
 */
function extractDaysDelta(text) {
  const less = text.match(/(?:少|减|缩短)\s*(?:玩|待|住)?\s*(\d+|[一二两三四五六七八九十]+)\s*[天日]/);
  if (less) {
    const n = parseCnNumber(less[1]);
    if (n && n > 0 && n <= 30) return -n;
  }
  const more = text.match(/(?:再|又|多)?\s*(?:加|增加|多待|多玩|延长|再加)\s*(\d+|[一二两三四五六七八九十]+)\s*[天日]/);
  if (more) {
    const n = parseCnNumber(more[1]);
    if (n && n > 0 && n <= 30) return n;
  }
  return null;
}

function extractPeople(text) {
  // 「再多加一个人」「少来一个」是相对当前人数增减，不是绝对人数。
  // 以前「再多加一个人」被当成 people=1，于是 2 人行程变成 1 人，
  // 回复里还会出现「3人（原2人 → 1人）」这种自相矛盾的表述。
  // 先看句中有没有明确人数（「三位成人」「3个人」「两位大人」）。
  // 有的话以它为准——「三位成人去苏州…父母腿脚不便」里的「父母」
  // 是描述同行人，不是要再加两个人。
  // 排除增减语境：「再加一个人」是增量，不是「一共 1 人」。
  const hasDeltaWord = /(?:再|又|多|少|减|去掉|加上|带上)\s*(?:加|来|带|叫|去)?\s*(?:\d+|[一二两三四五六七八九十]+)\s*(?:个|位)?\s*人/.test(text);
  const explicitCount = !hasDeltaWord
    && /(?:\d+|[一二两三四五六七八九十]+)\s*(?:位|个)\s*(?:成人|大人|成年人|人)/.test(text);
  const delta = extractPeopleDelta(text);
  if (delta !== null && !explicitCount) return null; // 增量交给 extractPeopleDelta 处理

  const range = text.match(/(\d+|[一二两三四五六七八九十]+)\s*[-~～]\s*(\d+|[一二两三四五六七八九十]+)\s*(?:个)?人/);
  if (range) {
    // “3-4人”按上限规划，保证行李与预算够用
    const n = parseCnNumber(range[2]);
    if (n && n > 0 && n <= 20) return n;
  }
  // 「一个人」在中文里有两义：一是「就我自己」，二是「每人」。
  // 「预算一个人两千」是后者，不能当成人数 1——否则带爸妈的 4 人行程会被改成 1 人。
  // 判定：后面跟钱/花费时按「每人」理解，不设人数。
  const perPerson = /(?:预算|花费|大概|大约|差不多)?\s*(?:一个人|每人|人均|单人)\s*(?:要|需要|花|大概|约)?\s*(?:\d|[一二两三四五六七八九十]+)\s*(?:千|万|元|块)/.test(text);

  if (perPerson) return null;

  // 「三位成人」「两位大人」「3位」——真实用户订房时会这么说。
  // 只认「3个人」的话，这类最自然的说法抽不到人数。
  const unitPeople = text.match(/(\d+|[一二两三四五六七八九十]+)\s*(?:位|个)\s*(?:成人|大人|成年人|人)/);
  if (unitPeople) {
    const n = parseCnNumber(unitPeople[1]);
    if (n && n > 0 && n <= 20) return n;
  }
  const m = text.match(/(\d+|[一二两三四五六七八九十]+)\s*(?:个)?人/);
  if (m) {
    // 「一个人」且不是「每人花费」语境时，才按 1 人算
    const isYiGeRen = /^一$/.test(m[1]) && /一个人/.test(m[0]);
    if (!(isYiGeRen && perPerson)) {
      const n = parseCnNumber(m[1]);
      if (n && n > 0 && n <= 20) return n;
    }
  }
  if (perPerson) return null;
  if (/和(?:女朋友|男朋友|对象|老婆|老公)/.test(text)) return 2;
  if (/一个人|独自|自己一个人| solo/i.test(text)) return 1;
  if (/带孩子|亲子/.test(text)) return 3;
  return null;
}

/**
 * 识别「人数增减」的表述，返回增量（可正可负），不是增量则返回 null。
 *
 *   「再多加一个人」「多来两个人」 → +1 / +2
 *   「少去一个人」「去掉一个人」   → -1
 */
/**
 * 识别「某人也要去」这类隐含加人。
 *
 * 真实用户很少说「再加 1 个人」，更常说：
 *   「我老婆也去」「我爸妈一起去」「加上我妈」
 * 这里把人物映射成人数增量。同一个人只算一次（避免「老婆也去」重复计数）。
 */
const COMPANION_RULES = [
  { re: /(?:老婆|妻子|媳妇|太太)/, n: 1, key: 'wife' },
  { re: /(?:老公|丈夫|先生)/, n: 1, key: 'husband' },
  { re: /(?:孩子|儿子|女儿|娃|小孩|宝宝)/, n: 1, key: 'child' },
  { re: /(?:爸|父亲|爹)/, n: 1, key: 'father' },
  { re: /(?:妈|母亲|娘)/, n: 1, key: 'mother' },
  { re: /(?:爸妈|父母|爹妈|双亲)/, n: 2, key: 'parents' },
  { re: /(?:朋友|同事|同学)/, n: 1, key: 'friend' },
];

function extractPeopleDelta(text) {
  // 先判减少：「少去一个人」里的「去」会被下面的增量正则误当成 +1
  const less = text.match(/(?:少|减|去掉|少了)\s*(?:去|来|带)?\s*(\d+|[一二两三四五六七八九十]+)\s*(?:个)?人/);
  if (less) {
    const n = parseCnNumber(less[1]);
    if (n && n > 0 && n <= 20) return -n;
  }
  // 「再加一个人」「多来两个人」都是增量，正则不能只认「多」字开头
  const m = text.match(/(?:再|又|多)?\s*(?:加|来|带|叫)\s*(\d+|[一二两三四五六七八九十]+)\s*(?:个)?人/);
  if (m) {
    const n = parseCnNumber(m[1]);
    if (n && n > 0 && n <= 20) return n;
  }

  // 「我老婆也去」「加上我妈」「爸妈一起去」——真实用户不说「再加1个人」。
  // 只认「也去/也要去/一起去/带上」这类明确同行的表述，
  // 避免把「我妈不吃辣」里的「我妈」当成加人。
  if (/(?:也|一起|还要|再)?\s*(?:去|来)|带上|加上|随行/.test(text)) {
    let total = 0;
    for (const rule of COMPANION_RULES) {
      if (rule.re.test(text)) total += rule.n;
    }
    // 「爸妈」已经算了 2 人，不要再被单独的「爸」「妈」重复计数
    if (/爸妈|父母|爹妈|双亲/.test(text)) {
      total = COMPANION_RULES.filter((r) => r.key === 'parents').reduce((a, r) => a + r.n, 0)
        + COMPANION_RULES
          .filter((r) => r.key !== 'parents' && r.key !== 'father' && r.key !== 'mother')
          .filter((r) => r.re.test(text))
          .reduce((a, r) => a + r.n, 0);
    }
    if (total > 0 && total <= 10) return total;
  }
  return null;
}

/**
 * 判断一句话是不是在「询问信息」，而不是「陈述需求」。
 *
 * 真实用户问「大熊猫基地明天开门吗」「那家店周二休息吗」时，
 * 里面的「明天」「周二」是询问的对象，不是要出发的日期。
 * 以前这类问句会把出发日期改成明天，把用户已经排好的行程直接毁掉。
 *
 * 判定依据：
 *   - 句末有疑问语气（吗/呢/？/么）
 *   - 且句中有「开门/营业/休息/人多/排队/预约/停车」等询问性关键词，
 *     或整句没有「去/出发/玩/安排」这类明确动作
 */
function isInquiry(rawText) {
  const t = String(rawText || '').trim();
  if (!t) return false;
  // 「排队要多久」「几点开门」句末没有「吗」，但带疑问词，同样是询问。
  // 只认句末「吗」会把这类漏掉，然后当成陈述去改行程。
  // 规则收拢：问句判定的几组关键词由 rules.js 统一声明，这里只负责还原成正则。
  const hasQuestionMark = new RegExp(rules.INQUIRY_RULES.questionMark).test(t);
  const hasQuestionWord = new RegExp(rules.INQUIRY_RULES.questionWord).test(t);
  if (!hasQuestionMark && !hasQuestionWord) return false;
  // 有明确出行动作且不是在问开放状态 → 当作陈述
  const hasAction = new RegExp(rules.INQUIRY_RULES.action).test(t);
  const askStatus = new RegExp(rules.INQUIRY_RULES.askStatus).test(t);
  if (askStatus) return true;
  // 没有出行动作的纯问句，也按询问处理
  if (!hasAction) return true;
  return false;
}

/**
 * 识别“按天改行程”的明确指令。
 *
 * 例：第一天去丹霞山 / Day2 改成南华寺 / 把第3天换成丹霞山。
 * 只在用户明确提出修改时返回目标日期与地点；咨询句返回 null，避免把建议写进行程。
 */
function extractDaySpotChange(rawText) {
  const text = normalize(rawText).replace(/[。！!]+$/g, '').trim();
  if (!text) return null;
  if (/(?:[？?]|吗|么|呢)$/.test(text)
    || /怎么样|如何|可以吗|行不行|好不好|要多久|多久|多少钱|开放时间|几点开门|是否|能不能|可不可以/.test(text)) {
    return null;
  }

  const m = text.match(/(?:把\s*)?(第\s*(?:\d+|[零一二两三四五六七八九十]+)\s*天|Day\s*\d+)(?:\s*的\s*(?:行程|安排|景点))?\s*(?:我\s*)?(?:想\s*|要\s*|打算\s*|计划\s*|准备\s*)?(?:改(?:成|为|去)?|换(?:成|为|去)?|调整(?:成|为|到)?|安排(?:去|成|为)?|去)\s*([\u4e00-\u9fa5A-Za-z0-9·-]{2,24})/i);
  if (!m) return null;

  const dayRaw = m[1];
  const day = /^Day/i.test(dayRaw)
    ? Number(dayRaw.replace(/[^\d]/g, ''))
    : parseCnNumber(dayRaw.replace(/[第天\s]/g, ''));
  if (!Number.isInteger(day) || day < 1 || day > 30) return null;

  let place = m[2].split(/[，,；;]/)[0].trim();
  place = place
    .replace(/(?:深度游|一日游|半日游|跟团游|自由行|游玩|游览|逛逛?|参观.*|看.*|打卡.*|拍照.*|爬山.*|徒步.*|玩.*)$/g, '')
    .replace(/(?:吧|了|就好|就行|即可|好了)$/g, '')
    .trim();
  if (place.length < 2 || place.length > 20) return null;
  if (/(?:上午|下午|中午|晚上|早上|凌晨|\d+\s*(?:点|时))/.test(place)) return null;
  if (/^(?:吃饭|用餐|吃午饭|吃晚饭|逛街|购物|随便逛逛)$/.test(place)) return null;
  if (/^(?:哪|哪里|哪儿|什么地方|啥地方|附近|酒店|民宿|市区|景点|自由活动|休息|返程|返程准备)/.test(place)) return null;

  return { day, place };
}

function extractSlots(rawText, today = new Date()) {
  const text = normalize(rawText);
  // 询问句里的日期是「问的对象」，不是出发日。
  // 「大熊猫基地明天开门吗」不该把出发日期改成明天——
  // 真实用户问一句就把排好的行程毁掉，是最伤的一类缺陷。
  const inquiry = isInquiry(rawText);
  // 用户声明“今天是几号”时，后续所有相对日期（明天/后天/三天后）都要以此为基准
  const statedToday = parseStatedToday(rawText, today);
  const base = statedToday || today;
  const dateRange = inquiry ? null : extractDateRange(text, base);
  const explicitDays = inquiry ? null : extractDays(text);
  // 「加一天」被 extractDays 读成绝对 1 天，会把 2 天行程压成 1 天。
  // 识别为增量时把绝对值置空，交给上层按当前天数相加。
  const daysDelta = extractDaysDelta(text);
  const effectiveDays = daysDelta !== null ? null : explicitDays;
  const startDate = dateRange ? dateRange.startDate : null;
  let endDate = dateRange ? dateRange.endDate : null;
  let days = effectiveDays;
  // 时段解析放在拿到 startDate 之后：把行程出发日当锚点，
  // 「第一天下午3点」才能落到行程首日而不是今天。
  // 偏好改写句里的「慢一点/放慢」不是钟点（避免把「节奏改慢一点」解析成 01:00 的时段）。
  const timeWindows = /(?:节奏|改慢|放慢|慢一点|慢点)/.test(text)
    ? []
    : extractTimeWindows(text, base, { tripStartDate: startDate });

  // 日期与天数的三种关系，必须分别处理，不能一律按天数反推：
  //   a) 用户明确给了起止两端（explicitEnd）→ 天数由区间反推，用户说的天数不能覆盖它
  //   b) 只给了出发日 + 明确天数 → 结束日 = 出发日 + 天数 - 1
  //   c) 只给了出发日、没说天数 → 结束日 = 出发日，天数留空（由上层决定怎么展示）
  let start = startDate;
  let end = endDate;
  // d) 只给了返程日 + 天数：「去成都玩3天，12月28日回」。
  //    用户没说出发日，但给了返程日和停留天数，出发日 = 返程日 - (天数 - 1)。
  //    若不处理，就会把返程日错当成出发日（12-28 出发、玩到 12-30）。
  // 日期所在分句带返程词，且没有任何分句同时具备“日期 + 出发动词”
  // （「去成都玩3天」里的“去”没有日期，不算出发日表达）。
  const clauseWithDate = splitClauses(text).filter((c) => extractDateRangeSimple(c, today)?.startDate);
  const hasDepartDate = clauseWithDate.some((c) => !RETURN_MARKER.test(c) && DEPART_MARKER.test(c));
  const returnOnly = RETURN_MARKER.test(text)
    && dateRange && dateRange.startDate
    && !hasDepartDate
    && explicitDays && explicitDays > 1;
  if (returnOnly) {
    const d = new Date(`${dateRange.startDate}T00:00:00`);
    if (!Number.isNaN(d.getTime())) {
      start = fmtDate(addDays(d, -(explicitDays - 1)));
      end = dateRange.startDate;
    }
  }

  if (dateRange && dateRange.explicitEnd && dateRange.spanDays) {
    days = dateRange.spanDays;
  } else if (!returnOnly && start && explicitDays && explicitDays > 1) {
    const d = new Date(`${start}T00:00:00`);
    if (!Number.isNaN(d.getTime())) end = fmtDate(addDays(d, explicitDays - 1));
  }
  return {
    destination: extractCity(text),
    origin: extractOrigin(text),
    dateRange: dateRange ? dateRange.label : null,
    startDate: start,
    endDate: end,
    days,
    // 「加一天」「多待一天」是相对天数，不是绝对值 1
    daysDelta: extractDaysDelta(text),
    dateGranularity: dateRange ? dateRange.granularity : null,
    // 用户是否明确给过结束日：上层据此判断“能不能用天数覆盖 endDate”
    explicitEnd: Boolean(dateRange && dateRange.explicitEnd),
    budget: extractBudget(text),
    preferences: extractPreferences(text),
    transport: extractTransport(text),
    people: extractPeople(text),
    peopleDelta: extractPeopleDelta(text),
    timeWindows: timeWindows.length ? timeWindows : [],
    dayPart: detectDayPart(text),
  };
}

/**
 * 抽出“本轮真正说了什么”，用于草稿增量合并。
 * 与 extractSlots 的区别：这里只返回有值的字段，不做默认值填充，
 * 这样合并时不会用空值覆盖用户之前确认过的信息。
 * @param {string[]} preferenceFills 需要排除的“从长期记忆补进来的偏好”
 */
function extractPatch(rawText, today = new Date(), options = {}) {
  const s = extractSlots(rawText, today);
  const t = normalize(rawText);
  const patch = {};
  if (s.destination) patch.destination = s.destination;
  if (s.origin) patch.origin = s.origin;
  if (s.startDate) patch.startDate = s.startDate;
  // 只有用户真的给了区间才带 endDate。
  // 「12月25日出发」只说了出发日，extractDateRange 会把 endDate 补成同一天，
  // 直接写进补丁会让回复说「返回日期：2026-12-25」——用户会以为订了当天往返。
  if (s.endDate && s.explicitEnd) patch.endDate = s.endDate;
  if (s.dateRange) patch.dateRange = s.dateRange;
  if (s.days) patch.days = s.days;
  // 只有用户真的说了区间时才带上区间口径，
  // 否则会把「只说了出发日」也标成 explicitEnd，导致后续改天数不生效。
  if (s.explicitEnd) {
    patch.explicitEnd = true;
    if (s.startDate && s.endDate) {
      patch.spanDays = Math.max(1, Math.round(
        (new Date(`${s.endDate}T00:00:00`) - new Date(`${s.startDate}T00:00:00`)) / 86400000,
      ) + 1);
    }
  }
  if (s.budget) patch.budget = s.budget;
  if (s.transport) patch.transport = s.transport;
  if (s.people) patch.people = s.people;
  if (Array.isArray(s.preferences) && s.preferences.length) patch.preferences = s.preferences;
  // 时段：用调用方给的行程出发日重新解析，保证「第一天下午3点」落在行程首日。
  // 父级的 extractSlots 只能用本句里的日期当锚点，跨轮时拿不到已有行程日期。
  const anchorTripStart = options.tripStartDate || s.startDate || null;
  const prefRhythm = /(?:节奏|改慢|放慢|慢一点|慢点)/.test(t);
  const tw = (!prefRhythm && options.tripStartDate && !s.startDate)
    ? extractTimeWindows(rawText, today, { tripStartDate: anchorTripStart })
    : s.timeWindows;
  if (Array.isArray(tw) && tw.length) patch.timeWindows = tw;
  if (s.dayPart) patch.dayPart = s.dayPart;

  // 否定/取消：「不去博物馆了」「取消购物」——移除对应偏好，而不是新增
  const removePrefs = [];
  for (const rule of PREFERENCE_RULES) {
    const escaped = rule.value;
    const neg = new RegExp(`(?:不|别|取消|去掉|删除|不想)(?:再|太)?[^，。]{0,4}${escaped.replace(/^偏好|^喜欢/, '')}`);
    if (neg.test(t)) removePrefs.push(escaped);
  }
  if (removePrefs.length) {
    patch.removePreferences = removePrefs;
    // 命中「取消/去掉购物」时，正向 preferences 里也剔除，避免回复「移除购物」又说「偏好购物」
    if (Array.isArray(patch.preferences)) {
      const stripPref = (v) => String(v || '').replace(/^(?:偏好|喜欢)/, '');
      patch.preferences = patch.preferences.filter((p) => !removePrefs.some((r) => p === r || stripPref(p) === stripPref(r)));
      if (!patch.preferences.length) delete patch.preferences;
    }
  }
  return patch;
}

function mergeSlots(base, patch) {
  const merged = { ...base };
  for (const [key, value] of Object.entries(patch || {})) {
    if (key === 'preferences') {
      const list = new Set([...(base.preferences || []), ...(value || [])]);
      merged.preferences = [...list];
    } else if (key === 'timeWindows') {
      // 时段是“本轮新说法”，直接覆盖而不是累加，避免旧时段干扰
      if (Array.isArray(value) && value.length) merged.timeWindows = value;
      else if (!merged.timeWindows) merged.timeWindows = [];
    } else if (value !== null && value !== undefined && value !== '') {
      merged[key] = value;
    }
  }
  return merged;
}

function missingSlots(intent, slots, hasDraft = false) {
  const missing = [];
  // hasDraft 为真时（已有草稿或已保存的行程），用户说「把天数改成5天」
  // 是在改已有行程，不该再回头要目的地——那样会把人问懵，工作台也会被清空。
  if (intent === 'plan_trip' && !hasDraft) {
    if (!slots.destination) missing.push('destination');
    // T14/D11（Q1=A）：缺天数（且没有明确起止区间——区间时 extractSlots 已给出 days）→ 追问天数，
    // 不再静默按 1 天生成行程。
    if (!slots.days && slots.daysDelta == null) missing.push('days');
  }
  if (intent === 'query_weather') {
    if (!slots.destination && !hasDraft) missing.push('destination');
  }
  if (intent === 'generate_packing_list' && !hasDraft) {
    if (!slots.destination && !slots.days) missing.push('destination');
  }
  if (intent === 'adjust_trip' && !hasDraft) missing.push('draft');
  if (intent === 'save_trip' && !hasDraft) missing.push('draft');
  return missing;
}

/** 时段的人话描述，供回复与上下文使用 */
function describeTimeWindow(w, weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']) {
  if (!w) return '';
  const d = w.date ? new Date(`${w.date}T00:00:00`) : null;
  const dateText = d && !Number.isNaN(d.getTime())
    ? `${d.getMonth() + 1}月${d.getDate()}日${weekdayNames[d.getDay()]}`
    : '';
  if (w.kind === 'span') return [dateText, `${w.from}-${w.to}`].filter(Boolean).join(' ');
  if (w.time) return [dateText, `${w.dayPart || ''}${w.time}`].filter(Boolean).join(' ');
  return [dateText, w.dayPart || w.label].filter(Boolean).join(' ');
}

module.exports = {
  isInquiry, extractDaySpotChange,
  extractPeopleDelta,
  normalize, parseCnNumber, fmtDate, addDays, daysBetween,
  extractSlots, extractDateRange, extractDays, extractDayToken, stripDateFragmentsForDays, extractBudget,
  extractPreferences, extractTransport, extractCity, extractPeople,
  extractOrigin, extractDestinationChange, extractPatch,
  extractTimeWindows, parseClock, detectDayPart, stripTime, normalizeCityName,
  parseStatedToday,
  describeTimeWindow, mergeSlots, missingSlots, CITY_NAMES, PREFERENCE_RULES, DAY_PARTS,
};
