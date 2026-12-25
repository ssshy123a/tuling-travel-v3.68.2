// 途灵前端 · 地图导航与景点影像模块。
// 地图使用本机代理的 OpenStreetMap 瓦片；路线来自 FOSSGIS OSRM。
// 影像包含用户主动上传并保存在本机的游客照，以及 Wikimedia Commons 公开许可影像。
import { $, escapeHtml, safeUrl, toast } from './utils.js?v=20261227a';
import { listVisitorPhotos, addVisitorPhoto, deleteVisitorPhoto } from './visitor-photos.js?v=20261227a';

const MODE_LABELS = {
  driving: '驾车',
  walking: '步行',
  biking: '骑行',
  transit: '公交 / 地铁',
  subway: '地铁优先',
  rail: '火车 / 高铁',
  flight: '飞机',
};
const TILE_SIZE = 256;
const MAP_MIN_ZOOM = 3;
const MAP_MAX_ZOOM = 19;

const mapState = {
  lat: null, lon: null, accuracy: null, addr: '', city: '', at: null,
  watchId: null, locating: false, inited: false,
  dest: null, point: null, route: null, seq: 0, revSeq: 0, pendingRoute: false,
  transitData: null, transitSelected: 0,
  mapView: {
    lat: 34.7, lon: 108.9, zoom: 4, tilesKey: '', followLocation: true,
    drag: null, ready: false, tileGeneration: 0,
  },
  mapDom: null,
  animation: { playing: false, progress: 0, raf: null, lastTs: null, duration: 10000 },
  placeSeq: 0,
  placeView: null,
  visitorUrls: [],
  weather: {
    city: '', data: null, at: 0, seq: 0, loading: false,
    arrival: { date: '', time: '' },
  },
  pendingTripSync: null,
  autoPlanKey: '',
  autoRecommend: false,
  preferredMode: '',
  modeTouched: false,
  recommendation: null,
  pendingRecommendation: null,
  abort: { geocode: null, route: null, reverse: null, weather: null },
};

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function getMode() {
  const el = $('mapnav-mode');
  return (el && el.value) || 'driving';
}

function setStatus(text) {
  const el = $('mapnav-status');
  if (el) el.textContent = text;
}

function setLocText(text) {
  const el = $('mapnav-loc-text');
  if (el) el.textContent = text;
}

function setResultHtml(html) {
  const el = $('mapnav-result');
  if (el) el.innerHTML = html;
}

function timeText(ts) {
  try { return new Date(ts).toTimeString().slice(0, 8); } catch (_) { return ''; }
}

function distMeters(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normalizeCityName(value) {
  return String(value || '')
    .replace(/\s+/g, '')
    .replace(/(?:特别行政区|自治州|地区|盟|市)$/, '');
}

function formatRecommendDistance(distanceM) {
  const meters = Math.max(0, Number(distanceM) || 0);
  if (meters >= 1000) return `${(meters / 1000).toFixed(meters >= 10000 ? 0 : 1)} 公里`;
  return `${Math.round(meters)} 米`;
}

function recommendTravelMode(options = {}) {
  const distanceM = Number(options.distanceM);
  const distanceReady = Number.isFinite(distanceM) && distanceM >= 0;
  const preferred = navigationModeForTransport(options.preferredTransport || '');
  const from = normalizeCityName(options.fromCity);
  const to = normalizeCityName(options.toCity);
  const crossCity = Boolean(from && to && from !== to);
  const fallbackMode = ['walking', 'biking', 'transit', 'subway', 'driving', 'rail', 'flight']
    .includes(options.fallbackMode) ? options.fallbackMode : 'transit';
  if (!distanceReady) {
    return {
      mode: fallbackMode,
      label: MODE_LABELS[fallbackMode] || fallbackMode,
      reason: String(options.fallbackReason || '尚未取得当前位置，先按行程顺序推荐'),
      source: 'itinerary',
    };
  }
  const distanceText = formatRecommendDistance(distanceM);
  if (preferred && (crossCity || distanceM > 60000)) {
    return {
      mode: preferred,
      label: MODE_LABELS[preferred] || preferred,
      distanceM,
      distanceText,
      reason: `距当前位置约 ${distanceText}，优先沿用行程中选择的${MODE_LABELS[preferred] || preferred}`,
      source: 'preference',
    };
  }
  let mode = 'transit';
  let reason = `距当前位置约 ${distanceText}，公共交通更适合城市内中长距离`;
  if (distanceM <= 1500) {
    mode = 'walking';
    reason = `距当前位置约 ${distanceText}，短距离步行更灵活`;
  } else if (distanceM <= 5500) {
    mode = 'biking';
    reason = `距当前位置约 ${distanceText}，短途骑行通常更省时`;
  } else if (distanceM <= 60000) {
    mode = 'transit';
    reason = `距当前位置约 ${distanceText}，公共交通更经济省心`;
  } else if (distanceM <= 1200000) {
    mode = 'rail';
    reason = `距当前位置约 ${distanceText}，跨城出行优先推荐铁路`;
  } else {
    mode = 'flight';
    reason = `距当前位置约 ${distanceText}，长途跨城优先推荐飞机`;
  }
  return {
    mode,
    label: MODE_LABELS[mode] || mode,
    distanceM,
    distanceText,
    reason,
    source: 'location',
  };
}

function renderTravelRecommendation(recommendation) {
  const box = $('mapnav-recommendation');
  if (!box) return;
  if (!recommendation || !MODE_LABELS[recommendation.mode]) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  const mode = recommendation.mode;
  const label = recommendation.label || MODE_LABELS[mode] || mode;
  const reason = recommendation.reason || `建议采用${label}前往`;
  box.className = `mapnav-recommendation mode-${mode}`;
  box.dataset.mode = mode;
  box.innerHTML = `<b><i></i>智能推荐 · ${escapeHtml(label)}</b><span>${escapeHtml(reason)}</span>`;
}

function applyTravelRecommendation(recommendation, options = {}) {
  if (!recommendation || !MODE_LABELS[recommendation.mode]) return '';
  const selected = recommendation.mode;
  const select = $('mapnav-mode');
  if (select) select.value = selected;
  mapState.recommendation = { ...recommendation, mode: selected };
  renderTravelRecommendation(mapState.recommendation);
  syncTransitOptions();
  if (options.toastMessage) toast(options.toastMessage);
  return selected;
}

function refreshAutomaticRecommendation() {
  if (!mapState.autoRecommend || !mapState.dest) return mapState.recommendation;
  if (mapState.lat == null || !mapState.point
    || !Number.isFinite(Number(mapState.point.lat)) || !Number.isFinite(Number(mapState.point.lon))) {
    const pending = mapState.pendingRecommendation;
    if (pending) return applyTravelRecommendation(pending);
    return mapState.recommendation;
  }
  const hint = mapState.pendingRecommendation || {};
  const recommendation = recommendTravelMode({
    distanceM: distMeters(mapState.lat, mapState.lon, Number(mapState.point.lat), Number(mapState.point.lon)),
    fromCity: mapState.city,
    toCity: (mapState.dest && mapState.dest.city) || '',
    preferredTransport: mapState.preferredMode,
    fallbackMode: hint.mode || 'transit',
    fallbackReason: hint.reason || '',
  });
  return applyTravelRecommendation(recommendation);
}

function beginAbortableRequest(kind) {
  const active = mapState.abort && mapState.abort[kind];
  if (active && typeof active.abort === 'function') active.abort();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  if (mapState.abort) mapState.abort[kind] = controller;
  return controller;
}

function renderLocText() {
  if (mapState.lat == null) {
    setLocText('尚未定位：点「定位我的位置」即可在地图上标记当前位置。');
    return;
  }
  const where = mapState.addr || `${mapState.lat.toFixed(4)}, ${mapState.lon.toFixed(4)}`;
  setLocText(`当前位置：${where} · 精度 ±${mapState.accuracy || 0} 米 · ${timeText(mapState.at || Date.now())} 更新`);
}

/* ---------- 轻量交互地图（无第三方运行时依赖） ---------- */

function mercatorWorld(lat, lon, zoom) {
  const safeLat = clamp(Number(lat), -85.05112878, 85.05112878);
  const scale = TILE_SIZE * (2 ** zoom);
  const sin = Math.sin(safeLat * Math.PI / 180);
  return {
    x: ((Number(lon) + 180) / 360) * scale,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale,
    size: scale,
  };
}

function worldToLonLat(x, y, zoom) {
  const size = TILE_SIZE * (2 ** zoom);
  const lon = x / size * 360 - 180;
  const n = Math.PI - 2 * Math.PI * y / size;
  const lat = 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lon };
}

function mapSize() {
  const viewport = mapState.mapDom && mapState.mapDom.viewport;
  const width = Number(viewport && viewport.clientWidth) || 360;
  const height = Number(viewport && viewport.clientHeight) || 250;
  return { width, height };
}

function ensureMapDom() {
  const viewport = $('mapnav-map');
  if (!viewport) return null;
  if (mapState.mapDom && mapState.mapDom.viewport === viewport) return mapState.mapDom;
  viewport.innerHTML = `
    <div class="tmap-pane">
      <div class="tmap-tiles" aria-hidden="true"></div>
      <svg class="tmap-route-svg" aria-hidden="true">
        <g class="tmap-transit-layers"></g>
        <g class="tmap-transit-stops"></g>
        <path class="tmap-route-shadow"></path>
        <path class="tmap-route-line"></path>
      </svg>
      <div class="tmap-marker tmap-loc-marker" aria-hidden="true"><i></i><b></b></div>
      <div class="tmap-marker tmap-dest-marker" aria-hidden="true"><i></i></div>
    </div>
    <div class="tmap-empty" aria-hidden="true"><span>定位或输入目的地开始探索</span></div>
    <div class="tmap-vignette" aria-hidden="true"></div>
    <div class="tmap-tile-status" role="status" aria-live="polite">
      <span>正在加载地图…</span>
      <button type="button" title="重新加载地图">重新加载</button>
    </div>`;
  const pane = viewport.querySelector && viewport.querySelector('.tmap-pane');
  const routeSvg = viewport.querySelector && viewport.querySelector('.tmap-route-svg');
  mapState.mapDom = {
    viewport,
    pane,
    tiles: viewport.querySelector && viewport.querySelector('.tmap-tiles'),
    routeSvg,
    transitLayers: viewport.querySelector && viewport.querySelector('.tmap-transit-layers'),
    transitStops: viewport.querySelector && viewport.querySelector('.tmap-transit-stops'),
    routeShadow: viewport.querySelector && viewport.querySelector('.tmap-route-shadow'),
    routeLine: viewport.querySelector && viewport.querySelector('.tmap-route-line'),
    locMarker: viewport.querySelector && viewport.querySelector('.tmap-loc-marker'),
    destMarker: viewport.querySelector && viewport.querySelector('.tmap-dest-marker'),
    empty: viewport.querySelector && viewport.querySelector('.tmap-empty'),
    tileStatus: viewport.querySelector && viewport.querySelector('.tmap-tile-status'),
    tileStatusText: viewport.querySelector && viewport.querySelector('.tmap-tile-status span'),
    tileRetry: viewport.querySelector && viewport.querySelector('.tmap-tile-status button'),
  };
  if (mapState.mapDom.tileRetry) {
    mapState.mapDom.tileRetry.addEventListener('click', () => {
      mapState.mapView.tilesKey = '';
      mapState.mapView.tileGeneration += 1;
      renderBaseMap();
    });
  }
  return mapState.mapDom;
}

