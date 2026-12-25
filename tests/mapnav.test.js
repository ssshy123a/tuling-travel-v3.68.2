// 地图导航 / 景点详情模块回归：参数校验、上游响应归一化、服务端接口与限速缓存
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = path.join(os.tmpdir(), `tuling-mapnav-${process.pid}-${Date.now()}`);
fs.mkdirSync(TMP, { recursive: true });
process.env.ENV_PATH = path.join(TMP, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = TMP;
process.env.DB_PATH = path.join(TMP, 'app.db');
process.env.USE_MOCK = '1';
process.env.MAP_LIMIT_INTERVAL_MS = '1';
process.env.AMAP_WEB_KEY = ['test', 'amap', 'key'].join('-');

const mapnav = require('../server/mapnav');
const { createServer } = require('../server/index');
const db = require('../server/db');

test.after(() => {
  try { db.close(); } catch (_) { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true });
});

const jsonRes = (obj) => ({ ok: true, status: 200, json: async () => obj });

test('参数校验：空关键词 / 非法经纬度应报错', async () => {
  await assert.rejects(() => mapnav.geocode(''), /缺少/);
  await assert.rejects(() => mapnav.reverse('abc', 112), /不合法/);
  await assert.rejects(() => mapnav.route({ from: { lat: 28 }, to: {} }), /不合法/);
  await assert.rejects(() => mapnav.placeDetail(''), /缺少/);
  assert.equal(mapnav.status().enabled, true);
  assert.match(mapnav.status().policy, /1 请求\/秒/);
});

test('geocode：优先解析 Photon / OpenStreetMap 结果并带来源', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  global.fetch = async (url) => {
    const u = decodeURIComponent(String(url)).replace(/\+/g, ' ');
    assert.match(u, /photon\.komoot\.io\/api/);
    assert.match(u, /橘子洲/);
    return jsonRes({ features: [{
      geometry: { coordinates: [112.9561, 28.1897] },
      properties: { name: '橘子洲', city: '长沙市', state: '湖南省', country: '中国', osm_key: 'place', osm_value: 'island' },
    }] });
  };
  try {
    const r = await mapnav.geocode('橘子洲', { city: '长沙' });
    assert.equal(r.ok, true);
    assert.equal(r.count, 1);
    assert.equal(r.results[0].name, '橘子洲');
    assert.equal(r.results[0].lat, 28.1897);
    assert.equal(r.results[0].lon, 112.9561);
    assert.equal(r.source, 'Photon / OpenStreetMap');
  } finally { global.fetch = original; }
});

test('geocode：Photon 不可用时回退 OpenStreetMap Nominatim', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('photon.komoot.io')) throw new Error('离线');
    assert.match(u, /nominatim\.openstreetmap\.org\/search/);
    return jsonRes([{ name: '橘子洲', display_name: '橘子洲, 长沙市, 湖南省', lat: '28.1897', lon: '112.9561', category: 'place', type: 'island' }]);
  };
  try {
    const result = await mapnav.geocode('橘子洲', { city: '长沙' });
    assert.equal(result.results[0].lon, 112.9561);
    assert.equal(result.source, 'OpenStreetMap Nominatim');
  } finally { global.fetch = original; }
});

test('geocode：并发查询同一地点时合并上游请求', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return jsonRes({ features: [{
      geometry: { coordinates: [112.9561, 28.1897] },
      properties: { name: '橘子洲', city: '长沙市', country: '中国' },
    }] });
  };
  try {
    const [left, right] = await Promise.all([
      mapnav.geocode('橘子洲', { city: '长沙' }),
      mapnav.geocode('橘子洲', { city: '长沙' }),
    ]);
    assert.equal(calls, 1, '相同并发请求只应访问上游一次');
    assert.equal(left.results[0].name, '橘子洲');
    assert.equal(right.count, 1);
  } finally { global.fetch = original; }
});

test('reverse：把经纬度转成可读地址', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  global.fetch = async (url) => {
    assert.match(String(url), /photon\.komoot\.io\/reverse/);
    return jsonRes({
      features: [{
        geometry: { coordinates: [112.956, 28.195] },
        properties: { name: '橘洲路', street: '橘洲路', district: '岳麓区', city: '长沙市', state: '湖南省', country: '中国' },
      }],
    });
  };
  try {
    const r = await mapnav.reverse(28.195, 112.956);
    assert.equal(r.ok, true);
    assert.equal(r.city, '长沙市');
    assert.equal(r.road, '橘洲路');
    assert.ok(r.displayName.includes('长沙'));
    assert.equal(r.source, 'Photon / OpenStreetMap');
  } finally { global.fetch = original; }
});

test('route：解析 OSRM 路线（距离、时长、分步与 OSM 链接）', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    assert.match(u, /routing\.openstreetmap\.de\/routed-car\/route\/v1\/driving\//);
    assert.match(u, /112\.9561,28\.1897;112\.9388,28\.2282/);
    assert.match(u, /overview=full/);
    assert.match(u, /geometries=geojson/);
    return jsonRes({
      code: 'Ok',
      routes: [{
        distance: 8277.6, duration: 732.5,
        geometry: { type: 'LineString', coordinates: [[112.9561, 28.1897], [112.948, 28.205], [112.9388, 28.2282]] },
        legs: [{ steps: [
          { distance: 305.2, duration: 60, name: '橘洲路', maneuver: { type: 'depart', modifier: 'right' } },
          { distance: 1618.2, duration: 200, name: '橘洲路', maneuver: { type: 'turn', modifier: 'right' } },
          { distance: 0, duration: 0, name: '', maneuver: { type: 'arrive' } },
        ] }],
      }],
    });
  };
  try {
    const r = await mapnav.route({ from: { lat: 28.1897, lon: 112.9561 }, to: { lat: 28.2282, lon: 112.9388 }, mode: 'driving' });
    assert.equal(r.ok, true);
    assert.equal(r.mode, 'driving');
    assert.equal(r.distanceText, '8.3 公里');
    assert.equal(r.durationText, '12 分钟');
    assert.equal(r.steps.length, 3);
    assert.match(r.steps[0].text, /从起点出发/);
    assert.match(r.steps[1].text, /右转/);
    assert.match(r.steps[2].text, /到达目的地/);
    assert.deepEqual(r.geometry, [[112.9561, 28.1897], [112.948, 28.205], [112.9388, 28.2282]]);
    assert.match(r.link, /openstreetmap\.org\/directions/);
  } finally { global.fetch = original; }
});

