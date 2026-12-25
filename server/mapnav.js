// 地图导航与景点详情服务（全部为免 Key 公开服务，零费用、无密钥）：
//   · 地理编码 / 逆地理编码 —— Photon / OpenStreetMap（https://photon.komoot.io），Nominatim 回退
//   · 路径规划（驾车 / 步行 / 骑行）—— FOSSGIS OSRM（https://routing.openstreetmap.de）
//   · 景点简介 —— 中文维基百科 REST API
//   · 景点照片 —— Wikimedia Commons API（自由授权，带作者与许可信息）
//
// 使用政策（已在实现中遵守）：
//   · Nominatim / OSRM 公共实例：最多 1 请求/秒 → 这里用串行队列 + 1.1s 间隔限速；
//     带可识别的 User-Agent；结果做内存缓存（24h）避免重复请求；页面显示 OpenStreetMap 署名。
//   · Wikimedia：带可识别的 User-Agent；只做用户触发的按名搜索。
//   · 不做输入联想（autocomplete）—— Nominatim 政策禁止。

const config = require('./config');
const { PLACES } = require('./seed/places');

const USER_AGENT = 'TulingTravel/3.68.2 (educational course project; local demo)';

const cache = new Map();
const CACHE_MAX = 300;
const tileCache = new Map();
const TILE_CACHE_MAX = 240;
const inFlight = new Map();

function singleFlight(key, run) {
  if (inFlight.has(key)) return inFlight.get(key);
  const task = Promise.resolve().then(run);
  inFlight.set(key, task);
  const clear = () => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  };
  task.then(clear, clear);
  return task;
}

function cacheGet(key, maxAgeMs = config.mapCacheTtlMs) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > maxAgeMs) { cache.delete(key); return null; }
  return hit.value;
}

function cacheSet(key, value) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { at: Date.now(), value });
  return value;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 串行限速器：同一类上游请求排队，保证相邻两次间隔 >= intervalMs */
function makeLimiter(intervalMs) {
  let chain = Promise.resolve();
  let last = 0;
  return function waitSlot() {
    const p = chain.then(async () => {
      const gap = intervalMs - (Date.now() - last);
      if (gap > 0) await sleep(gap);
      last = Date.now();
    });
    chain = p.catch(() => {});
    return p;
  };
}

const LIMIT_INTERVAL_MS = Math.max(0, Number(process.env.MAP_LIMIT_INTERVAL_MS || 1100) || 1100);
const nominatimSlot = makeLimiter(LIMIT_INTERVAL_MS);
const osrmSlot = makeLimiter(LIMIT_INTERVAL_MS);
const amapSlot = makeLimiter(Math.min(LIMIT_INTERVAL_MS, 350));

async function fetchJson(url, timeoutMs) {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs || config.mapTimeoutMs),
      headers: {
        'User-Agent': config.mapUserAgent || USER_AGENT,
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Accept: 'application/json',
      },
    });
    if (!res.ok) throw new Error(`上游服务返回 HTTP ${res.status}`);
    return res.json();
  } catch (e) {
    const err = new Error(`地图服务请求失败：${e.message}（若本机使用系统代理，请用 start.bat 启动，或设置 HTTPS_PROXY + NODE_USE_ENV_PROXY=1）`);
    err.cause = e;
    throw err;
  }
}

function validTilePart(value, min, max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/** 通过本机代理并缓存 OSM 地图瓦片，浏览器不需要直接访问第三方瓦片域名。 */
async function tile(zValue, xValue, yValue) {
  const z = validTilePart(zValue, 0, 19);
  if (z == null) throw new Error('地图瓦片 zoom 不合法');
  const max = 2 ** z - 1;
  const x = validTilePart(xValue, 0, max);
  const y = validTilePart(yValue, 0, max);
  if (x == null || y == null) throw new Error('地图瓦片坐标不合法');

  const key = `${z}/${x}/${y}`;
  const cached = tileCache.get(key);
  if (cached && Date.now() - cached.at <= config.mapCacheTtlMs) return cached.value;
  const stale = cached ? cached.value : null;

  const bases = [config.mapTileBase].concat(config.mapTileFallbackBases || [])
    .filter((base, index, all) => base && all.indexOf(base) === index);
  const failures = [];
  for (const base of bases) {
    let res;
    try {
      res = await fetch(`${base}/${key}.png`, {
        signal: AbortSignal.timeout(Math.min(config.mapTimeoutMs, 6000)),
        headers: {
          'User-Agent': config.mapUserAgent || USER_AGENT,
          Accept: 'image/png,image/*;q=0.8',
        },
      });
    } catch (e) {
      failures.push(e.message);
      continue;
    }
    if (!res.ok) {
      failures.push(`HTTP ${res.status}`);
      continue;
    }
    const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim();
    if (!/^image\/(png|jpeg|webp)$/.test(contentType)) {
      failures.push('返回了非图片内容');
      continue;
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length || buffer.length > 2 * 1024 * 1024) {
      failures.push('图片大小异常');
      continue;
    }
    const value = { buffer, contentType };
    if (tileCache.size >= TILE_CACHE_MAX) {
      const oldest = tileCache.keys().next().value;
      if (oldest !== undefined) tileCache.delete(oldest);
    }
    tileCache.set(key, { at: Date.now(), value });
    return value;
  }
  // 上游短暂不可用时优先返回过期缓存，避免地图整屏变为空白。
  if (stale) return stale;
  throw new Error(`地图瓦片加载失败：${failures[failures.length - 1] || '上游服务不可用'}`);
}

const clamp = (n, min, max) => Math.max(min, Math.min(max, Math.trunc(n)));

function toCoord(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || Math.abs(n) > 180) throw new Error(`${name} 经纬度不合法`);
  return n;
}

/**
 * 地点搜索（地理编码）：把「橘子洲」这类文字变成经纬度。
 * 只在用户点「导航」时调用（不做输入联想）。
 */
