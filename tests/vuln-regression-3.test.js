// 第三轮漏洞修复回归
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-v3-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
const s = require('../server/slots');
const i = require('../server/intent');

test('前端第二批修复：renderTrips XSS / safeUrl 绕过 / 数组外层判空（行为）', async () => {
  const { pathToFileURL } = require('node:url');
  const { safeUrl } = await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'pure.js')).href);
  assert.equal(safeUrl('java\tscript:alert(1)'), '#', '控制字符绕过应被拦截');
  assert.equal(safeUrl('java\nscript:alert(1)'), '#');

  const { createBrowserStub, installBrowserGlobals, loadFrontendModules } = require('./helpers/frontend-dom');
  const dom = createBrowserStub();
  const restore = installBrowserGlobals(dom);
  let mods;
  try {
    mods = await loadFrontendModules();
    await new Promise((r) => setTimeout(r, 20));
    mods.sidebar.renderTrips([{ id: 12, destination: '<img src=x onerror=1>', days: 2, budget: '<script>', preferences: ['<b>'] }]);
    const html = dom.document.getElementById('trip-box').innerHTML;
    assert.match(html, /&lt;img src=x onerror=1&gt;/, '目的地应转义');
    assert.match(html, /&lt;script&gt;/, '预算应转义');
    assert.match(html, /\/api\/trips\/12\/calendar\.ics/, '行程 id 应拼进日历地址');
    assert.doesNotThrow(() => mods.sidebar.renderTrips([null, 'bad', { id: 1, destination: '成都', days: 2 }]), '行程列表外层判空');
    const wrap = dom.createElement('div');
    mods.chat.addArtifactCards(wrap, [{ type: 'reminder', data: { sections: [null, { title: '行前确认', items: ['带伞'] }], trip: { destination: '成都' }, countdownText: '3 天' } }]);
    assert.match(wrap.children[0].innerHTML, /行前确认/, 'sections 中的 null 被过滤');
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
});

test('意图泛化修复：询问行程各类问法', async () => {
  for (const t of ['下周去长沙的行程还作数吗', '下周去长沙的行程还算吗', '下周去长沙的行程还管用吗', '下周去长沙的行程还靠谱吗']) {
    const r = await i.recognize(t, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, 'view_trips', t);
  }
  const r = await i.recognize('把交通改成高铁', { hasDraft: true, useLlm: false });
  assert.equal(r.intent, 'adjust_trip');
  const r2 = await i.recognize('时间改成明天', { hasDraft: true, useLlm: false });
  assert.equal(r2.intent, 'adjust_trip');
});

test('槽位修复：往返日期/疑问词/出发地/票价/两晚', () => {
  const sl = s.extractSlots('12月25日去成都28号回');
  assert.equal(sl.startDate, '2026-12-25');
  assert.equal(sl.endDate, '2026-12-28');
  assert.equal(s.extractCity('去什么地方玩'), null);
  assert.equal(s.extractCity('去啥地方玩'), null);
  assert.equal(s.extractOrigin('从明天出发'), null);
  assert.equal(s.extractBudget('票价500元'), null);
  assert.equal(s.extractBudget('预算500元'), 500);
  assert.equal(s.extractSlots('去成都玩两晚').dayPart, null);
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
