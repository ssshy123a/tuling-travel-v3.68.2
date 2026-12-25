// 前端纯函数行为测试：直接 import public/js/pure.js（原生 ESM，无 DOM 依赖）。
// 替代原先对 public/app.js 文本的脆弱正则断言：safeUrl 协议白名单、escapeHtml/renderRich 转义、
// 行李分组（groupPackItems）、空态判断（packingEmptyState）、当前行程来源标注（currentTripSourceText）。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('node:url');

const PURE_URL = pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'pure.js')).href;

test('safeUrl：只放行相对路径与 http/https，javascript/data/vbscript/file 与控制字符绕过一律回退 #', async () => {
  const { safeUrl } = await import(PURE_URL);

  for (const bad of [
    'javascript:alert(1)', ' JavaScript:alert(1)', 'java\tscript:alert(1)', 'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', 'file:///etc/passwd',
    'ftp://example.com/x', 'mailto:a@b.com', 'custom:thing',
  ]) {
    assert.equal(safeUrl(bad), '#', `应拦截：${JSON.stringify(bad)}`);
  }
  assert.equal(safeUrl(''), '#');
  assert.equal(safeUrl(null), '#');
  assert.equal(safeUrl(undefined), '#');

  for (const ok of ['https://example.com/a?x=1', 'http://127.0.0.1:3000/x', '/api/trips/3/calendar.ics', './a/b', 'a/b.png']) {
    assert.equal(safeUrl(ok), ok, `应放行：${ok}`);
  }
  assert.equal(safeUrl('  /api/x  '), '/api/x', '前后空白会被 trim');
});

test('escapeHtml / renderRich：HTML 特殊字符与注入脚本被转义，Markdown 结构正常渲染', async () => {
  const { escapeHtml, renderRich } = await import(PURE_URL);

  assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
  assert.equal(escapeHtml(`a & 'b'`), 'a &amp; &#39;b&#39;');
  assert.equal(escapeHtml(123), '123');

  const html = renderRich('### 标题\n- 列表项\n**加粗** `代码`\nDay1 抵达\n【证件】\n<script>alert(1)</script>');
  assert.match(html, /md-heading h3/, 'Markdown 标题渲染为 md-heading');
  assert.match(html, /<ul><li>列表项<\/li><\/ul>/, '无序列表');
  assert.match(html, /<strong>加粗<\/strong>/, '加粗');
  assert.match(html, /<code>代码<\/code>/, '行内代码');
  assert.match(html, /day-title/, 'Day 标题');
  assert.match(html, /pack-group/, '【分类】分组标题');
  assert.match(html, /&lt;script&gt;/, 'script 标签被转义');
  assert.doesNotMatch(html, /<script>/);
});

test('groupPackItems：按分类分组、字符串项归入其他、缺名跳过、__proto__/constructor 分类安全', async () => {
  const { groupPackItems } = await import(PURE_URL);

  const g = groupPackItems([
    { category: '证件', name: '身份证' },
    { name: '雨伞' },
    '充电宝',
    { category: '衣物', name: '外套' },
    null,
    { category: '证件', name: '护照' },
  ]);
  assert.deepEqual([...g['证件']], ['身份证', '护照']);
  assert.deepEqual([...g['其他']], ['雨伞', '充电宝']);
  assert.deepEqual([...g['衣物']], ['外套']);
  assert.deepEqual(Object.keys(g).sort(), ['其他', '衣物', '证件']);

  const weird = groupPackItems([{ category: '__proto__', name: 'x' }, { category: 'constructor', name: 'y' }]);
  assert.deepEqual([...weird['__proto__']], ['x']);
  assert.deepEqual([...weird['constructor']], ['y']);

  assert.deepEqual(Object.keys(groupPackItems(null)), []);
  assert.deepEqual(Object.keys(groupPackItems([{ name: '' }, { category: '其他' }])), []);
});