async function geocodeImpl(q, opts = {}) {
  const query = String(q || '').trim();
  if (!query) throw new Error('缺少地点关键词 q');
  const city = String(opts.city || '').trim();
  const limit = clamp(Number(opts.limit) || 5, 1, 10);
  const key = `geo|${city}|${query}|${limit}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const searchText = city ? `${query} ${city}` : query;
  let results = [];
  let source = 'Photon / OpenStreetMap';
  try {
    await nominatimSlot();
    const photonParams = new URLSearchParams({ q: searchText, limit: String(limit) });
    const photon = await fetchJson(`${config.mapPhotonBase}/api/?${photonParams}`);
    const features = photon && Array.isArray(photon.features) ? photon.features : [];
    results = features.map((feature) => {
      const p = (feature && feature.properties) || {};
      const coord = feature && feature.geometry && Array.isArray(feature.geometry.coordinates)
        ? feature.geometry.coordinates : [];
      const name = p.name || p.street || p.city || p.locality || '';
      const parts = [name, p.street, p.district, p.city, p.state, p.country]
        .filter((part, index, arr) => part && arr.indexOf(part) === index);
      return {
        name,
        fullName: parts.join('，'),
        lat: Number(coord[1]),
        lon: Number(coord[0]),
        category: p.osm_key || '',
        type: p.osm_value || '',
      };
    }).filter((item) => Number.isFinite(item.lat) && Number.isFinite(item.lon)
      && Math.abs(item.lat) <= 90 && Math.abs(item.lon) <= 180);
  } catch (_) {
    results = [];
  }
  if (!results.length) {
    // Photon 不可用时回退 Nominatim；两条链路都遵循“仅用户触发、串行限速、缓存”。
    source = 'OpenStreetMap Nominatim';
    await nominatimSlot();
    const params = new URLSearchParams({
      format: 'jsonv2', limit: String(limit), 'accept-language': 'zh-CN', q: searchText,
    });
    const arr = await fetchJson(`${config.mapNominatimBase}/search?${params}`);
    results = (Array.isArray(arr) ? arr : []).map((it) => ({
      name: it.name || String(it.display_name || '').split(',')[0],
      fullName: it.display_name || '',
      lat: Number(it.lat),
      lon: Number(it.lon),
      category: it.category || '',
      type: it.type || '',
    }));
  }
  const value = { ok: true, query, city, count: results.length, results, source };
  return cacheSet(key, value);
}

/** 逆地理编码：浏览器定位得到的经纬度 → 可读地址 */
async function reverseImpl(lat, lon) {
  const la = toCoord(lat, 'lat');
  const lo = toCoord(lon, 'lon');
  if (Math.abs(la) > 90) throw new Error('lat 纬度不合法');
  const key = `rev|${la.toFixed(5)}|${lo.toFixed(5)}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  let value = null;
  try {
    await nominatimSlot();
    const params = new URLSearchParams({ lon: String(lo), lat: String(la), limit: '1' });
    const photon = await fetchJson(`${config.mapPhotonBase}/reverse?${params}`);
    const feature = photon && photon.features && photon.features[0];
    const p = (feature && feature.properties) || {};
    if (feature) {
      const parts = [p.name, p.street, p.district, p.city, p.state, p.country]
        .filter((part, index, arr) => part && arr.indexOf(part) === index);
      value = {
        ok: true, lat: la, lon: lo,
        displayName: parts.join('，'),
        name: p.name || p.street || p.city || '',
        city: p.city || p.town || p.county || p.state || '',
        district: p.district || '',
        road: p.street || '',
        source: 'Photon / OpenStreetMap',
      };
    }
  } catch (_) { /* 回退 Nominatim */ }
  if (!value) {
    await nominatimSlot();
    const params = new URLSearchParams({
      format: 'jsonv2', lat: String(la), lon: String(lo), 'accept-language': 'zh-CN', zoom: '18',
    });
    const j = await fetchJson(`${config.mapNominatimBase}/reverse?${params}`);
    if (j && j.error) throw new Error(`逆地理编码失败：${j.error}`);
    const addr = (j && j.address) || {};
    value = {
      ok: true, lat: la, lon: lo,
      displayName: (j && j.display_name) || '',
      name: (j && j.name) || String((j && j.display_name) || '').split(',')[0],
      city: addr.city || addr.town || addr.county || addr.state || '',
      district: addr.city_district || addr.district || '',
      road: addr.road || '',
      source: 'OpenStreetMap Nominatim',
    };
  }
  return cacheSet(key, value);
}

function fmtDistance(m) {
  const n = Number(m) || 0;
  if (n >= 1000) return `${(n / 1000).toFixed(1)} 公里`;
  return `${Math.round(n)} 米`;
}

function fmtDuration(s) {
  const n = Math.round(Number(s) || 0);
  const totalMinutes = Math.max(1, Math.round(n / 60));
  if (totalMinutes >= 60) return `${Math.floor(totalMinutes / 60)} 小时 ${totalMinutes % 60} 分钟`;
  return `${totalMinutes} 分钟`;
}

/** 把 OSRM step 的 maneuver 翻成一句中文导航提示 */
function stepText(step) {
  const dist = fmtDistance(step.distance);
  const name = step.name ? `「${step.name}」` : '';
  const m = step.maneuver || {};
  const mod = m.modifier || '';
  const turnWord = { left: '左转', right: '右转', 'sharp left': '急左转', 'sharp right': '急右转', 'slight left': '稍向左转', 'slight right': '稍向右转', straight: '直行', uturn: '掉头' }[mod] || '';
  switch (m.type) {
    case 'depart': return `从起点出发，沿${name || '道路'}前进 ${dist}`;
    case 'arrive': return '到达目的地';
    case 'turn': return `${turnWord || '转向'}${name ? `进入${name}` : ''}，行驶 ${dist}`;
    case 'new name': return `继续沿${name || '道路'}前行 ${dist}`;
    case 'continue': return `${turnWord || '继续前行'}${name ? `，沿${name}` : ''} ${dist}`;
    case 'end of road': return `${turnWord || '转向'}，行驶 ${dist}`;
    case 'merge': return `汇入${name || '道路'}，行驶 ${dist}`;
    case 'fork': return `走岔路${turnWord ? `（${turnWord}）` : ''}，行驶 ${dist}`;
    case 'roundabout': return `进入环岛，行驶 ${dist}`;
    case 'exit roundabout': return `从环岛出口驶出，行驶 ${dist}`;
    case 'roundabout turn': return `环岛内转向，行驶 ${dist}`;
    default: return `${name ? `沿${name}，` : ''}前行 ${dist}`;
  }
}

const COORD_PI = Math.PI;
const COORD_A = 6378245.0;
const COORD_EE = 0.00669342162296594323;

function outOfChina(lon, lat) {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x, y) {
  let ret = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += (20 * Math.sin(6 * x * COORD_PI) + 20 * Math.sin(2 * x * COORD_PI)) * 2 / 3;
  ret += (20 * Math.sin(y * COORD_PI) + 40 * Math.sin(y / 3 * COORD_PI)) * 2 / 3;
  ret += (160 * Math.sin(y / 12 * COORD_PI) + 320 * Math.sin(y * COORD_PI / 30)) * 2 / 3;
  return ret;
}

function transformLon(x, y) {
  let ret = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += (20 * Math.sin(6 * x * COORD_PI) + 20 * Math.sin(2 * x * COORD_PI)) * 2 / 3;
  ret += (20 * Math.sin(x * COORD_PI) + 40 * Math.sin(x / 3 * COORD_PI)) * 2 / 3;
  ret += (150 * Math.sin(x / 12 * COORD_PI) + 300 * Math.sin(x / 30 * COORD_PI)) * 2 / 3;
  return ret;
}

/** WGS84（浏览器定位与 OpenStreetMap）→ GCJ-02（高德坐标） */
function wgs84ToGcj02(lonValue, latValue) {
  const lon = Number(lonValue);
  const lat = Number(latValue);
  if (outOfChina(lon, lat)) return { lon, lat };
  let dLat = transformLat(lon - 105, lat - 35);
  let dLon = transformLon(lon - 105, lat - 35);
  const radLat = lat / 180 * COORD_PI;
  let magic = Math.sin(radLat);
  magic = 1 - COORD_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / ((COORD_A * (1 - COORD_EE)) / (magic * sqrtMagic) * COORD_PI);
  dLon = (dLon * 180) / (COORD_A / sqrtMagic * Math.cos(radLat) * COORD_PI);
  return { lon: lon + dLon, lat: lat + dLat };
}

/** GCJ-02 → WGS84；迭代反算，避免公共交通折线在 OSM 地图上整体偏移。 */
function gcj02ToWgs84(lonValue, latValue) {
  const targetLon = Number(lonValue);
  const targetLat = Number(latValue);
  if (outOfChina(targetLon, targetLat)) return { lon: targetLon, lat: targetLat };
  let lon = targetLon;
  let lat = targetLat;
  for (let i = 0; i < 4; i += 1) {
    const converted = wgs84ToGcj02(lon, lat);
    lon -= converted.lon - targetLon;
    lat -= converted.lat - targetLat;
  }
  return { lon, lat };
}

function amapLocation(value) {
  const parts = String(value || '').trim().split(/[,\s]+/).filter(Boolean);
  if (parts.length < 2) return null;
  const lon = Number(parts[0]);
  const lat = Number(parts[1]);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)
    || Math.abs(lon) > 180 || Math.abs(lat) > 90) return null;
  return gcj02ToWgs84(lon, lat);
}

function amapPolyline(value) {
  const points = [];
  for (const part of String(value || '').split(';')) {
    const point = amapLocation(part);
    if (!point) continue;
    const previous = points[points.length - 1];
    if (!previous || Math.abs(previous[0] - point.lon) > 1e-8
      || Math.abs(previous[1] - point.lat) > 1e-8) {
      points.push([point.lon, point.lat]);
    }
  }
  return points;
}

