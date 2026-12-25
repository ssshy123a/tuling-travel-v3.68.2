// 静态断言保留说明（分类：安全不变量）：保护多处 CSP/X-Frame-Options 存在、极短 API key 全掩码、health 只返回 DB 文件名；key 掩码需 stub 配置、health 输出需起服务，静态守住关键调用。
// 第七轮复审残余修复回归
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const base = path.join(__dirname, '..');
const idx = fs.readFileSync(path.join(base, 'server', 'index.js'), 'utf8');
const llm = fs.readFileSync(path.join(base, 'server', 'llm.js'), 'utf8');

test('静态资源/openapi 安全头 + CSP', () => {
  const csp = (idx.match(/Content-Security-Policy/g) || []).length;
  assert.ok(csp >= 3, '应有 CSP（sendJson/serveStatic/openapi）');
  const xfo = (idx.match(/X-Frame-Options/g) || []).length;
  assert.ok(xfo >= 3, '应有多处 X-Frame-Options');
});

test('极短 key 不回显原文', () => {
  assert.match(llm, /v\.length <= 8\) return '\*\*\*\*'/, '极短 key 应全遮蔽');
});

test('health 不暴露绝对路径', () => {
  assert.match(idx, /path\.basename\(config\.dbPath\)/, '应只返回文件名');
});
