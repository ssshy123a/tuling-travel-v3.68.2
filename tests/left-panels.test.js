// 静态断言保留说明（分类：布局/接线）：保护 index.html 左栏含 itinerary-panel/已保存行程，refreshState 调用 renderPacking(wb)；布局顺序与接线无法由 DOM 桩完整行为化，渲染数据由 current-trip-panels 行为测试覆盖。
const { readFrontendSource } = require('./helpers/frontend-source');
// 左栏行李清单与注意事项面板（v3.61）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('左栏含行李清单与注意事项面板，且渲染函数存在', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const left = html.slice(html.indexOf('class="left-col"'), html.indexOf('class="chat-col"'));
  assert.match(left, /id="packing-panel"/, '左栏含行李清单面板');
  const app = readFrontendSource();
  assert.match(app, /function renderPacking/, '渲染函数存在');
  assert.match(app, /renderPacking\(wb\)/, 'refreshState 调用 renderPacking');
});

test('后端 summary 提供 packItems 与 reminder.tips', () => {
  const wb = require('../server/workbench');
  const s = wb.summary({
    destination: '成都', days: 3, startDate: '2026-12-25',
    packItems: [{ category: '证件', name: '身份证' }, { category: '衣物', name: '外套' }],
    weather: { condition: '晴', tempLow: 4, tempHigh: 12, rain: false },
  }, {});
  assert.ok(Array.isArray(s.packItems) && s.packItems.length === 2);
  assert.ok(s.reminder && Array.isArray(s.reminder.tips));
  assert.equal(typeof s.reminder.countdownText, 'string');
});