function routeCoordinates() {
  const raw = mapState.route && mapState.route.geometry;
  if (!Array.isArray(raw)) return [];
  return raw.filter((pair) => Array.isArray(pair) && pair.length >= 2
    && Number.isFinite(Number(pair[0])) && Number.isFinite(Number(pair[1])))
    .map((pair) => [Number(pair[0]), Number(pair[1])]);
}

function pointOnRoute(progress) {
  const coords = routeCoordinates();
  if (!coords.length) return null;
  if (coords.length === 1) return { lat: coords[0][1], lon: coords[0][0] };
  const lengths = [];
  let total = 0;
  for (let i = 1; i < coords.length; i += 1) {
    const length = distMeters(coords[i - 1][1], coords[i - 1][0], coords[i][1], coords[i][0]);
    lengths.push(length);
    total += length;
  }
  if (!total) return { lat: coords[coords.length - 1][1], lon: coords[coords.length - 1][0] };
  let target = clamp(progress, 0, 1) * total;
  for (let i = 0; i < lengths.length; i += 1) {
    if (target <= lengths[i] || i === lengths.length - 1) {
      const ratio = lengths[i] ? clamp(target / lengths[i], 0, 1) : 1;
      return {
        lat: coords[i][1] + (coords[i + 1][1] - coords[i][1]) * ratio,
        lon: coords[i][0] + (coords[i + 1][0] - coords[i][0]) * ratio,
      };
    }
    target -= lengths[i];
  }
  const last = coords[coords.length - 1];
  return { lat: last[1], lon: last[0] };
}

function currentMarkerPosition() {
  if (mapState.route && mapState.animation.progress > 0) return pointOnRoute(mapState.animation.progress);
  if (mapState.lat != null && mapState.lon != null) return { lat: mapState.lat, lon: mapState.lon };
  return null;
}

function tileMarkup(view, zoom, center, width, height) {
  const count = 2 ** zoom;
  const minX = Math.floor((center.x - width / 2) / TILE_SIZE) - 1;
  const maxX = Math.floor((center.x + width / 2) / TILE_SIZE) + 1;
  const minY = Math.max(0, Math.floor((center.y - height / 2) / TILE_SIZE) - 1);
  const maxY = Math.min(count - 1, Math.floor((center.y + height / 2) / TILE_SIZE) + 1);
  const key = `${zoom}|${minX}|${maxX}|${minY}|${maxY}`;
  if (key === view.tilesKey) return '';
  view.tilesKey = key;
  const images = [];
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const wrappedX = ((x % count) + count) % count;
      images.push(`<img class="tmap-tile" src="/api/map/tile/${zoom}/${wrappedX}/${y}.png" alt="" draggable="false" decoding="async" fetchpriority="high" style="left:${x * TILE_SIZE}px;top:${y * TILE_SIZE}px" />`);
    }
  }
  return images.join('');
}

function setTileState(dom, state, message) {
  const viewport = dom && dom.viewport;
  if (!viewport || !viewport.classList) return;
  viewport.classList.toggle('tiles-loading', state === 'loading');
  viewport.classList.toggle('tiles-ready', state === 'ready');
  viewport.classList.toggle('tiles-error', state === 'error');
  if (dom && dom.tileStatusText && message) dom.tileStatusText.textContent = message;
}

function bindTileImages(dom) {
  if (!dom || !dom.tiles || typeof dom.tiles.querySelectorAll !== 'function') return;
  const images = Array.from(dom.tiles.querySelectorAll('.tmap-tile'));
  if (!images.length) return;
  const generation = ++mapState.mapView.tileGeneration;
  let loaded = 0;
  let failed = 0;
  setTileState(dom, 'loading', '正在加载地图…');
  const current = () => mapState.mapDom === dom && generation === mapState.mapView.tileGeneration;
  const finishIfSettled = () => {
    if (loaded + failed < images.length) return;
    if (loaded) setTileState(dom, 'ready', '');
    else setTileState(dom, 'error', '地图影像加载失败，请检查网络后重试');
  };
  for (const image of images) {
    image.addEventListener('load', () => {
      if (!current()) return;
      loaded += 1;
      image.classList.remove('is-broken');
      finishIfSettled();
    });
    image.addEventListener('error', () => {
      if (!current()) return;
      if (!image.dataset.directFallback) {
        const match = String(image.src || '').match(/\/api\/map\/tile\/(\d+)\/(\d+)\/(\d+)\.png/);
        if (match) {
          image.dataset.directFallback = '1';
          if (image.classList) image.classList.add('is-fallback');
          image.src = `https://tile.openstreetmap.org/${match[1]}/${match[2]}/${match[3]}.png`;
          return;
        }
      }
      if (!image.dataset.retry) {
        image.dataset.retry = '1';
        const base = String(image.src || '').split('?')[0];
        if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
          window.setTimeout(() => {
            if (!current()) return;
            image.src = `${base}?retry=1`;
          }, 180);
        }
        return;
      }
      failed += 1;
      image.classList.add('is-broken');
      finishIfSettled();
    });
  }
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    window.setTimeout(() => {
      if (!current()) return;
      if (loaded) setTileState(dom, 'ready', '');
      else setTileState(dom, 'error', '地图影像加载较慢，请检查网络后重试');
    }, 12000);
  }
}

function updateRouteProgress() {
  const dom = mapState.mapDom;
  if (!dom || !dom.routeLine) return;
  const progress = clamp(mapState.animation.progress, 0, 1);
  if (mapState.route && Array.isArray(mapState.route.legs) && dom.transitLayers
    && typeof dom.transitLayers.querySelectorAll === 'function') {
    const lines = Array.from(dom.transitLayers.querySelectorAll('.tmap-leg:not(.tmap-leg-shadow)'));
    const shadows = Array.from(dom.transitLayers.querySelectorAll('.tmap-leg-shadow'));
    const count = Math.max(1, lines.length);
    lines.forEach((line, index) => {
      const value = clamp(progress * count - index, 0, 1);
      if (line.style) line.style.strokeDashoffset = String(1 - value);
    });
    shadows.forEach((shadow) => {
      const index = Number(shadow.dataset && shadow.dataset.legIndex) || 0;
      const value = clamp(progress * count - index, 0, 1);
      if (shadow.style) shadow.style.strokeDashoffset = String(1 - value);
    });
    return;
  }
  const dash = String(1 - progress);
  if (dom.routeLine.style) dom.routeLine.style.strokeDashoffset = dash;
  if (dom.routeShadow && dom.routeShadow.style) dom.routeShadow.style.strokeDashoffset = dash;
}

function updateAnimationControls() {
  const hasRoute = routeCoordinates().length >= 2;
  const play = $('mapnav-play');
  if (play) {
    play.disabled = !hasRoute;
    const title = mapState.animation.playing ? '暂停' : (mapState.animation.progress >= 1 ? '重播' : '播放路线演示');
    play.title = title;
    if (play.setAttribute) play.setAttribute('aria-label', title);
    play.textContent = mapState.animation.playing ? 'Ⅱ' : (mapState.animation.progress >= 1 ? '↻' : '▶');
  }
  const label = $('mapnav-sim-label');
  if (label) {
    label.textContent = hasRoute ? (mapState.animation.playing ? '路线演示中' : '路线演示') : '等待路线';
  }
}

function coordinatePath(coords, zoom) {
  return (coords || []).map((pair, index) => {
    const point = mercatorWorld(pair[1], pair[0], zoom);
    return `${index ? 'L' : 'M'}${point.x.toFixed(2)} ${point.y.toFixed(2)}`;
  }).join(' ');
}

function setSvgPath(pathElement, d) {
  if (!pathElement || !pathElement.setAttribute) return;
  pathElement.setAttribute('d', d || '');
  if (d) pathElement.setAttribute('pathLength', '1');
}

function renderTransitGeometry(dom, zoom) {
  if (!dom || !dom.transitLayers) return false;
  const legs = mapState.route && Array.isArray(mapState.route.legs) ? mapState.route.legs : null;
  if (!Array.isArray(legs) || !legs.length) {
    dom.transitLayers.innerHTML = '';
    if (dom.transitStops) dom.transitStops.innerHTML = '';
    if (dom.routeSvg && dom.routeSvg.classList) dom.routeSvg.classList.remove('is-transit');
    return false;
  }
  const paths = [];
  const stops = [];
  const seenStops = new Set();
  legs.forEach((leg, index) => {
    const d = coordinatePath(leg.geometry, zoom);
    if (!d) return;
    const kind = String(leg.kind || 'bus').replace(/[^a-z]/g, '');
    paths.push(`<path class="tmap-leg-shadow" data-leg-index="${index}" d="${d}" pathLength="1"></path>`);
    paths.push(`<path class="tmap-leg tmap-leg-${kind}${leg.geometryApproximate ? ' is-approximate' : ''}" data-leg-index="${index}" d="${d}" pathLength="1"></path>`);
    for (const stop of [leg.departureStop, leg.arrivalStop]) {
      if (!stop || !stop.location) continue;
      const key = `${Number(stop.location.lat).toFixed(5)},${Number(stop.location.lon).toFixed(5)}`;
      if (seenStops.has(key)) continue;
      seenStops.add(key);
      const point = mercatorWorld(stop.location.lat, stop.location.lon, zoom);
      stops.push(`<circle class="tmap-stop tmap-stop-${kind}" cx="${point.x.toFixed(2)}" cy="${point.y.toFixed(2)}" r="${leg.kind === 'rail' ? 5 : 4}"></circle>`);
    }
  });
  dom.transitLayers.innerHTML = paths.join('');
  if (dom.transitStops) dom.transitStops.innerHTML = stops.join('');
  if (dom.routeSvg && dom.routeSvg.classList) dom.routeSvg.classList.add('is-transit');
  return true;
}

