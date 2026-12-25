const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DB_PATH = path.join(os.tmpdir(), `tuling-tools-${Date.now()}.db`);
process.env.DB_PATH = DB_PATH;
process.env.USE_MOCK = '1';

const db = require('../server/db');
const tools = require('../server/tools');

test.after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB_PATH + suffix); } catch (_) { /* ignore */ }
  }
});

test('预算估算包含分项与区间', () => {
  const r = tools.budgetEstimate({ city: '长沙', days: 2, people: 2, transport: '高铁', budget: 800 });
  assert.equal(r.days, 2);
  assert.equal(r.people, 2);
  assert.ok(r.total > 0);
  assert.ok(r.range[0] < r.range[1]);
  assert.ok(r.estimate.住宿 > 0);
  assert.equal(typeof r.withinBudget, 'boolean');
});

test('行李清单会按天气与偏好增减条目', () => {
  const rain = tools.packingGenerate({
    days: 2,
    weather: { condition: '小雨', rain: true, tempLow: 10, tempHigh: 18 },
    preferences: ['不早起', '偏好海滨'],
  });
  assert.ok(rain.items.some((i) => i.name.includes('雨伞')));
  assert.ok(rain.items.some((i) => i.name === '外套'));
  assert.ok(rain.items.some((i) => i.name.includes('泳衣')));

  const hot = tools.packingGenerate({ days: 4, weather: { condition: '晴', rain: false, tempLow: 26, tempHigh: 35 }, preferences: [] });
  assert.ok(hot.items.some((i) => i.name.includes('防晒')));
  assert.ok(hot.items.some((i) => i.name.includes('额外内衣')));
});

test('天气接口失败时回退到气候估计并标注来源', async () => {
  const original = global.fetch;
  global.fetch = async () => { throw new Error('offline'); };
  try {
    const r = await tools.weatherGetForecast({ city: '北京', startDate: '2026-12-12', endDate: '2026-12-13' });
    assert.equal(r.city, '北京');
    assert.equal(r.source, 'seasonal-estimate');
    assert.ok(r.tempLow < r.tempHigh);
    assert.match(r.note, /官方/);
  } finally {
    global.fetch = original;
  }
});

test('天气接口可用时解析 Open-Meteo 日数据', async () => {
  const original = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      daily: {
        time: ['2026-12-13', '2026-12-14'],
        weather_code: [61, 3],
        temperature_2m_max: [18, 20],
        temperature_2m_min: [12, 13],
        precipitation_probability_max: [80, 20],
      },
    }),
  });
  try {
    const r = await tools.weatherGetForecast({ city: '上海', startDate: '2026-12-13', endDate: '2026-12-14' });
    assert.equal(r.source, 'open-meteo');
    assert.equal(r.days.length, 2);
    assert.equal(r.days[0].rain, true);
    assert.equal(r.days[1].rain, false);
  } finally {
    global.fetch = original;
  }
});

test('景点检索支持城市与关键词过滤', () => {
  const r = tools.mapSearchPlace({ city: '长沙', keyword: '博物馆' });
  assert.ok(r.places.some((p) => p.name.includes('博物院')));
  assert.equal(r.source, '内置景点库');
});

test('保存必须经过确认 token，确认后才写库', async () => {
  const draft = {
    destination: '长沙', dateRange: '下周末', startDate: '2026-12-12', endDate: '2026-12-13',
    days: 2, budget: 800, transport: '高铁', preferences: ['不早起'],
    itinerary: [{ day: 1, date: '2026-12-12', title: '城市漫步', items: [{ time: '10:30', name: '橘子洲' }] }],
    packItems: [{ name: '身份证' }], weather: { condition: '多云', rain: false },
  };
  const before = db.get('SELECT COUNT(*) AS n FROM trips').n;
  const prepared = await tools.run('trip.prepare_save', { draft, userId: 1 });
  assert.equal(prepared.result.requireConfirm, true);
  assert.ok(prepared.result.token.startsWith('cfm_'));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM trips').n, before);
  assert.equal(db.get('SELECT status FROM confirmations WHERE token = ?', prepared.result.token).status, 'pending');

  const committed = await tools.run('trip.commit', { token: prepared.result.token, userId: 1 });
  assert.equal(committed.result.destination, '长沙');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM trips').n, before + 1);
  assert.equal(db.get('SELECT status FROM confirmations WHERE token = ?', prepared.result.token).status, 'confirmed');

  await assert.rejects(() => tools.run('trip.commit', { token: prepared.result.token, userId: 1 }), /已处理/);
});

