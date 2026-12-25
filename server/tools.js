// MCP 风格工具集：参数校验 + 超时/缓存/降级 + 结构化返回
// 天气使用 Open-Meteo（免 Key）；网络不可用时回退到本地气候估计并标注来源。
const crypto = require('crypto');
const config = require('./config');
const db = require('./db');
const { safeJsonArray, safeJsonObject } = require('./json-safe');
const knowledge = require('./knowledge');
const llm = require('./llm');
const { splitCost } = require('./cost-split');
const { CITY_META, placesOf, PLACES } = require('./seed/places');

const weatherCache = new Map();

const WMO = {
  0: '晴', 1: '大部晴朗', 2: '多云', 3: '阴', 45: '有雾', 48: '雾凇',
  51: '小毛毛雨', 53: '毛毛雨', 55: '大毛毛雨', 56: '冻毛毛雨', 57: '强冻毛毛雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '强冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒', 80: '阵雨', 81: '强阵雨', 82: '暴雨',
  85: '阵雪', 86: '强阵雪', 95: '雷阵雨', 96: '雷阵雨伴冰雹', 99: '强雷暴伴冰雹',
};

function round(n) {
  return Math.round(Number(n) * 10) / 10;
}

function daysBetween(start, end) {
  const a = new Date(`${start}T00:00:00`);
  const b = new Date(`${end}T00:00:00`);
  return Math.round((b - a) / 86400000) + 1;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseDateValue(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const text = String(value);
  let m = text.match(/(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  m = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日?/);
  if (m) {
    const d = new Date(new Date().getFullYear(), Number(m[1]) - 1, Number(m[2]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function datesIn(value) {
  const text = String(value || '');
  const out = [];
  const full = /(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/g;
  let m;
  while ((m = full.exec(text))) out.push(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (out.length) return out;
  const short = /(\d{1,2})\s*月\s*(\d{1,2})\s*日?/g;
  const year = new Date().getFullYear();
  while ((m = short.exec(text))) out.push(new Date(year, Number(m[1]) - 1, Number(m[2])));
  return out;
}

function formatDate(d) {
  if (!d) return null;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function startOfToday() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

async function fetchJson(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'TulingTravel/2.0 (course project)' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// 粗略气候估计：仅用于实时接口不可用时给出可解释的参考值
function seasonalEstimate(city, startDate) {
  const meta = CITY_META[city] || { lat: 30, tier: 2 };
  const date = startDate ? new Date(`${startDate}T00:00:00`) : new Date();
  const month = date.getMonth() + 1;
  const mean = 22 - (meta.lat - 23) * 0.55;
  const amp = 8 + Math.abs(meta.lat - 23) * 0.35;
  const mid = mean - amp * Math.cos((2 * Math.PI * (month - 7)) / 12);
  const low = Math.round(mid - 4);
  const high = Math.round(mid + 4);
  const rainProb = month >= 5 && month <= 9 ? 45 : 22;
  const condition = rainProb > 40 ? '多云，局部有雨' : '多云';
  return {
    condition,
    tempLow: low,
    tempHigh: high,
    rain: rainProb >= 45,
    rainProbability: rainProb,
    note: '实时天气接口暂不可用，以上为基于季节与纬度的气候估计，请以官方预报为准。',
  };
}

function normalizeDaily(json, city, startDate, endDate) {
  const daily = json.daily || {};
  const dates = daily.time || [];
  const days = dates.map((date, i) => {
    const code = daily.weather_code?.[i];
    const prob = daily.precipitation_probability_max?.[i];
    return {
      date,
      condition: WMO[code] || '未知',
      weatherCode: code,
      tempLow: daily.temperature_2m_min?.[i],
      tempHigh: daily.temperature_2m_max?.[i],
      rainProbability: prob == null ? null : prob,
      rain: (prob != null && prob >= 50) || [51, 53, 55, 61, 63, 65, 80, 81, 82, 95, 96, 99].includes(code),
    };
  });
  const rainDays = days.filter((d) => d.rain);
  const lows = days.map((d) => d.tempLow).filter((x) => x != null);
  const highs = days.map((d) => d.tempHigh).filter((x) => x != null);
  const avgProb = days.map((d) => d.rainProbability).filter((x) => x != null);
  return {
    city,
    dateRange: startDate && endDate ? `${startDate} ~ ${endDate}` : (startDate || '未来 7 天'),
    days,
    condition: days.length ? (rainDays.length ? `${days[0].condition}，期间有雨` : days[0].condition) : '未知',
    tempLow: lows.length ? Math.min(...lows) : null,
    tempHigh: highs.length ? Math.max(...highs) : null,
    rain: rainDays.length > 0,
    rainDays: rainDays.map((d) => d.date),
    rainProbability: avgProb.length ? Math.max(...avgProb) : null,
    note: rainDays.length ? '有降雨日，户外行程建议准备室内替代方案。' : '天气整体适合出行，出发前请再核对官方预报。',
    source: 'open-meteo',
    fetchedAt: new Date().toISOString(),
  };
}

async function weatherGetForecast(args = {}) {
  const city = args.city || args.destination;
  if (!city) throw new Error('缺少城市参数 city');
  const meta = CITY_META[city];
  if (!meta) {
    const est = seasonalEstimate(city, args.startDate);
    return { city, dateRange: args.dateRange || '近期', days: [], ...est, source: 'seasonal-estimate' };
  }

  const startDate = args.startDate || null;
  const endDate = args.endDate || startDate;
  const key = `${city}|${startDate || ''}|${endDate || ''}`;
  const cached = weatherCache.get(key);
  if (cached && Date.now() - cached.at < config.weatherCacheTtlMs) return { ...cached.value, cached: true };

  // 超过 16 天的日期范围直接使用气候估计，避免无意义请求
  if (startDate) {
    const diff = (new Date(`${startDate}T00:00:00`) - new Date()) / 86400000;
    if (diff > 15) {
      const value = {
        city, dateRange: args.dateRange || `${startDate}${endDate && endDate !== startDate ? ` ~ ${endDate}` : ''}`,
        days: [], ...seasonalEstimate(city, startDate), source: 'seasonal-estimate',
      };
      weatherCache.set(key, { at: Date.now(), value });
      return value;
    }
  }

  const params = new URLSearchParams({
    latitude: String(meta.lat),
    longitude: String(meta.lon),
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
    timezone: 'Asia/Shanghai',
  });
  if (startDate) {
    params.set('start_date', startDate);
    params.set('end_date', endDate || startDate);
  } else {
    params.set('forecast_days', '7');
  }

  try {
    const json = await fetchJson(`${config.weatherBaseUrl}/forecast?${params}`, config.weatherTimeoutMs);
    const value = normalizeDaily(json, city, startDate, endDate);
    weatherCache.set(key, { at: Date.now(), value });
    return value;
  } catch (e) {
    const est = seasonalEstimate(city, startDate);
    const value = {
      city,
      dateRange: args.dateRange || (startDate ? `${startDate}${endDate && endDate !== startDate ? ` ~ ${endDate}` : ''}` : '近期'),
      days: [],
      ...est,
      source: 'seasonal-estimate',
      error: `实时天气不可用：${e.message}`,
    };
    weatherCache.set(key, { at: Date.now(), value: { ...value, cachedFallback: false } });
    return value;
  }
}

function mapSearchPlace(args = {}) {
  const city = args.city || args.destination;
  if (!city) throw new Error('缺少城市参数 city');
  let places = placesOf(city);
  const keyword = args.keyword || '';
  if (keyword) {
    places = places.filter((p) => p.name.includes(keyword) || p.tags.some((t) => t.includes(keyword)));
  }
  if (args.indoor === true) places = places.filter((p) => p.indoor);
  if (!places.length && !keyword) {
    return {
      city,
      keyword: '',
      places: [],
      source: '内置景点库',
      note: `暂未收录${city}的景点数据，可改为查询长沙/北京/成都等已收录城市，或接入真实地图 API。`,
    };
  }
  const sorted = [...places].sort((a, b) => Number(b.mustSee) - Number(a.mustSee) || a.duration - b.duration);
  return {
    city,
    keyword: keyword || '全部',
    places: sorted.slice(0, (Number.isFinite(Number(args.limit)) && Number(args.limit) > 0 ? Math.floor(Number(args.limit)) : 8)).map((p) => ({
      name: p.name, area: p.area, indoor: p.indoor, duration: p.duration,
      ticket: p.ticket, tags: p.tags, mustSee: p.mustSee,
    })),
    total: sorted.length,
    source: '内置景点库',
  };
}

function budgetEstimate(args = {}) {
  const city = args.city || args.destination || '通用';
  const meta = CITY_META[city] || { tier: 2 };
  const days = Math.max(1, Math.min(30, Number(args.days) || 2));
  const people = Math.max(1, Math.min(10, Number(args.people) || 1));
  const transport = args.transport || '高铁';
  const origin = args.origin || null;
  const tier = meta.tier || 2;
  const rate = tier === 1
    ? { lodging: 380, food: 150, ticket: 120, local: 60 }
    : tier === 3
      ? { lodging: 320, food: 130, ticket: 140, local: 60 }
      : { lodging: 260, food: 120, ticket: 100, local: 50 };
  // 往返交通高度依赖出发地：从长沙和从乌鲁木齐去成都，费用能差上千元。
  // 用户只给目的地时不知道出发地，绝不能编一个固定数字（以前无论从哪出发都算 400 元），
  // 那会让用户拿着假预算做决策。没有出发地就把这一项标成待定，并如实说明。
  const hasOrigin = Boolean(origin);
  const roundTrip = {
    高铁: 400, 飞机: 900, 火车: 220, 自驾: 300, 大巴: 150,
    地铁: 30, 公交: 80, 骑行: 50, 步行: 0,
  }[transport] ?? 400;
  const nights = Math.max(days - 1, 1);
  const rooms = Math.ceil(people / 2);
  const estimate = {
    住宿: rate.lodging * nights * rooms,
    餐饮: rate.food * days * people,
    门票: rate.ticket * days * people,
    市内交通: rate.local * days * people,
  };
  if (hasOrigin) estimate.往返交通 = roundTrip * people;
  const total = Object.values(estimate).reduce((a, b) => a + b, 0);
  const low = Math.round(total * 0.85);
  const high = Math.round(total * 1.2);
  const result = {
    city, days, people, transport, tier, origin,
    estimate,
    total: Math.round(total),
    range: [low, high],
    perPerson: Math.round(total / people),
    currency: 'CNY',
    needsOrigin: !hasOrigin,
    note: hasOrigin
      ? '按经济型住宿与常规消费估算，不含购物与突发支出；实际以预订价格为准。'
      : '【未含往返交通】你还不知道从哪里出发，交通费未计入；告诉我出发地后我能补上更准的预算。其余项目按经济型估算，实际以预订价格为准。',
    assumptions: {
      住宿: `${rate.lodging} 元/间/晚 × ${nights} 晚 × ${rooms} 间`,
      餐饮: `${rate.food} 元/人/天 × ${days} 天 × ${people} 人`,
      门票: `${rate.ticket} 元/人/天 × ${days} 天 × ${people} 人`,
      往返交通: hasOrigin
        ? `从 ${origin} 出发，${transport} 约 ${roundTrip} 元/人`
        : '出发地未提供，未计入——请告诉我从哪出发',
    },
  };
  if (args.budget) {
    result.budget = Number(args.budget);
    result.withinBudget = total <= Number(args.budget);
    result.gap = Math.round(Number(args.budget) - total);
  }
  return result;
}

function packingGenerate(args = {}) {
  const days = Math.max(1, Math.min(30, Number(args.days) || 2));
  const weather = args.weather || {};
  const prefs = Array.isArray(args.preferences) ? args.preferences : [];
  const items = [];
  const add = (name, category, reason, essential = false) => {
    if (!items.some((i) => i.name === name)) items.push({ name, category, reason, essential });
  };

  add('身份证', '证件', '乘车、住宿与景区预约都需要', true);
  add('车票 / 登机信息', '证件', '建议截图保存，避免现场网络不好', true);
  add('手机', '电子', '导航、支付与联系', true);
  add('充电器', '电子', '酒店插座通常不提供备用充电器', true);
  add('充电宝', '电子', '长时间在外拍照导航耗电快；乘机需随身携带', true);
  add('换洗衣物', '衣物', `按 ${days} 天准备，短途可少带`, true);
  add('洗漱用品', '洗护', '牙刷、牙膏、护肤品小样', false);
  add('纸巾 / 湿巾', '其他', '就餐与户外都能用上', false);
  add('常用药品', '药品', '创可贴、肠胃药、感冒药', false);

  if (weather.rain) {
    add('雨伞 / 轻便雨衣', '其他', '行程期间有降雨', true);
    add('防水袋', '其他', '保护手机和证件', false);
    // 下雨天景区石板路、台阶很滑，鞋子比雨伞更容易被忽略
    add('防滑鞋', '衣物', '雨天路滑，景区石板路与台阶容易打滑', false);
  }
  if (weather.tempLow != null && weather.tempLow < 15) {
    add('外套', '衣物', `最低气温约 ${weather.tempLow}℃`, true);
  }
  if (weather.tempLow != null && weather.tempLow < 5) {
    add('保暖内衣', '衣物', '低温天气', true);
    add('手套 / 围巾', '衣物', '早晚体感更冷', false);
  }
  if (weather.tempHigh != null && weather.tempHigh > 28) {
    add('防晒霜', '洗护', `最高气温约 ${weather.tempHigh}℃，紫外线较强`, true);
    add('遮阳帽 / 墨镜', '其他', '减少暴晒', false);
  }
  if (prefs.includes('喜欢徒步') || prefs.includes('偏好轻松行程')) {
    add('运动鞋', '衣物', '行程以步行为主，穿已磨合的鞋', true);
  }
  if (prefs.includes('偏好海滨')) {
    add('泳衣 / 拖鞋', '衣物', '海边或酒店泳池使用', false);
  }
  if (prefs.includes('不吃辣')) {
    add('肠胃药', '药品', '饮食不习惯时备用', false);
  }
  // 爱吃美食的人到了川渝湘这类地方，最常见的不适是吃辣吃油闹肚子，
  // 这跟「不吃辣」是两回事：不吃辣的人防的是误食，爱美食的人防的是贪嘴。
  if (prefs.includes('偏好美食') && !prefs.includes('不吃辣')) {
    add('肠胃药', '药品', '品尝当地美食时备用，辛辣油腻易引起肠胃不适', false);
  }
  if (prefs.includes('亲子出行')) {
    add('儿童证件 / 零食', '其他', '亲子出行备用', false);
  }
  if (days >= 3) {
    add('额外内衣袜', '衣物', `${days} 天行程建议多带一套`, false);
    add('洗衣袋', '其他', '分隔脏衣物', false);
  }
  if (args.tripType === 'flight' || args.transport === '飞机') {
    add('液体分装瓶', '洗护', '随身液体单瓶不超过 100ml', false);
  }

  const groups = {};
  for (const item of items) {
    if (!groups[item.category]) groups[item.category] = [];
    groups[item.category].push(item);
  }
  return {
    days,
    destination: args.destination || null,
    weather: weather.condition || '未获取',
    preferences: prefs,
    items,
    groups,
    tips: [
      '充电宝、锂电池不可托运，乘机需随身携带并符合额定能量限制。',
      '清单由规则与天气数据生成，出发前请结合实际情况核对。',
    ],
    source: 'packing-rules',
  };
}

function tripSave(args = {}) {
  const draft = args.draft;
  if (!draft || !draft.destination) throw new Error('缺少可保存的行程草稿');
  const userId = args.userId || 1;
  const token = `cfm_${crypto.randomUUID().replace(/-/g, '')}`;
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + 15 * 60 * 1000);
  // 同一会话重复发起保存（用户狂点/重复发送）时，旧确认自动失效，
  // 避免两个 token 都确认后产生两条重复行程。线上产品也会让旧的待确认操作失效。
  if (args.conversationId) {
    db.run(
      "UPDATE confirmations SET status = 'superseded', payload_json = '{}' WHERE user_id = ? AND conversation_id = ? AND action = 'save_trip' AND status = 'pending'",
      userId, args.conversationId,
    );
  }
  db.run(
    `INSERT INTO confirmations (token, user_id, conversation_id, action, payload_json, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    token, userId, args.conversationId || null, 'save_trip', JSON.stringify(draft),
    createdAt.toISOString(), expiresAt.toISOString(),
  );
  return {
    requireConfirm: true,
    token,
    action: 'save_trip',
    summary: `${draft.destination} · ${draft.days || 2} 天${draft.budget ? ` · 预算 ${draft.budget} 元` : ''}`,
    expiresAt: expiresAt.toISOString(),
  };
}

function tripCommit(args = {}) {
  const token = args.token;
  if (!token) throw new Error('缺少确认 token');
  const userId = args.userId || 1;
  const row = db.get('SELECT * FROM confirmations WHERE token = ?', token);
  if (!row) throw new Error('确认信息不存在或已失效');
  if (row.user_id !== userId) throw new Error('确认信息与当前用户不匹配');
  if (row.status !== 'pending') throw new Error(`该确认已处理（${row.status}）`);
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.run("UPDATE confirmations SET status = 'expired', payload_json = '{}' WHERE token = ?", token);
    throw new Error('确认已过期，请重新发起保存');
  }

  const draft = safeJsonObject(row.payload_json, {});
  if (!draft.destination) throw new Error('确认信息已失效，请重新发起保存');
  // 保存随更新变化：同一行程再次保存时原地更新已有记录，不再重复插入一条。
  // 判断依据：payload 里带 savedTripId（草稿由已保存行程回填，或调整分支继承了它）；
  // 或相同会话已保存过（conversationId 对应的确认历史）。
  const rawSavedId = Number(draft.savedTripId);
  const targetId = Number.isInteger(rawSavedId) && rawSavedId > 0 ? rawSavedId : null;
  return db.tx((d) => {
    if (targetId) {
      const existing = d.prepare('SELECT id, user_id FROM trips WHERE id = ?').get(targetId);
      if (existing && Number(existing.user_id) === Number(userId)) {
        d.prepare(`
          UPDATE trips SET destination = ?, date_range = ?, start_date = ?, end_date = ?, days = ?, budget = ?,
            people = ?, transport = ?, preferences_json = ?, itinerary_json = ?, pack_items_json = ?,
            weather_json = ?, status = 'saved'
          WHERE id = ? AND user_id = ?
        `).run(
          draft.destination, draft.dateRange || null, draft.startDate || null, draft.endDate || null,
          draft.days || 2, draft.budget || null, draft.people || null, draft.transport || null,
          JSON.stringify(draft.preferences || []), JSON.stringify(draft.itinerary || []),
          JSON.stringify(draft.packItems || []), JSON.stringify(draft.weather || null),
          targetId, userId,
        );
        d.prepare("UPDATE confirmations SET status = 'confirmed' WHERE token = ?").run(token);
        return { ...draft, id: targetId, updated: true };
      }
    }
    const info = d.prepare(`
      INSERT INTO trips (user_id, destination, date_range, start_date, end_date, days, budget, people, transport,
        preferences_json, itinerary_json, pack_items_json, weather_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'saved', ?)
    `).run(
      userId, draft.destination, draft.dateRange || null, draft.startDate || null, draft.endDate || null,
      draft.days || 2, draft.budget || null, draft.people || null, draft.transport || null,
      JSON.stringify(draft.preferences || []), JSON.stringify(draft.itinerary || []),
      JSON.stringify(draft.packItems || []), JSON.stringify(draft.weather || null),
      new Date().toISOString(),
    );
    d.prepare("UPDATE confirmations SET status = 'confirmed' WHERE token = ?").run(token);
    // 真实插入 id 必须放在展开之后：draft 是用户内容快照，
    // 可能残留旧行程的 id（历史 bug），展开在后才不会覆盖真实编号。
    return { ...draft, id: Number(info.lastInsertRowid), updated: false };
  });
}

/**
 * 把对话中的行程草稿适配成「行程行」的字段口径。
 *
 * 提醒/导出这类工具原本只认 trips 表的 snake_case 行，草稿是 camelCase，
 * 用户还没点「保存行程」时就直接报「暂无已保存行程」——但他明明已经说清了行程。
 * 这里做一层字段映射，让工具能直接吃草稿。
 */
function draftToTripRow(draft) {
  if (!draft || typeof draft !== 'object') return null;
  if (!draft.destination && !draft.startDate) return null;
  return {
    id: null,
    isDraft: true,
    destination: draft.destination || null,
    origin: draft.origin || null,
    start_date: draft.startDate || null,
    end_date: draft.endDate || null,
    days: draft.days != null ? draft.days : null,
    date_range: draft.dateRange || null,
    budget: draft.budget != null ? draft.budget : null,
    transport: draft.transport || null,
    people: draft.people != null ? draft.people : null,
    preferences: Array.isArray(draft.preferences) ? draft.preferences : [],
    packItems: Array.isArray(draft.packItems) ? draft.packItems : [],
    weather: draft.weather || null,
    itinerary: Array.isArray(draft.itinerary) ? draft.itinerary : [],
    departTime: draft.departTime || null,
    arriveTime: draft.arriveTime || null,
    returnTime: draft.returnTime || null,
    dayTimes: Array.isArray(draft.dayTimes) ? draft.dayTimes : [],
  };
}

function resolveTripForTool(args = {}, context = {}) {
  if (args.trip) return args.trip;
  const userId = Number(context.userId || args.userId || 1);
  if (args.tripId !== undefined && args.tripId !== null && args.tripId !== '') {
    const id = Number(args.tripId);
    if (!Number.isInteger(id) || id <= 0) throw new Error('行程编号非法');
    const trip = db.get('SELECT * FROM trips WHERE id = ? AND user_id = ?', id, userId);
    if (!trip) throw new Error('行程不存在');
    return trip;
  }
  // P2：聊天场景只使用本轮/本会话传入的草稿或显式当前行程；
  // 不再自动取最近保存的行程（新会话没有草稿时也不能偷偷使用已保存行程）。
  const draft = args.draft || context.draft || null;
  if (!draft || (!draft.destination && !draft.startDate)) return null;
  if (draft.savedTripId) {
    const row = db.get('SELECT * FROM trips WHERE id = ? AND user_id = ?', Number(draft.savedTripId), userId);
    if (row) return row;
  }
  return draftToTripRow(draft);
}

function reminderBuild(args = {}, context = {}) {
  const trip = resolveTripForTool(args, context);
  if (!trip) throw new Error('暂无已保存行程，请先保存行程');

  const dateRange = trip.date_range || trip.dateRange || '';
  const rangeDates = datesIn(dateRange);
  const start = parseDateValue(trip.start_date || trip.startDate) || rangeDates[0] || null;
  const end = parseDateValue(trip.end_date || trip.endDate) || rangeDates[1]
    || (start ? new Date(start.getTime() + ((Number(trip.days) || 2) - 1) * 86400000) : null);
  const days = Number(trip.days) || (start && end ? Math.round((end - start) / 86400000) + 1 : 2);
  const countdown = start ? Math.round((start - startOfToday()) / 86400000) : null;

  let countdownText = '日期待定';
  if (countdown != null) {
    if (countdown > 1) countdownText = `还有 ${countdown} 天出发`;
    else if (countdown === 1) countdownText = '明天出发';
    else if (countdown === 0) countdownText = '今天出发';
    else if (end && end >= startOfToday()) countdownText = '行程进行中';
    else countdownText = '行程已结束';
  }

  const preferences = Array.isArray(trip.preferences) ? trip.preferences : safeJsonArray(trip.preferences_json);
  const pack = Array.isArray(trip.packItems) ? trip.packItems : safeJsonArray(trip.pack_items_json);
  let weather = trip.weather;
  if (!weather) weather = safeJsonObject(trip.weather_json, null);

  const packNames = [];
  const packGroups = {};
  for (const item of pack || []) {
    const name = typeof item === 'string' ? item : item && item.name;
    if (!name) continue;
    packNames.push(name);
    const category = typeof item === 'object' && item.category ? item.category : '其他';
    if (!packGroups[category]) packGroups[category] = [];
    packGroups[category].push(name);
  }

  const sections = [];
  const confirmItems = [];
  if (countdown != null && countdown >= 0 && countdown <= 3) {
    confirmItems.push('今天再次核对出发时间、检票口/登机口与交通动态');
  }
  confirmItems.push('核对身份证/护照、车票或机票、酒店订单');
  const transport = String(trip.transport || '');
  if (/飞机|航班/.test(transport)) {
    confirmItems.push('提前 2 小时到机场，确认值机、行李额度与禁运物品');
  } else if (/高铁|火车|动车|铁路/.test(transport)) {
    confirmItems.push('提前 40 分钟到站，刷证进站并确认检票口');
  } else if (/自驾|租车/.test(transport)) {
    confirmItems.push('检查车况、油量/电量与目的地停车位置');
  }
  if (trip.destination) confirmItems.push(`确认 ${trip.destination} 酒店入住时间与取消政策`);
  sections.push({ title: '行前确认', items: confirmItems });

  const weatherItems = [];
  if (weather && (weather.condition || weather.tempLow != null || weather.tempHigh != null)) {
    const temps = weather.tempLow != null && weather.tempHigh != null
      ? `，${weather.tempLow}~${weather.tempHigh}℃`
      : '';
    weatherItems.push(`${weather.condition || '天气'}${temps}`);
    if (weather.rain || (Array.isArray(weather.rainDays) && weather.rainDays.length)) {
      weatherItems.push('有降雨：带伞/雨衣，户外行程准备室内备选');
    }
    if (weather.tempLow != null && weather.tempLow < 12) weatherItems.push('早晚偏冷：加一件外套');
    if (weather.tempHigh != null && weather.tempHigh > 30) weatherItems.push('高温：防晒、补水和遮阳');
  } else {
    weatherItems.push('暂无天气数据，出发前 3 天再查一次预报');
  }
  sections.push({ title: '天气与穿着', items: weatherItems });

  const packItems = Object.entries(packGroups).map(([category, names]) => `${category}：${names.join('、')}`);
  sections.push({
    title: '行李清单',
    items: packItems.length ? packItems : ['证件、充电器、常用药品、换洗衣物'],
  });

  sections.push({
    title: '出发前 24 小时',
    items: ['给手机和充电宝充电', '确认车次/航班动态与接驳方式', '把证件和票据放在随身包'],
  });

  const lines = [
    `目的地：${trip.destination}`,
    `时间：${dateRange || (start ? formatDate(start) : '待定')}，共 ${days} 天`,
    countdownText,
  ];
  if (trip.budget) lines.push(`预算：约 ${trip.budget} 元`);
  if (packNames.length) {
    lines.push(`行李：${packNames.slice(0, 12).join('、')}${packNames.length > 12 ? ' 等' : ''}`);
  }
  lines.push('出发前再次核对天气、交通和预约信息；高风险事项以官方渠道为准。');

  return {
    trip: {
      id: trip.id || null,
      destination: trip.destination,
      dateRange: dateRange || null,
      startDate: formatDate(start),
      endDate: formatDate(end),
      days,
      budget: trip.budget || null,
      transport: trip.transport || null,
      preferences,
    },
    countdownDays: countdown,
    countdownText,
    startDate: formatDate(start),
    endDate: formatDate(end),
    sections,
    checklist: sections.flatMap((s) => s.items),
    lines,
    calendarUrl: trip.id ? `/api/trips/${trip.id}/calendar.ics` : null,
    source: 'reminder-rules',
  };
}

function ticketParse(args = {}) {
  const text = String(args.text || '').trim();
  if (!text) throw new Error('缺少票据文本');

  const result = {
    type: null,
    typeLabel: null,
    code: null,
    from: null,
    destination: null,
    fromStation: null,
    toStation: null,
    date: null,
    dateText: null,
    departTime: null,
    arriveTime: null,
    seat: null,
    seatClass: null,
    price: null,
    confidence: 0,
    parsed: false,
    raw: text,
    summary: '',
    warnings: [],
    note: '文本规则解析，图片票据需先接入 OCR；关键信息请与原始票据核对。',
  };

  const flight = text.match(/\b([A-Z]{2}\d{3,4})\b/);
  const train = text.match(/\b([GDCKTZ]\d{1,4})\b/i);
  if (train) {
    result.type = '车票';
    result.code = train[1].toUpperCase();
  } else if (flight) {
    result.type = '机票';
    result.code = flight[1].toUpperCase();
  } else if (/(机票|航班|登机|机场)/.test(text)) {
    result.type = '机票';
  } else if (/(车票|列车|高铁|动车|火车)/.test(text)) {
    result.type = '车票';
  }
  result.typeLabel = result.type || '票据';

  const fullDate = text.match(/(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/);
  if (fullDate) {
    const month = Number(fullDate[2]);
    const day = Number(fullDate[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      result.date = `${fullDate[1]}-${pad2(month)}-${pad2(day)}`;
      result.dateText = fullDate[0].trim();
    }
  }
  if (!result.date) {
    const shortDate = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日?/);
    if (shortDate) {
      const month = Number(shortDate[1]);
      const day = Number(shortDate[2]);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        result.date = `${new Date().getFullYear()}-${pad2(month)}-${pad2(day)}`;
        result.dateText = shortDate[0].trim();
      }
    }
  }

  const times = [];
  const timeRe = /(?:^|[^\d:])([01]?\d|2[0-3])\s*[:：]\s*([0-5]\d)(?!\d)/g;
  let tm;
  while ((tm = timeRe.exec(text))) {
    const value = `${pad2(Number(tm[1]))}:${tm[2]}`;
    if (!times.includes(value)) times.push(value);
  }
  result.departTime = times[0] || null;
  result.arriveTime = times[1] || null;

  const cityHits = [];
  for (const city of Object.keys(CITY_META)) {
    let idx = text.indexOf(city);
    while (idx !== -1) {
      cityHits.push({ city, idx });
      idx = text.indexOf(city, idx + city.length);
    }
  }
  cityHits.sort((a, b) => a.idx - b.idx);
  const cities = [...new Set(cityHits.map((h) => h.city))];
  // 站点全称（如「成都东站」「重庆北站」「上海虹桥」）：仅取城市名后紧跟的方位/站名后缀，找不到则退回城市名
  const stationAt = (city, idx) => {
    const tail = text.slice(idx + city.length, idx + city.length + 4);
    const m = tail.match(/^(东|西|南|北|虹桥|机场|站){1,2}/);
    return m ? `${city}${m[0]}` : city;
  };
  if (cities.length >= 2) {
    const fromCity = cities[0];
    const toCity = cities[cities.length - 1];
    const fromHit = cityHits.find((h) => h.city === fromCity);
    let toHit = null;
    for (const h of cityHits) if (h.city === toCity) toHit = h;
    result.from = fromCity;
    result.destination = toCity;
    result.fromStation = fromHit ? stationAt(fromCity, fromHit.idx) : fromCity;
    result.toStation = toHit ? stationAt(toCity, toHit.idx) : toCity;
  } else if (cities.length === 1) {
    const city = cities[0];
    const hit = cityHits[0];
    const before = text.slice(Math.max(0, hit.idx - 6), hit.idx);
    const after = text.slice(hit.idx + city.length, hit.idx + city.length + 6);
    if (/(从|由)\s*$/.test(before) || /^\s*(出发|始发)/.test(after)) {
      result.from = city;
      result.fromStation = stationAt(city, hit.idx);
    } else {
      result.destination = city;
      result.toStation = stationAt(city, hit.idx);
    }
  }

  const seat = text.match(/(\d{1,2}\s*车\s*\d{1,3}\s*[A-F]?\s*号?)/i)
    || text.match(/(\d{1,2}\s*排\s*\d{1,3}\s*座)/)
    || text.match(/([A-F]\s*\d{1,3}\s*座)/i)
    || text.match(/(商务座|一等座|二等座|硬卧|软卧|硬座|无座|头等舱|超级经济舱|经济舱|公务舱)/);
  if (seat) result.seat = seat[0].replace(/\s+/g, '');
  const seatClassHit = text.match(/(商务座|一等座|二等座|硬卧|软卧|硬座|无座|头等舱|超级经济舱|经济舱|公务舱)/);
  if (seatClassHit) result.seatClass = seatClassHit[0];

  const price = text.match(/(?:¥|￥|RMB|CNY)\s*(\d+(?:\.\d+)?)/i)
    || text.match(/(\d+(?:\.\d+)?)\s*元/);
  if (price) result.price = Number(price[1]);

  let confidence = 0.25;
  if (result.type) confidence += 0.1;
  if (result.code) confidence += 0.25;
  if (result.date) confidence += 0.15;
  if (result.from || result.destination) confidence += 0.1;
  if (result.departTime) confidence += 0.05;
  if (result.seat) confidence += 0.05;
  if (result.price != null) confidence += 0.05;
  result.parsed = Boolean(result.code || result.destination || result.date || result.departTime);
  result.confidence = result.parsed ? Math.min(0.95, Number(confidence.toFixed(2))) : 0;

  if (!result.code) result.warnings.push('未识别车次或航班号');
  if (!result.date) result.warnings.push('未识别出发日期');
  if (!result.destination) result.warnings.push('未识别到达城市');
  if (!result.departTime) result.warnings.push('未识别出发时间');
  if (result.type === '车票' && !result.seat) result.warnings.push('未识别车厢或座位');

  const routeText = result.from && result.destination
    ? `${result.from} → ${result.destination}`
    : (result.destination ? `前往 ${result.destination}` : '');
  const timeText = result.date
    ? `${result.date}${result.departTime ? ` ${result.departTime}` : ''}${result.arriveTime ? `-${result.arriveTime}` : ''}`
    : '';
  result.summary = [
    result.code,
    result.typeLabel,
    routeText,
    timeText,
    result.seat,
    result.price != null ? `¥${result.price}` : '',
  ].filter(Boolean).join(' · ') || '未识别出结构化字段';

  return result;
}

function calendarExport(args = {}, context = {}) {
  const trip = resolveTripForTool(args, context);
  if (!trip) throw new Error('暂无可导出的行程，请先保存行程');
  let itinerary = trip.itinerary || safeJsonArray(trip.itinerary_json);
  // 类型校验：模型可控的 trip.itinerary 必须是数组且每项是对象，避免 forEach/.replace 崩溃
  if (!Array.isArray(itinerary)) itinerary = [];
  itinerary = itinerary.filter((d) => d && typeof d === 'object');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Tuling Travel//CN', 'CALSCALE:GREGORIAN'];
  // RFC 5545：每行不超过 75 字节，超长行折行为 CRLF + 单个空格
  const fold = (line) => {
    if (Buffer.byteLength(line, 'utf8') <= 75) return line;
    const parts = []; let cur = ''; let curBytes = 0;
    for (const ch of line) {
      const cb = Buffer.byteLength(ch, 'utf8');
      if (curBytes + cb > 73) { parts.push(cur); cur = ' ' + ch; curBytes = 1 + cb; }
      else { cur += ch; curBytes += cb; }
    }
    if (cur) parts.push(cur);
    return parts.join('\r\n');
  };
  const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  itinerary.forEach((day, idx) => {
    const date = String(day.date || trip.startDate || '').replace(/-/g, '');
    if (!date) return;
    const items = (day.items || []).map((it) => `${it.time || ''} ${it.name || it.place || ''}`).join('；');
    lines.push(
      'BEGIN:VEVENT',
      `UID:trip-${trip.id || 0}-${idx}@tuling`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${date}`,
      `SUMMARY:${esc(`途灵 · ${trip.destination} Day${day.day || idx + 1}`)}`,
      `DESCRIPTION:${esc(items || day.title || '')}`,
      'END:VEVENT',
    );
  });
  lines.push('END:VCALENDAR');
  // 草稿没有 id，用出发日期做标识，比 “-draft” 更易读
  const tag = trip.id || (trip.start_date ? String(trip.start_date).slice(0, 10) : 'draft');
  return {
    filename: `${trip.destination || 'trip'}-${tag}.ics`,
    content: `${lines.map(fold).join('\r\n')}\r\n`,
    tripId: trip.id || null,
    destination: trip.destination || null,
    isDraft: Boolean(trip.isDraft),
    // 已保存行程走 /api/trips/{id}/calendar.ics；
    // 草稿没有 id，走会话级地址，这样用户不用先保存也能拿到文件。
    downloadUrl: trip.id
      ? `/api/trips/${trip.id}/calendar.ics`
      : (context && context.conversationId
        ? `/api/conversations/${context.conversationId}/calendar.ics`
        : null),
    source: 'calendar-rules',
  };
}

const PREFERENCE_ALIASES = {
  晚起: '不早起',
  睡懒觉: '不早起',
  爱早起: '喜欢早起',
  早起: '喜欢早起',
  吃辣: '喜欢辣',
  怕辣: '不吃辣',
  不能吃辣: '不吃辣',
  忌辣: '不吃辣',
  轻松游: '偏好轻松行程',
  慢节奏: '偏好轻松行程',
  休闲: '偏好轻松行程',
  特种兵: '偏好紧凑行程',
  户外活动: '偏好户外',
  徒步: '偏好户外',
  爬山: '偏好户外',
  室内活动: '偏好室内',
  美食: '偏好美食',
  小吃: '偏好美食',
  博物馆: '喜欢博物馆',
  看展: '喜欢博物馆',
  购物: '偏好购物',
  逛街: '偏好购物',
  海边: '偏好海滨',
  海滨: '偏好海滨',
  沙滩: '偏好海滨',
  拍照: '偏好拍照',
  摄影: '偏好拍照',
  夜生活: '偏好夜生活',
  夜市: '偏好夜生活',
  小众: '偏好小众',
  人少: '偏好小众',
  亲子: '亲子出行',
  带娃: '亲子出行',
  预算有限: '预算有限',
  省钱: '预算有限',
  预算充足: '预算充足',
  不差钱: '预算充足',
};

const PREFERENCE_CONFLICTS = [
  { a: '喜欢早起', b: '不早起', suggestion: '早起成员先出发，另一位按自己的节奏汇合' },
  { a: '偏好紧凑行程', b: '偏好轻松行程', suggestion: '上午安排核心景点，下午留自由活动，体力不足可随时退出' },
  { a: '喜欢辣', b: '不吃辣', suggestion: '点餐时分开辣度，或选择可做不辣的餐厅' },
  { a: '偏好户外', b: '偏好室内', suggestion: '每天保留一个室内备选点，遇到下雨或高温时切换' },
  { a: '喜欢购物', b: '不购物', suggestion: '购物点控制在 1 小时内，其余成员可在附近咖啡店等候' },
  { a: '预算充足', b: '预算有限', suggestion: '住宿和交通先定共同预算上限，体验项目按需自费' },
];

function splitPreferences(input) {
  if (Array.isArray(input)) return input.flatMap((item) => splitPreferences(item));
  if (typeof input !== 'string') return [];
  return input.split(/[、,，;；\n]/).map((item) => item.trim()).filter(Boolean);
}

function mergePreferences(people) {
  if (!Array.isArray(people)) throw new Error('人员列表必须是数组');
  if (people.length > 10) throw new Error('人员数量非法：最多 10 人');

  const normalized = people.map((person, index) => {
    const name = String((person && person.name) || `成员${index + 1}`).trim() || `成员${index + 1}`;
    const preferences = [...new Set(
      splitPreferences(person && person.preferences)
        .map((pref) => PREFERENCE_ALIASES[pref] || pref),
    )];
    return { name, preferences };
  });

  const conflictMap = new Map();
  for (const pair of PREFERENCE_CONFLICTS) {
    conflictMap.set(pair.a, pair);
    conflictMap.set(pair.b, pair);
  }

  const merged = [];
  const conflicts = [];
  const addedBy = new Map();
  const seen = new Set();
  const conflictSeen = new Set();

  for (const person of normalized) {
    for (const pref of person.preferences) {
      if (seen.has(pref)) continue;
      const pair = conflictMap.get(pref);
      const opposite = pair ? (pair.a === pref ? pair.b : pair.a) : null;
      if (opposite && seen.has(opposite)) {
        const key = [pref, opposite].sort().join('|');
        if (!conflictSeen.has(key)) {
          conflictSeen.add(key);
          const oppositeOwner = addedBy.get(opposite) || '成员';
          conflicts.push({
            preference: pref,
            conflictsWith: opposite,
            people: [person.name, oppositeOwner],
            owners: [
              { name: person.name, preference: pref },
              { name: oppositeOwner, preference: opposite },
            ],
            suggestion: pair.suggestion,
          });
        }
        continue;
      }
      seen.add(pref);
      merged.push(pref);
      addedBy.set(pref, person.name);
    }
  }

  const preferenceCount = normalized.reduce((sum, person) => sum + person.preferences.length, 0);
  return {
    people: normalized,
    peopleCount: normalized.length,
    preferenceCount,
    merged,
    conflicts,
    summary: normalized.length
      ? `${normalized.length} 人 · ${merged.length} 项共识${conflicts.length ? ` · ${conflicts.length} 项冲突` : ''}`
      : '请至少添加一位成员和一项偏好',
  };
}

function preferenceMerge(args = {}) {
  return mergePreferences(args.people || []);
}

function costSplit(args = {}) {
  return splitCost(args);
}

async function knowledgeSearch(args = {}) {
  const query = String(args.query || '').trim();
  if (!query) throw new Error('缺少检索词');
  const city = args.city ? String(args.city).trim() : null;
  const limitRaw = Number(args.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.max(1, Math.min(8, Math.floor(limitRaw))) : 3;
  const results = await knowledge.searchSmart(query, city, limit);
  return {
    query,
    city,
    count: results.length,
    results: results.map((item) => ({
      id: item.id,
      title: item.title,
      city: item.city,
      source: item.source,
      snippet: item.snippet,
      score: item.score,
      match: item.match || 'bm25',
    })),
    search: knowledge.searchStatus(),
  };
}

/**
 * 旅行知识问答：先按本地知识库片段，再用模型自身知识补充回答。
 *
 * 重要：这不是真正的联网搜索——当前环境通用搜索端点不可达。
 * 来源由代码硬编码标注，绝不让模型自己声称"已联网查到"：
 *   - 有本地知识库命中 → 来源标"内置知识库"，可信度较高
 *   - 模型知识补充     → 来源标"模型知识（可能过时，请核实）"
 *
 * 返回值带 sources 数组，供前端展示信息来源；实时信息仍应提示核实。
 */
async function webAnswer(args = {}) {
  const question = String(args.question || '').trim();
  if (!question) throw new Error('缺少问题');
  const city = args.city ? String(args.city).trim() : null;
  const hints = Array.isArray(args.hints) ? args.hints.slice(0, 4) : [];
  const hintText = hints.map((h, i) => `${i + 1}. ${h.title || '资料'}：${h.snippet || h.content || ''}（来源：${h.source || '内置'}）`).join('\n');

  // 离线：只用本地知识库片段，不编造
  if (!llm.isEnabled()) {
    if (!hints.length) {
      return {
        question, city, answer: '', sources: [], mode: 'local',
        note: '当前是离线模式，本地知识库没有这条信息；配置大模型 Key 后可获得更全面的回答。',
      };
    }
    return {
      question, city,
      answer: hintText,
      sources: hints.map((h) => ({ type: '内置知识库', title: h.title, source: h.source || '内置' })),
      mode: 'local',
      note: '以上来自内置知识库；具体营业时间、票价等以官方渠道为准。',
    };
  }

  // AI 模式：模型知识补充，但来源由代码标注，不让模型谎称联网
  const system = [
    '你是旅行知识问答助手。请基于已有资料和你的知识，简洁回答用户关于旅行的问题。',
    '规则：',
    '- 已有资料（下方"参考资料"）优先，资料里的事实原样使用。',
    '- 资料没有的，用你自己的旅行常识补充，但要简短。',
    '- 绝对不要说"我已联网查询""我刚查到"这类话——你没有联网。',
    '- 对营业时间、票价、是否开放这类会变的信息，明确说"以官方渠道为准"。',
    '- 只输出 JSON：{"answer":"你的回答","confidence":0.0~1.0}。不要输出解释。',
    '',
    '参考资料：',
    hintText || '（无）',
    city ? `城市：${city}` : '',
  ].join('\n');
  try {
    const res = await llm.chatJSON([
      { role: 'system', content: system },
      { role: 'user', content: question },
    ], { maxTokens: 500, temperature: 0.3 });
    const data = res.data || {};
    const answer = String(data.answer || '').trim();
    if (!answer) throw new Error('模型未给出回答');
    const sources = [
      ...hints.map((h) => ({ type: '内置知识库', title: h.title, source: h.source || '内置' })),
      { type: '模型知识', title: '大模型内置知识（训练数据，可能过时）', source: res.model || 'llm' },
    ];
    return {
      question, city, answer, sources, mode: 'ai',
      confidence: Number(data.confidence) || 0.6,
      note: '以上部分来自模型内置知识（可能过时）——营业时间、票价、是否开放等请以官方渠道当天公布为准。',
    };
  } catch (e) {
    // 模型失败退回已有资料，不编造
    if (!hints.length) return { question, city, answer: '', sources: [], mode: 'fallback', note: '暂时无法回答，请稍后再试或查询官方渠道。' };
    return {
      question, city, answer: hintText,
      sources: hints.map((h) => ({ type: '内置知识库', title: h.title, source: h.source || '内置' })),
      mode: 'fallback', note: '以上来自内置知识库，具体信息以官方渠道为准。',
    };
  }
}

// 工具注册表：名称、说明、参数、实现
const TOOLS = {
  'weather.get_forecast': {
    description: '查询城市未来天气，支持日期范围；实时接口失败时返回气候估计并标注来源',
    parameters: { city: 'string', startDate: 'string?', endDate: 'string?', dateRange: 'string?' },
    schema: {
      type: 'object',
      properties: {
        city: { type: 'string', description: '城市名，例如长沙' },
        startDate: { type: 'string', description: '开始日期 YYYY-MM-DD' },
        endDate: { type: 'string', description: '结束日期 YYYY-MM-DD' },
        dateRange: { type: 'string', description: '用户原话中的日期范围，例如下周末' },
      },
      required: ['city'],
    },
    handler: weatherGetForecast,
  },
  'map.search_place': {
    description: '按城市与关键词检索景点，返回室内/户外、门票、建议时长',
    parameters: { city: 'string', keyword: 'string?', indoor: 'boolean?', limit: 'number?' },
    schema: {
      type: 'object',
      properties: {
        city: { type: 'string', description: '城市名' },
        keyword: { type: 'string', description: '景点关键词，例如博物馆、老街、亲子' },
        indoor: { type: 'boolean', description: '是否只看室内景点' },
        limit: { type: 'number', description: '返回数量，默认 8' },
      },
      required: ['city'],
    },
    handler: mapSearchPlace,
  },
  'budget.estimate': {
    description: '按城市等级、天数、人数与交通方式估算旅行预算。只有给出出发地 origin 时才计入往返交通费；未提供出发地时不要编造交通费。',
    parameters: { city: 'string', days: 'number?', people: 'number?', transport: 'string?', origin: 'string?', budget: 'number?' },
    schema: {
      type: 'object',
      properties: {
        city: { type: 'string', description: '城市名（目的地）' },
        days: { type: 'number', description: '行程天数' },
        people: { type: 'number', description: '出行人数' },
        transport: { type: 'string', description: '交通方式，例如高铁、飞机、自驾' },
        origin: { type: 'string', description: '出发地城市。只有用户明确说过从哪里出发时才填；没说过就留空，系统会在预算中标注未含交通费' },
        budget: { type: 'number', description: '用户预算，单位元' },
      },
      required: ['city'],
    },
    handler: budgetEstimate,
  },
  'packing.generate': {
    description: '结合天数、天气与偏好生成分类行李清单',
    parameters: { days: 'number?', weather: 'object?', preferences: 'array?', destination: 'string?' },
    schema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '行程天数' },
        weather: { type: 'object', description: '天气对象，可包含 condition、rain、tempLow、tempHigh' },
        preferences: { type: 'array', items: { type: 'string' }, description: '偏好列表' },
        destination: { type: 'string', description: '目的地' },
      },
    },
    handler: packingGenerate,
  },
  'trip.prepare_save': {
    description: '校验行程草稿并生成保存确认 token，不直接写库',
    parameters: { draft: 'object', userId: 'number?', conversationId: 'number?' },
    schema: {
      type: 'object',
      properties: {
        draft: { type: 'object', description: '当前行程草稿' },
        userId: { type: 'number', description: '用户编号' },
        conversationId: { type: 'number', description: '会话编号' },
      },
      required: ['draft'],
    },
    handler: tripSave,
  },
  'trip.commit': {
    description: '用户确认后写入行程（内部工具，必须携带确认 token）',
    parameters: { token: 'string', userId: 'number?' },
    schema: {
      type: 'object',
      properties: {
        token: { type: 'string', description: '确认 token' },
        userId: { type: 'number', description: '用户编号' },
      },
      required: ['token'],
    },
    handler: tripCommit,
  },
  'reminder.build': {
    description: '根据已保存行程生成出发前提醒；不传 tripId 时使用最近保存的行程',
    parameters: { trip: 'object?', tripId: 'number?' },
    schema: {
      type: 'object',
      properties: {
        trip: { type: 'object', description: '行程对象；聊天场景优先传 tripId' },
        tripId: { type: 'number', description: '已保存行程编号，不传则用最新行程' },
      },
    },
    handler: reminderBuild,
  },
  'ticket.parse': {
    description: '解析车票/机票文本，识别编号、日期、出发到达、时间、座位与票价',
    parameters: { text: 'string' },
    schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '车票、机票短信或订单原文' },
      },
      required: ['text'],
    },
    handler: ticketParse,
  },
  'calendar.export': {
    description: '把已保存行程导出为 ICS 日历；不传 tripId 时使用最近保存的行程',
    parameters: { trip: 'object?', tripId: 'number?' },
    schema: {
      type: 'object',
      properties: {
        trip: { type: 'object', description: '行程对象；聊天场景优先传 tripId' },
        tripId: { type: 'number', description: '已保存行程编号，不传则用最新行程' },
      },
    },
    handler: calendarExport,
  },
  'preference.merge': {
    description: '合并多人旅行偏好，做同义归一、去重、冲突识别并给出建议',
    parameters: { people: 'array' },
    schema: {
      type: 'object',
      properties: {
        people: {
          type: 'array',
          description: '成员列表',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '成员姓名' },
              preferences: { type: 'array', items: { type: 'string' }, description: '该成员的偏好' },
            },
            required: ['name', 'preferences'],
          },
        },
      },
      required: ['people'],
    },
    handler: preferenceMerge,
  },
  'cost.split': {
    description: '多人出行费用分摊与结算：按份额均摊或自定义份额，给出谁该补谁多少钱的最少笔数建议',
    parameters: { total: 'number', people: 'array', shares: 'object?', paid: 'object?' },
    schema: {
      type: 'object',
      properties: {
        total: { type: 'number', description: '总费用（元）' },
        people: { type: 'array', items: { type: 'string' }, description: '成员姓名列表' },
        shares: { type: 'object', description: '可选：姓名→份额，缺省均分，如 {"小王":2,"小李":1}' },
        paid: { type: 'object', description: '可选：姓名→已垫付金额，用于计算结算' },
      },
      required: ['total', 'people'],
    },
    handler: costSplit,
  },
  'knowledge.search': {
    description: '检索本地旅行知识库（BM25 + 向量），返回标题、来源、摘要和命中方式',
    parameters: { query: 'string', city: 'string?', limit: 'number?' },
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索问题或关键词' },
        city: { type: 'string', description: '限定城市' },
        limit: { type: 'number', description: '返回条数，默认 3' },
      },
      required: ['query'],
    },
    handler: knowledgeSearch,
  },
  'web.answer': {
    description: '回答旅行相关问题（景点/门票/交通/美食/风俗等）。先用内置知识库，再用模型知识补充；返回来源标注。注意：这不是实时联网搜索，会变的信息标注请核实。',
    parameters: { question: 'string', city: 'string?', hints: 'array?' },
    schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '用户的问题' },
        city: { type: 'string', description: '相关城市（可选）' },
        hints: { type: 'array', description: '已有的知识库片段（可选）' },
      },
      required: ['question'],
    },
    handler: webAnswer,
  },
};

