// 静态断言保留说明（分类：安全不变量）：保护无 ACAO *、Origin/CSRF 校验、安全响应头（X-Frame-Options/Referrer-Policy/nosniff）、saveState 事务化与 reject 条件更新；响应头与事务结构在无外部攻击/并发环境的单测中难以行为化（CSP 另有 frontend-modules 探针行为验证）。
// 第七轮漏洞修复回归（CORS/CSRF/分摊/竞态/数学/安全头）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-r7-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
const { splitCost } = require('../server/cost-split');
const slots = require('../server/slots');
const base = path.join(__dirname, '..');
const idx = fs.readFileSync(path.join(base, 'server', 'index.js'), 'utf8');
const agent = fs.readFileSync(path.join(base, 'server', 'agent.js'), 'utf8');

test('CORS/CSRF：无 ACAO *，写请求跨站拦截', () => {
  assert.ok(!idx.includes("'Access-Control-Allow-Origin': '*'"), '不应有 ACAO *');
  assert.match(idx, /isTrustedOrigin/, '应有 Origin 校验');
  assert.match(idx, /CSRF_BLOCKED/, '应拦截跨站');
});

test('安全响应头：nosniff/X-Frame-Options/Referrer-Policy', () => {
  assert.match(idx, /X-Frame-Options/, '应有 X-Frame-Options');
  assert.match(idx, /Referrer-Policy/, '应有 Referrer-Policy');
  assert.match(idx, /X-Content-Type-Options/, '应有 nosniff');
});

test('saveState 事务化 + confirm reject 原子化', () => {
  assert.match(agent, /db\.tx\(\(\) => \{\s*\n\s*const current = loadState/, 'saveState 应事务化');
  assert.match(agent, /status = 'pending'/, 'reject 应条件更新');
});

test('费用分摊：小额均分不产生负数且守恒', () => {
  for (const [total, n] of [[0.02, 4], [0.03, 4], [0.01, 3], [3, 6], [4, 7], [9, 6]]) {
    const people = Array.from({ length: n }, (_, i) => 'p' + i);
    const r = splitCost({ total, people });
    assert.ok(r.details.every((d) => d.due >= 0), `${total}/${n} 不应有负数 due`);
    assert.equal(Math.round(r.details.reduce((s, d) => s + d.due, 0) * 100), Math.round(total * 100));
  }
});

test('数学：月末钳制与时刻换算', () => {
  assert.equal(slots.extractDateRange('一个月后', new Date('2026-01-31')).startDate, '2026-02-28');
  assert.equal(slots.parseClock('晚上7点').hour, 19);
  assert.equal(slots.parseClock('下午7点').hour, 19);
  assert.equal(slots.parseClock('凌晨12点').hour, 0);
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
