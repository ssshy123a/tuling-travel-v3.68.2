// 静态断言保留说明（分类：加载契约）：保护 index.html 仅以 module 加载 /js/main.js，旧兼容入口已清理；MIME/CSP 由本文件 HTTP 探针验证，模块接线由 DOM 桩 import 行为测试验证。
// 前端 ES module 拆分回归：
// 1) index.html 使用 <script type="module" src="/js/main.js">，不再保留旧 app.js；
// 2) 静态资源服务 /js/*.js 的 MIME、CSP（script-src 'self'）与缓存头；
// 3) 用最小 DOM/fetch 桩真实 import main.mjs，验证模块接线、状态刷新、当前行程选择与渲染函数。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const JS_DIR = path.join(ROOT, 'public', 'js');
const MODULES = ['pure.js', 'utils.js', 'state.js', 'api.js', 'visitor-photos.js', 'render-sidebar.js', 'render-chat.js', 'render-debug.js', 'render-map.js', 'main.js'];

test('静态：index.html 使用 ES module 入口，模块文件齐全，旧 app.js 已删除', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /<script type="module" src="\/js\/main\.js(?:\?[^"]*)?"><\/script>/, '页面以 module 加载 /js/main.js（允许携带缓存刷新版本号）');
  assert.ok(!html.includes('/app.js'), '页面不再引用旧 app.js');
  for (const f of MODULES) assert.ok(fs.existsSync(path.join(JS_DIR, f)), `${f} 应存在`);

  const main = fs.readFileSync(path.join(JS_DIR, 'main.js'), 'utf8');
  assert.match(main, /from '\.\/render-sidebar\.js(?:\?[^']*)?'/, 'main 导入侧栏模块');
  assert.match(main, /from '\.\/render-chat\.js(?:\?[^']*)?'/, 'main 导入对话模块');
  const chat = fs.readFileSync(path.join(JS_DIR, 'render-chat.js'), 'utf8');
  assert.match(chat, /from '\.\/render-debug\.js(?:\?[^']*)?'/, 'render-chat 导入调试渲染模块');

  assert.equal(fs.existsSync(path.join(ROOT, 'public', 'app.js')), false, '旧 app.js 应删除');
});