function compactCoordinates(points, maxPoints = 1600) {
  if (!Array.isArray(points) || points.length <= maxPoints) return Array.isArray(points) ? points : [];
  const compact = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i += 1) compact.push(points[Math.round(i * step)]);
  return compact;
}

function amapValue(value) {
  if (Array.isArray(value)) return value.length ? amapValue(value[0]) : '';
  if (value == null) return '';
  return String(value).trim();
}

function amapNumber(value) {
  const n = Number(amapValue(value));
  return Number.isFinite(n) ? n : 0;
}

function amapNullableNumber(value) {
  const text = amapValue(value);
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function amapClock(value) {
  const text = amapValue(value).replace(':', '');
  if (!/^\d{3,4}$/.test(text)) return '';
  const padded = text.padStart(4, '0');
  return `${padded.slice(0, 2)}:${padded.slice(2)}`;
}

function amapErrorText(payload, service = '高德服务') {
  const info = String((payload && payload.info) || '').toUpperCase();
  if (/INVALID_USER_KEY|USERKEY_PLAT_NOMATCH|INVALID_USER_SCODE/.test(info)) {
    return '高德 Web 服务 Key 无效或不是 Web 服务类型，请检查 server/.env 中的 AMAP_WEB_KEY';
  }
  if (/OVER|EXCEED|LIMIT|QPS/.test(info)) return `${service}当前请求过于频繁或配额已用尽，请稍后重试`;
  return `${service}请求失败${info ? `：${info}` : ''}`;
}

async function amapJson(pathName, params, opts = {}) {
  if (!config.amapWebKey) {
    const error = new Error(`${opts.service || '高德服务'}尚未配置：请在 server/.env 设置 AMAP_WEB_KEY（高德 Web 服务 Key）`);
    error.statusCode = 503;
    throw error;
  }
  await amapSlot();
  const query = new URLSearchParams({ ...params, key: config.amapWebKey });
  const payload = await fetchJson(`${config.mapAmapBase}${pathName}?${query}`,
    Math.max(config.mapTimeoutMs, opts.timeoutMs || 12000));
  if (!payload || String(payload.status) !== '1') {
    const error = new Error(amapErrorText(payload, opts.service || '高德服务'));
    error.statusCode = /OVER|EXCEED|LIMIT|QPS/.test(String(payload && payload.info || '').toUpperCase()) ? 503 : 502;
    throw error;
  }
  return payload;
}

function chinaTimeParts(dateValue) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(dateValue instanceof Date ? dateValue : new Date(dateValue));
  const out = {};
  for (const part of parts) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return {
    year: Number(out.year), month: Number(out.month), day: Number(out.day),
    hour: Number(out.hour), minute: Number(out.minute),
  };
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function normalizeDeparture(value, nowValue = Date.now()) {
  const text = String(value || '').trim();
  if (!text) {
    const p = chinaTimeParts(nowValue);
    return {
      date: `${p.year}-${pad2(p.month)}-${pad2(p.day)}`,
      time: `${pad2(p.hour)}:${pad2(p.minute)}`,
      startTs: Date.UTC(p.year, p.month - 1, p.day, p.hour - 8, p.minute),
      custom: false,
    };
  }
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!match) {
    const error = new Error('出发时间不合法，格式应为 YYYY-MM-DDTHH:mm');
    error.statusCode = 400;
    throw error;
  }
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute) {
    const error = new Error('出发时间不存在，请检查日期和时间');
    error.statusCode = 400;
    throw error;
  }
  return {
    date: `${year}-${pad2(month)}-${pad2(day)}`,
    time: `${pad2(hour)}:${pad2(minute)}`,
    startTs: Date.UTC(year, month - 1, day, hour - 8, minute),
    custom: true,
  };
}

function chinaArrivalText(startTs, durationSeconds) {
  const p = chinaTimeParts(Number(startTs) + Math.max(0, Number(durationSeconds) || 0) * 1000);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

function stopInfo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    name: amapValue(raw.name),
    id: amapValue(raw.id),
    location: amapLocation(raw.location),
  };
}

function walkingLeg(walking) {
  if (!walking || typeof walking !== 'object') return null;
  const geometry = [];
  const instructions = [];
  let duration = amapNumber(walking.duration);
  for (const step of walking.steps || []) {
    const points = amapPolyline(step && step.polyline);
    for (const point of points) {
      const previous = geometry[geometry.length - 1];
      if (!previous || Math.abs(previous[0] - point[0]) > 1e-8
        || Math.abs(previous[1] - point[1]) > 1e-8) geometry.push(point);
    }
    const instruction = amapValue(step && step.instruction);
    if (instruction && !instructions.includes(instruction)) instructions.push(instruction);
    if (!duration) duration += amapNumber(step && step.duration);
  }
  const origin = amapLocation(walking.origin);
  const destination = amapLocation(walking.destination);
  if (!geometry.length && origin && destination) geometry.push([origin.lon, origin.lat], [destination.lon, destination.lat]);
  return {
    kind: 'walk',
    typeLabel: '步行',
    title: '步行',
    distance: Math.round(amapNumber(walking.distance)),
    duration: Math.round(duration),
    departureStop: origin ? { name: '', location: origin } : null,
    arrivalStop: destination ? { name: '', location: destination } : null,
    geometry: compactCoordinates(geometry, 600),
    instructions: instructions.slice(0, 12),
  };
}

function amapDirectionText(rawDirection) {
  const raw = amapValue(rawDirection);
  if (!raw) return '';
  let parts = raw.split(/\s*(?:--|—|－)\s*/).filter(Boolean);
  if (parts.length < 2) parts = raw.split(/\s*-\s*/).filter(Boolean);
  if (parts.length < 2) return `开往 ${raw}`;
  const from = parts[0];
  const to = parts[parts.length - 1];
  return from === to ? '环线' : `开往 ${to}`;
}

function busLeg(line) {
  if (!line || typeof line !== 'object') return null;
  const departureStop = stopInfo(line.departure_stop);
  const arrivalStop = stopInfo(line.arrival_stop);
  const fullName = amapValue(line.name) || amapValue(line.id);
  if (!fullName) return null;
  const named = fullName.match(/^(.+?)[（(](.+?)[）)]$/);
  const rawType = amapValue(line.type);
  const kind = /地铁|轨道/.test(rawType) ? 'subway' : (/轮渡/.test(rawType) ? 'ferry' : 'bus');
  const typeLabel = kind === 'subway' ? '地铁' : (kind === 'ferry' ? '轮渡' : '公交');
  let geometry = amapPolyline(line.polyline);
  if (geometry.length < 2 && departureStop && departureStop.location && arrivalStop && arrivalStop.location) {
    geometry = [
      [departureStop.location.lon, departureStop.location.lat],
      [arrivalStop.location.lon, arrivalStop.location.lat],
    ];
  }
  const viaStops = (line.via_stops || []).map(stopInfo).filter(Boolean);
  return {
    kind,
    typeLabel,
    title: `${typeLabel} ${named ? named[1] : fullName}`,
    line: named ? named[1] : fullName,
    direction: named ? named[2] : '',
    directionText: amapDirectionText(named ? named[2] : ''),
    rawType,
    departureStop,
    arrivalStop,
    viaStops,
    stopCount: Math.max(0, Math.round(amapNumber(line.via_num))) + 1,
    distance: Math.round(amapNumber(line.distance)),
    duration: Math.round(amapNumber(line.duration)),
    scheduledStart: amapClock(line.station_start_time) || amapClock(line.start_time),
    scheduledEnd: amapClock(line.station_end_time) || amapClock(line.end_time),
    geometry: compactCoordinates(geometry, 800),
  };
}

