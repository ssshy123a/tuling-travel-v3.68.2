const { readFrontendSource } = require('./helpers/frontend-source');
// 第六轮漏洞修复回归（AI注入/解压炸弹/迁移/DOM/工具名）
// 静态断言保留说明（分类：安全/结构不变量）：
// 保护对象：text.js 解压输出上限与文本上限常量、agent.js 不可信数据边界/泄露检测、ocr.js mime 扩展名白名单。
// 原因：这些是资源上限与信任边界结构（无真实解压炸弹/OCR 二进制/模型泄露场景可在单测里构造）；
// 已迁移为行为测试的项：旧库补列 → tests/current-trip-server.test.js；前端焦点/负数ID/lightbox → tests/frontend-behavior.test.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const base = path.join(__dirname, '..');
const text = fs.readFileSync(path.join(base, 'server', 'text.js'), 'utf8');
const agent = fs.readFileSync(path.join(base, 'server', 'agent.js'), 'utf8');
const db = fs.readFileSync(path.join(base, 'server', 'db.js'), 'utf8');
const ocr = fs.readFileSync(path.join(base, 'server', 'ocr.js'), 'utf8');
const tools = fs.readFileSync(path.join(base, 'server', 'tools.js'), 'utf8');
const app = readFrontendSource();
const css = fs.readFileSync(path.join(base, 'public', 'style.css'), 'utf8');

test('解压炸弹防护：maxOutputLength + 截断', () => {
  assert.match(text, /maxOutputLength/, '解压应有输出上限');
  assert.match(text, /MAX_TEXT_BYTES/, '应有文本上限常量');
});

test('提示词注入防护：安全边界 + 不可信数据 + 泄露检测', () => {
  assert.match(agent, /安全边界：不可信数据/, 'system 应有安全边界');
  assert.match(agent, /untrusted_data/, '上下文应包裹不可信数据');
  assert.match(agent, /looksLikeSystemLeak/, '应有泄露检测');
});

// 旧库迁移「通用补列」的静态断言已迁移为行为测试：tests/current-trip-server.test.js
// 真实构造缺列旧库并验证 users.current_trip_id 补列成功。

test('OCR mime 路径白名单', () => {
  assert.match(ocr, /hasOwnProperty|a-z0-9/, 'mime 扩展名应白名单');
});

test('工具名原型链防护', () => {
  const t = require('../server/tools');
  assert.equal(t.resolveAiToolName('__proto__'), null);
  assert.equal(t.resolveAiToolName('constructor'), null);
  assert.equal(t.resolveAiToolName('reminder.build'), 'reminder.build');
});

test('工具运行层：原型链键不泄内部异常，统一 TOOL_NOT_FOUND（D13）', async () => {
  const t = require('../server/tools');
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'no_such_tool']) {
    await assert.rejects(
      () => t.run(name, {}),
      (e) => e && e.code === 'TOOL_NOT_FOUND' && e.message === '未知工具',
      `${name} 应抛出 code=TOOL_NOT_FOUND / error=未知工具`,
    );
  }
  // 合法工具不受影响：缺参仍报缺少参数
  await assert.rejects(() => t.run('weather.get_forecast', {}), /缺少参数/);
});

test('前端 DOM 修复：冒泡阻止/窄屏顺序（静态保留）', () => {
  // 已迁移为行为测试（tests/frontend-behavior.test.js）：
  //   - AI 设置弹窗：__aiModalOpener 焦点还原 + Tab 焦点陷阱
  //   - appState：localStorage 非法/负数 ID 清洗
  //   - openLightbox：Esc 关闭灯箱
  // 以下保留静态断言（行为接线/布局顺序，DOM 桩无法真实复现）：
  assert.match(app, /e\.stopPropagation\(\)/, '阶段按钮点击应阻止事件冒泡（避免触发外层点击）');
  assert.match(css, /\.chat-col \{ order: -1/, '窄屏对话置顶（CSS 布局顺序，无渲染环境无法行为断言）');
});