test('route(transit)：转换坐标并归一化高德多段公共交通方案', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  let regeoCount = 0;
  let transitUrl = '';
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/v3/geocode/regeo')) {
      regeoCount += 1;
      return jsonRes({
        status: '1',
        regeocode: { addressComponent: { citycode: regeoCount === 1 ? '020' : '028' } },
      });
    }
    if (u.includes('/v3/direction/transit/integrated')) {
      transitUrl = u;
      return jsonRes({
        status: '1',
        route: {
          transits: [{
            cost: '4.5', duration: '7199', distance: '18200', walking_distance: '520',
            segments: [
              {
                walking: {
                  origin: '113.323464,23.106483', destination: '113.330000,23.110000',
                  distance: '520', duration: '420',
                  steps: [{ instruction: '步行至地铁站', polyline: '113.323464,23.106483;113.330000,23.110000' }],
                },
                bus: { buslines: [] }, railway: {},
              },
              {
                walking: {},
                bus: {
                  buslines: [{
                    name: '地铁3号线(天河客运站--海傍)', type: '地铁线路',
                    departure_stop: { name: '广州塔', location: '113.323464 23.106483' },
                    arrival_stop: { name: '天河客运站', location: '113.340000 23.170000' },
                    via_num: '5', distance: '12000', duration: '1200',
                    polyline: '113.323464,23.106483;113.330000,23.120000;113.340000,23.170000',
                    station_start_time: '0612', station_end_time: '2318',
                    via_stops: [
                      { name: '客村', location: '113.325000,23.110000' },
                      { name: '体育西路', location: '113.330000,23.130000' },
                    ],
                  }],
                },
                railway: {},
              },
              { walking: {}, bus: { buslines: [] }, railway: {} },
            ],
          }],
        },
      });
    }
    throw new Error(`unexpected url ${u}`);
  };
  try {
    const r = await mapnav.route({
      from: { lat: 23.106483, lon: 113.323464 },
      to: { lat: 23.126, lon: 113.363 },
      mode: 'transit', strategy: 2, departAt: '2026-12-26T09:30',
    });
    assert.equal(r.ok, true);
    assert.equal(r.mode, 'transit');
    assert.equal(r.provider, 'amap');
    assert.equal(r.source, '高德开放平台');
    assert.equal(r.queryTime.label, '2026-12-26 09:30');
    assert.equal(r.plans.length, 1);
    const plan = r.plans[0];
    assert.equal(plan.durationText, '2 小时 0 分钟');
    assert.equal(plan.distanceText, '18.2 公里');
    assert.equal(plan.walkingDistanceText, '520 米');
    assert.equal(plan.costText, '¥4.50');
    assert.equal(plan.transfers, 0);
    assert.equal(plan.legs.length, 2);
    assert.equal(plan.legs[0].kind, 'walk');
    assert.equal(plan.legs[1].kind, 'subway');
    assert.equal(plan.legs[1].line, '地铁3号线');
    assert.equal(plan.legs[1].direction, '天河客运站--海傍');
    assert.equal(plan.legs[1].directionText, '开往 海傍');
    assert.equal(plan.legs[1].departureStop.name, '广州塔');
    assert.equal(plan.legs[1].arrivalStop.name, '天河客运站');
    assert.equal(plan.legs[1].stopCount, 6);
    assert.equal(plan.legs[1].scheduledStart, '06:12');
    assert.equal(plan.legs[1].scheduledEnd, '23:18');
    assert.equal(plan.legs[1].viaStops.length, 2);
    assert.ok(plan.geometry.length >= 4);
    assert.match(transitUrl, /city=020/);
    assert.match(transitUrl, /cityd=028/);
    assert.match(transitUrl, /strategy=2/);
    assert.match(transitUrl, /date=2026-12-26/);
    assert.match(transitUrl, /time=09%3A30|time=09:30/);
    assert.ok(!JSON.stringify(r).includes('test-amap-key'), '响应不得泄露高德 Key');
    await assert.rejects(
      () => mapnav.route({
        from: { lat: 23.1, lon: 113.3 }, to: { lat: 23.2, lon: 113.4 },
        mode: 'transit', departAt: '2026-02-30T09:30',
      }),
      /不存在/,
    );
  } finally { global.fetch = original; }
});