test('静态资源：/js/*.js 以 JS MIME 提供，CSP 允许 self 脚本，缓存头存在', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-mod-csp-'));
  const keys = ['ENV_PATH', 'DATA_DIR', 'DB_PATH', 'USE_MOCK'];
  const prev = {};
  for (const k of keys) prev[k] = process.env[k];
  process.env.ENV_PATH = path.join(tmp, '.env');
  fs.writeFileSync(process.env.ENV_PATH, '');
  process.env.DATA_DIR = tmp;
  process.env.DB_PATH = path.join(tmp, 'app.db');
  process.env.USE_MOCK = '1';
  const db = require('../server/db');
  const { createServer } = require('../server/index');
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    for (const p of ['/', '/style.css', '/js/main.js', '/js/state.js', '/js/api.js', '/js/render-chat.js', '/js/render-sidebar.js', '/js/render-debug.js', '/js/utils.js']) {
      const r = await fetch(base + p);
      assert.equal(r.status, 200, `${p} 应 200`);
      const csp = r.headers.get('content-security-policy') || '';
      assert.match(csp, /script-src 'self'/, `${p} CSP 应允许 self 脚本（module import 同源）`);
      assert.match(r.headers.get('cache-control') || '', /no-store/, `${p} 应禁止缓存，避免更新后浏览器仍使用旧样式/旧模块`);
      if (p.startsWith('/js/')) assert.match(r.headers.get('content-type') || '', /javascript/, `${p} MIME 应为 JavaScript`);
    }
    const html = await (await fetch(base + '/')).text();
    assert.match(html, /<script type="module" src="\/js\/main\.js(?:\?[^"]*)?"><\/script>/);
  } finally {
    await new Promise((r) => srv.close(r));
    try { db.close(); } catch (_) { /* ignore */ }
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test('ES module 接线：桩 DOM 导入 main，刷新状态、选择当前行程、渲染消息/行程/调试信息不抛错', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-mod-esm-'));
  const out = path.join(tmp, 'js');
  fs.mkdirSync(out);
  for (const f of MODULES) {
    let s = fs.readFileSync(path.join(JS_DIR, f), 'utf8');
    s = s.replace(/from '\.\/([a-z-]+)\.js(?:\?[^']*)?'/g, "from './$1.mjs'");
    fs.writeFileSync(path.join(out, f.replace(/\.js$/, '.mjs')), s, 'utf8');
  }

  const makeClassList = () => ({ add() {}, remove() {}, toggle() {}, contains() { return false; } });
  class El {
    constructor(tag = 'div') {
      this.tagName = tag; this.children = []; this.style = {}; this.dataset = {}; this.classList = makeClassList();
      this.textContent = ''; this.innerHTML = ''; this.disabled = false; this.value = ''; this.title = '';
      this.scrollTop = 0; this.scrollHeight = 10; this.accept = ''; this.files = []; this.parentElement = { title: '' };
    }
    addEventListener() {} removeEventListener() {} appendChild(c) { this.children.push(c); return c; }
    remove() {} querySelector() { return new El(); } querySelectorAll() { return []; } focus() {} click() {}
    setAttribute() {} getAttribute() { return null; }
  }
  const els = new Map();
  const doc = {
    getElementById(id) { if (!els.has(id)) els.set(id, new El()); return els.get(id); },
    querySelectorAll() { return []; }, querySelector() { return null; },
    createElement(tag) { return new El(tag); }, addEventListener() {}, activeElement: null, body: new El('body'),
  };
  const store = new Map();
  const jsonResp = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj), body: null });
  let serverTrip = null;
  const fetchStub = async (url) => {
    const u = String(url);
    if (u.startsWith('/api/current-trip')) { serverTrip = 42; return jsonResp({ ok: true, currentTripId: 42 }); }
    if (u.startsWith('/api/state')) {
      return jsonResp({
        mode: 'local', version: '3.68.2', currentTripId: serverTrip,
        trips: [{ id: 42, destination: '成都', days: 2, preferences: [], itinerary: [], packItems: [] }],
        memory: { facts: [], preferences: [], recentEvents: [] }, knowledge: {}, stats: {}, knowledgeSearch: {},
      });
    }
    if (u.startsWith('/api/health')) return jsonResp({ mode: 'local', model: 'rule-only', version: '3.68.2' });
    if (u.startsWith('/api/workbench')) return jsonResp({ completed: 0, total: 7, stages: [], next: [], destination: null });
    if (u.startsWith('/api/messages')) return jsonResp({ conversation: null, messages: [] });
    return jsonResp({ ok: true });
  };

  const saved = {
    document: globalThis.document, window: globalThis.window, localStorage: globalThis.localStorage,
    requestAnimationFrame: globalThis.requestAnimationFrame, fetch: globalThis.fetch,
    createObjectURL: globalThis.URL.createObjectURL, revokeObjectURL: globalThis.URL.revokeObjectURL,
  };
  globalThis.document = doc;
  globalThis.window = { confirm: () => true };
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
  globalThis.URL.createObjectURL = () => 'blob:x';
  globalThis.URL.revokeObjectURL = () => {};
  globalThis.fetch = fetchStub;

  try {
    const main = await import(pathToFileURL(path.join(out, 'main.mjs')).href);
    const state = await import(pathToFileURL(path.join(out, 'state.mjs')).href);
    const sidebar = await import(pathToFileURL(path.join(out, 'render-sidebar.mjs')).href);
    const chat = await import(pathToFileURL(path.join(out, 'render-chat.mjs')).href);
    const debug = await import(pathToFileURL(path.join(out, 'render-debug.mjs')).href);
    await new Promise((r) => setTimeout(r, 30)); // 等 init 内的异步刷新完成
    await main.refreshState();
    assert.equal(els.get('memory-count').textContent, '0 条');
    assert.match(els.get('workbench-progress').textContent, /0 \/ 7/);
    assert.ok(main.sendMessage === undefined, 'sendMessage 由 render-chat 导出（main 不再重复导出）');
    assert.equal(typeof chat.sendMessage, 'function');

    await main.chooseCurrentTrip(42);
    assert.equal(state.appState.currentTripId, 42, '服务端确认后写入 appState');
    assert.equal(store.get('tuling_current_trip_id'), '42', '同步 localStorage 缓存');

    sidebar.renderTrips([{ id: 42, destination: '成都', days: 2, preferences: [], itinerary: [] }]);
    const tripHtml = els.get('trip-box').innerHTML;
    assert.match(tripHtml, /trip-current-badge/, '当前行程徽标');
    assert.match(tripHtml, /设为当前行程|当前行程/, '行程卡片提供选择入口');

    const { bubble } = chat.addMessage('assistant', '**加粗**');
    assert.match(bubble.innerHTML, /<strong>加粗<\/strong>/, 'addMessage 走 renderRich');

    debug.renderDebugMeta({ intent: 'chitchat', confidence: 0.9, source: 'rule', slots: null });
    assert.equal(state.appState.lastMeta.intent, 'chitchat', 'renderDebugMeta 写入调试状态');
  } finally {
    globalThis.document = saved.document;
    globalThis.window = saved.window;
    globalThis.localStorage = saved.localStorage;
    globalThis.requestAnimationFrame = saved.requestAnimationFrame;
    globalThis.fetch = saved.fetch;
    globalThis.URL.createObjectURL = saved.createObjectURL;
    globalThis.URL.revokeObjectURL = saved.revokeObjectURL;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});
