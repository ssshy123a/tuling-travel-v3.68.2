// 文档与接口规范一致性契约（防止实现与文档再次漂移）：
// 1) server/index.js 的 API_INDEX 声明路径/方法必须都在 docs/openapi.yaml 中（缺失时打印清单）；
// 2) OpenAPI provider enum 与 config.js KNOWN_PROVIDERS / ai-config.providers() 支持列表一致；
// 3) README / config.version / package.json / OpenAPI info.version 版本号一致；
// 4) F1/P1/E1 关键文档字段契约（workbench currentTripId/currentTrip、ChatInput.currentTripId、
//    ChatResult.workbench.currentTrip、PUT /api/current-trip、SSE 附件提示、会话日历导出路径）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-docs-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const norm = (s) => s.replace(/\r\n/g, '\n');
const config = require('../server/config');
const aiConfig = require('../server/ai-config');

function section(text, startMarker, endMarker) {
  const s = text.indexOf(startMarker);
  if (s < 0) return '';
  const e = text.indexOf(endMarker, s + startMarker.length);
  return e < 0 ? text.slice(s) : text.slice(s, e);
}

function parseOpenapiPaths(yaml) {
  const paths = new Map();
  let inPaths = false;
  let current = null;
  for (const line of yaml.split('\n')) {
    if (/^paths:\s*$/.test(line)) { inPaths = true; continue; }
    if (!inPaths) continue;
    if (/^\S/.test(line)) break;
    const pm = line.match(/^  (\/[^:]+):\s*$/);
    if (pm) {
      current = pm[1];
      if (!paths.has(current)) paths.set(current, new Set());
      continue;
    }
    const mm = line.match(/^    (get|post|put|delete|patch):\s*$/);
    if (mm && current) paths.get(current).add(mm[1].toUpperCase());
  }
  return paths;
}

test('API_INDEX 声明的接口路径/方法都在 docs/openapi.yaml 中存在（缺失时打印清单）', () => {
  const src = norm(read('server/index.js'));
  const block = section(src, 'const API_INDEX = [', '];');
  const entries = [...block.matchAll(/\[\s*'(GET|POST|PUT|DELETE|PATCH)',\s*'([^']+)'/g)]
    .map((m) => ({ method: m[1], path: m[2] }));
  assert.ok(entries.length >= 40, `API_INDEX 应解析出至少 40 条，实际 ${entries.length}`);

  const paths = parseOpenapiPaths(norm(read('docs/openapi.yaml')));
  const missing = [];
  for (const { method, path: p } of entries) {
    const methods = paths.get(p);
    if (!methods) missing.push(`${method} ${p} —— OpenAPI 缺少该路径`);
    else if (!methods.has(method)) missing.push(`${method} ${p} —— OpenAPI 该路径缺少 ${method} 方法`);
  }
  assert.equal(missing.length, 0, `API_INDEX 声明但 OpenAPI 缺失的接口（${missing.length} 条）：\n${missing.join('\n')}`);
});

test('OpenAPI provider enum 与 config.js KNOWN_PROVIDERS / ai-config.providers() 支持列表一致', () => {
  const openapi = norm(read('docs/openapi.yaml'));
  const aiInput = section(openapi, '    AiConfigInput:\n', '    AiStatus:\n');
  const enumMatch = aiInput.match(/enum:\s*\[([^\]]+)\]/);
  assert.ok(enumMatch, 'AiConfigInput.provider 应有 enum 列表');
  const openapiProviders = enumMatch[1].split(',').map((x) => x.trim()).filter(Boolean).sort();

  const cfgSrc = norm(read('server/config.js'));
  const knownMatch = cfgSrc.match(/const KNOWN_PROVIDERS = new Set\(\[([^\]]+)\]\)/);
  assert.ok(knownMatch, '应能从 config.js 解析 KNOWN_PROVIDERS');
  const known = [...knownMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  const supported = aiConfig.providers().map((p) => p.id).sort();

  assert.deepEqual(
    openapiProviders, known,
    `OpenAPI provider enum 与 config.js KNOWN_PROVIDERS 不一致：\nOpenAPI: ${openapiProviders.join(', ')}\nconfig : ${known.join(', ')}`,
  );
  assert.deepEqual(
    openapiProviders, supported,
    `OpenAPI provider enum 与 ai-config.providers() 不一致：\nOpenAPI: ${openapiProviders.join(', ')}\nai-config: ${supported.join(', ')}`,
  );
  assert.ok(openapiProviders.includes('siliconflow'), 'provider 列表应包含 siliconflow');
  assert.ok(openapiProviders.includes('pollinations'), 'provider 列表应包含 pollinations');
});