test('route(rail / subway)：火车方案带车次票价与 12306 入口，地铁模式过滤铁路方案', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  let calls = 0;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/v3/geocode/regeo')) {
      return jsonRes({ status: '1', regeocode: { addressComponent: { citycode: '0512' } } });
    }
    if (u.includes('/v3/direction/transit/integrated')) {
      calls += 1;
      return jsonRes({
        status: '1',
        route: {
          transits: [
            {
              duration: '10800', distance: '1200000', cost: '314',
              segments: [{
                walking: {}, bus: { buslines: [] },
                railway: {
                  trip: 'G1012', type: '高速铁路',
                  departure_stop: { name: '苏州北', location: '120.61,31.42', time: '0800' },
                  arrival_stop: { name: '北京南', location: '116.38,39.86', time: '1100' },
                  time: '10800', distance: '1200000',
                  spaces: [{ code: '火车二等座', cost: '314' }, { code: '火车一等座', cost: '512' }],
                },
              }],
            },
            {
              duration: '2400', distance: '8000', cost: '4',
              segments: [{
                walking: {}, railway: {},
                bus: { buslines: [{
                  name: '地铁2号线(骑河--桑田岛)', type: '地铁线路',
                  departure_stop: { name: '苏州火车站', location: '120.61,31.42' },
                  arrival_stop: { name: '石路', location: '120.59,31.31' },
                  via_num: '2', distance: '8000', duration: '1200',
                  polyline: '120.61,31.42;120.59,31.31',
                }] },
              }],
            },
          ],
        },
      });
    }
    throw new Error(`unexpected url ${u}`);
  };
  try {
    const rail = await mapnav.route({
      from: { lat: 31.42, lon: 120.61 }, to: { lat: 39.86, lon: 116.38 },
      mode: 'rail', departAt: '2026-12-26T07:30',
    });
    assert.equal(rail.mode, 'rail');
    assert.equal(rail.plans.length, 1);
    const ticket = rail.plans[0].tickets[0];
    assert.equal(ticket.code, 'G1012');
    assert.equal(ticket.from, '苏州北');
    assert.equal(ticket.to, '北京南');
    assert.equal(ticket.departTime, '08:00');
    assert.equal(ticket.arriveTime, '11:00');
    assert.equal(ticket.fareOptions[0].amount, 314);
    assert.match(ticket.purchaseLinks[0].url, /12306\.cn/);
    assert.match(ticket.availabilityText, /实时余票/);

    mapnav._clearCache();
    const subway = await mapnav.route({
      from: { lat: 31.42, lon: 120.61 }, to: { lat: 31.31, lon: 120.59 },
      mode: 'subway', departAt: '2026-12-26T09:30',
    });
    assert.equal(subway.mode, 'subway');
    assert.equal(subway.plans.length, 1);
    assert.equal(subway.plans[0].legs.some((leg) => leg.kind === 'rail'), false);
    assert.equal(subway.plans[0].legs.some((leg) => leg.kind === 'subway'), true);
    assert.ok(calls >= 2);
  } finally { global.fetch = original; }
});

test('route(flight)：只提供估算预算与购票平台入口，不伪造航班号或实时余票', async () => {
  mapnav._clearCache();
  const r = await mapnav.route({
    from: { lat: 30.57, lon: 104.06 }, to: { lat: 39.9, lon: 116.4 },
    mode: 'flight', departAt: '2026-12-26T09:30',
    fromName: '成都市', toName: '北京市',
  });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'flight');
  assert.equal(r.plans.length, 1);
  const ticket = r.plans[0].tickets[0];
  assert.equal(ticket.kind, 'air');
  assert.match(ticket.code, /待购票页确认/);
  assert.equal(ticket.fareOptions[0].estimated, true);
  assert.ok(ticket.fareOptions[0].amountMin > 0);
  assert.ok(ticket.fareOptions[0].amountMax > ticket.fareOptions[0].amountMin);
  assert.equal(ticket.purchaseLinks.length, 3);
  assert.match(ticket.purchaseLinks[0].url, /ctrip\.com/);
  assert.match(ticket.availabilityText, /未接入授权航班库存/);
  assert.match(r.sourceNote, /不是实际票面价格/);
});

test('weather：通过高德地理编码获取区域码并归一化实时天气与预报', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  const urls = [];
  global.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u.includes('/v3/geocode/geo')) {
      return jsonRes({
        status: '1',
        geocodes: [{ adcode: '510100', city: '成都市', province: '四川省' }],
      });
    }
    if (u.includes('/v3/weather/weatherInfo')) {
      return jsonRes({
        status: '1',
        lives: [{
          province: '四川', city: '成都市', adcode: '510100',
          weather: '多云', temperature: '0', winddirection: '东北', windpower: '3',
          humidity: '66', reporttime: '2026-12-26 10:20:00',
        }],
        forecasts: [{
          city: '成都市', adcode: '510100',
          casts: [{
            date: '2026-12-26', week: '6', dayweather: '多云', nightweather: '阴',
            daytemp: '0', nighttemp: '-2', daywind: '东', nightwind: '东',
          }],
        }],
      });
    }
    throw new Error(`unexpected url ${u}`);
  };
  try {
    const r = await mapnav.weather('成都');
    assert.equal(r.ok, true);
    assert.equal(r.city, '成都市');
    assert.equal(r.adcode, '510100');
    assert.equal(r.current.weatherLabel, '多云');
    assert.equal(r.current.temperature, 0, '0°C 是有效实时气温，不能被当成空值');
    assert.equal(r.current.humidity, 66);
    assert.equal(r.current.icon, '⛅');
    assert.equal(r.forecast[0].dayTemp, 0, '0°C 是有效最高气温');
    assert.equal(r.forecast[0].nightTemp, -2);
    assert.ok(urls.some((url) => url.includes('/v3/geocode/geo')));
    assert.ok(urls.some((url) => url.includes('/v3/weather/weatherInfo')));
    assert.ok(!JSON.stringify(r).includes('test-amap-key'));
  } finally { global.fetch = original; }
});

