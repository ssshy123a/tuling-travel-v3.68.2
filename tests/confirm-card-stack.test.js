// 确认卡片堆积防护（行为测试）：新确认出现时旧卡片标记 expired、按钮禁用并写明原因。
// 原静态断言（匹配 .confirm-card:not(.expired) / classList.add('expired') / 已由新的确认替代 源码文本）
// 已替换为真实调用 addConfirmCard 的行为测试（DOM 桩见 tests/helpers/frontend-dom.js）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBrowserStub, installBrowserGlobals, loadFrontendModules } = require('./helpers/frontend-dom');

test('确认卡片堆积防护：新卡片出现时旧卡片标记 expired', async () => {
  const dom = createBrowserStub();
  const restore = installBrowserGlobals(dom);
  let mods;
  try {
    mods = await loadFrontendModules();
    await new Promise((r) => setTimeout(r, 20));
    const oldCard = dom.createElement('div');
    const btn = dom.createElement('button');
    const status = dom.createElement('div');
    oldCard.querySelectorAll = (sel) => (sel === 'button' ? [btn] : []);
    oldCard.querySelector = (sel) => (sel === '.confirm-status' ? status : null);
    dom.document.querySelectorAll = (sel) => (sel === '.confirm-card:not(.expired)' ? [oldCard] : []);

    mods.chat.addConfirmCard(dom.createElement('div'), { token: 't1', header: '待确认 · 保存行程' });
    assert.ok(oldCard.classList.contains('expired'), '旧卡片应标记 expired');
    assert.equal(btn.disabled, true, '旧按钮应禁用');
    assert.equal(status.textContent, '已由新的确认替代');
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
});