function renderBaseMap() {
  const dom = ensureMapDom();
  if (!dom) return;
  const view = mapState.mapView;
  const zoom = clamp(Math.round(view.zoom), MAP_MIN_ZOOM, MAP_MAX_ZOOM);
  const center = mercatorWorld(view.lat, view.lon, zoom);
  const { width, height } = mapSize();
  const newTiles = dom.tiles ? tileMarkup(view, zoom, center, width, height) : '';
  if (dom.tiles && newTiles) {
    dom.tiles.innerHTML = newTiles;
    bindTileImages(dom);
  }
  if (dom.pane && dom.pane.style) {
    dom.pane.style.width = `${center.size}px`;
    dom.pane.style.height = `${center.size}px`;
    dom.pane.style.transform = `translate(${width / 2 - center.x}px, ${height / 2 - center.y}px)`;
  }
  if (dom.routeSvg) {
    if (dom.routeSvg.setAttribute) {
      dom.routeSvg.setAttribute('viewBox', `0 0 ${center.size} ${center.size}`);
      dom.routeSvg.setAttribute('width', String(center.size));
      dom.routeSvg.setAttribute('height', String(center.size));
    }
    const transitRendered = renderTransitGeometry(dom, zoom);
    const d = transitRendered ? '' : coordinatePath(routeCoordinates(), zoom);
    setSvgPath(dom.routeLine, d);
    setSvgPath(dom.routeShadow, d);
  }

  const location = currentMarkerPosition();
  if (location && dom.locMarker) {
    const point = mercatorWorld(location.lat, location.lon, zoom);
    if (dom.locMarker.style) {
      dom.locMarker.style.left = `${point.x}px`;
      dom.locMarker.style.top = `${point.y}px`;
      dom.locMarker.style.display = 'block';
    }
  } else if (dom.locMarker && dom.locMarker.style) {
    dom.locMarker.style.display = 'none';
  }
  if (mapState.point && dom.destMarker) {
    const point = mercatorWorld(mapState.point.lat, mapState.point.lon, zoom);
    if (dom.destMarker.style) {
      dom.destMarker.style.left = `${point.x}px`;
      dom.destMarker.style.top = `${point.y}px`;
      dom.destMarker.style.display = 'block';
    }
  } else if (dom.destMarker && dom.destMarker.style) {
    dom.destMarker.style.display = 'none';
  }
  if (dom.viewport) dom.viewport.classList.toggle('is-ready', Boolean(location || mapState.point || mapState.route));
  updateRouteProgress();
  updateAnimationControls();
  view.ready = true;
}

function setMapView(lat, lon, zoom, follow) {
  mapState.mapView.lat = clamp(Number(lat), -85, 85);
  mapState.mapView.lon = clamp(Number(lon), -180, 180);
  if (zoom != null) mapState.mapView.zoom = clamp(Number(zoom), MAP_MIN_ZOOM, MAP_MAX_ZOOM);
  if (follow !== undefined) mapState.mapView.followLocation = Boolean(follow);
  renderBaseMap();
}

function focusDestination() {
  if (!mapState.point) return;
  setMapView(mapState.point.lat, mapState.point.lon, 15, false);
}

function fitRoute() {
  const coords = routeCoordinates();
  if (coords.length < 2) return;
  const latitudes = coords.map((pair) => pair[1]);
  const longitudes = coords.map((pair) => pair[0]);
  const minLat = Math.min(...latitudes); const maxLat = Math.max(...latitudes);
  const minLon = Math.min(...longitudes); const maxLon = Math.max(...longitudes);
  const centerLat = (minLat + maxLat) / 2;
  const centerLon = (minLon + maxLon) / 2;
  const { width, height } = mapSize();
  let fitZoom = MAP_MIN_ZOOM;
  for (let zoom = 17; zoom >= MAP_MIN_ZOOM; zoom -= 1) {
    const p1 = mercatorWorld(maxLat, minLon, zoom);
    const p2 = mercatorWorld(minLat, maxLon, zoom);
    if (Math.abs(p2.x - p1.x) <= Math.max(120, width - 76)
      && Math.abs(p2.y - p1.y) <= Math.max(130, height - 74)) {
      fitZoom = zoom;
      break;
    }
  }
  setMapView(centerLat, centerLon, fitZoom, true);
}

function recenterMap() {
  mapState.mapView.followLocation = true;
  if (routeCoordinates().length >= 2) fitRoute();
  else if (mapState.point) focusDestination();
  else if (mapState.lat != null) setMapView(mapState.lat, mapState.lon, 16, true);
  else setMapView(34.7, 108.9, 4, true);
}

function setAnimationProgress(value) {
  mapState.animation.progress = clamp(Number(value) || 0, 0, 1);
  renderBaseMap();
}

function stopRouteAnimation() {
  mapState.animation.playing = false;
  if (mapState.animation.raf != null && typeof window !== 'undefined' && window.cancelAnimationFrame) {
    window.cancelAnimationFrame(mapState.animation.raf);
  }
  mapState.animation.raf = null;
  mapState.animation.lastTs = null;
  updateAnimationControls();
}

function startRouteAnimation(restart = false) {
  const raf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame.bind(window) : null;
  const reduceMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!raf || reduceMotion || routeCoordinates().length < 2) {
    setAnimationProgress(1);
    mapState.animation.playing = false;
    updateAnimationControls();
    return;
  }
  stopRouteAnimation();
  if (restart || mapState.animation.progress >= 1) setAnimationProgress(0);
  mapState.animation.playing = true;
  mapState.animation.duration = clamp((Number(mapState.route && mapState.route.duration) || 600) * 18, 9000, 18000);
  mapState.animation.lastTs = null;
  updateAnimationControls();
  const tick = (timestamp) => {
    if (!mapState.animation.playing) return;
    const ts = Number(timestamp) || Date.now();
    if (mapState.animation.lastTs == null) mapState.animation.lastTs = ts;
    const elapsed = Math.max(0, ts - mapState.animation.lastTs);
    mapState.animation.lastTs = ts;
    const next = Math.min(1, mapState.animation.progress + elapsed / mapState.animation.duration);
    setAnimationProgress(next);
    if (next >= 1) {
      mapState.animation.playing = false;
      mapState.animation.raf = null;
      mapState.animation.lastTs = null;
      updateAnimationControls();
      return;
    }
    mapState.animation.raf = raf(tick);
  };
  mapState.animation.raf = raf(tick);
}

function toggleRouteAnimation() {
  if (!routeCoordinates().length) return;
  if (mapState.animation.playing) stopRouteAnimation();
  else startRouteAnimation(mapState.animation.progress >= 1);
}

function bindMapGestures(viewport) {
  if (!viewport || typeof viewport.addEventListener !== 'function') return;
  viewport.addEventListener('pointerdown', (event) => {
    if (event.button != null && event.button !== 0) return;
    const zoom = Math.round(mapState.mapView.zoom);
    const start = mercatorWorld(mapState.mapView.lat, mapState.mapView.lon, zoom);
    mapState.mapView.drag = {
      pointerId: event.pointerId, startX: Number(event.clientX) || 0, startY: Number(event.clientY) || 0,
      centerX: start.x, centerY: start.y, zoom,
    };
    if (viewport.setPointerCapture && event.pointerId != null) {
      try { viewport.setPointerCapture(event.pointerId); } catch (_) { /* 忽略不支持捕获的浏览器 */ }
    }
    viewport.classList.add('is-dragging');
  });
  viewport.addEventListener('pointermove', (event) => {
    const drag = mapState.mapView.drag;
    if (!drag) return;
    const dx = (Number(event.clientX) || 0) - drag.startX;
    const dy = (Number(event.clientY) || 0) - drag.startY;
    const point = worldToLonLat(drag.centerX - dx, drag.centerY - dy, drag.zoom);
    mapState.mapView.lat = point.lat;
    mapState.mapView.lon = point.lon;
    mapState.mapView.followLocation = false;
    renderBaseMap();
  });
  const endDrag = () => {
    mapState.mapView.drag = null;
    viewport.classList.remove('is-dragging');
  };
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);
  viewport.addEventListener('wheel', (event) => {
    if (event.preventDefault) event.preventDefault();
    const delta = (Number(event.deltaY) || 0) > 0 ? -1 : 1;
    setMapView(mapState.mapView.lat, mapState.mapView.lon,
      clamp(Math.round(mapState.mapView.zoom) + delta, MAP_MIN_ZOOM, MAP_MAX_ZOOM), mapState.mapView.followLocation);
  }, { passive: false });
  viewport.addEventListener('dblclick', () => {
    setMapView(mapState.mapView.lat, mapState.mapView.lon,
      clamp(Math.round(mapState.mapView.zoom) + 1, MAP_MIN_ZOOM, MAP_MAX_ZOOM), mapState.mapView.followLocation);
  });
}

/* ---------- 实时定位（浏览器 Geolocation，watchPosition 持续更新） ---------- */

async function refreshReverse() {
  const seq = ++mapState.revSeq;
  const controller = beginAbortableRequest('reverse');
  try {
    const r = await fetch(`/api/map/reverse?lat=${encodeURIComponent(mapState.lat)}&lon=${encodeURIComponent(mapState.lon)}`, controller ? { signal: controller.signal } : undefined);
    const data = await r.json();
    if (seq !== mapState.revSeq || !data || data.ok === false) return;
    mapState.addr = data.displayName || data.name || '';
    mapState.city = data.city || data.name || '';
    renderLocText();
  } catch (error) {
    if (!error || error.name !== 'AbortError') { /* 逆地理失败不阻塞定位 */ }
  }
}

function handlePosition(pos) {
  if (!pos || !pos.coords) return;
  const lat = Number(pos.coords.latitude);
  const lon = Number(pos.coords.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
  const accuracy = Math.round(Number(pos.coords.accuracy) || 0);
  const moved = mapState.lat == null ? Infinity : distMeters(mapState.lat, mapState.lon, lat, lon);
  mapState.lat = lat;
  mapState.lon = lon;
  mapState.accuracy = accuracy;
  mapState.at = Date.now();
  mapState.locating = false;
  setStatus('已定位');
  renderLocText();
  if (!mapState.route && mapState.mapView.followLocation) {
    setMapView(lat, lon, mapState.mapView.zoom < 12 ? 16 : mapState.mapView.zoom, true);
  } else {
    renderBaseMap();
  }
  if (moved >= 100 || !mapState.addr) refreshReverse();
  if (mapState.pendingRoute && mapState.dest) {
    mapState.pendingRoute = false;
    refreshAutomaticRecommendation();
    requestRoute();
  }
}

function handleGeoError(err) {
  mapState.locating = false;
  const code = err && err.code;
  if (code === 1) {
    setStatus('定位被拒绝');
    setLocText('定位被拒绝：请点浏览器地址栏的权限图标，允许本页使用位置后再试。');
  } else if (code === 2) {
    setStatus('无法定位');
    setLocText('无法获取位置：设备没有可用的定位来源，请检查系统定位服务。');
  } else if (code === 3) {
    setStatus('定位超时');
    setLocText('定位超时：请重试，或到室外、窗边再试。');
  } else {
    setStatus('定位失败');
    setLocText(`定位失败：${(err && err.message) || '未知错误'}`);
  }
  renderBaseMap();
}

function startGeolocation(manual) {
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    setStatus('不支持定位');
    setLocText('当前浏览器不支持定位，请使用 localhost 或 HTTPS 环境。');
    return;
  }
  if (mapState.watchId != null) {
    if (manual) toast('正在持续定位中…');
    return;
  }
  mapState.locating = true;
  setStatus('定位中…');
  try {
    mapState.watchId = navigator.geolocation.watchPosition(handlePosition, handleGeoError, {
      enableHighAccuracy: true, timeout: 12000, maximumAge: 20000,
    });
  } catch (e) {
    mapState.locating = false;
    setStatus('定位失败');
    setLocText(`定位失败：${e.message}`);
  }
}