test('票据解析与日历导出', async () => {
  const ticket = await tools.run('ticket.parse', { text: 'G1012 次列车，11月30日 前往长沙，07车12A号' });
  assert.equal(ticket.result.type, '车票');
  assert.equal(ticket.result.code, 'G1012');
  assert.equal(ticket.result.destination, '长沙');

  const route = await tools.run('ticket.parse', {
    text: 'G1001 长沙南 08:30 广州南 11:05 2026-12-12 二等座 ￥314',
  });
  assert.equal(route.result.from, '长沙');
  assert.equal(route.result.destination, '广州');
  assert.equal(route.result.departTime, '08:30');
  assert.equal(route.result.arriveTime, '11:05');
  assert.equal(route.result.seat, '二等座');
  assert.equal(route.result.price, 314);
  assert.match(route.result.summary, /长沙 → 广州/);
  assert.equal(route.result.warnings.length, 0);

  const trip = db.get('SELECT * FROM trips ORDER BY id DESC LIMIT 1');
  const reminder = await tools.run('reminder.build', { trip });
  assert.ok(reminder.result.sections.some((s) => s.title === '行前确认'));
  assert.ok(reminder.result.sections.some((s) => s.title === '行李清单'));
  assert.ok(reminder.result.checklist.length >= 5);
  assert.match(reminder.result.countdownText, /出发|进行中|结束|待定/);
  assert.equal(reminder.result.calendarUrl, `/api/trips/${trip.id}/calendar.ics`);

  const cal = await tools.run('calendar.export', { trip });
  assert.match(cal.result.content, /BEGIN:VCALENDAR/);
  assert.match(cal.result.content, /长沙/);
});

test('工具参数校验会拒绝缺失参数', async () => {
  await assert.rejects(() => tools.run('weather.get_forecast', {}), /缺少参数/);
});

test('偏好合并与知识检索已注册为工具', async () => {
  const merge = await tools.run('preference.merge', {
    people: [
      { name: '小王', preferences: ['喜欢早起', '美食'] },
      { name: '小李', preferences: ['晚起', '怕辣'] },
    ],
  });
  assert.equal(merge.result.peopleCount, 2);
  assert.ok(merge.result.merged.includes('偏好美食'));
  assert.ok(merge.result.conflicts.length >= 1);
  assert.ok(merge.result.conflicts.every((c) => c.suggestion));

  const kb = await tools.run('knowledge.search', { query: '长沙下雨天去哪里', city: '长沙', limit: 2 });
  assert.ok(kb.result.count > 0);
  assert.ok(kb.result.results.length <= 2);
  assert.ok(kb.result.results[0].title);
  assert.ok(kb.result.results[0].source);

  const byId = await tools.run('reminder.build', { tripId: db.get('SELECT id FROM trips ORDER BY id DESC LIMIT 1').id }, { userId: 1 });
  assert.ok(byId.result.trip.id);
});

test('AI 工具清单带 JSON Schema，且永不暴露写库工具', () => {
  const rules = require('../server/rules');
  const aiTools = tools.aiTools();
  const names = aiTools.map((t) => t.function.name);

  // 除写库类工具外，全部注册工具都应暴露给大模型
  for (const name of Object.keys(tools.TOOLS)) {
    if (rules.FORBIDDEN_AI_TOOLS.includes(name)) continue;
    assert.ok(names.includes(tools.aiToolName(name)), `AI 工具缺少 ${name}`);
  }

  // 写库类工具绝不能出现在大模型可见清单里。
  // 让模型自己决定何时写库，等于把「用户确认」这一步交给模型判断。
  for (const name of rules.FORBIDDEN_AI_TOOLS) {
    assert.ok(!names.includes(tools.aiToolName(name)), `${name} 不该暴露给大模型`);
  }
  // 不传 exclude 时也必须安全（默认安全，不依赖调用方自觉）
  assert.ok(!tools.aiTools().some((t) => t.function.name === 'trip_commit'));
  assert.ok(!tools.aiTools().some((t) => t.function.name === 'trip_prepare_save'));

  const reminder = aiTools.find((t) => t.function.name === 'reminder_build');
  assert.equal(reminder.function.parameters.type, 'object');
  assert.ok(reminder.function.description);
  assert.equal(tools.resolveAiToolName('reminder_build'), 'reminder.build');
  assert.equal(tools.resolveAiToolName('reminder.build'), 'reminder.build');
  assert.equal(tools.resolveAiToolName('not_a_tool'), null);

  // 调用方显式传 exclude 时仍然生效
  const withoutKnowledge = tools.aiTools({ exclude: ['knowledge.search'] });
  assert.ok(!withoutKnowledge.some((t) => t.function.name === 'knowledge_search'));
});