function aiToolName(name) {
  return String(name).replace(/[^A-Za-z0-9_-]/g, '_');
}

const AI_TOOL_NAMES = new Map(Object.keys(TOOLS).map((name) => [aiToolName(name), name]));

function resolveAiToolName(name) {
  if (typeof name !== 'string') return null;
  // 先解析别名，再校验真实工具名（防原型链属性被当工具）
  const resolved = AI_TOOL_NAMES.get(name) || name;
  return Object.prototype.hasOwnProperty.call(TOOLS, resolved) ? resolved : null;
}

function aiTools(options = {}) {
  // 写库类工具永远不暴露给大模型：让模型自己决定何时写库，
  // 等于把「用户确认」这一步交给模型判断——用户没点确认，行程就进库了。
  //
  // 这个排除以前只在 agent.js 调用时通过参数传入，任何新调用点忘了传就会漏。
  // 现在放进函数内部强制生效：默认安全，不依赖调用方自觉。
  const forbidden = new Set(require('./rules').FORBIDDEN_AI_TOOLS);
  const exclude = new Set([...(options.exclude || []), ...forbidden]);
  return Object.entries(TOOLS)
    .filter(([name]) => !exclude.has(name))
    .map(([name, tool]) => ({
      type: 'function',
      function: {
        name: aiToolName(name),
        description: tool.description,
        parameters: tool.schema || { type: 'object', properties: {} },
      },
    }));
}

