// P2：行李清单/行前提醒/当前行程表超长文本容器约束与内容不截断回归。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createBrowserStub, installBrowserGlobals, loadFrontendModules } = require('./helpers/frontend-dom');

const ROOT = path.join(__dirname, '..');

test('P2 样式：面板/行李/提醒/行程表具备 min-width:0、max-width:100%、overflow-wrap:anywhere 等约束', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(css, /\.panel\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%/);
  assert.match(css, /\.panel-head\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.panel-hint\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.panel-body\s*\{[^}]*overflow-wrap:\s*anywhere;[^}]*word-break:\s*break-word/);
  assert.match(css, /\.pack-item\s*\{[^}]*max-width:\s*100%;[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.pack-group-row span\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.srem-tips,\s*\.srem-tips li\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.srem-pack summary\s*\{[^}]*max-width:\s*100%;[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.itin-name,\s*\.itin-note\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /@media \(max-width: 560px\) \{\s*\.topbar \{ flex-wrap: wrap;/);
});

test('已保存行程卡片：操作按钮可换行，「查看行程」独占整行，日程项文本可折行', async () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(css, /\.trip-actions\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.trip-actions > \.mini-btn\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.trip-details\s*\{[^}]*flex:\s*1 0 100%;[^}]*width:\s*100%;[^}]*min-width:\s*0/);
  assert.match(css, /\.trip-item-name\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere/);

  const dom = createBrowserStub();
  const restore = installBrowserGlobals(dom, async (url) => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }));
  let mods;
  try {
    mods = await loadFrontendModules();
    mods.sidebar.renderTrips([{
      id: 11, destination: '成都', days: 1,
      itinerary: [{ day: 1, items: [{ time: '09:00', name: '宽窄巷子' }] }],
    }]);
    const html = dom.document.getElementById('trip-box').innerHTML;
    assert.ok(html.indexOf('trip-delete-btn') < html.indexOf('trip-details'), '删除按钮应在「查看行程」之前，避免展开明细独占行后把删除按钮挤到下一行');
    assert.match(html, /<span class="trip-item-time">09:00<\/span><span class="trip-item-name">宽窄巷子<\/span>/);
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
});

test('P2 行为：超长中文/URL/连续数字在行李清单、行前提醒、当前行程表中完整渲染（不隐藏截断）', async () => {
  const dom = createBrowserStub();
  const restore = installBrowserGlobals(dom, async (url) => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }));
  let mods;
  try {
    mods = await loadFrontendModules();
    const longZh = '超长中文段落'.repeat(60);
    const longUrl = 'https://example.com/' + 'a'.repeat(220);
    const longNum = '1234567890'.repeat(30);
    const wb = {
      currentTrip: {
        source: 'draft', sourceLabel: '来源' + longZh, destination: longZh, days: 2,
        packItems: [{ category: longZh, name: longUrl }, { category: longNum, name: longZh + longNum }],
        itinerary: [{ day: 1, title: longZh, items: [{ time: '09:00', name: longUrl, note: longNum }] }],
        reminder: { countdownText: '还有 3 天', tips: [longZh, longUrl, longNum], packCount: 2, packGroups: [{ category: longZh, names: [longUrl, longNum] }] },
      },
      itinerary: [],
    };
    mods.sidebar.renderPacking(wb);
    mods.sidebar.renderSidebarReminder(wb);
    mods.sidebar.renderItinerary(wb);
    for (const id of ['packing-box', 'sidebar-reminder-box', 'itinerary-box']) {
      const html = dom.document.getElementById(id).innerHTML;
      assert.ok(html.includes(longZh), `${id} 应保留完整长中文内容`);
      assert.ok(html.includes(longUrl), `${id} 应保留完整 URL`);
      assert.ok(html.includes(longNum), `${id} 应保留完整连续数字`);
    }
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
});