test('placeDetail：合并种子信息 + 维基简介 + Wikimedia 照片（含许可）', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('zh.wikipedia.org/api/rest_v1/page/summary')) {
      return jsonRes({
        title: '橘子洲', extract: '橘子洲坐落在湖南省长沙市岳麓区湘江中央。', type: 'standard',
        thumbnail: { source: 'https://thumb.wikimedia.org/x.jpg' },
        content_urls: { desktop: { page: 'https://zh.wikipedia.org/wiki/橘子洲' } },
      });
    }
    if (u.includes('commons.wikimedia.org/w/api.php')) {
      return jsonRes({ query: { pages: { 1: {
        title: 'File:橘子洲 1.jpg',
        imageinfo: [{ mime: 'image/jpeg', width: 1600, height: 1000, thumburl: 'https://thumb.wikimedia.org/a.jpg', url: 'https://upload.wikimedia.org/a.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:橘子洲_1.jpg', extmetadata: { LicenseShortName: { value: 'CC BY-SA 4.0' }, Artist: { value: '<a href="x">维基小霸王</a>' } } }],
      } } } });
    }
    throw new Error(`unexpected url ${u}`);
  };
  try {
    const d = await mapnav.placeDetail('橘子洲', '长沙');
    assert.equal(d.ok, true);
    assert.equal(d.name, '橘子洲');
    assert.equal(d.city, '长沙');
    assert.equal(d.ticket, 0);
    assert.equal(d.duration, 2.5);
    assert.match(d.intro, /湘江中央/);
    assert.equal(d.photos.length, 1);
    assert.equal(d.photos[0].license, 'CC BY-SA 4.0');
    assert.equal(d.photos[0].artist, '维基小霸王');
    assert.equal(d.photos[0].sourceKind, 'community');
    assert.match(d.wikiUrl, /wikipedia/);
  } finally { global.fetch = original; }
});

test('placeDetail：优先使用景点坐标搜附近社区影像，并与名称检索去重排序', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  const commonsUrls = [];
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('zh.wikipedia.org/api/rest_v1/page/summary')) {
      return jsonRes({ title: '锦里', extract: '成都锦里古街', type: 'standard' });
    }
    if (u.includes('commons.wikimedia.org/w/api.php')) {
      commonsUrls.push(decodeURIComponent(u));
      if (u.includes('generator=geosearch')) {
        assert.match(decodeURIComponent(u), /ggscoord=30\.646\|104\.049/);
        return jsonRes({ query: { pages: [
          {
            title: 'File:锦里夜色.jpg', coordinates: [{ lat: 30.6461, lon: 104.0491 }],
            imageinfo: [{ mime: 'image/jpeg', width: 2000, height: 1300, thumburl: 'https://thumb.wikimedia.org/near.jpg', url: 'https://upload.wikimedia.org/near.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:锦里夜色.jpg', extmetadata: { LicenseShortName: { value: 'CC BY-SA 4.0' }, Artist: { value: '游客甲' } } }],
          },
        ] } });
      }
      if (u.includes('generator=search')) {
        return jsonRes({ query: { pages: [
          {
            title: 'File:锦里夜色.jpg', coordinates: [{ lat: 30.6461, lon: 104.0491 }],
            imageinfo: [{ mime: 'image/jpeg', width: 2000, height: 1300, thumburl: 'https://thumb.wikimedia.org/near.jpg', url: 'https://upload.wikimedia.org/near.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:锦里夜色.jpg', extmetadata: { LicenseShortName: { value: 'CC BY-SA 4.0' }, Artist: { value: '游客甲' } } }],
          },
          {
            title: 'File:锦里古街.jpg',
            imageinfo: [{ mime: 'image/jpeg', width: 1400, height: 900, thumburl: 'https://thumb.wikimedia.org/street.jpg', url: 'https://upload.wikimedia.org/street.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:锦里古街.jpg', extmetadata: { LicenseShortName: { value: 'CC BY 3.0' }, Artist: { value: '游客乙' } } }],
          },
        ] } });
      }
    }
    throw new Error(`unexpected url ${u}`);
  };
  try {
    const detail = await mapnav.placeDetail('锦里', '成都', { lat: 30.646, lon: 104.049 });
    assert.equal(detail.photos.length, 2, '同名附近照片应去重');
    assert.equal(detail.photos[0].title, '锦里夜色.jpg');
    assert.equal(detail.photos[0].retrieval, 'nearby');
    assert.equal(detail.photos[0].sourceLabel, '景点附近社区影像');
    assert.equal(detail.photos[0].artist, '游客甲');
    assert.equal(detail.photos[0].distance < 100, true);
    assert.equal(commonsUrls.some((u) => u.includes('generator=geosearch')), true);
    assert.equal(commonsUrls.some((u) => u.includes('generator=search')), true);
  } finally { global.fetch = original; }
});

test('tile：同源代理校验坐标并返回图片缓冲区', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  const bytes = Uint8Array.from([137, 80, 78, 71]);
  global.fetch = async (url) => {
    assert.match(String(url), /tile\.openstreetmap\.de\/12\/3372\/1552\.png$/);
    return {
      ok: true, status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'image/png' : '') },
      arrayBuffer: async () => bytes.buffer,
    };
  };
  try {
    const image = await mapnav.tile(12, 3372, 1552);
    assert.equal(image.contentType, 'image/png');
    assert.deepEqual([...image.buffer], [...bytes]);
    await assert.rejects(() => mapnav.tile(20, 0, 0), /不合法/);
    await assert.rejects(() => mapnav.tile(12, 4096, 1), /不合法/);
  } finally { global.fetch = original; }
});