// T16/D13：只认 TOOLS 的自有属性——__proto__/constructor/toString 等原型链键不是工具。
function isKnownTool(name) {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(TOOLS, name);
}

function unknownToolError(name) {
  const err = new Error('未知工具');
  err.code = 'TOOL_NOT_FOUND';
  err.status = 404;
  err.tool = typeof name === 'string' ? name : '';
  return err;
}

function validate(name, args) {
  const tool = isKnownTool(name) ? TOOLS[name] : null;
  if (!tool) throw unknownToolError(name);
  const required = Object.entries(tool.parameters)
    .filter(([, type]) => !String(type).endsWith('?'))
    .map(([key]) => key);
  for (const key of required) {
    if (args[key] === undefined || args[key] === null || args[key] === '') {
      throw new Error(`工具 ${name} 缺少参数：${key}`);
    }
  }
}

async function run(name, args = {}, context = {}) {
  const tool = isKnownTool(name) ? TOOLS[name] : null;
  if (!tool) throw unknownToolError(name);
  validate(name, args);
  const start = Date.now();
  const result = await tool.handler(args, context);
  return { result, latencyMs: Date.now() - start, tool: name };
}

function catalog() {
  return Object.entries(TOOLS).map(([name, tool]) => ({
    name,
    aiName: aiToolName(name),
    description: tool.description,
    parameters: tool.parameters,
    schema: tool.schema,
  }));
}

module.exports = {
  run, catalog, aiTools, aiToolName, resolveAiToolName, isKnownTool, TOOLS,
  cityMeta: CITY_META, places: PLACES,
  weatherGetForecast, packingGenerate, budgetEstimate, mapSearchPlace, ticketParse,
  mergePreferences, knowledgeSearch, webAnswer,
};
