// 侧边栏「行程表 + 行前提醒」摘要（零依赖纯函数，供 workbench.summary 与测试共用）。
// 设计目标：每轮对话后工作台/侧边栏立即反映最新草稿，不用等用户再问一次提醒。
// 数据源是草稿（destination/days/startDate/endDate/packItems/weather）与行程（itinerary）。

const DAY_MS = 86400000;

function ymd(d) {
  if (!d) return null;
  const t = d instanceof Date ? d : new Date(`${String(d).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(t.getTime())) return null;
  const m = String(t.getMonth() + 1).padStart(2, '0');
  const day = String(t.getDate()).padStart(2, '0');
  return `${t.getFullYear()}-${m}-${day}`;
}

function todayYmd(now = new Date()) {
  return ymd(now);
}

/** 倒计时：今天出发/明天出发/还有N天/行程进行中/已结束/日期待定 */
function countdownText(startDate, endDate, now = new Date()) {
  const s = startDate ? new Date(`${String(startDate).slice(0, 10)}T00:00:00`) : null;
  if (!s || Number.isNaN(s.getTime())) return '日期待定';
  const today = new Date(`${todayYmd(now)}T00:00:00`);
  const n = Math.round((s - today) / DAY_MS);
  const e = endDate ? new Date(`${String(endDate).slice(0, 10)}T00:00:00`) : s;
  if (n > 1) return `还有 ${n} 天出发`;
  if (n === 1) return '明天出发';
  if (n === 0) return '今天出发';
  if (e && e >= today) return '行程进行中';
  return '已结束';
}

/** 行李清单分组：从 packItems（[{name, category}] 或字符串数组）生成「类别：a、b」 */
function groupPackItems(packItems) {
  const list = Array.isArray(packItems) ? packItems : [];
  const groups = {};
  for (const item of list) {
    const name = typeof item === 'string' ? item : item && item.name;
    if (!name) continue;
    const cat = (typeof item === 'object' && item.category) || '其他';
    if (!groups[cat]) groups[cat] = [];
    if (!groups[cat].includes(name)) groups[cat].push(name);
  }
  return Object.entries(groups).map(([category, names]) => ({ category, names }));
}

/** P6：草稿里由 OCR/车票写入的行前提醒项（结构化，字段缺失保留 null，不编造） */
function normalizeTicketReminders(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((t) => t && typeof t === 'object')
    .map((t) => ({
      id: t.id || null,
      type: t.type || '车票',
      code: t.code || null,
      from: t.from || null,
      to: t.to || null,
      fromStation: t.fromStation || t.from || null,
      toStation: t.toStation || t.to || null,
      date: t.date || null,
      departTime: t.departTime || null,
      arriveTime: t.arriveTime || null,
      seat: t.seat || null,
      seatClass: t.seatClass || null,
      price: t.price != null ? t.price : null,
      attachmentId: t.attachmentId || null,
      attachmentName: t.attachmentName || null,
    }));
}

function formatTicketReminder(t) {
  const date = t.date || '日期待定';
  const code = t.code || '车次未识别';
  const from = t.fromStation || t.from || '出发站未识别';
  const to = t.toStation || t.to || '到达站未识别';
  const time = t.departTime ? `${t.departTime} 开` : '时间未识别';
  const arrive = t.arriveTime ? ` ${t.arriveTime} 到` : '';
  const seat = [t.seatClass, t.seat].filter(Boolean).join(' ') || '座位未识别';
  const src = t.attachmentName
    ? `（来源：${t.attachmentName}）`
    : (t.attachmentId ? `（来源：附件 ${t.attachmentId}）` : '（来源：图片识别）');
  return `车票提醒：${date} ${code} ${from} → ${to} ${time}${arrive}，${seat}${src}`;
}

/**
 * 侧边栏行前提醒摘要：倒计时 + 出发提醒要点 + 行李清单是否已生成 + 车票提醒（P6）。
 * 不返回整段大文本，只给前端渲染需要的结构化要点。
 */
function reminderSummary(draft, options = {}) {
  const d = draft || {};
  const now = options.now || new Date();
  const start = d.startDate || null;
  const end = d.endDate || null;
  const cd = countdownText(start, end, now);
  const tips = [];
  const tickets = normalizeTicketReminders(d.ticketReminders);

  if (!d.destination) {
    return {
      countdownText: '日期待定',
      ready: false,
      tips: ['先告诉我目的地和天数，我帮你排一版行程。'],
      packCount: 0,
      packGroups: [],
      tickets,
      note: '还没有行程草稿',
    };
  }

  const transport = String(d.transport || '');
  if (d.departTime) {
    if (/飞机|航班/.test(transport)) tips.push(`出发 ${d.departTime}：提前 2 小时到机场，确认值机与行李额度`);
    else if (/高铁|火车|动车|铁路/.test(transport)) tips.push(`出发 ${d.departTime}：提前 40 分钟到站，刷证进站看检票口`);
    else tips.push(`出发时间 ${d.departTime}`);
  }
  if (d.weather && (d.weather.tempLow != null || d.weather.condition)) {
    const temps = d.weather.tempLow != null && d.weather.tempHigh != null
      ? ` ${d.weather.tempLow}~${d.weather.tempHigh}℃` : '';
    tips.push(`天气：${d.weather.condition || '待查'}${temps}${d.weather.rain ? '，有雨请带伞' : ''}`);
  }
  if (d.weather && d.weather.rain) tips.push('有降雨：户外行程准备室内备选，带防滑鞋');
  const packGroups = groupPackItems(d.packItems);
  const packCount = packGroups.reduce((n, g) => n + g.names.length, 0);
  if (packCount) tips.push(`行李清单已备 ${packCount} 项：${packGroups.map((g) => g.category).join('、')}`);
  else tips.push('行李清单还没生成，说「帮我列个行李清单」即可');
  if (start && (cd === '今天出发' || cd === '明天出发')) tips.push('核对身份证/车票、酒店入住时间与天气');

  // P6：车票提醒排在最前，确保不会被其它提示挤掉；结构化 tickets 同时返回供前端/接口使用
  const ticketTips = tickets.map(formatTicketReminder);
  const allTips = [...ticketTips, ...tips];
  return {
    countdownText: cd,
    ready: Boolean(start),
    tips: allTips.slice(0, 4 + ticketTips.length),
    packCount,
    packGroups,
    tickets,
    note: '',
  };
}

module.exports = { reminderSummary, groupPackItems, countdownText, todayYmd, ymd, normalizeTicketReminders, formatTicketReminder };