test('tile：主瓦片源失败时自动切换备用源', async () => {
  mapnav._clearCache();
  const original = global.fetch;
  const attempts = [];
  const bytes = Uint8Array.from([137, 80, 78, 71]);
  global.fetch = async (url) => {
    attempts.push(String(url));
    if (String(url).includes('tile.openstreetmap.de')) {
      return { ok: false, status: 503, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) };
    }
    return {
      ok: true, status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'image/png' : '') },
      arrayBuffer: async () => bytes.buffer,
    };
  };
  try {
    const image = await mapnav.tile(11, 1686, 776);
    assert.equal(image.buffer.length, 4);
    assert.equal(attempts.length, 2);
    assert.match(attempts[0], /tile\.openstreetmap\.de/);
    assert.match(attempts[1], /tile\.openstreetmap\.org/);
  } finally { global.fetch = original; }
});

test('HTTP 接口：/api/map/status 200，缺参 400；geocode 走真实返回结构', async () => {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const original = global.fetch;
  try {
    let r = await fetch(`${base}/api/map/status`);
    let j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.ok, true);
    assert.equal(j.enabled, true);
    assert.ok(j.providers.geocode.includes('Nominatim'));
    assert.equal(j.transitConfigured, true);
    assert.match(j.providers.transit, /高德开放平台/);

    r = await fetch(`${base}/api/map/geocode`);
    assert.equal(r.status, 400);
    j = await r.json();
    assert.equal(j.ok, false);

    r = await fetch(`${base}/api/map/route?from=28.1,112.9`);
    assert.equal(r.status, 400);

    // stub 上游后走一遍 geocode 端点
    global.fetch = async (url) => {
      if (String(url).includes('nominatim.openstreetmap.org')) {
        return jsonRes([{ name: '橘子洲', display_name: '橘子洲, 长沙', lat: '28.18', lon: '112.95' }]);
      }
      return original(url);
    };
    r = await fetch(`${base}/api/map/geocode?q=${encodeURIComponent('橘子洲')}&city=${encodeURIComponent('长沙')}`);
    j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.results[0].name, '橘子洲');
  } finally {
    global.fetch = original;
    await new Promise((res) => server.close(res));
  }
});

test('前端 render-map：景点详情渲染照片；导航走 geocode → route', async () => {
  const { createBrowserStub, installBrowserGlobals, loadFrontendModuleOnly } = require('./helpers/frontend-dom');
  const dom = createBrowserStub();
  const jsonResponse = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/api/map/place')) {
      return jsonResponse({
        ok: true, name: '橘子洲', city: '长沙', tags: ['地标'], duration: 2.5, ticket: 0,
        intro: '橘子洲坐落在湘江中央', photos: [{ thumbUrl: 'https://thumb.wikimedia.org/a.jpg', license: 'CC BY-SA 4.0', artist: '维基小霸王' }],
      });
    }
    if (u.includes('/api/map/geocode')) return jsonResponse({ ok: true, results: [{ name: '橘子洲', lat: 28.18, lon: 112.95 }] });
    if (u.includes('/api/map/route')) return jsonResponse({ ok: true, mode: 'driving', distanceText: '8.3 公里', durationText: '12 分钟', geometry: [[112.95, 28.19], [112.94, 28.23]], steps: [{ text: '从起点出发' }], link: 'https://www.openstreetmap.org/directions?x' });
    return jsonResponse({ ok: true });
  };
  const restore = installBrowserGlobals(dom, fetchImpl);
  const { module, cleanup } = await loadFrontendModuleOnly('render-map');
  try {
    await module.openPlaceDetail('橘子洲', '长沙');
    const pd = dom.document.getElementById('place-detail-box').innerHTML;
    assert.match(pd, /<img/);
    assert.match(pd, /thumb\.wikimedia\.org/);
    assert.match(pd, /CC BY-SA 4\.0/);

    module.mapState.lat = 28.19;
    module.mapState.lon = 112.95;
    module.navigateToPlace('橘子洲', '长沙');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(calls.some((u) => u.includes('/api/map/geocode')));
    assert.ok(calls.some((u) => u.includes('/api/map/route')));
    assert.match(dom.document.getElementById('mapnav-result').innerHTML, /8\.3 公里/);
    assert.equal(module.mapState.route.geometry.length, 2);
    assert.match(dom.document.getElementById('mapnav-result').innerHTML, /路线演示非实时逐向播报/);
  } finally {
    cleanup();
    restore();
  }
});