/* ---------- 路径规划与路线演示 ---------- */

function transitDurationText(seconds) {
  const n = Math.max(1, Math.round(Number(seconds) || 0) / 60);
  if (n >= 60) return `${Math.floor(n / 60)} 小时 ${Math.round(n % 60)} 分钟`;
  return `${Math.max(1, Math.round(n))} 分钟`;
}

function transitDistanceText(meters) {
  const n = Math.max(0, Number(meters) || 0);
  return n >= 1000 ? `${(n / 1000).toFixed(1)} 公里` : `${Math.round(n)} 米`;
}

function transitLegHtml(leg, index) {
  if (!leg) return '';
  const kind = String(leg.kind || 'bus').replace(/[^a-z]/g, '');
  if (kind === 'walk') {
    const instruction = (leg.instructions || []).slice(0, 2).map(escapeHtml).join('；');
    return `
      <div class="transit-leg transit-leg-walk">
        <span class="transit-leg-node"><i>步</i></span>
        <div class="transit-leg-body">
          <div class="transit-leg-title"><b>步行</b><span>${escapeHtml(transitDistanceText(leg.distance))} · ${escapeHtml(transitDurationText(leg.duration))}</span></div>
          ${instruction ? `<p>${instruction}</p>` : '<p>步行前往下一站</p>'}
        </div>
      </div>`;
  }
  const typeLabel = leg.typeLabel || ({ subway: '地铁', rail: '火车', ferry: '轮渡', bus: '公交' }[kind] || '公交');
  const line = leg.line || leg.title || '';
  const direction = leg.directionText || (leg.direction ? `开往 ${leg.direction}` : '');
  const departure = leg.departureStop && leg.departureStop.name ? leg.departureStop.name : '上车站';
  const arrival = leg.arrivalStop && leg.arrivalStop.name ? leg.arrivalStop.name : '下车站';
  const meta = [];
  if (leg.stopCount) meta.push(`${leg.stopCount} 站`);
  if (leg.duration) meta.push(transitDurationText(leg.duration));
  if (leg.kind === 'rail' && (leg.scheduledStart || leg.scheduledEnd)) {
    meta.push(`${leg.scheduledStart || '--:--'} 发 · ${leg.scheduledEnd || '--:--'} 到`);
  } else if (leg.scheduledStart || leg.scheduledEnd) {
    meta.push(`本站首末班 ${leg.scheduledStart || '--:--'}–${leg.scheduledEnd || '--:--'}`);
  }
  if (Array.isArray(leg.fareOptions) && leg.fareOptions.length) {
    meta.push(`${leg.fareOptions[0].name} ¥${leg.fareOptions[0].amount} 起`);
  }
  if (leg.geometryApproximate) meta.push('铁路走向按经停站示意');
  const alternatives = Array.isArray(leg.alternatives) && leg.alternatives.length
    ? `<details class="transit-leg-alternatives"><summary>其他可选（${leg.alternatives.length}）</summary><p>${leg.alternatives.map(escapeHtml).join(' · ')}</p></details>`
    : '';
  return `
    <div class="transit-leg transit-leg-${escapeHtml(kind)}">
      <span class="transit-leg-node"><i>${escapeHtml(typeLabel.slice(0, 1))}</i></span>
      <div class="transit-leg-body">
        <div class="transit-leg-title">
          <span class="transit-line-badge transit-line-${escapeHtml(kind)}">${escapeHtml(typeLabel)}</span>
          <b>${escapeHtml(line)}</b>
          ${direction ? `<small>${escapeHtml(direction)}</small>` : ''}
        </div>
        <div class="transit-stop-flow">
          <span>${escapeHtml(departure)}</span><i>→</i><span>${escapeHtml(arrival)}</span>
        </div>
        <div class="transit-leg-meta">${meta.map((item) => `<span>${escapeHtml(item)}</span>`).join('')}</div>
        ${alternatives}
      </div>
    </div>`;
}

function ticketFareHtml(ticket) {
  const fares = Array.isArray(ticket && ticket.fareOptions) ? ticket.fareOptions : [];
  if (!fares.length) return '<span class="ticket-fare is-muted">参考票价以购票页为准</span>';
  return fares.slice(0, 4).map((fare) => {
    const range = fare && fare.amountMin != null && fare.amountMax != null
      ? `¥${fare.amountMin}–${fare.amountMax}`
      : (fare && fare.amount > 0 ? `¥${fare.amount}` : '待查询');
    return `<span class="ticket-fare${fare && fare.estimated ? ' is-estimate' : ''}"><small>${escapeHtml(fare && fare.name || '参考价')}</small><b>${escapeHtml(range)}</b></span>`;
  }).join('');
}

function ticketCardHtml(ticket) {
  if (!ticket) return '';
  const kind = String(ticket.kind || 'rail').replace(/[^a-z]/g, '');
  const links = (ticket.purchaseLinks || []).map((link) => `
    <a class="ticket-buy-link" href="${escapeHtml(safeUrl(link.url || '#'))}" target="_blank" rel="noopener">
      ${escapeHtml(link.label || '去购票')}<span>↗</span>
    </a>`).join('');
  const timeRange = ticket.departTime || ticket.arriveTime
    ? `<div class="ticket-times"><strong>${escapeHtml(ticket.departTime || '--:--')}</strong><i></i><strong>${escapeHtml(ticket.arriveTime || '--:--')}</strong></div>`
    : `<div class="ticket-times is-query"><strong>选择日期</strong><i></i><strong>查看航班</strong></div>`;
  return `
    <article class="ticket-card ticket-${escapeHtml(kind)}">
      <div class="ticket-stub">
        <span class="ticket-kind">${escapeHtml(ticket.typeLabel || '票务')}</span>
        <b>${escapeHtml(ticket.code || ticket.title || '班次')}</b>
        <small>${escapeHtml(ticket.date || '')}</small>
      </div>
      <div class="ticket-main">
        <div class="ticket-route">
          <span>${escapeHtml(ticket.from || '出发地')}</span>
          ${timeRange}
          <span>${escapeHtml(ticket.to || '目的地')}</span>
        </div>
        <div class="ticket-fares">${ticketFareHtml(ticket)}</div>
        ${ticket.durationText ? `<div class="ticket-duration">预计 ${escapeHtml(ticket.durationText)}</div>` : ''}
      </div>
      <div class="ticket-foot">
        <span class="ticket-availability">${escapeHtml(ticket.availabilityText || '实时余票与最终价格以购票平台为准')}</span>
        <div class="ticket-buy">${links || '<span class="ticket-fare is-muted">暂无购票链接</span>'}</div>
      </div>
    </article>`;
}

function ticketCardsHtml(plan) {
  const tickets = Array.isArray(plan && plan.tickets) ? plan.tickets : [];
  if (!tickets.length) return '';
  return `
    <div class="ticket-section">
      <div class="ticket-section-head">
        <span>车次 / 航班与参考票价</span>
        <small>仅作查询参考，不展示虚构余票</small>
      </div>
      <div class="ticket-list">${tickets.map(ticketCardHtml).join('')}</div>
    </div>`;
}

function bindTransitPlanEvents() {
  const box = $('mapnav-result');
  if (!box || typeof box.querySelectorAll !== 'function') return;
  box.querySelectorAll('[data-transit-plan]').forEach((button) => {
    button.addEventListener('click', () => selectTransitPlan(Number(button.dataset && button.dataset.transitPlan)));
  });
}