test('README 标题 / config.version / package.json / OpenAPI info.version 版本号一致', () => {
  const pkg = JSON.parse(read('package.json'));
  const openapi = norm(read('docs/openapi.yaml'));
  const infoVersionLine = openapi.split('\n').find((l) => /^  version: /.test(l));
  assert.ok(infoVersionLine, 'OpenAPI info.version 应存在');
  const infoVersion = infoVersionLine.split(':')[1].trim();
  const readme = norm(read('README.md'));
  const title = readme.split('\n')[0];

  assert.equal(pkg.version, config.version, 'package.json 与 config.version 应一致');
  assert.equal(infoVersion, config.version, 'OpenAPI info.version 与 config.version 应一致');
  assert.ok(title.includes(`v${config.version}`), `README 标题应包含 v${config.version}，实际：${title}`);
  assert.ok(readme.includes(`v${config.version}`), 'README 正文应包含当前版本号');
});

test('F1/P1/E1 文档契约：workbench currentTripId/currentTrip、ChatInput.currentTripId、ChatResult.workbench.currentTrip、PUT /api/current-trip、SSE 附件提示', () => {
  const openapi = norm(read('docs/openapi.yaml'));

  const wbBlock = section(openapi, '  /api/workbench:\n', '  /api/workbench/apply-ticket:\n');
  assert.match(wbBlock, /name: currentTripId/, '/api/workbench 应有 currentTripId 查询参数');
  assert.match(wbBlock, /currentTrip:\n/, '/api/workbench 响应应有 currentTrip');
  assert.match(
    wbBlock,
    /source:\s*\{\s*type: string, enum: \[draft, session_trip, selected_trip, only_trip, recent_trip, none\] \}/,
    'currentTrip.source 枚举应完整',
  );
  assert.match(wbBlock, /reminder:\n/, 'currentTrip 应包含 reminder 结构');
  assert.match(wbBlock, /countdownText:/, 'reminder 应说明 countdownText');
  assert.match(wbBlock, /packGroups:/, 'reminder 应说明 packGroups');

  const chatInput = section(openapi, '    ChatInput:\n', '    ChatResult:\n');
  assert.match(chatInput, /currentTripId:/, 'ChatInput 应包含 currentTripId');
  const chatResult = section(openapi, '    ChatResult:\n', '    Conversation:\n');
  assert.match(chatResult, /workbench:\n/, 'ChatResult 应包含 workbench');
  assert.match(chatResult, /currentTrip/, 'ChatResult.workbench 说明应提及 currentTrip');

  const chatBlock = section(openapi, '  /api/chat:\n', '  /api/chat/stream:\n');
  const streamBlock = section(openapi, '  /api/chat/stream:\n', '  /api/confirm:\n');
  assert.match(chatBlock, /ChatInput/, '/api/chat 请求体应引用 ChatInput');
  assert.match(streamBlock, /ChatInput/, '/api/chat/stream 请求体应引用 ChatInput');
  assert.match(streamBlock, /attachmentOmitted/, 'SSE 说明应包含 attachmentOmitted');
  assert.match(streamBlock, /attachmentTruncated/, 'SSE 说明应包含 attachmentTruncated');

  const curBlock = section(openapi, '  /api/current-trip:\n', '  /api/trips:\n');
  assert.match(curBlock, /^    put:/m, '/api/current-trip 应有 PUT 方法');
  assert.match(curBlock, /tripId: \{ type: integer, nullable: true/, 'tripId 应支持 null 清除选择');

  const paths = parseOpenapiPaths(openapi);
  assert.ok(paths.get('/api/conversations/{id}/calendar.ics')?.has('GET'), '会话草稿日历导出路径应在 OpenAPI 中');
});

test('README 功能说明与更新记录已同步本轮改动；DEPLOY.md 保留接口文档入口', () => {
  const readme = norm(read('README.md'));
  for (const kw of [
    'currentTripId', 'workbench.currentTrip', 'PUT /api/current-trip',
    '设为当前行程', '日期待定', '已结束', '更新记录', 'docs-contract.test.js',
  ]) {
    assert.ok(readme.includes(kw), `README 应包含文档/功能关键词：${kw}`);
  }
  const deploy = norm(read('DEPLOY.md'));
  assert.ok(deploy.includes('/api/openapi.yaml'), 'DEPLOY.md 应保留接口文档地址');
});

test('README 快速开始不写死过期测试数（数量以 node --test tests 实际输出为准）', () => {
  const readme = norm(read('README.md'));
  assert.doesNotMatch(readme, /\d+\s*个自动化测试/, 'README 不应写死过期的自动化测试数量（实际数量以命令输出为准）');
  const block = section(readme, '常用命令：', '```\n');
  const line = readme.split('\n').find((l) => /^node --test tests/.test(l));
  assert.ok(line, 'README 常用命令应包含 node --test tests');
  assert.match(line, /实际输出|真实输出/, 'README 的 node --test tests 说明应指向实际输出而不是固定旧数字');
  assert.ok(block, 'README 常用命令块应存在');
});

test('scripts/smoke.js 默认端口 3000（通过导出常量/resolveBase 验证，不依赖源码行格式）', () => {
  const smoke = require('../scripts/smoke');
  assert.equal(smoke.DEFAULT_PORT, 3000, '应导出 DEFAULT_PORT=3000（与 server 默认端口一致）');
  assert.equal(typeof smoke.resolveBase, 'function', '应导出 resolveBase 供契约测试直接验证');
  assert.equal(smoke.resolveBase({}), 'http://127.0.0.1:3000', '缺省应指向 3000');
  assert.equal(smoke.resolveBase({ PORT: '4567' }), 'http://127.0.0.1:4567', 'PORT 环境变量应可覆盖');
  assert.equal(smoke.resolveBase({ PORT: 'abc' }), 'http://127.0.0.1:3000', '非法 PORT 回退默认 3000');
  assert.equal(smoke.resolveBase({ BASE_URL: 'http://example.test:9', PORT: '4567' }), 'http://example.test:9', 'BASE_URL 优先');
  const src = norm(read('scripts/smoke.js'));
  assert.doesNotMatch(src, /127\.0\.0\.1:3100/, 'scripts/smoke.js 不应默认 3100');
});

test('当前文档不出现「默认 3100」；self-test-report 当前冒烟说明为 3000 且历史记录有历史标注', () => {
  for (const f of ['README.md', 'DEPLOY.md', 'docs/self-test-report.md', 'docs/演示流程.md']) {
    assert.doesNotMatch(norm(read(f)), /默认(连)?\s*3100/, `${f} 不应把 3100 当默认端口`);
  }
  const self = norm(read('docs/self-test-report.md'));
  assert.match(self, /默认连 3000|默认 3000/, 'self-test-report 的当前冒烟说明应为默认 3000');
  assert.match(self, /PORT|BASE_URL/, 'self-test-report 应说明端口/地址覆盖方式');
  assert.match(self, /历史/, '历史章节/历史记录应有明确历史标注');
});

test('B2-T3 文档契约：/api/messages 空结果、toMessageText、幂等 DELETE、limit/topN 缺省口径', () => {
  const openapi = norm(read('docs/openapi.yaml'));
  const readme = norm(read('README.md'));

  // 1) /api/messages：不存在/非本人 → 200 {conversation:null,messages:[]}（不 404、不泄漏）
  const messagesBlock = section(openapi, '  /api/messages:\n', '  /api/current-trip:\n');
  assert.match(messagesBlock, /conversation:null/, 'OpenAPI /api/messages 应写明 conversation:null 空结果');
  assert.match(messagesBlock, /messages:\s*\[\]/, 'OpenAPI /api/messages 应写明 messages:[] 空数组');

  // 2) /api/conversations/{id} DELETE 幂等
  const convBlock = section(openapi, '  /api/conversations/{id}:\n', '  /api/messages:\n');
  assert.match(convBlock, /幂等/, 'OpenAPI DELETE /api/conversations/{id} 应写明幂等');
  assert.match(convBlock, /deleted:false|deleted: false/, 'OpenAPI 应写明重复/不存在/非本人返回 deleted:false');

  // 3) ChatInput.message toMessageText 收敛规则
  const chatInput = section(openapi, '    ChatInput:\n', '    ChatResult:\n');
  assert.match(chatInput, /toMessageText/, 'OpenAPI ChatInput.message 应说明 toMessageText 收敛规则');
  assert.match(chatInput, /数组/, 'OpenAPI 应说明数组递归拼接');
  assert.match(chatInput, /text.*content.*message.*value/, 'OpenAPI 应列出对象取值字段 text/content/message/value');

  // 4) limit/topN 缺省口径
  assert.match(openapi, /Limit:[\s\S]{0,500}缺省 20/, 'OpenAPI Limit 参数应写明缺省 20');
  assert.match(openapi, /name: topN[\s\S]{0,500}缺省 5/, 'OpenAPI topN 参数应写明缺省 5');

  // 5) README 同步同一组口径
  assert.match(readme, /conversation:null/, 'README 应写明 /api/messages 空结果 conversation:null');
  assert.match(readme, /deleted:false/, 'README 应写明 DELETE 幂等 deleted:false');
  assert.match(readme, /toMessageText/, 'README 应写 toMessageText 收敛规则');
  assert.match(readme, /limit=20/, 'README 应写明 limit 缺省 20');
  assert.match(readme, /topN=5/, 'README 应写明 topN 缺省 5');
});

test('P4 演示流程：最新会话/工作台/超长文本口径与真实按钮名', () => {
  const doc = norm(read('docs/演示流程.md'));
  assert.match(doc, /四·补四/, '应新增 v3.68.2 最新回归演示章节');
  assert.match(doc, /会话切换 \/ 工作台形成 \/ 超长文本/, '章节标题应覆盖三项最新流程');
  assert.match(doc, /没有名为「形成工作台」的字面按钮/, '应说明当前源码没有字面按钮，避免演示时找不到');
  assert.match(doc, /确认保存/, '应使用真实按钮名「确认保存」');
  assert.match(doc, /三块面板/, '应明确三块面板跟随当前会话');
  assert.match(doc, /无内容/, '应明确无内容时的空态口径');
  assert.match(doc, /320\/375\/480/, '应包含典型窄屏宽度');
  assert.match(doc, /823\/823/, '测试总数应同步为当前全量结果');
  assert.match(doc, /P2/, '应同步新会话不自动回退单一/最近行程的 P2 口径');
  assert.match(doc, /偏好适配/, '应同步 P1 长期记忆偏好适配测试说明');
  assert.doesNotMatch(doc, /再点「保存」/, '不应残留旧按钮名「保存」');
  assert.doesNotMatch(doc, /当前行程表只显示草稿/, '不应保留与 currentTrip 口径冲突的旧标题');
  assert.doesNotMatch(doc, /全量 `node --test tests\/`（87 个文件）/, '不应保留旧测试总数/文件数');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