test('前端 render-map：公交模式传递时间/策略并渲染高德换乘方案', async () => {
  const { createBrowserStub, installBrowserGlobals, loadFrontendModuleOnly } = require('./helpers/frontend-dom');
  const dom = createBrowserStub();
  const jsonResponse = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
  dom.document.getElementById('mapnav-mode').value = 'transit';
  dom.document.getElementById('mapnav-transit-strategy').value = '2';
  dom.document.getElementById('mapnav-depart-at').value = '2026-12-26T09:30';
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/api/map/geocode')) return jsonResponse({ ok: true, results: [{ name: '天河公园', lat: 23.126, lon: 113.363 }] });
    if (u.includes('/api/map/route')) {
      return jsonResponse({
        ok: true, mode: 'transit', provider: 'amap', source: '高德开放平台',
        queryTime: { label: '2026-12-26 09:30' },
        sourceNote: '班次、票价和运营时间以运营方当日信息为准。',
        plans: [{
          durationText: '47 分钟', duration: 2820, distanceText: '11.7 公里', distance: 11700,
          walkingDistanceText: '1.8 公里', walkingDistance: 1800, costText: '¥3', cost: 3,
          transfers: 1, arrivalText: '2026-12-26 10:17', title: '地铁12号线 → 地铁11号线',
          geometry: [[113.363, 23.126], [113.34, 23.13]],
          legs: [
            { kind: 'walk', distance: 400, duration: 300, geometry: [[113.363, 23.126], [113.36, 23.129]], instructions: ['步行至赤岗塔'] },
            {
              kind: 'subway', typeLabel: '地铁', line: '地铁12号线', direction: '大学城南--浔峰岗',
              departureStop: { name: '赤岗塔' }, arrivalStop: { name: '赤沙' }, stopCount: 2, duration: 240,
              scheduledStart: '06:02', scheduledEnd: '23:40', geometry: [[113.36, 23.129], [113.34, 23.13]],
            },
            {
              kind: 'subway', typeLabel: '地铁', line: '地铁11号线外环', direction: '龙潭--龙潭',
              departureStop: { name: '赤沙' }, arrivalStop: { name: '天河公园' }, stopCount: 3, duration: 900,
              scheduledStart: '06:00', scheduledEnd: '23:00', geometry: [[113.34, 23.13], [113.363, 23.126]],
            },
          ],
        }],
      });
    }
    return jsonResponse({ ok: true });
  };
  const restore = installBrowserGlobals(dom, fetchImpl);
  const { module, cleanup } = await loadFrontendModuleOnly('render-map');
  try {
    module.mapState.lat = 23.106;
    module.mapState.lon = 113.323;
    module.navigateToPlace('天河公园', '广州');
    await new Promise((r) => setTimeout(r, 40));
    const routeCall = calls.find((u) => u.includes('/api/map/route'));
    assert.ok(routeCall);
    assert.match(routeCall, /mode=transit/);
    assert.match(routeCall, /strategy=2/);
    assert.match(routeCall, /departAt=2026-12-26T09%3A30/);
    const html = dom.document.getElementById('mapnav-result').innerHTML;
    assert.match(html, /地铁12号线/);
    assert.match(html, /赤岗塔/);
    assert.match(html, /换乘 1 次/);
    assert.match(html, /高德开放平台/);
    assert.equal(module.mapState.route.mode, 'transit');
    assert.equal(module.mapState.route.geometry.length, 2);
  } finally {
    cleanup();
    restore();
  }
});

test('前端 render-map：飞机模式生成购票检索入口并展示参考预算与来源说明', async () => {
  const { createBrowserStub, installBrowserGlobals, loadFrontendModuleOnly } = require('./helpers/frontend-dom');
  const dom = createBrowserStub();
  const jsonResponse = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
  dom.document.getElementById('mapnav-mode').value = 'flight';
  dom.document.getElementById('mapnav-depart-at').value = '2026-12-26T09:30';
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/api/map/geocode')) {
      return jsonResponse({ ok: true, results: [{ name: '北京', lat: 39.9, lon: 116.4 }] });
    }
    if (u.includes('/api/map/route')) {
      return jsonResponse({
        ok: true, mode: 'flight', provider: 'ticket-handoff', source: '携程 / 去哪儿 / 飞猪查询入口',
        queryTime: { label: '2026-12-26 09:30' },
        sourceNote: '未接入授权航班库存接口，不展示具体航班号和实时余票。',
        plans: [{
          durationText: '2 小时 15 分钟', duration: 8100, distanceText: '1518 公里', distance: 1518000,
          costText: '约 ¥620–1190（里程估算）', transfers: 0, arrivalText: '2026-12-26 11:45',
          title: '成都市 → 北京市 机票查询', geometry: [[104.06, 30.57], [116.4, 39.9]],
          legs: [{
            kind: 'flight', typeLabel: '飞机', line: '航班查询',
            departureStop: { name: '成都市' }, arrivalStop: { name: '北京市' },
            geometry: [[104.06, 30.57], [116.4, 39.9]], geometryApproximate: true,
          }],
          tickets: [{
            kind: 'air', typeLabel: '飞机', code: '航班待购票页确认', title: '成都市 → 北京市 机票查询',
            from: '成都市', to: '北京市', date: '2026-12-26', durationText: '2 小时 15 分钟',
            fareOptions: [{ name: '参考预算（非票面价）', amountMin: 620, amountMax: 1190, estimated: true }],
            purchaseLinks: [{ label: '携程机票查询', url: 'https://flights.ctrip.com/online/list?x=1' }],
            availabilityText: '实时航班、价格与余票请到购票平台查询',
          }],
        }],
      });
    }
    return jsonResponse({ ok: true });
  };
  const restore = installBrowserGlobals(dom, fetchImpl);
  const { module, cleanup } = await loadFrontendModuleOnly('render-map');
  try {
    module.mapState.lat = 30.57;
    module.mapState.lon = 104.06;
    module.mapState.city = '成都市';
    module.navigateToPlace('北京', '北京');
    await new Promise((resolve) => setTimeout(resolve, 45));
    const routeCall = calls.find((url) => url.includes('/api/map/route'));
    assert.match(routeCall, /mode=flight/);
    assert.match(routeCall, /departAt=2026-12-26T09/);
    assert.match(decodeURIComponent(routeCall), /fromName=成都市/);
    assert.match(decodeURIComponent(routeCall), /toName=北京/);
    const html = dom.document.getElementById('mapnav-result').innerHTML;
    assert.match(html, /ticket-card ticket-air/);
    assert.match(html, /transit-board-flight flight-board/);
    assert.match(html, /flight-board-route/);
    assert.match(html, /flight-board-time/);
    assert.match(html, /flight-summary-stats/);
    assert.match(html, /直飞参考/);
    assert.match(html, /不含机建与燃油附加费/);
    assert.doesNotMatch(html, /transit-selected-head/, '飞机方案不再重复渲染同一段行程标题');
    assert.match(html, /参考预算（非票面价）/);
    assert.match(html, /¥620–1190/);
    assert.match(html, /携程机票查询/);
    assert.match(html, /实时航班、价格与余票请到购票平台查询/);
    assert.equal(module.mapState.route.mode, 'flight');
  } finally {
    cleanup();
    restore();
  }
});