function renderTransitRoutes(data) {
  const plans = Array.isArray(data && data.plans) ? data.plans : [];
  const mode = data && data.mode || 'transit';
  if (!plans.length) {
    setResultHtml(`
      <div class="mapnav-route mapnav-transit-empty">
        <span class="mapnav-eyebrow">${mode === 'rail' ? 'RAIL UNAVAILABLE' : (mode === 'flight' ? 'FLIGHT SEARCH' : 'TRANSIT UNAVAILABLE')}</span>
        <b>${mode === 'rail' ? '暂未找到铁路班次' : (mode === 'flight' ? '航班查询入口暂不可用' : '暂未找到合适的公共交通方案')}</b>
        <p>${escapeHtml((data && data.message) || '请调整出发时间、方案偏好或目的地后重试。')}</p>
      </div>`);
    return;
  }
  const selected = clamp(Number(mapState.transitSelected) || 0, 0, plans.length - 1);
  mapState.transitSelected = selected;
  const plan = plans[selected];
  const isFlightMode = mode === 'flight';
  const cards = plans.map((item, index) => {
    const rideLegs = (item.legs || []).filter((leg) => !['walk'].includes(leg.kind));
    const chips = rideLegs.slice(0, 4).map((leg) => `
      <span class="transit-chip transit-chip-${escapeHtml(String(leg.kind || 'bus').replace(/[^a-z]/g, ''))}">
        ${escapeHtml(leg.line || leg.title || leg.typeLabel || '公交')}
      </span>`).join('');
    const cost = item.costText || '票价以现场为准';
    const meta = isFlightMode
      ? ['直飞参考', cost, '不含机建与燃油附加费']
      : [
        `换乘 ${Number(item.transfers) || 0} 次`,
        `步行 ${item.walkingDistanceText || transitDistanceText(item.walkingDistance)}`,
        cost,
      ];
    return `
      <button class="transit-plan-card${isFlightMode ? ' is-flight-plan' : ''} ${index === selected ? 'is-selected' : ''}" type="button"
        data-transit-plan="${index}" aria-pressed="${index === selected ? 'true' : 'false'}">
        <span class="transit-plan-index">方案 ${index + 1}</span>
        <span class="transit-plan-main">
          <b>${escapeHtml(item.durationText || transitDurationText(item.duration))}</b>
          <small>${escapeHtml(String(item.arrivalText || '').slice(-5))} 到达</small>
        </span>
        <span class="transit-plan-meta">${meta.map(escapeHtml).join(' · ')}</span>
        ${isFlightMode ? '' : `<span class="transit-plan-route">${chips || '<span class="transit-chip">公共交通</span>'}</span>`}
      </button>`;
  }).join('');
  const legs = (plan.legs || []).map(transitLegHtml).join('');
  const tickets = ticketCardsHtml(plan);
  const eyebrow = { transit: 'TRANSIT PLANS', subway: 'SUBWAY FIRST', rail: 'RAIL TICKETS', flight: 'FLIGHT SEARCH' }[mode] || 'TRANSIT PLANS';
  const arrivalLabel = mode === 'flight' ? '预计飞行' : '预计到达';
  const flightLeg = (plan.legs || []).find((leg) => leg.kind === 'flight') || {};
  const flightFrom = (flightLeg.departureStop && flightLeg.departureStop.name) || '';
  const flightTo = (flightLeg.arrivalStop && flightLeg.arrivalStop.name) || '';
  const queryBadge = `${escapeHtml(data.queryTime ? data.queryTime.label : '')} 出发`;
  if (isFlightMode) {
    setResultHtml(`
      <div class="mapnav-route transit-board transit-board-flight flight-board">
        <div class="transit-board-head flight-board-head">
          <div class="flight-board-copy">
            <span class="mapnav-eyebrow">${eyebrow}</span>
            <b class="flight-board-time">${escapeHtml(plan.durationText || transitDurationText(plan.duration))}<small>飞行参考</small></b>
            ${flightFrom && flightTo ? `
              <span class="flight-board-route">
                <strong>${escapeHtml(flightFrom)}</strong>
                <i aria-hidden="true"><span>✈</span></i>
                <strong>${escapeHtml(flightTo)}</strong>
              </span>` : ''}
          </div>
          <span class="transit-query-badge flight-query-badge">${queryBadge}</span>
        </div>
        ${data.notice ? `<div class="transit-notice">${escapeHtml(data.notice)}</div>` : ''}
        <div class="transit-plan-list flight-plan-list" role="list">${cards}</div>
        <div class="transit-summary-stats flight-summary-stats">
          <span><small>航程参考</small>${escapeHtml(plan.distanceText || transitDistanceText(plan.distance))}</span>
          <span><small>参考预算</small>${escapeHtml(plan.costText || '以购票页为准')}</span>
        </div>
        ${tickets}
        <div class="mapnav-route-actions">
          <span>航线为城市间直线示意 · 可播放地图动画</span>
          <span>航班时刻、票价和余票以购票平台为准</span>
        </div>
        <div class="transit-source-note">${escapeHtml(data.sourceNote || '以下为查询入口，不代表实时航班库存。')}</div>
        <div class="mapnav-attr">购票入口 ${escapeHtml(data.source || '携程 / 去哪儿 / 飞猪')} · 查询于 ${escapeHtml(data.queryTime ? data.queryTime.label : '')}</div>
      </div>`);
    bindTransitPlanEvents();
    return;
  }
  setResultHtml(`
    <div class="mapnav-route transit-board transit-board-${escapeHtml(mode)}">
      <div class="transit-board-head">
        <div>
          <span class="mapnav-eyebrow">${eyebrow}</span>
          <b>${escapeHtml(plan.durationText || transitDurationText(plan.duration))}${mode === 'flight' ? '飞行参考' : '抵达'}</b>
        </div>
        <span class="transit-query-badge">${queryBadge}</span>
      </div>
      ${data.notice ? `<div class="transit-notice">${escapeHtml(data.notice)}</div>` : ''}
      <div class="transit-plan-list" role="list">${cards}</div>
      <div class="transit-selected-head">
        <div><span>方案 ${selected + 1}</span><b>${escapeHtml(plan.title || '公共交通')}</b></div>
        <div class="transit-arrival"><small>${arrivalLabel}</small><strong>${escapeHtml(String(plan.arrivalText || '').slice(-5))}</strong></div>
      </div>
      <div class="transit-summary-stats">
        <span><small>全程</small>${escapeHtml(plan.distanceText || transitDistanceText(plan.distance))}</span>
        <span><small>换乘</small>${Number(plan.transfers) || 0} 次</span>
        <span><small>步行</small>${escapeHtml(plan.walkingDistanceText || transitDistanceText(plan.walkingDistance))}</span>
        <span><small>票价</small>${escapeHtml(plan.costText || '以现场为准')}</span>
      </div>
      ${tickets}
      <div class="transit-timeline" aria-label="公共交通方案明细">${legs}</div>
      <div class="mapnav-route-actions">
        <span>地图显示所选方案 · 可播放路线动画</span>
        <span>路线演示不代表车辆实时位置</span>
      </div>
      <div class="transit-source-note">${escapeHtml(data.sourceNote || '班次、票价和运营时间以运营方当日信息为准。')}</div>
      <div class="mapnav-attr">公共交通数据 © 高德开放平台 · 查询于 ${escapeHtml(data.queryTime ? data.queryTime.label : '')}</div>
    </div>`);
  bindTransitPlanEvents();
}

function renderRoute(data) {
  if (data && ['transit', 'subway', 'rail', 'flight'].includes(data.mode)) {
    renderTransitRoutes(data);
    return;
  }
  mapState.transitData = null;
  const steps = (data.steps || []).map((step) => `<li>${escapeHtml(step.text || '')}</li>`).join('');
  setResultHtml(`
    <div class="mapnav-route">
      <div class="mapnav-route-head">
        <div><span class="mapnav-eyebrow">ROUTE READY</span><b>${escapeHtml(mapState.dest ? mapState.dest.name : '目的地')}</b></div>
        <span class="mapnav-mode-tag">${escapeHtml(MODE_LABELS[data.mode] || data.mode || '')}</span>
      </div>
      <div class="mapnav-route-stats">
        <span class="mapnav-dist"><small>全程</small>${escapeHtml(data.distanceText || '')}</span>
        <span class="mapnav-dur"><small>预计</small>${escapeHtml(data.durationText || '')}</span>
      </div>
      ${steps ? `<details class="mapnav-steps-details"><summary><span>转向提示</span><b>${(data.steps || []).length} 步</b></summary><ol class="mapnav-steps">${steps}</ol></details>` : ''}
      <div class="mapnav-route-actions">
        <a class="mapnav-link" href="${escapeHtml(safeUrl(data.link || '#'))}" target="_blank" rel="noopener">OpenStreetMap 打开路线 ↗</a>
        <span>路线演示非实时逐向播报</span>
      </div>
      <div class="mapnav-attr">路线 © OpenStreetMap 贡献者 · OSRM / FOSSGIS</div>
    </div>`);
}

function applyRouteToMap(data) {
  mapState.route = data;
  if (mapState.point) focusDestination();
  fitRoute();
  mapState.animation.progress = 0;
  renderBaseMap();
  updateAnimationControls();
  startRouteAnimation(true);
}

function selectTransitPlan(index) {
  const data = mapState.transitData;
  const plans = data && Array.isArray(data.plans) ? data.plans : [];
  if (!plans.length) return;
  mapState.transitSelected = clamp(Number(index) || 0, 0, plans.length - 1);
  renderTransitRoutes(data);
  applyRouteToMap({
    ...plans[mapState.transitSelected],
    mode: data.mode || 'transit',
    provider: data.provider,
    source: data.source,
    queryTime: data.queryTime,
    sourceNote: data.sourceNote,
  });
}

async function requestRoute() {
  if (mapState.lat == null || !mapState.point) return;
  const seq = ++mapState.seq;
  const mode = getMode();
  const controller = beginAbortableRequest('route');
  setResultHtml(`<div class="mapnav-loading"><i></i><span>正在绘制${escapeHtml(MODE_LABELS[mode] || '')}路线…</span></div>`);
  try {
    let url = `/api/map/route?from=${mapState.lat},${mapState.lon}&to=${mapState.point.lat},${mapState.point.lon}&mode=${encodeURIComponent(mode)}`;
    if (['transit', 'subway', 'rail'].includes(mode)) {
      const strategy = $('mapnav-transit-strategy');
      const departAt = $('mapnav-depart-at');
      url += `&strategy=${encodeURIComponent((strategy && strategy.value) || '0')}`;
      if (departAt && departAt.value) {
        url += `&departAt=${encodeURIComponent(String(departAt.value).slice(0, 16))}`;
      }
    } else if (mode === 'flight') {
      const departAt = $('mapnav-depart-at');
      if (departAt && departAt.value) {
        url += `&departAt=${encodeURIComponent(String(departAt.value).slice(0, 16))}`;
      }
      const fromName = mapState.city || mapState.addr || '';
      const toName = mapState.dest && (mapState.dest.city || mapState.dest.name) || '';
      url += `&fromName=${encodeURIComponent(fromName)}&toName=${encodeURIComponent(toName)}`;
    }
    const r = await fetch(url, controller ? { signal: controller.signal } : undefined);
    const data = await r.json();
    if (seq !== mapState.seq) return;
    if (!r.ok || data.ok === false) throw new Error(data.error || '路线规划失败');
    if (['transit', 'subway', 'rail', 'flight'].includes(data.mode)) {
      mapState.transitData = data;
      mapState.transitSelected = 0;
      renderTransitRoutes(data);
      if (Array.isArray(data.plans) && data.plans.length) {
        const plan = data.plans[0];
        applyRouteToMap({
          ...plan, mode: data.mode, provider: data.provider, source: data.source,
          queryTime: data.queryTime, sourceNote: data.sourceNote,
        });
      } else {
        mapState.route = null;
        mapState.animation.progress = 0;
        renderBaseMap();
        updateAnimationControls();
      }
    } else {
      renderRoute(data);
      applyRouteToMap(data);
    }
  } catch (e) {
    if (seq !== mapState.seq) return;
    if (e && e.name === 'AbortError') return;
    setResultHtml(`<span class="error-text">路线规划失败：${escapeHtml(e.message)}</span>`);
  }
}

async function startGeocode() {
  const dest = mapState.dest;
  if (!dest) return;
  const seq = ++mapState.seq;
  const controller = beginAbortableRequest('geocode');
  setResultHtml(`<div class="mapnav-loading"><i></i><span>正在定位「${escapeHtml(dest.name)}」…</span></div>`);
  try {
    const r = await fetch(`/api/map/geocode?q=${encodeURIComponent(dest.name)}&city=${encodeURIComponent(dest.city || '')}&limit=1`, controller ? { signal: controller.signal } : undefined);
    const data = await r.json();
    if (seq !== mapState.seq) return;
    if (!r.ok || data.ok === false) throw new Error(data.error || '地点搜索失败');
    const hit = (data.results || [])[0];
    if (!hit) {
      setResultHtml(`<span class="error-text">没有找到「${escapeHtml(dest.name)}」的位置，换个关键词再试试。</span>`);
      return;
    }
    mapState.point = { lat: Number(hit.lat), lon: Number(hit.lon), label: hit.name };
    focusDestination();
    refreshAutomaticRecommendation();
    if (mapState.lat == null) {
      mapState.pendingRoute = true;
      setResultHtml('<div class="mapnav-loading"><i></i><span>已定位目的地，正在获取你的位置…</span></div>');
      startGeolocation(false);
      return;
    }
    await requestRoute();
  } catch (e) {
    if (seq !== mapState.seq) return;
    if (e && e.name === 'AbortError') return;
    setResultHtml(`<span class="error-text">地点搜索失败：${escapeHtml(e.message)}</span>`);
  }
}