function railwayLeg(railway) {
  if (!railway || typeof railway !== 'object' || (!railway.id && !railway.trip && !railway.name)) return null;
  const fullName = amapValue(railway.name) || amapValue(railway.trip) || amapValue(railway.id);
  const named = fullName.match(/^(.+?)[（(](.+?)[）)]$/);
  const line = amapValue(railway.trip) || (named ? named[1] : fullName);
  const rawType = amapValue(railway.type);
  const typeLabel = /[GDC]\d|高铁/.test(`${line}${rawType}`) ? '高铁' : '火车';
  const departureStop = stopInfo(railway.departure_stop);
  const arrivalStop = stopInfo(railway.arrival_stop);
  const viaStops = (railway.via_stops || []).map(stopInfo).filter(Boolean);
  const geometry = [];
  for (const stop of [departureStop, ...viaStops, arrivalStop]) {
    if (stop && stop.location) geometry.push([stop.location.lon, stop.location.lat]);
  }
  const fares = (railway.spaces || []).map((space) => ({
    name: amapValue(space && space.code).replace(/^火车/, ''),
    amount: amapNumber(space && space.cost),
  })).filter((fare) => fare.name && fare.amount > 0).sort((a, b) => a.amount - b.amount);
  return {
    kind: 'rail',
    typeLabel,
    title: `${typeLabel} ${line}`,
    line,
    direction: named ? named[2] : '',
    directionText: amapDirectionText(named ? named[2] : ''),
    rawType,
    departureStop,
    arrivalStop,
    viaStops,
    stopCount: viaStops.length + 1,
    distance: Math.round(amapNumber(railway.distance)),
    duration: Math.round(amapNumber(railway.time)),
    scheduledStart: amapClock(railway.departure_stop && railway.departure_stop.time),
    scheduledEnd: amapClock(railway.arrival_stop && railway.arrival_stop.time),
    geometry: compactCoordinates(geometry, 200),
    geometryApproximate: true,
    fareOptions: fares,
    alternatives: (railway.alters || []).map((item) => amapValue(item && item.name)).filter(Boolean).slice(0, 6),
  };
}