test('前端 render-map：当前行程目的地天气窗口走同源天气接口并渲染高德结果', async () => {
  const { createBrowserStub, installBrowserGlobals, loadFrontendModuleOnly } = require('./helpers/frontend-dom');
  const dom = createBrowserStub();
  const fetchImpl = async (url) => {
    assert.match(String(url), /\/api\/map\/weather\?city=/);
    return {
      ok: true, status: 200,
      json: async () => ({
        ok: true, city: '成都市',
        current: {
          weather: '多云', weatherLabel: '多云', icon: '⛅', kind: 'cloud', temperature: 18,
          windDirection: '东北', windPower: '3', humidity: 66,
        },
        forecast: [
          { date: '2026-12-26', dayWeather: '多云', nightWeather: '晴', dayTemp: 21, nightTemp: 12, nightWind: '东' },
          { date: '2026-12-27', dayWeather: '小雨', nightWeather: '中雨', dayTemp: 19, nightTemp: 11, nightWind: '北' },
        ],
      }),
    };
  };
  const restore = installBrowserGlobals(dom, fetchImpl);
  const { module, cleanup } = await loadFrontendModuleOnly('render-map');
  try {
    const data = await module.updateWeatherForTrip('成都市', true, { date: '2026-12-27', time: '20:10' });
    assert.equal(data.city, '成都市');
    assert.equal(dom.document.getElementById('weather-city').textContent, '成都市');
    assert.equal(dom.document.getElementById('weather-temp').textContent, '18°');
    assert.equal(dom.document.getElementById('weather-today').textContent, '今日 12~21°');
    assert.match(dom.document.getElementById('weather-desc').textContent, /多云/);
    assert.match(dom.document.getElementById('weather-desc').textContent, /明日 小雨/);
    assert.equal(dom.document.getElementById('weather-icon').textContent, '⛅');
    assert.equal(dom.document.getElementById('weather-arrival').hidden, false);
    assert.match(dom.document.getElementById('weather-arrival-label').textContent, /到达时 20:10/);
    assert.match(dom.document.getElementById('weather-arrival-value').textContent, /中雨 11~19°/);
    assert.match(dom.document.getElementById('weather-arrival-detail').textContent, /夜间预报/);

    const cached = await module.updateWeatherForTrip('成都市', false, { date: '2027-01-05', time: '09:00' });
    assert.equal(cached.city, '成都市');
    assert.match(dom.document.getElementById('weather-arrival-label').textContent, /1月5日/);
    assert.match(dom.document.getElementById('weather-arrival-value').textContent, /暂无逐日预报/);
    assert.match(dom.document.getElementById('weather-arrival-detail').textContent, /未来3天/);
  } finally {
    cleanup();
    restore();
  }
});