/** 点击行程地点或输入目的地后进入地图导航。 */
function navigateToPlace(name, city, options = {}) {
  const placeName = String(name || '').trim();
  if (!placeName) return;
  stopRouteAnimation();
  beginAbortableRequest('route');
  beginAbortableRequest('geocode');
  mapState.dest = { name: placeName, city: String(city || '').trim() };
  mapState.point = null;
  mapState.route = null;
  mapState.transitData = null;
  mapState.transitSelected = 0;
  mapState.animation.progress = 0;
  mapState.autoRecommend = Boolean(options.autoRecommend);
  mapState.preferredMode = navigationModeForTransport(options.preferredTransport || '');
  mapState.modeTouched = false;
  mapState.pendingRecommendation = options.recommendation && MODE_LABELS[options.recommendation.mode]
    ? {
      mode: options.recommendation.mode,
      label: options.recommendation.label || MODE_LABELS[options.recommendation.mode],
      reason: options.recommendation.reason || '按行程顺序推荐',
      source: 'itinerary',
    }
    : null;
  mapState.recommendation = null;
  renderTravelRecommendation(null);
  if (mapState.autoRecommend && mapState.pendingRecommendation) {
    applyTravelRecommendation(mapState.pendingRecommendation);
  } else if (mapState.autoRecommend && mapState.preferredMode) {
    applyTravelRecommendation({
      mode: mapState.preferredMode,
      label: MODE_LABELS[mapState.preferredMode] || mapState.preferredMode,
      reason: `行程已选择${MODE_LABELS[mapState.preferredMode] || '该方式'}，取得当前位置后再校准`,
      source: 'preference',
    });
  }
  const input = $('mapnav-dest-input');
  if (input) input.value = placeName;
  updateAnimationControls();
  renderBaseMap();
  startGeocode();
}

function navigationModeForTransport(value) {
  const text = String(value || '').trim();
  if (Object.prototype.hasOwnProperty.call(MODE_LABELS, text)) return text;
  if (/飞机|航班|机票/.test(text)) return 'flight';
  if (/高铁|动车|火车|列车|铁路/.test(text)) return 'rail';
  if (/地铁/.test(text)) return 'subway';
  if (/公交|大巴|客车|巴士/.test(text)) return 'transit';
  if (/自驾|驾车|开车|打车|出租/.test(text)) return 'driving';
  if (/骑行|自行车|单车|骑车/.test(text)) return 'biking';
  if (/步行|徒步/.test(text)) return 'walking';
  return '';
}