function joinPlanGeometry(origin, destination, legs) {
  const points = [[origin.lon, origin.lat]];
  const append = (pair) => {
    if (!Array.isArray(pair) || pair.length < 2) return;
    const lon = Number(pair[0]);
    const lat = Number(pair[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    const previous = points[points.length - 1];
    if (!previous || Math.abs(previous[0] - lon) > 1e-8 || Math.abs(previous[1] - lat) > 1e-8) {
      points.push([lon, lat]);
    }
  };
  for (const leg of legs) {
    for (const point of leg.geometry || []) append(point);
    const arrival = leg.arrivalStop && leg.arrivalStop.location;
    if (arrival) append([arrival.lon, arrival.lat]);
  }
  append([destination.lon, destination.lat]);
  return compactCoordinates(points, 1600);
}

function normalizeAmapTransit(transit, index, origin, destination, departure) {
  const legs = [];
  for (const segment of (transit && transit.segments) || []) {
    const walk = walkingLeg(segment && segment.walking);
    if (walk && (walk.distance > 0 || walk.geometry.length >= 2 || walk.instructions.length)) legs.push(walk);

    const lines = (segment && segment.bus && Array.isArray(segment.bus.buslines))
      ? segment.bus.buslines : [];
    if (lines.length) {
      const main = busLeg(lines[0]);
      if (main) {
        main.alternatives = lines.slice(1).map((line) => amapValue(line && line.name)).filter(Boolean).slice(0, 6);
        legs.push(main);
      }
    }

    const rail = railwayLeg(segment && segment.railway);
    if (rail) legs.push(rail);
  }

  const distance = Math.round(amapNumber(transit && transit.distance))
    || legs.reduce((sum, leg) => sum + (leg.distance || 0), 0);
  const duration = Math.round(amapNumber(transit && transit.duration))
    || legs.reduce((sum, leg) => sum + (leg.duration || 0), 0);
  const walkingDistance = Math.round(amapNumber(transit && transit.walking_distance))
    || legs.filter((leg) => leg.kind === 'walk').reduce((sum, leg) => sum + (leg.distance || 0), 0);
  const costNumber = Number(amapValue(transit && transit.cost));
  const cost = Number.isFinite(costNumber) && costNumber > 0 ? costNumber : null;
  const rideLegs = legs.filter((leg) => ['bus', 'subway', 'ferry', 'rail'].includes(leg.kind));
  const names = rideLegs.map((leg) => leg.line || leg.title).filter(Boolean);
  const tickets = legs.filter((leg) => leg.kind === 'rail').map((leg, ticketIndex) => ({
    id: `rail-${index + 1}-${ticketIndex + 1}`,
    kind: 'rail',
    typeLabel: leg.typeLabel || '火车',
    code: leg.line || leg.title || `车次 ${ticketIndex + 1}`,
    title: leg.line || leg.title || '铁路班次',
    from: leg.departureStop && leg.departureStop.name || '出发站',
    to: leg.arrivalStop && leg.arrivalStop.name || '到达站',
    date: departure.date,
    departTime: leg.scheduledStart || '',
    arriveTime: leg.scheduledEnd || '',
    duration: leg.duration,
    durationText: fmtDuration(leg.duration),
    fareOptions: leg.fareOptions || [],
    purchaseLinks: [{
      label: '12306 官方查询',
      url: 'https://www.12306.cn/index/',
      provider: '中国铁路 12306',
    }],
    referenceOnly: true,
    availabilityText: '实时余票以 12306 查询结果为准',
  }));
  return {
    id: `amap-${index + 1}`,
    index,
    title: names.slice(0, 3).join(' → ') + (names.length > 3 ? ' → …' : ''),
    distance,
    duration,
    distanceText: fmtDistance(distance),
    durationText: fmtDuration(duration),
    walkingDistance,
    walkingDistanceText: walkingDistance ? fmtDistance(walkingDistance) : '无步行',
    cost,
    costText: cost == null ? '' : `¥${Number.isInteger(cost) ? cost : cost.toFixed(2)}`,
    transfers: Math.max(0, rideLegs.length - 1),
    arrivalText: chinaArrivalText(departure.startTs, duration),
    rideCount: rideLegs.length,
    legs,
    tickets,
    geometry: joinPlanGeometry(origin, destination, legs),
    source: '高德开放平台',
  };
}

async function amapCityCode(point) {
  const gcj = wgs84ToGcj02(point.lon, point.lat);
  const payload = await amapJson('/v3/geocode/regeo', {
    location: `${gcj.lon.toFixed(6)},${gcj.lat.toFixed(6)}`,
    extensions: 'base',
    radius: '1000',
  });
  const component = payload && payload.regeocode && payload.regeocode.addressComponent;
  const code = amapValue(component && component.citycode);
  if (!code) {
    const error = new Error('该地点不在高德公共交通服务覆盖范围内，暂无法规划公交 / 地铁方案');
    error.statusCode = 422;
    throw error;
  }
  return code;
}

async function transitRoute(from, to, args, requestedMode = 'transit') {
  const departure = normalizeDeparture(args.departAt);
  const strategyRaw = Number(args.strategy == null || args.strategy === '' ? 0 : args.strategy);
  if (![0, 1, 2, 3].includes(strategyRaw)) {
    const error = new Error('公共交通策略不合法，可选 0 推荐 / 1 最经济 / 2 最少换乘 / 3 最少步行');
    error.statusCode = 400;
    throw error;
  }
  const cacheKey = `transit|${requestedMode}|${from.lon.toFixed(5)},${from.lat.toFixed(5)}|${to.lon.toFixed(5)},${to.lat.toFixed(5)}|${departure.date}|${departure.time}|${strategyRaw}`;
  const cached = cacheGet(cacheKey, Math.min(config.mapCacheTtlMs, 5 * 60 * 1000));
  if (cached) return cached;

  const [fromCity, toCity] = await Promise.all([amapCityCode(from), amapCityCode(to)]);
  const fromGcj = wgs84ToGcj02(from.lon, from.lat);
  const toGcj = wgs84ToGcj02(to.lon, to.lat);
  const payload = await amapJson('/v3/direction/transit/integrated', {
    origin: `${fromGcj.lon.toFixed(6)},${fromGcj.lat.toFixed(6)}`,
    destination: `${toGcj.lon.toFixed(6)},${toGcj.lat.toFixed(6)}`,
    city: fromCity,
    cityd: toCity,
    strategy: String(strategyRaw),
    nightflag: '0',
    extensions: 'all',
    date: departure.date,
    time: departure.time,
  }, { timeoutMs: 15000 });
  const routeData = payload.route || {};
  let plans = (Array.isArray(routeData.transits) ? routeData.transits : [])
    .map((plan, index) => normalizeAmapTransit(plan, index, from, to, departure))
    .filter((plan) => plan.legs.length && plan.geometry.length >= 2)
    .slice(0, 6);
  let preferenceNote = '';
  if (requestedMode === 'subway') {
    const subwayPlans = plans
      .filter((plan) => plan.legs.some((leg) => leg.kind === 'subway'))
      .sort((a, b) => b.legs.filter((leg) => leg.kind === 'subway').length
        - a.legs.filter((leg) => leg.kind === 'subway').length);
    if (subwayPlans.length) {
      plans = subwayPlans;
    } else {
      plans = plans.filter((plan) => !plan.legs.some((leg) => leg.kind === 'rail'));
      if (plans.length) preferenceNote = '当前路线未找到地铁方案，已展示可用的其他公共交通组合。';
    }
  } else if (requestedMode === 'rail') {
    plans = plans.filter((plan) => plan.legs.some((leg) => leg.kind === 'rail'));
  }
  const value = {
    ok: true,
    mode: requestedMode,
    provider: 'amap',
    source: '高德开放平台',
    strategy: strategyRaw,
    queryTime: {
      date: departure.date,
      time: departure.time,
      label: `${departure.date} ${departure.time}`,
      timezone: 'Asia/Shanghai',
      custom: departure.custom,
    },
    plans,
    notice: preferenceNote,
    message: plans.length ? '' : (requestedMode === 'subway'
      ? '高德未找到以地铁为主的方案，请调整出发时间或策略后重试'
      : (requestedMode === 'rail'
        ? '高德未返回铁路班次，请调整日期或改用 12306 官方渠道查询'
        : '高德未找到符合当前出发时间与策略的公共交通方案，请调整时间或策略后重试')),
    sourceNote: requestedMode === 'rail'
      ? '车次、时刻与座席参考价由高德开放平台返回；票价和实时余票以 12306 当日查询为准，本页不提供购票或余票保证。'
      : '公共交通方案由高德开放平台按所选出发时间查询生成；班次、票价和运营时间以运营方当日信息为准。',
  };
  if (!plans.length) return value;
  value.distance = plans[0].distance;
  value.duration = plans[0].duration;
  value.distanceText = plans[0].distanceText;
  value.durationText = plans[0].durationText;
  value.geometry = plans[0].geometry;
  value.plans = plans;
  return cacheSet(cacheKey, value);
}

function distanceKm(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const x = Math.sin(dLat / 2) ** 2
    + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function cleanPlaceHint(value, fallback) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  const city = text.match(/[\u4e00-\u9fa5]{2,10}(?:市|州|盟|地区)/);
  if (city) return city[0].slice(0, 18);
  const first = text.split(/[，,·/]/)[0].trim();
  return (first || text).slice(0, 18);
}

function roundTo(value, step) {
  return Math.max(step, Math.round(value / step) * step);
}

function flightPurchaseLinks(origin, destination, date) {
  const from = encodeURIComponent(origin);
  const to = encodeURIComponent(destination);
  return [
    {
      label: '携程机票查询',
      url: `https://flights.ctrip.com/online/list?triptype=ow&depcity=${from}&arrcity=${to}&depdate=${encodeURIComponent(date)}`,
      provider: '携程旅行',
    },
    {
      label: '去哪儿机票查询',
      url: `https://flight.qunar.com/site/oneway_list.htm?searchDepartureAirport=${from}&searchArrivalAirport=${to}&searchDepartureTime=${encodeURIComponent(date)}&startSearch=true`,
      provider: '去哪儿旅行',
    },
    {
      label: '飞猪旅行',
      url: 'https://www.fliggy.com/',
      provider: '飞猪旅行',
    },
  ];
}

async function flightRoute(from, to, args) {
  const departure = normalizeDeparture(args.departAt);
  let origin = cleanPlaceHint(args.fromName, '');
  let destination = cleanPlaceHint(args.toName, '');
  if (!origin) {
    try {
      const value = await reverse(from.lat, from.lon);
      origin = cleanPlaceHint(value.city || value.name || value.displayName, '出发地');
    } catch (_) {
      origin = '出发地';
    }
  }
  if (!destination) {
    try {
      const value = await reverse(to.lat, to.lon);
      destination = cleanPlaceHint(value.city || value.name || value.displayName, '目的地');
    } catch (_) {
      destination = '目的地';
    }
  }
  const km = distanceKm(from, to);
  const duration = Math.max(65 * 60, Math.round((45 + km / 12.5) * 60));
  const base = roundTo(300 + Math.max(0, km - 350) * 0.38, 50);
  const low = roundTo(base * 0.72, 10);
  const high = roundTo(base * 1.38, 10);
  const links = flightPurchaseLinks(origin, destination, departure.date);
  const title = `${origin} → ${destination} 机票查询`;
  const geometry = [[from.lon, from.lat], [to.lon, to.lat]];
  const ticket = {
    id: 'flight-search-1',
    kind: 'air',
    typeLabel: '飞机',
    code: '航班待购票页确认',
    title,
    from: origin,
    to: destination,
    date: departure.date,
    departTime: '',
    arriveTime: '',
    duration,
    durationText: fmtDuration(duration),
    fareOptions: [{
      name: '参考预算（非票面价）',
      amountMin: low,
      amountMax: high,
      estimated: true,
    }],
    purchaseLinks: links,
    referenceOnly: true,
    availabilityText: '本页未接入授权航班库存，实时航班、价格与余票请到购票平台查询',
  };
  const plan = {
    id: 'flight-search',
    index: 0,
    title,
    kind: 'flight',
    distance: Math.round(km * 1000),
    duration,
    distanceText: fmtDistance(Math.round(km * 1000)),
    durationText: fmtDuration(duration),
    walkingDistance: 0,
    walkingDistanceText: '无',
    cost: null,
    costText: `约 ¥${low}–${high}（里程估算）`,
    transfers: 0,
    arrivalText: chinaArrivalText(departure.startTs, duration),
    rideCount: 1,
    legs: [{
      kind: 'flight',
      typeLabel: '飞机',
      title: '民航出行方案',
      line: '航班查询',
      departureStop: { name: origin },
      arrivalStop: { name: destination },
      distance: Math.round(km * 1000),
      duration,
      geometry,
      geometryApproximate: true,
      instructions: [],
    }],
    tickets: [ticket],
    geometry,
    source: '购票平台查询入口',
    availability: { known: false, label: '实时航班与余票以购票平台为准' },
  };
  return {
    ok: true,
    mode: 'flight',
    provider: 'ticket-handoff',
    source: '携程 / 去哪儿 / 飞猪查询入口',
    queryTime: {
      date: departure.date,
      time: departure.time,
      label: `${departure.date} ${departure.time}`,
      timezone: 'Asia/Shanghai',
      custom: departure.custom,
    },
    plans: [plan],
    distance: plan.distance,
    duration,
    distanceText: plan.distanceText,
    durationText: plan.durationText,
    geometry,
    message: '',
    sourceNote: '未接入授权航班库存接口，因此不展示具体航班号和实时余票；页面仅提供按日期与城市生成的购票平台查询入口。参考预算按直线里程估算，不是实际票面价格。',
  };
}

/** 路径规划：from/to 为 {lat,lon}，mode 为 driving | walking | biking | transit | subway | rail | flight */
async function routeImpl(args = {}) {
  const from = args.from || {};
  const to = args.to || {};
  const la1 = toCoord(from.lat, 'from.lat'); const lo1 = toCoord(from.lon, 'from.lon');
  const la2 = toCoord(to.lat, 'to.lat'); const lo2 = toCoord(to.lon, 'to.lon');
  const modeRaw = String(args.mode || 'driving').toLowerCase();
  const mode = ['driving', 'walking', 'biking', 'transit', 'subway', 'rail', 'flight'].includes(modeRaw)
    ? modeRaw : 'driving';
  if (mode === 'flight') {
    return flightRoute({ lat: la1, lon: lo1 }, { lat: la2, lon: lo2 }, {
      departAt: args.departAt,
      fromName: args.fromName,
      toName: args.toName,
    });
  }
  if (['transit', 'subway', 'rail'].includes(mode)) {
    return transitRoute({ lat: la1, lon: lo1 }, { lat: la2, lon: lo2 }, {
      departAt: args.departAt,
      strategy: args.strategy,
    }, mode);
  }
  const profile = {
    driving: { path: 'routed-car/route/v1/driving', engine: 'fossgis_osrm_car' },
    walking: { path: 'routed-foot/route/v1/foot', engine: 'fossgis_osrm_foot' },
    biking: { path: 'routed-bike/route/v1/bike', engine: 'fossgis_osrm_bike' },
  }[mode];

  const key = `route|${mode}|${la1.toFixed(5)},${lo1.toFixed(5)}|${la2.toFixed(5)},${lo2.toFixed(5)}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  await osrmSlot();
  const coords = `${lo1},${la1};${lo2},${la2}`;
  const url = `${config.mapOsrmBase}/${profile.path}/${coords}?overview=full&geometries=geojson&steps=true&alternatives=false`;
  const j = await fetchJson(url, Math.max(config.mapTimeoutMs, 12000));
  if (!j || j.code !== 'Ok' || !Array.isArray(j.routes) || !j.routes.length) {
    throw new Error(`路径规划失败：${(j && j.message) || (j && j.code) || '无路线'}`);
  }
  const r0 = j.routes[0];
  const rawGeometry = r0.geometry && Array.isArray(r0.geometry.coordinates) ? r0.geometry.coordinates : [];
  const geometry = [];
  for (const pair of rawGeometry) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const lon = Number(pair[0]);
    const lat = Number(pair[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    geometry.push([lon, lat]);
  }
  if (geometry.length < 2) geometry.push([lo1, la1], [lo2, la2]);
  // 长距离步行路线可能返回数千个点；等距抽稀，兼顾弯曲细节与浏览器绘制性能。
  const maxGeometryPoints = 1600;
  let compactGeometry = geometry;
  if (geometry.length > maxGeometryPoints) {
    compactGeometry = [];
    const step = (geometry.length - 1) / (maxGeometryPoints - 1);
    for (let i = 0; i < maxGeometryPoints; i += 1) compactGeometry.push(geometry[Math.round(i * step)]);
  }
  const steps = [];
  for (const leg of r0.legs || []) {
    for (const s of leg.steps || []) {
      steps.push({
        text: stepText(s),
        name: s.name || '',
        distance: Math.round(s.distance || 0),
        duration: Math.round(s.duration || 0),
        type: (s.maneuver && s.maneuver.type) || '',
        modifier: (s.maneuver && s.maneuver.modifier) || '',
      });
    }
  }
  const value = {
    ok: true,
    mode,
    distance: Math.round(r0.distance || 0),
    duration: Math.round(r0.duration || 0),
    distanceText: fmtDistance(r0.distance),
    durationText: fmtDuration(r0.duration),
    geometry: compactGeometry,
    steps,
    link: `https://www.openstreetmap.org/directions?engine=${profile.engine}&route=${la1},${lo1};${la2},${lo2}`,
    source: 'OSRM / OpenStreetMap',
  };
  return cacheSet(key, value);
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function findSeedPlace(name, city) {
  const key = String(name || '').trim();
  if (!key) return null;
  const pool = PLACES.filter((p) => !city || p.city === city);
  return pool.find((p) => p.name === key)
    || pool.find((p) => p.name.includes(key) || key.includes(p.name))
    || null;
}

/** Wikimedia 接口的 429 限流重试一次（仍失败交给上层兜底） */
async function wikiFetchJson(url, timeoutMs) {
  try {
    return await fetchJson(url, timeoutMs);
  } catch (e) {
    if (/HTTP 429/.test(e.message)) { await sleep(1200); return await fetchJson(url, timeoutMs); }
    throw e;
  }
}

/** 维基百科简介：先试直连词条摘要，失败再走搜索 */
async function wikiSummary(name, city) {
  const q = String(name || '').trim();
  if (!q) return null;
  const key = `wiki|${city}|${q}`;
  const cached = cacheGet(key);
  if (cached !== null && cached !== undefined) return cached;

  let value = null;
  let allowSearch = true;
  const briefTimeout = Math.min(config.mapTimeoutMs, 3500);
  try {
    const j = await wikiFetchJson(`${config.mapWikipediaBase}/api/rest_v1/page/summary/${encodeURIComponent(q)}?redirect=true`, briefTimeout);
    if (j && j.extract && j.type !== 'disambiguation') value = j;
  } catch (e) {
    // 只有明确的 404 才继续搜索；超时/限流直接留给种子信息兜底，避免连续等待两次超时。
    allowSearch = /HTTP 404/.test(e.message);
  }
  if (!value && allowSearch) {
    try {
      const params = new URLSearchParams({
        action: 'query', list: 'search', srsearch: `${q} ${city || ''}`.trim(),
        srlimit: '1', format: 'json', utf8: '1',
      });
      const s = await wikiFetchJson(`${config.mapWikipediaBase}/w/api.php?${params}`, briefTimeout);
      const title = s && s.query && s.query.search && s.query.search[0] && s.query.search[0].title;
      if (title) {
        const j = await wikiFetchJson(`${config.mapWikipediaBase}/api/rest_v1/page/summary/${encodeURIComponent(title)}?redirect=true`, briefTimeout);
        if (j && j.extract) value = j;
      }
    } catch (_) { /* 维基不可用则留空 */ }
  }
  const out = value ? {
    title: value.title || q,
    extract: value.extract || '',
    thumbnail: (value.thumbnail && value.thumbnail.source) || '',
    url: (value.content_urls && value.content_urls.desktop && value.content_urls.desktop.page) || '',
  } : null;
  if (out) cacheSet(key, out); // 失败(null)不落缓存：下次还能重试
  return out;
}

function normalizeSearchText(value) {
  return String(value || '').toLowerCase().replace(/[\s_-]+/g, '');
}

function commonsPages(payload) {
  if (!payload || payload.error) return [];
  return Object.values((payload.query && payload.query.pages) || {});
}

async function commonsQuery(params) {
  try {
    let j = await wikiFetchJson(`${config.mapCommonsBase}/w/api.php?${params}`);
    if (j && j.error) { await sleep(800); j = await wikiFetchJson(`${config.mapCommonsBase}/w/api.php?${params}`); }
    return commonsPages(j);
  } catch (_) {
    return [];
  }
}

function commonsPhotoScore(photo, name, city, point, retrieval) {
  const title = normalizeSearchText(photo.title);
  const place = normalizeSearchText(name);
  let relevance = title.includes(place) ? 34 : 0;
  if (city && title.includes(normalizeSearchText(city))) relevance += 5;
  const parts = Array.isArray(photo.coordinates) ? photo.coordinates : [];
  const coordinate = parts[0] && Number.isFinite(Number(parts[0].lat)) && Number.isFinite(Number(parts[0].lon))
    ? { lat: Number(parts[0].lat), lon: Number(parts[0].lon) }
    : null;
  if (point && coordinate) {
    photo.distance = haversineMeters(point.lat, point.lon, coordinate.lat, coordinate.lon);
  }
  let score = relevance;
  if (retrieval === 'nearby') {
    score += 46;
    if (photo.distance != null) score += Math.max(0, 18 - photo.distance / 300);
  }
  // 用分辨率作为清晰度代理，不抓取或伪造第三方平台的浏览量。
  const pixels = Number(photo.width || 0) * Number(photo.height || 0);
  score += Math.min(10, Math.log2(Math.max(1, pixels)) / 2);
  if (photo.license) score += 3;
  return score;
}

function normalizeCommonsPhotos(pages, opts) {
  const byTitle = new Map();
  for (const page of pages) {
    const info = (page.imageinfo || [])[0];
    if (!info) continue;
    const mime = String(info.mime || '').toLowerCase();
    if (!/^image\/(jpeg|png|webp)$/.test(mime)) continue;
    const width = Number(info.width || 0);
    const height = Number(info.height || 0);
    if (Math.max(width, height) < 640 || Math.min(width, height) < 300) continue;
    const meta = info.extmetadata || {};
    const title = stripHtml(page.title || '').replace(/^File:/i, '');
    const key = normalizeSearchText(title);
    if (!key || byTitle.has(key)) continue;
    const coordinates = Array.isArray(page.coordinates) ? page.coordinates.slice(0, 1) : [];
    const photo = {
      title,
      thumbUrl: info.thumburl || info.url || '',
      url: info.url || '',
      pageUrl: info.descriptionurl || '',
      license: stripHtml(meta.LicenseShortName && meta.LicenseShortName.value),
      licenseUrl: safeMetaUrl(meta.LicenseUrl && meta.LicenseUrl.value),
      artist: stripHtml(meta.Artist && meta.Artist.value).slice(0, 100),
      description: stripHtml(meta.ImageDescription && meta.ImageDescription.value).slice(0, 180),
      width,
      height,
      coordinates,
      source: 'Wikimedia Commons',
      sourceKind: 'community',
      sourceLabel: opts.retrieval === 'nearby' ? '景点附近社区影像' : '景点相关社区影像',
      retrieval: opts.retrieval,
    };
    photo._score = commonsPhotoScore(photo, opts.name, opts.city, opts.point, opts.retrieval);
    byTitle.set(key, photo);
  }
  return [...byTitle.values()];
}

function safeMetaUrl(value) {
  const text = stripHtml(value);
  return /^https?:\/\//i.test(text) ? text : '';
}

/**
 * Wikimedia Commons 景点影像检索：
 * 1. 先按经纬度搜索附近带地理标记的社区照片；
 * 2. 再按“景点名 + 城市”补充相关照片；
 * 3. 按空间距离、标题相关度和清晰度排序并去重。
 * 仅使用公开许可内容，并完整保留作者、许可和原始页面。
 */
async function commonsPhotos(name, city, point, limit = 8) {
  const q = String(name || '').trim();
  if (!q) return [];
  const c = String(city || '').trim();
  const key = `photos|${c}|${q}|${point ? `${point.lat.toFixed(4)},${point.lon.toFixed(4)}` : 'no-point'}|${limit}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const base = {
    action: 'query', prop: 'imageinfo|coordinates', iiprop: 'url|mime|size|extmetadata',
    iiurlwidth: '1100', format: 'json', formatversion: '2',
  };
  let nearby = [];
  if (point && Number.isFinite(point.lat) && Number.isFinite(point.lon)) {
    const params = new URLSearchParams({
      ...base, generator: 'geosearch', ggscoord: `${point.lat}|${point.lon}`,
      ggsradius: '10000', ggslimit: '14', ggsnamespace: '6',
    });
    nearby = await commonsQuery(params);
  }
  const nearbyPhotos = normalizeCommonsPhotos(nearby, { name: q, city: c, point, retrieval: 'nearby' });
  let related = [];
  // 附近照片已经足够时不额外发起名称检索，减少上游请求和页面等待。
  if (nearbyPhotos.length < limit) {
    const params = new URLSearchParams({
      ...base, generator: 'search', gsrsearch: `${q} ${c}`.trim(),
      gsrnamespace: '6', gsrlimit: '14',
    });
    related = await commonsQuery(params);
  }
  const relatedPhotos = normalizeCommonsPhotos(related, { name: q, city: c, point, retrieval: 'search' });
  const merged = new Map();
  for (const photo of nearbyPhotos.concat(relatedPhotos)) {
    const id = normalizeSearchText(photo.title);
    const old = merged.get(id);
    if (!old || photo._score > old._score) merged.set(id, photo);
  }
  const photos = [...merged.values()]
    .sort((a, b) => b._score - a._score)
    .slice(0, limit)
    .map((photo) => {
      const out = { ...photo };
      delete out._score;
      return out;
    });
  return cacheSet(key, photos);
}

/**
 * 景点详情：种子库结构化信息（门票/时长/室内）+ 维基简介 + Wikimedia 照片。
 * 外部接口失败不影响返回：至少有种子信息或空字段。
 */
async function placeDetailImpl(name, city, opts = {}) {
  const q = String(name || '').trim();
  if (!q) throw new Error('缺少景点名称 name');
  const c = String(city || '').trim();
  const givenLat = Number(opts.lat);
  const givenLon = Number(opts.lon);
  const hasGivenPoint = opts.lat !== undefined && opts.lon !== undefined
    && Number.isFinite(givenLat) && Number.isFinite(givenLon)
    && Math.abs(givenLat) <= 90 && Math.abs(givenLon) <= 180;
  const key = `place|${c}|${q}|${hasGivenPoint ? `${givenLat.toFixed(4)},${givenLon.toFixed(4)}` : ''}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const seed = findSeedPlace(q, c);
  let point = hasGivenPoint ? { lat: givenLat, lon: givenLon } : null;
  if (!point) {
    try {
      const geo = await geocode(seed ? seed.name : q, { city: c, limit: 1 });
      const hit = geo.results && geo.results[0];
      if (hit && Number.isFinite(Number(hit.lat)) && Number.isFinite(Number(hit.lon))) {
        point = { lat: Number(hit.lat), lon: Number(hit.lon) };
      }
    } catch (_) { /* 定位景点失败时仍可继续按名称查简介和照片 */ }
  }
  // 串行调用上游；某一步失败不影响另一部
  const summary = await wikiSummary(seed ? seed.name : q, c).catch(() => null);
  const photos = await commonsPhotos(seed ? seed.name : q, c, point).catch(() => []);
  let photoList = photos;
  if (!photoList.length && summary && summary.thumbnail) {
    photoList = [{
      title: summary.title, thumbUrl: summary.thumbnail, url: summary.thumbnail, pageUrl: summary.url,
      license: '', artist: '', source: '中文维基百科', sourceKind: 'wiki', sourceLabel: '维基百科主图',
      retrieval: 'wiki',
    }];
  }

  const value = {
    ok: true,
    name: seed ? seed.name : q,
    city: (seed && seed.city) || c,
    area: (seed && seed.area) || '',
    indoor: seed ? Boolean(seed.indoor) : null,
    duration: seed ? seed.duration : null,
    ticket: seed ? seed.ticket : null,
    mustSee: seed ? Boolean(seed.mustSee) : false,
    tags: (seed && seed.tags) || [],
    intro: (summary && summary.extract) || '',
    wikiUrl: (summary && summary.url) || '',
    coordinates: point,
    photos: photoList,
    mapLink: `https://www.openstreetmap.org/search?query=${encodeURIComponent(`${q} ${c}`.trim())}`,
    photoPolicy: '仅展示用户主动上传的游客照，以及 Wikimedia Commons 等公开许可的旅行影像；不抓取未授权平台内容。',
    source: 'OpenStreetMap / 维基百科 / Wikimedia Commons',
  };
  // 空结果（简介与照片都没有）多半是上游限流/超时，不落缓存，下次还能重试
  if (value.intro || value.photos.length) return cacheSet(key, value);
  return value;
}

function status() {
  return {
    ok: true,
    enabled: Boolean(config.mapEnabled),
    providers: {
      geocode: 'Photon / OpenStreetMap（免 Key，Nominatim 回退）',
      routing: 'FOSSGIS OSRM（免 Key）',
      transit: config.amapWebKey
        ? '高德开放平台 Web 服务（公交 / 地铁 / 铁路）'
        : '高德开放平台 Web 服务（尚未配置 AMAP_WEB_KEY）',
      weather: config.amapWebKey
        ? '高德开放平台天气查询'
        : '高德开放平台天气查询（尚未配置 AMAP_WEB_KEY）',
      photos: 'Wikimedia Commons 附近社区影像（公开许可） + 本机用户上传',
      wiki: '中文维基百科',
    },
    transitConfigured: Boolean(config.amapWebKey),
    weatherConfigured: Boolean(config.amapWebKey),
    tileFallbackCount: (config.mapTileFallbackBases || []).length,
    policy: 'Photon/Nominatim/OSRM 公共实例由服务端串行限速（最多 1 请求/秒）并缓存；瓦片带缓存与备用源。公共交通使用高德开放平台，查询时发送起终点坐标与出发时间；页面显示 OpenStreetMap 与高德数据署名。不提供输入联想，不抓取未授权平台内容。',
    timeoutMs: config.mapTimeoutMs,
    cacheTtlMs: config.mapCacheTtlMs,
  };
}

const WEATHER_TEXT = {
  sun: '晴朗',
  cloud: '多云',
  overcast: '阴',
  rain: '雨',
  thunder: '雷雨',
  snow: '雪',
  fog: '雾霾',
  wind: '大风',
};

function weatherIcon(text) {
  const value = String(text || '');
  if (/雷/.test(value)) return { icon: '⛈', kind: 'thunder', label: WEATHER_TEXT.thunder };
  if (/雪|冰雹/.test(value)) return { icon: '❄', kind: 'snow', label: WEATHER_TEXT.snow };
  if (/雨/.test(value)) return { icon: '☂', kind: 'rain', label: WEATHER_TEXT.rain };
  if (/雾|霾|沙|尘/.test(value)) return { icon: '≋', kind: 'fog', label: WEATHER_TEXT.fog };
  if (/风/.test(value)) return { icon: '≋', kind: 'wind', label: WEATHER_TEXT.wind };
  if (/阴/.test(value)) return { icon: '☁', kind: 'overcast', label: WEATHER_TEXT.overcast };
  if (/云/.test(value)) return { icon: '⛅', kind: 'cloud', label: WEATHER_TEXT.cloud };
  if (/晴/.test(value)) return { icon: '☀', kind: 'sun', label: WEATHER_TEXT.sun };
  return { icon: '◌', kind: 'unknown', label: value || '天气' };
}

async function weatherImpl(cityValue) {
  const query = String(cityValue || '').trim();
  if (!query) {
    const error = new Error('缺少 city 参数');
    error.statusCode = 400;
    throw error;
  }
  if (query.length > 40) {
    const error = new Error('城市名称过长');
    error.statusCode = 400;
    throw error;
  }
  const cacheKey = `weather|${query.toLowerCase()}`;
  const cached = cacheGet(cacheKey, Math.min(config.weatherCacheTtlMs, 10 * 60 * 1000));
  if (cached) return cached;

  const geo = await amapJson('/v3/geocode/geo', {
    address: query,
    output: 'JSON',
  }, { service: '高德地理编码服务', timeoutMs: 10000 });
  const geocode = Array.isArray(geo.geocodes) ? geo.geocodes[0] : null;
  if (!geocode) {
    const error = new Error('没有找到该城市，请换一个更完整的城市名称');
    error.statusCode = 422;
    throw error;
  }
  const adcode = amapValue(geocode.adcode);
  const city = amapValue(geocode.city) || amapValue(geocode.province) || query;
  if (!adcode) {
    const error = new Error('高德未返回该城市的天气区域编码');
    error.statusCode = 422;
    throw error;
  }
  const [livePayload, forecastPayload] = await Promise.all([
    amapJson('/v3/weather/weatherInfo', {
      city: adcode,
      extensions: 'base',
      output: 'JSON',
    }, { service: '高德天气服务', timeoutMs: 10000 }),
    amapJson('/v3/weather/weatherInfo', {
      city: adcode,
      extensions: 'all',
      output: 'JSON',
    }, { service: '高德天气预报服务', timeoutMs: 10000 }),
  ]);
  const liveRaw = Array.isArray(livePayload.lives) ? livePayload.lives[0] : null;
  if (!liveRaw) {
    const error = new Error('高德天气服务未返回实时天气');
    error.statusCode = 422;
    throw error;
  }
  const liveWeather = amapValue(liveRaw.weather) || '天气';
  const currentVisual = weatherIcon(liveWeather);
  const forecast = (Array.isArray(forecastPayload.forecasts) ? forecastPayload.forecasts[0] : null);
  const casts = forecast && Array.isArray(forecast.casts) ? forecast.casts.slice(0, 3).map((item) => {
    const visual = weatherIcon(item.dayweather || item.nightweather);
    return {
      date: amapValue(item.date),
      week: amapValue(item.week),
      dayWeather: amapValue(item.dayweather),
      nightWeather: amapValue(item.nightweather),
      dayTemp: amapNullableNumber(item.daytemp),
      nightTemp: amapNullableNumber(item.nighttemp),
      dayWind: amapValue(item.daywind),
      nightWind: amapValue(item.nightwind),
      icon: visual.icon,
      kind: visual.kind,
    };
  }) : [];
  const value = {
    ok: true,
    city: amapValue(liveRaw.city) || city,
    province: amapValue(liveRaw.province),
    adcode: amapValue(liveRaw.adcode) || adcode,
    provider: '高德开放平台',
    current: {
      weather: liveWeather,
      weatherLabel: currentVisual.label,
      icon: currentVisual.icon,
      kind: currentVisual.kind,
      temperature: amapNullableNumber(liveRaw.temperature),
      windDirection: amapValue(liveRaw.winddirection),
      windPower: amapValue(liveRaw.windpower),
      humidity: amapNullableNumber(liveRaw.humidity),
      reportTime: amapValue(liveRaw.reporttime),
    },
    forecast: casts,
    sourceNote: '实时天气与预报由高德开放平台提供；数据会短暂缓存，现场天气以最新观测为准。',
  };
  return cacheSet(cacheKey, value);
}

async function geocode(q, opts = {}) {
  const query = String(q || '').trim();
  const city = String(opts.city || '').trim();
  const limit = Math.max(1, Math.min(10, Number(opts.limit) || 5));
  return singleFlight(`geocode|${city}|${query}|${limit}`, () => geocodeImpl(q, opts));
}

async function reverse(lat, lon) {
  return singleFlight(`reverse|${String(lat)}|${String(lon)}`, () => reverseImpl(lat, lon));
}

async function route(args = {}) {
  const from = args.from || {};
  const to = args.to || {};
  const key = [
    'route',
    String(args.mode || 'driving').toLowerCase(),
    String(from.lat), String(from.lon), String(to.lat), String(to.lon),
    String(args.departAt || ''), String(args.strategy == null ? '' : args.strategy),
    String(args.fromName || ''), String(args.toName || ''),
  ].join('|');
  return singleFlight(key, () => routeImpl(args));
}

async function placeDetail(name, city, opts = {}) {
  const query = String(name || '').trim();
  const area = String(city || '').trim();
  const point = opts && opts.lat !== undefined && opts.lon !== undefined
    ? `${opts.lat},${opts.lon}` : '';
  const retrieval = String((opts && opts.retrieval) || '');
  return singleFlight(`place|${area}|${query}|${point}|${retrieval}`, () => placeDetailImpl(name, city, opts));
}

async function weather(cityValue) {
  const city = String(cityValue || '').trim().toLowerCase();
  return singleFlight(`weather|${city}`, () => weatherImpl(cityValue));
}

function _clearCache() {
  cache.clear();
  tileCache.clear();
  inFlight.clear();
}

module.exports = { geocode, reverse, route, tile, placeDetail, weather, status, stepText, _clearCache };
