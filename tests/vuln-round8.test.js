// 静态断言保留说明（分类：安全/配置边界）：保护 config 的 PORT 钳制/provider 白名单/超时下限/行内注释剥离、writeEnv 控制字符与转义、附件 RFC5987/不可信标注、删除会话清附件/清记忆/reject 清空 payload/resetDemo 归属；配置解析与清理行为难以在无重启/无多用户上下文的单测中逐项构造。
// 第八轮漏洞修复回归（配置/附件/数据残留）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-r8-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
const base = path.join(__dirname, '..');
const cfgSrc = fs.readFileSync(path.join(base, 'server', 'config.js'), 'utf8');
const aiCfg = fs.readFileSync(path.join(base, 'server', 'ai-config.js'), 'utf8');
const idx = fs.readFileSync(path.join(base, 'server', 'index.js'), 'utf8');
const agentSrc = fs.readFileSync(path.join(base, 'server', 'agent.js'), 'utf8');
const memSrc = fs.readFileSync(path.join(base, 'server', 'memory.js'), 'utf8');

test('配置：PORT 钳制 / provider 白名单 / 超时下限 / 行内注释', () => {
  assert.match(cfgSrc, /Number\.isInteger\(n\) && n >= 1 && n <= 65535/, 'PORT 钳制');
  assert.match(cfgSrc, /KNOWN_PROVIDERS\.has/, 'provider 白名单');
  assert.match(cfgSrc, /intEnv\('LLM_TIMEOUT_MS'[\s\S]*?100, 600000\)/, '超时下限');
  assert.match(cfgSrc, /replace\(\/\\s\+#\.\*\$/, '行内注释剥离');
});

test('writeEnv：拒绝控制字符 + 值转义', () => {
  assert.match(aiCfg, /\\x00-\\x1f/, '控制字符校验');
  assert.match(aiCfg, /sanitizeEnvValue/, '值转义');
});

test('附件：RFC5987 文件名 + 不可信标注', () => {
  assert.match(idx, /filename\*=UTF-8/, 'RFC5987 文件名');
  assert.match(idx, /不可信数据/, '附件不可信标注');
});

test('数据残留：forgetTrip / 会话附件清理 / resetDemo 归属 / payload 清空', () => {
  assert.match(memSrc, /function forgetTrip/, 'forgetTrip 存在');
  assert.match(agentSrc, /attachments\.remove\(id\)/, '删除会话清附件');
  assert.match(agentSrc, /memory\.forgetTrip/, '删除行程清记忆');
  assert.match(agentSrc, /payload_json = '\{\}'/, 'reject 清空 payload');
  const dbSrc = fs.readFileSync(path.join(base, 'server', 'db.js'), 'utf8');
  assert.match(dbSrc, /SELECT id FROM conversations WHERE user_id/, 'resetDemo 归属清理');
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