function localDateValue(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function navigationDepartAt(dateValue, timeValue, nowValue) {
  const date = normalizeDateValue(dateValue);
  const time = normalizeTimeValue(timeValue);
  const now = nowValue instanceof Date ? nowValue : new Date();
  if (date && time) return `${date}T${time}`;
  if (date) {
    return `${date}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }
  if (!time) return '';
  const [hour, minute] = time.split(':').map(Number);
  const sinceMidnight = hour * 3600 + minute * 60;
  const nowSeconds = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  const dateValueAfter = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (sinceMidnight <= nowSeconds) dateValueAfter.setDate(dateValueAfter.getDate() + 1);
  return `${localDateValue(dateValueAfter)}T${time}`;
}

/**
 * 用户只说明出行方式、尚未提供票据时，将工作台中的目的地、日期与出发时刻同步到导航模块。
 * 有票据时不自动规划，避免用通用路线覆盖用户已经持有的具体班次。
 */
function syncNavigationFromTrip(context) {
  const source = context && typeof context === 'object' ? context : {};
  const payload = {
    transport: String(source.transport || '').trim(),
    destination: String(source.destination || '').replace(/\s+/g, ' ').trim(),
    startDate: normalizeDateValue(source.startDate || source.date),
    departTime: normalizeTimeValue(source.departTime || source.time),
    ticketCode: String(source.ticketCode || '').trim(),
  };
  if (!mapState.inited) {
    mapState.pendingTripSync = payload;
    return false;
  }
  const mode = navigationModeForTransport(payload.transport);
  if (!payload.destination) {
    mapState.autoPlanKey = '';
    return false;
  }
  const departAt = navigationDepartAt(payload.startDate, payload.departTime);
  const key = [mode || 'auto', payload.destination, departAt].join('|');
  if (payload.ticketCode) {
    mapState.autoPlanKey = `ticket|${key}|${payload.ticketCode}`;
    return false;
  }
  if (mapState.autoPlanKey === key) return false;
  mapState.autoPlanKey = key;

  const modeSelect = $('mapnav-mode');
  if (modeSelect) modeSelect.value = mode;
  const departInput = $('mapnav-depart-at');
  if (departInput) departInput.value = departAt;
  syncTransitOptions();
  navigateToPlace(payload.destination, payload.destination, {
    autoRecommend: true,
    preferredTransport: payload.transport,
  });
  return true;
}

/* ---------- 景点详情、社区影像与本机游客照 ---------- */

function placePhotoKey(name, city) {
  return `${String(city || '').trim()}|${String(name || '').trim()}`;
}

function photoUrl(value) {
  const raw = String(value || '').trim();
  if (/^blob:/i.test(raw)) return raw;
  return safeUrl(raw);
}

function releaseVisitorUrls() {
  mapState.visitorUrls.forEach((url) => {
    try { URL.revokeObjectURL(url); } catch (_) { /* 忽略已释放 URL */ }
  });
  mapState.visitorUrls = [];
}

function visitorPhotoViews(records) {
  const views = [];
  for (const record of records) {
    if (!record || !record.blob) continue;
    try {
      const url = URL.createObjectURL(record.blob);
      mapState.visitorUrls.push(url);
      views.push({
        id: record.id,
        title: '游客照',
        thumbUrl: url,
        url,
        artist: '本机游客',
        license: record.license || '本人拍摄或已获授权',
        source: '本机游客上传',
        sourceKind: 'visitor',
        sourceLabel: '游客照',
        visitor: true,
      });
    } catch (_) { /* 单张本机照片异常不影响其他图片 */ }
  }
  return views;
}

function photoKindLabel(photo) {
  if (photo.sourceKind === 'visitor') return '游客照';
  if (photo.sourceKind === 'wiki') return '百科主图';
  return '社区影像';
}

function photoCredit(photo) {
  if (!photo) return '';
  if (photo.sourceKind === 'visitor') return '本机游客上传 · 已移除 EXIF/GPS 等原始元数据';
  const bits = [photo.artist || photo.source || 'Wikimedia Commons'];
  if (photo.license) bits.push(photo.license);
  return bits.join(' · ');
}

function openPhotoLightbox(photo) {
  if (!photo) return;
  const old = document.getElementById && document.getElementById('photo-lightbox');
  if (old && old.remove) old.remove();
  const box = document.createElement('div');
  box.id = 'photo-lightbox';
  box.className = 'photo-lightbox';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', photo.title || '景点照片');
  box.innerHTML = `
    <button class="photo-lightbox-close" type="button" aria-label="关闭大图">×</button>
    <figure>
      <img src="${escapeHtml(photoUrl(photo.url || photo.thumbUrl))}" alt="${escapeHtml(photo.title || '景点照片')}" />
      <figcaption>${escapeHtml(photoCredit(photo))}</figcaption>
    </figure>`;
  box.addEventListener('click', (event) => {
    if (event.target === box || (event.target && event.target.classList && event.target.classList.contains('photo-lightbox-close'))) {
      box.remove();
    }
  });
  if (document.body && document.body.appendChild) document.body.appendChild(box);
  const close = box.querySelector && box.querySelector('.photo-lightbox-close');
  if (close && close.focus) close.focus();
}

function showPlacePhoto(index) {
  if (!mapState.placeView || !mapState.placeView.photos.length) return;
  const length = mapState.placeView.photos.length;
  mapState.placeView.index = ((Number(index) || 0) % length + length) % length;
  renderPlaceDetail(mapState.placeView.data);
}

function renderPhotoGallery(photos, currentIndex, data) {
  const main = photos[currentIndex];
  if (main) {
    const controls = photos.length > 1
      ? `<button class="pd-arrow pd-prev" type="button" data-photo-step="-1" aria-label="上一张">‹</button>
         <button class="pd-arrow pd-next" type="button" data-photo-step="1" aria-label="下一张">›</button>` : '';
    return `
      <div class="pd-hero" tabindex="0" aria-label="${escapeHtml(data.name)} 图片画廊">
        <img class="pd-main-img" src="${escapeHtml(photoUrl(main.thumbUrl || main.url))}" alt="${escapeHtml(main.title || data.name)}" referrerpolicy="no-referrer" />
        <div class="pd-hero-shade"></div>
        <div class="pd-hero-top">
          <span class="pd-kind ${main.sourceKind === 'visitor' ? 'visitor' : ''}">${escapeHtml(photoKindLabel(main))}</span>
          <span class="pd-counter">${currentIndex + 1} / ${photos.length}</span>
        </div>
        ${controls}
        <button class="pd-expand" type="button" aria-label="全屏查看" data-photo-expand="1">⤢</button>
        ${main.visitor ? `<button class="pd-delete-photo" type="button" data-delete-photo="${escapeHtml(main.id || '')}">删除</button>` : ''}
      </div>`;
  }
  return '<div class="pd-hero pd-nophoto"><div><b>暂无实拍影像</b><span>可添加自己的游客照，图片只保存在本机</span></div></div>';
}

function renderPlaceDetail(data) {
  const box = $('place-detail-box');
  if (!box || !mapState.placeView) return;
  const view = mapState.placeView;
  const photos = view.photos || [];
  const currentIndex = (Number(view.index) || 0) % Math.max(1, photos.length);
  const current = photos[currentIndex];
  const tags = (data.tags || []).map((tag) => `<span class="pd-tag">${escapeHtml(tag)}</span>`).join('');
  const meta = [];
  if (data.area) meta.push(data.area);
  if (data.indoor === true) meta.push('室内');
  if (data.indoor === false) meta.push('户外');
  if (data.duration) meta.push(`建议 ${data.duration} 小时`);
  if (data.ticket != null) meta.push(Number(data.ticket) === 0 ? '免费' : `门票约 ${data.ticket} 元`);
  const thumbs = photos.map((photo, index) => `
    <button class="pd-thumb ${index === currentIndex ? 'active' : ''}" type="button" data-photo-index="${index}" aria-label="查看第 ${index + 1} 张图片">
      <img src="${escapeHtml(photoUrl(photo.thumbUrl || photo.url))}" alt="${escapeHtml(photo.title || data.name)}" loading="lazy" referrerpolicy="no-referrer" />
      ${photo.sourceKind === 'visitor' ? '<i>游客照</i>' : ''}
    </button>`).join('');
  const credit = current ? `
    <details class="pd-photo-credit">
      <summary>图片信息 · ${escapeHtml(photoKindLabel(current))}</summary>
      <p>${escapeHtml(photoCredit(current))}</p>
      ${current.pageUrl ? `<a href="${escapeHtml(safeUrl(current.pageUrl))}" target="_blank" rel="noopener">查看原始来源 ↗</a>` : ''}
    </details>` : '';
  const visitorCount = photos.filter((photo) => photo.sourceKind === 'visitor').length;
  const communityCount = photos.length - visitorCount;
  box.innerHTML = `
    <div class="pd-shell">
      ${renderPhotoGallery(photos, currentIndex, data)}
      <div class="pd-heading">
        <div>
          <span class="pd-eyebrow">DESTINATION STORY</span>
          <div class="pd-title">${escapeHtml(data.name)}${data.city ? `<span class="pd-city">${escapeHtml(data.city)}</span>` : ''}</div>
        </div>
        <span class="pd-photo-total">${photos.length} 张</span>
      </div>
      ${tags ? `<div class="pd-tags">${tags}</div>` : ''}
      ${meta.length ? `<div class="pd-meta">${escapeHtml(meta.join(' · '))}</div>` : ''}
      ${data.intro ? `<p class="pd-intro">${escapeHtml(data.intro)}</p>` : ''}
      ${photos.length ? `<div class="pd-gallery" aria-label="图片缩略图">${thumbs}</div>${credit}` : ''}
      <div class="pd-visitor-module">
        <div class="pd-visitor-head">
          <span class="pd-visitor-icon">◉</span>
          <div>
            <b>游客照</b>
            <p>主动上传的旅行实拍：${visitorCount} 张；公开许可社区影像：${communityCount} 张。</p>
          </div>
        </div>
        <p class="pd-visitor-policy">游客照仅来自用户主动上传。图片在浏览器内重新编码，去除 EXIF、GPS 等元数据后只保存在本机；不会上传服务器。社区影像来自 Wikimedia Commons 等公开许可来源，并保留署名。本站不抓取未授权平台内容。</p>
        <label class="pd-consent"><input id="pd-consent" type="checkbox" /> <span>我确认这是本人拍摄或已获授权，并同意仅在本机展示。</span></label>
        <button id="pd-upload-btn" class="pd-upload-btn" type="button">＋ 添加我的游客照</button>
        <input id="pd-file-input" type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/bmp" hidden />
      </div>
      <div class="pd-links">
        ${data.wikiUrl ? `<a href="${escapeHtml(safeUrl(data.wikiUrl))}" target="_blank" rel="noopener">维基百科词条 ↗</a>` : ''}
        ${data.mapLink ? `<a href="${escapeHtml(safeUrl(data.mapLink))}" target="_blank" rel="noopener">在地图查看 ↗</a>` : ''}
      </div>
      <div class="pd-source">资料来源：${escapeHtml(data.source || 'OpenStreetMap / 维基百科 / Wikimedia Commons')}</div>
    </div>`;

  const hero = box.querySelector && box.querySelector('.pd-hero');
  const mainImage = box.querySelector && box.querySelector('.pd-main-img');
  if (mainImage) mainImage.addEventListener('click', (event) => {
    const action = event.target && event.target.dataset && event.target.dataset.photoExpand;
    if (action || (event.target && event.target.classList && event.target.classList.contains('pd-main-img'))) openPhotoLightbox(current);
  });
  if (hero) hero.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') showPlacePhoto(currentIndex - 1);
    if (event.key === 'ArrowRight') showPlacePhoto(currentIndex + 1);
    if (event.key === 'Enter') openPhotoLightbox(current);
  });
  if (box.querySelectorAll) {
    box.querySelectorAll('.pd-thumb').forEach((button) => {
      button.addEventListener('click', () => showPlacePhoto(Number(button.dataset.photoIndex)));
    });
    box.querySelectorAll('[data-photo-step]').forEach((button) => {
      button.addEventListener('click', (event) => {
        if (event.stopPropagation) event.stopPropagation();
        showPlacePhoto(currentIndex + Number(button.dataset.photoStep));
      });
    });
    box.querySelectorAll('[data-photo-expand]').forEach((button) => {
      button.addEventListener('click', (event) => {
        if (event.stopPropagation) event.stopPropagation();
        openPhotoLightbox(current);
      });
    });
    box.querySelectorAll('[data-delete-photo]').forEach((button) => {
      button.addEventListener('click', async (event) => {
        if (event.stopPropagation) event.stopPropagation();
        const id = button.dataset.deletePhoto;
        if (!id || typeof window === 'undefined' || typeof window.confirm !== 'function') return;
        if (!window.confirm('确定删除这张本机游客照吗？删除后无法恢复。')) return;
        try {
          await deleteVisitorPhoto(id);
          mapState.placeView.photos = mapState.placeView.photos.filter((photo) => photo.id !== id);
          mapState.placeView.index = Math.max(0, Math.min(mapState.placeView.index, mapState.placeView.photos.length - 1));
          renderPlaceDetail(mapState.placeView.data);
          toast('本机游客照已删除');
        } catch (e) {
          toast(`删除失败：${e.message}`);
        }
      });
    });
  }
  const uploadButton = box.querySelector && box.querySelector('#pd-upload-btn');
  const consent = box.querySelector && box.querySelector('#pd-consent');
  const fileInput = box.querySelector && box.querySelector('#pd-file-input');
  if (uploadButton && fileInput) {
    uploadButton.addEventListener('click', () => {
      if (!consent || !consent.checked) {
        toast('请先确认图片为本人拍摄或已获授权');
        return;
      }
      fileInput.click();
    });
  }
  if (fileInput) {
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      uploadButton.disabled = true;
      uploadButton.textContent = '正在处理图片…';
      try {
        const record = await addVisitorPhoto(view.key, file);
        const added = visitorPhotoViews([record])[0];
        if (added) {
          view.photos.unshift(added);
          view.index = 0;
          renderPlaceDetail(view.data);
          toast('游客照已处理后保存在本机');
        }
      } catch (e) {
        uploadButton.disabled = false;
        uploadButton.textContent = '＋ 添加我的游客照';
        toast(`添加失败：${e.message}`);
      }
    });
  }
}

async function openPlaceDetail(name, city) {
  const placeName = String(name || '').trim();
  if (!placeName) return;
  const seq = ++mapState.placeSeq;
  const key = placePhotoKey(placeName, city);
  const hint = $('place-detail-hint');
  if (hint) hint.textContent = placeName;
  const box = $('place-detail-box');
  if (box) box.innerHTML = '<div class="pd-loading"><i></i><span>正在收集景点故事与旅行影像…</span></div>';
  try {
    let coordinateQuery = '';
    if (mapState.dest && mapState.dest.name === placeName && mapState.point) {
      coordinateQuery = `&lat=${encodeURIComponent(mapState.point.lat)}&lon=${encodeURIComponent(mapState.point.lon)}`;
    }
    const [response, localRecords] = await Promise.all([
      fetch(`/api/map/place?name=${encodeURIComponent(placeName)}&city=${encodeURIComponent(city || '')}${coordinateQuery}`),
      listVisitorPhotos(key).catch(() => []),
    ]);
    const data = await response.json();
    if (seq !== mapState.placeSeq) return;
    if (!response.ok || data.ok === false) throw new Error(data.error || '加载失败');
    releaseVisitorUrls();
    const visitorPhotos = visitorPhotoViews(localRecords);
    const communityPhotos = (Array.isArray(data.photos) ? data.photos : []).map((photo) => ({
      ...photo,
      sourceKind: photo.sourceKind || 'community',
      sourceLabel: photo.sourceLabel || '社区影像',
    }));
    mapState.placeView = {
      key, data, photos: visitorPhotos.concat(communityPhotos), index: 0,
    };
    if (hint) hint.textContent = `${mapState.placeView.photos.length} 张影像`;
    renderPlaceDetail(data);
  } catch (e) {
    if (seq !== mapState.placeSeq) return;
    if (box) box.innerHTML = `<span class="error-text">景点详情加载失败：${escapeHtml(e.message)}</span>`;
  }
}

/* ---------- 当前行程目的地实时天气 ---------- */

function normalizeDateValue(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || '').trim());
  return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
}

function normalizeTimeValue(value) {
  const match = /(?:^|[T\s])(\d{1,2}):(\d{2})/.exec(String(value || '').trim());
  if (!match) return '';
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return '';
  return `${String(hour).padStart(2, '0')}:${match[2]}`;
}

function normalizeWeatherArrival(value) {
  if (typeof value === 'string') {
    return { date: normalizeDateValue(value), time: '' };
  }
  const source = value && typeof value === 'object' ? value : {};
  return {
    date: normalizeDateValue(source.date || source.startDate),
    time: normalizeTimeValue(source.time || source.arriveTime),
  };
}

function weatherDateLabel(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  if (!match) return String(value || '日期待定');
  return `${Number(match[2])}月${Number(match[3])}日`;
}

function weatherTempRange(cast) {
  const low = cast && cast.nightTemp != null ? cast.nightTemp : null;
  const high = cast && cast.dayTemp != null ? cast.dayTemp : null;
  if (low == null && high == null) return '';
  return `${low != null ? low : '--'}~${high != null ? high : '--'}°`;
}

function weatherArrivalView(forecast, arrival) {
  if (!forecast.length) return null;
  const exact = arrival.date
    ? forecast.find((item) => normalizeDateValue(item && item.date) === arrival.date)
    : null;
  if (exact) {
    const hour = arrival.time ? Number(arrival.time.slice(0, 2)) : null;
    const isNight = hour != null && (hour >= 18 || hour < 6);
    const weatherText = isNight
      ? (exact.nightWeather || exact.dayWeather)
      : (exact.dayWeather || exact.nightWeather);
    const wind = isNight ? exact.nightWind : exact.dayWind;
    return {
      tone: 'ready',
      label: `${arrival.time ? `到达时 ${arrival.time}` : '到达日'} · ${weatherDateLabel(exact.date)}`,
      value: [weatherText || '天气', weatherTempRange(exact)].filter(Boolean).join(' '),
      detail: [
        arrival.time ? `${isNight ? '夜间' : '白天'}预报` : '到达日预报',
        wind ? `风向 ${wind}` : '',
      ].filter(Boolean).join(' · '),
    };
  }
  if (arrival.date) {
    return {
      tone: 'unavailable',
      label: `到达日 · ${weatherDateLabel(arrival.date)}`,
      value: '暂无逐日预报',
      detail: '高德仅提供未来3天，临近出发再刷新',
    };
  }
  const fallback = forecast[1] || forecast[0];
  return {
    tone: 'ready',
    label: `${forecast[1] ? '明日' : '近期'} · ${weatherDateLabel(fallback.date)}`,
    value: [fallback.dayWeather || fallback.nightWeather || '天气', weatherTempRange(fallback)].filter(Boolean).join(' '),
    detail: '设置行程日期后自动匹配到达日',
  };
}

function hideWeatherArrival() {
  const box = $('weather-arrival');
  const label = $('weather-arrival-label');
  const value = $('weather-arrival-value');
  const detail = $('weather-arrival-detail');
  if (box) {
    box.hidden = true;
    if (box.classList) box.classList.add('hidden');
    if (box.dataset) delete box.dataset.tone;
  }
  if (label) label.textContent = '到达日预测';
  if (value) value.textContent = '等待行程日期';
  if (detail) detail.textContent = '';
}

function renderWeatherArrival(forecast) {
  const box = $('weather-arrival');
  if (!box) return;
  const view = weatherArrivalView(forecast, mapState.weather.arrival || {});
  if (!view) {
    hideWeatherArrival();
    return;
  }
  const label = $('weather-arrival-label');
  const value = $('weather-arrival-value');
  const detail = $('weather-arrival-detail');
  box.hidden = false;
  if (box.classList) box.classList.remove('hidden');
  if (box.dataset) box.dataset.tone = view.tone;
  if (label) label.textContent = view.label;
  if (value) value.textContent = view.value;
  if (detail) detail.textContent = view.detail;
}

function renderWeatherPlaceholder(message) {
  if (typeof document === 'undefined' || !document) return;
  const panel = $('weather-panel');
  const city = $('weather-city');
  const temp = $('weather-temp');
  const today = $('weather-today');
  const desc = $('weather-desc');
  const icon = $('weather-icon');
  if (panel && panel.classList) panel.classList.remove('is-loading', 'is-ready', 'is-error');
  if (city) city.textContent = '目的地天气';
  if (temp) temp.textContent = '--°';
  if (today) today.textContent = '今日 --~--°';
  if (desc) desc.textContent = message || '生成行程后自动更新';
  if (icon) {
    icon.textContent = '◌';
    if (icon.classList) icon.className = 'weather-icon is-unknown';
  }
  hideWeatherArrival();
}

function renderWeather(data) {
  if (typeof document === 'undefined' || !document) return;
  const panel = $('weather-panel');
  const city = $('weather-city');
  const temp = $('weather-temp');
  const today = $('weather-today');
  const desc = $('weather-desc');
  const icon = $('weather-icon');
  if (!data || !data.current) {
    renderWeatherPlaceholder('目的地天气暂不可用');
    return;
  }
  const current = data.current;
  const forecast = Array.isArray(data.forecast) ? data.forecast : [];
  const todayCast = forecast[0];
  const tomorrow = forecast[1];
  const tomorrowText = tomorrow
    ? `明日 ${tomorrow.dayWeather || ''} ${tomorrow.nightTemp != null ? tomorrow.nightTemp : '--'}~${tomorrow.dayTemp != null ? tomorrow.dayTemp : '--'}°`
    : '';
  const wind = [current.windDirection, current.windPower && `${current.windPower}级`].filter(Boolean).join('');
  if (panel && panel.classList) {
    panel.classList.remove('is-loading', 'is-error');
    panel.classList.add('is-ready');
    panel.dataset.weather = current.kind || 'unknown';
  }
  if (city) city.textContent = data.city || '目的地天气';
  if (temp) temp.textContent = current.temperature != null ? `${current.temperature}°` : '--°';
  if (today) {
    const range = weatherTempRange(todayCast);
    today.textContent = range ? `今日 ${range}` : '今日气温待更新';
  }
  if (desc) {
    desc.textContent = [
      current.weatherLabel || current.weather || '',
      wind ? `风 ${wind}` : '',
      tomorrowText,
    ].filter(Boolean).join(' · ');
  }
  if (icon) {
    icon.textContent = current.icon || '◌';
    if (icon.classList) icon.className = `weather-icon is-${String(current.kind || 'unknown').replace(/[^a-z]/g, '')}`;
  }
  renderWeatherArrival(forecast);
}

async function updateWeatherForTrip(cityValue, force = false, arrivalValue) {
  if (typeof document === 'undefined' || !document) return null;
  const city = String(cityValue || '').replace(/\s+/g, ' ').trim();
  if (!city) {
    mapState.weather.seq += 1;
    beginAbortableRequest('weather');
    mapState.weather.city = '';
    mapState.weather.data = null;
    mapState.weather.loading = false;
    mapState.weather.arrival = { date: '', time: '' };
    renderWeatherPlaceholder('生成行程后自动更新');
    return null;
  }
  const cityChanged = mapState.weather.city !== city;
  if (arrivalValue !== undefined) {
    mapState.weather.arrival = normalizeWeatherArrival(arrivalValue);
  } else if (cityChanged) {
    mapState.weather.arrival = { date: '', time: '' };
  }
  if (!force && mapState.weather.city === city && mapState.weather.data
    && Date.now() - mapState.weather.at < 10 * 60 * 1000) {
    renderWeather(mapState.weather.data);
    return mapState.weather.data;
  }
  const seq = ++mapState.weather.seq;
  const controller = beginAbortableRequest('weather');
  mapState.weather.city = city;
  mapState.weather.loading = true;
  const panel = $('weather-panel');
  const desc = $('weather-desc');
  const button = $('weather-refresh');
  if (panel && panel.classList) panel.classList.add('is-loading');
  if (desc) desc.textContent = '正在获取实时天气…';
  if (button) button.disabled = true;
  try {
    const response = await fetch(`/api/map/weather?city=${encodeURIComponent(city)}`, controller ? { signal: controller.signal } : undefined);
    const data = await response.json().catch(() => ({}));
    if (seq !== mapState.weather.seq || typeof document === 'undefined' || !document) return null;
    if (!response.ok || data.ok === false) throw new Error(data.error || '天气获取失败');
    mapState.weather.data = data;
    mapState.weather.at = Date.now();
    mapState.weather.loading = false;
    renderWeather(data);
    return data;
  } catch (error) {
    if (seq !== mapState.weather.seq || typeof document === 'undefined' || !document) return null;
    if (error && error.name === 'AbortError') return null;
    mapState.weather.loading = false;
    const currentPanel = $('weather-panel');
    const currentDesc = $('weather-desc');
    if (currentPanel && currentPanel.classList) currentPanel.classList.add('is-error');
    if (currentDesc) currentDesc.textContent = `天气暂不可用：${error.message}`;
    return null;
  } finally {
    if (seq === mapState.weather.seq && button) button.disabled = false;
  }
}

/* ---------- 初始化 ---------- */

function syncTransitOptions() {
  const box = $('mapnav-transit-options');
  if (!box) return;
  const mode = getMode();
  box.classList.toggle('hidden', !['transit', 'subway', 'rail', 'flight'].includes(mode));
  if (box.dataset) box.dataset.mode = mode;
}

function initMapNav() {
  if (mapState.inited) return;
  mapState.inited = true;

  const locateBtn = $('mapnav-locate');
  if (locateBtn) locateBtn.addEventListener('click', () => {
    mapState.mapView.followLocation = true;
    startGeolocation(true);
  });
  const goBtn = $('mapnav-go');
  if (goBtn) goBtn.addEventListener('click', () => {
    const input = $('mapnav-dest-input');
    const placeName = input ? String(input.value || '').trim() : '';
    if (!placeName) {
      setResultHtml('<span class="muted">先输入目的地，或直接点行程安排里的地点。</span>');
      return;
    }
    navigateToPlace(placeName, '', { autoRecommend: !mapState.modeTouched });
  });
  const input = $('mapnav-dest-input');
  if (input && input.addEventListener) input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      if (event.preventDefault) event.preventDefault();
      const placeName = String(input.value || '').trim();
      if (placeName) navigateToPlace(placeName, '', { autoRecommend: !mapState.modeTouched });
    }
  });
  const select = $('mapnav-mode');
  if (select && select.addEventListener) select.addEventListener('change', () => {
    mapState.modeTouched = true;
    mapState.autoRecommend = false;
    mapState.preferredMode = '';
    mapState.recommendation = null;
    renderTravelRecommendation(null);
    syncTransitOptions();
    if (mapState.point && mapState.lat != null) requestRoute();
  });
  syncTransitOptions();
  const strategy = $('mapnav-transit-strategy');
  if (strategy && strategy.addEventListener) strategy.addEventListener('change', () => {
    if (['transit', 'subway', 'rail'].includes(getMode()) && mapState.point && mapState.lat != null) requestRoute();
  });
  const departAt = $('mapnav-depart-at');
  if (departAt && departAt.addEventListener) departAt.addEventListener('change', () => {
    if (['transit', 'subway', 'rail', 'flight'].includes(getMode())
      && mapState.point && mapState.lat != null) requestRoute();
  });
  const weatherRefresh = $('weather-refresh');
  if (weatherRefresh && weatherRefresh.addEventListener) weatherRefresh.addEventListener('click', () => {
    if (mapState.weather.city) {
      const arrival = mapState.weather.arrival || {};
      updateWeatherForTrip(mapState.weather.city, true, { date: arrival.date || '', time: arrival.time || '' });
    }
  });

  const viewport = $('mapnav-map');
  bindMapGestures(viewport);
  const zoomIn = $('mapnav-zoom-in');
  if (zoomIn) zoomIn.addEventListener('click', () => setMapView(
    mapState.mapView.lat, mapState.mapView.lon,
    clamp(Math.round(mapState.mapView.zoom) + 1, MAP_MIN_ZOOM, MAP_MAX_ZOOM), mapState.mapView.followLocation,
  ));
  const zoomOut = $('mapnav-zoom-out');
  if (zoomOut) zoomOut.addEventListener('click', () => setMapView(
    mapState.mapView.lat, mapState.mapView.lon,
    clamp(Math.round(mapState.mapView.zoom) - 1, MAP_MIN_ZOOM, MAP_MAX_ZOOM), mapState.mapView.followLocation,
  ));
  const recenter = $('mapnav-recenter');
  if (recenter) recenter.addEventListener('click', recenterMap);
  const play = $('mapnav-play');
  if (play) play.addEventListener('click', toggleRouteAnimation);
  const expand = $('mapnav-expand');
  if (expand) expand.addEventListener('click', () => {
    const panel = $('mapnav-panel');
    if (!panel) return;
    const expanded = panel.classList.toggle('is-expanded');
    expand.textContent = expanded ? '×' : '⤢';
    expand.title = expanded ? '收起地图' : '展开地图';
    if (expanded && panel.scrollIntoView) panel.scrollIntoView({ block: 'nearest' });
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(renderBaseMap, 30);
    } else {
      renderBaseMap();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const lightbox = document.getElementById && document.getElementById('photo-lightbox');
    if (lightbox && lightbox.remove) { lightbox.remove(); return; }
    const panel = $('mapnav-panel');
    if (panel && panel.classList.contains('is-expanded')) {
      panel.classList.remove('is-expanded');
      if (expand) { expand.textContent = '⤢'; expand.title = '展开地图'; }
      renderBaseMap();
    }
  });

  ensureMapDom();
  renderBaseMap();
  renderLocText();
  updateAnimationControls();
  startGeolocation(false);
  const pendingTripSync = mapState.pendingTripSync;
  mapState.pendingTripSync = null;
  if (pendingTripSync) syncNavigationFromTrip(pendingTripSync);
}

export {
  initMapNav, navigateToPlace, syncNavigationFromTrip, openPlaceDetail,
  updateWeatherForTrip, refreshNavigationMap, recommendTravelMode, mapState, MODE_LABELS,
};

function refreshNavigationMap() {
  if (typeof document === 'undefined' || !document) return;
  const map = $('mapnav-map');
  if (map) renderBaseMap();
}