test('packingEmptyState：区分「当前行程还没生成清单」与「完全没有行程/草稿」，并带出目的地与天数', async () => {
  const { packingEmptyState } = await import(PURE_URL);

  assert.deepEqual(packingEmptyState(null), { kind: 'no-trip', destination: null, days: null });
  assert.deepEqual(packingEmptyState({}), { kind: 'no-trip', destination: null, days: null });
  assert.deepEqual(packingEmptyState({ currentTrip: { source: 'none' } }), { kind: 'no-trip', destination: null, days: null });
  assert.deepEqual(
    packingEmptyState({ currentTrip: { source: 'selected_trip', destination: '成都', days: 3, packItems: [] } }),
    { kind: 'trip-no-pack', destination: '成都', days: 3 },
  );
  assert.deepEqual(
    packingEmptyState({ currentTrip: { source: 'draft', destination: null } }),
    { kind: 'trip-no-pack', destination: null, days: null },
  );
});

test('reminderCountdown：按本地当前日期动态倒计时（今天/明天/还有N天/进行中/已结束/日期待定）', async () => {
  const { reminderCountdown, reminderDateHint } = await import(PURE_URL);
  const now = new Date(2026, 11, 20, 15, 30); // 本地时间 2026-12-20
  const mk = (startDate, endDate) => ({ source: 'only_trip', startDate, endDate });

  assert.equal(reminderCountdown(mk(null, null), now), '日期待定');
  assert.equal(reminderCountdown(mk('bad-date', null), now), '日期待定');
  assert.equal(reminderCountdown(mk('2026-12-25', '2026-12-28'), now), '还有 5 天出发');
  assert.equal(reminderCountdown(mk('2026-12-21', '2026-12-24'), now), '明天出发');
  assert.equal(reminderCountdown(mk('2026-12-20', '2026-12-23'), now), '今天出发');
  assert.equal(reminderCountdown(mk('2026-12-18', '2026-12-20'), now), '行程进行中');
  assert.equal(reminderCountdown(mk('2026-12-18', '2026-12-19'), now), '已结束');
  assert.equal(reminderCountdown(mk('2026-12-19', '2026-12-19'), now), '已结束');
  assert.equal(reminderCountdown(mk('2026-12-19', null), now), '已结束', '无返程日的已出发行程按当天结束处理');

  // 补日期提示：仅在有当前行程且无有效出发日期时出现
  assert.match(reminderDateHint({ source: 'selected_trip', startDate: null }), /出发日期还没定/);
  assert.equal(reminderDateHint({ source: 'selected_trip', startDate: 'not-a-date' }).includes('出发日期还没定'), true);
  assert.equal(reminderDateHint({ source: 'selected_trip', startDate: '2026-12-25' }), '');
  assert.equal(reminderDateHint({ source: 'none', startDate: null }), '');
  assert.equal(reminderDateHint(null), '');
});

test('currentTripSourceText：按 source 输出同一套来源标注', async () => {
  const { currentTripSourceText } = await import(PURE_URL);

  assert.equal(currentTripSourceText(null), '');
  assert.equal(currentTripSourceText({ source: 'none' }), '');
  assert.equal(currentTripSourceText({ source: 'draft', destination: '成都', days: 3 }), '当前草稿 · 成都 3 天');
  assert.equal(
    currentTripSourceText({ source: 'draft', tripId: 5, destination: '成都', days: 3 }),
    '当前草稿 · 已保存行程 #5 · 成都 3 天',
  );
  assert.equal(
    currentTripSourceText({ source: 'session_trip', tripId: 3, destination: '西安', days: 2 }),
    '当前会话行程 · 已保存行程 #3 · 西安 2 天',
  );
  assert.equal(
    currentTripSourceText({ source: 'selected_trip', tripId: 7, destination: '西安', days: 2 }),
    '当前选中行程 · 已保存行程 #7 · 西安 2 天',
  );
  assert.equal(
    currentTripSourceText({ source: 'only_trip', tripId: 1, destination: '青岛', days: 2 }),
    '唯一行程 · 已保存行程 #1 · 青岛 2 天',
  );
  assert.equal(
    currentTripSourceText({ source: 'recent_trip', tripId: 9, destination: '成都', days: 2 }),
    '最近保存行程 · 可切换 · 成都 2 天',
  );
  assert.equal(currentTripSourceText({ source: 'weird', sourceLabel: '自定义', destination: '杭州' }), '自定义 · 杭州');
});