test('前端 render-map：无票据的出行方式自动同步目的地、出发时间并展示方案', async () => {
  const { createBrowserStub, installBrowserGlobals, loadFrontendModuleOnly } = require('./helpers/frontend-dom');
  const dom = createBrowserStub();
  const jsonResponse = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
  const calls = [];
  const fetchImpl = async (url) => {
    const value = String(url);
    calls.push(value);
    if (value.includes('/api/map/geocode')) {
      return jsonResponse({ ok: true, results: [{ name: '成都', lat: 30.65, lon: 104.06 }] });
    }
    if (value.includes('/api/map/route')) {
      return jsonResponse({
        ok: true, mode: 'rail', provider: 'amap', source: '高德开放平台',
        queryTime: { label: '2026-12-27 08:30' },
        sourceNote: '班次、票价和运营时间以运营方当日信息为准。',
        plans: [{
          durationText: '7 小时 10 分钟', duration: 25800, distanceText: '1570 公里', distance: 1570000,
          walkingDistanceText: '0 米', walkingDistance: 0, costText: '¥520 起', cost: 520,
          transfers: 0, arrivalText: '2026-12-27 15:40', title: 'G123 广州南 → 成都东',
          geometry: [[113.26, 23.13], [104.06, 30.65]],
          legs: [{
            kind: 'rail', typeLabel: '火车', line: 'G123', directionText: '开往成都东',
            departureStop: { name: '广州南' }, arrivalStop: { name: '成都东' },
            stopCount: 8, duration: 25800, geometry: [[113.26, 23.13], [104.06, 30.65]],
          }],
        }],
      });
    }
    return jsonResponse({ ok: true });
  };
  const restore = installBrowserGlobals(dom, fetchImpl);
  const { module, cleanup } = await loadFrontendModuleOnly('render-map');
  try {
    module.mapState.inited = true;
    module.mapState.lat = 23.13;
    module.mapState.lon = 113.26;
    module.mapState.city = '广州市';
    const applied = module.syncNavigationFromTrip({
      transport: '高铁', destination: '成都', startDate: '2026-12-27',
      departTime: '08:30', ticketCode: '',
    });
    assert.equal(applied, true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(dom.document.getElementById('mapnav-mode').value, 'rail');
    assert.equal(dom.document.getElementById('mapnav-depart-at').value, '2026-12-27T08:30');
    assert.equal(dom.document.getElementById('mapnav-dest-input').value, '成都');
    assert.ok(calls.some((url) => url.includes('/api/map/geocode')));
    const routeCall = calls.find((url) => url.includes('/api/map/route'));
    assert.match(routeCall, /mode=rail/);
    assert.match(routeCall, /departAt=2026-12-27T08%3A30/);
    assert.match(dom.document.getElementById('mapnav-result').innerHTML, /G123/);

    const before = calls.length;
    assert.equal(module.syncNavigationFromTrip({
      transport: '高铁', destination: '成都', startDate: '2026-12-27',
      departTime: '08:30', ticketCode: '',
    }), false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls.length, before, '相同行程上下文不应重复覆盖导航');

    dom.document.getElementById('mapnav-mode').value = 'driving';
    assert.equal(module.syncNavigationFromTrip({
      transport: '飞机', destination: '成都', startDate: '2026-12-27',
      departTime: '08:30', ticketCode: 'CA4301',
    }), false);
    assert.equal(dom.document.getElementById('mapnav-mode').value, 'driving', '已有票据时不得自动改写导航方案');
  } finally {
    cleanup();
    restore();
  }
});

test('前端 render-map：点击目的地后按当前位置推荐方式并自动导航', async () => {
  const { createBrowserStub, installBrowserGlobals, loadFrontendModuleOnly } = require('./helpers/frontend-dom');
  const dom = createBrowserStub();
  const jsonResponse = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
  const calls = [];
  const fetchImpl = async (url) => {
    const value = String(url);
    calls.push(value);
    if (value.includes('/api/map/geocode')) {
      return jsonResponse({ ok: true, results: [{ name: '附近景点', lat: 23.1308, lon: 113.2605 }] });
    }
    if (value.includes('/api/map/route')) {
      return jsonResponse({
        ok: true, mode: 'walking', distanceText: '120 米', durationText: '2 分钟',
        geometry: [[113.26, 23.13], [113.2605, 23.1308]], steps: [],
      });
    }
    return jsonResponse({ ok: true });
  };
  const restore = installBrowserGlobals(dom, fetchImpl);
  const { module, cleanup } = await loadFrontendModuleOnly('render-map');
  try {
    assert.equal(module.recommendTravelMode({ distanceM: 900 }).mode, 'walking');
    assert.equal(module.recommendTravelMode({ distanceM: 4200 }).mode, 'biking');
    assert.equal(module.recommendTravelMode({ distanceM: 16000 }).mode, 'transit');
    assert.equal(module.recommendTravelMode({ distanceM: 280000 }).mode, 'rail');
    assert.equal(module.recommendTravelMode({ distanceM: 1500000 }).mode, 'flight');
    const preferredRail = module.recommendTravelMode({
      distanceM: 1500000,
      fromCity: '广州市',
      toCity: '北京市',
      preferredTransport: '高铁',
    });
    assert.equal(preferredRail.mode, 'rail', '跨城时优先沿用用户明确的交通选择');
    assert.equal(preferredRail.source, 'preference');
    module.mapState.lat = 23.13;
    module.mapState.lon = 113.26;
    module.mapState.city = '广州市';
    module.navigateToPlace('附近景点', '广州', {
      autoRecommend: true,
      recommendation: { mode: 'transit', label: '公交 / 地铁', reason: '行程顺序建议' },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(dom.document.getElementById('mapnav-mode').value, 'walking');
    assert.ok(calls.some((url) => url.includes('/api/map/route') && url.includes('mode=walking')));
    assert.match(dom.document.getElementById('mapnav-recommendation').innerHTML, /智能推荐/);
    assert.match(dom.document.getElementById('mapnav-recommendation').innerHTML, /短距离步行/);
  } finally {
    cleanup();
    restore();
  }
});

test('前端 render-map：说出目的地但未说交通方式时也会自动推荐并导航', async () => {
  const { createBrowserStub, installBrowserGlobals, loadFrontendModuleOnly } = require('./helpers/frontend-dom');
  const dom = createBrowserStub();
  const jsonResponse = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
  const calls = [];
  const fetchImpl = async (url) => {
    const value = String(url);
    calls.push(value);
    if (value.includes('/api/map/geocode')) {
      return jsonResponse({ ok: true, results: [{ name: '附近公园', lat: 23.146, lon: 113.26 }] });
    }
    if (value.includes('/api/map/route')) {
      return jsonResponse({
        ok: true, mode: 'biking', distanceText: '1.8 公里', durationText: '7 分钟',
        geometry: [[113.26, 23.13], [113.26, 23.146]], steps: [],
      });
    }
    return jsonResponse({ ok: true });
  };
  const restore = installBrowserGlobals(dom, fetchImpl);
  const { module, cleanup } = await loadFrontendModuleOnly('render-map');
  try {
    module.mapState.inited = true;
    module.mapState.lat = 23.13;
    module.mapState.lon = 113.26;
    module.mapState.city = '广州市';
    assert.equal(module.syncNavigationFromTrip({
      transport: '', destination: '附近公园', startDate: '2026-12-27', departTime: '',
    }), true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(dom.document.getElementById('mapnav-mode').value, 'biking');
    assert.ok(calls.some((url) => url.includes('/api/map/route') && url.includes('mode=biking')));
  } finally {
    cleanup();
    restore();
  }
});

test('前端静态结构：行前提醒可折叠保留，导航与模块滚动区使用自适应精致样式', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'public', 'theme.css'), 'utf8');
  assert.match(html, /id="sidebar-reminder-panel"[^>]*\bhidden\b/);
  assert.match(html, /id="weather-arrival"[\s\S]*?id="weather-arrival-label"/);
  assert.match(css, /@container navigation \(max-width: 350px\)/);
  assert.match(css, /\.transit-board-head > div[\s\S]*?flex: 0 0 auto/, '窄容器纵向排列时不能继续用 160px 纵向 flex-basis');
  assert.match(css, /\.flight-board-route/);
  assert.match(css, /flightPlaneGlide/);
  assert.match(css, /scrollbar-color:/);
  assert.match(css, /#mapnav-result::-webkit-scrollbar-thumb/);
  assert.match(css, /\.ticket-foot \{ align-items: flex-start; flex-direction: column; \}/);
  assert.match(css, /\.mapnav-recommendation/);
  assert.match(css, /\.itin-travel-chip/);
});
