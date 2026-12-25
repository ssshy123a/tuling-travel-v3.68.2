#!/usr/bin/env node
// A6：零运行时依赖的本地浏览器冒烟脚本（Node 内置 WebSocket + 本机 Edge/Chrome CDP）。
//
// 特点：
// - 不引入任何 npm 依赖；不修改业务代码；不进入 node --test tests（按需手动运行）。
// - 自动在隔离服务上运行：PORT=3107、HOST=127.0.0.1、USE_MOCK=1、LLM_PROVIDER=local、
//   ENV_PATH/DATA_DIR/DB_PATH 全部指向临时目录（文件在脚本结束时清理），绝不触碰正式 app.db/.env。
// - 检测不到 Edge/Chrome（或 Node 无 WebSocket）时自动 skip（退出码 0，写入跳过日志）。
// - 产物：docs/e2e-browser-smoke-<日期>/screenshots/*.png、result.json、e2e-smoke.log
//
// 用法：
//   node scripts/e2e-browser-smoke.js
//   node scripts/e2e-browser-smoke.js --out docs/e2e-browser-smoke-2026-12-22
//   E2E_BROWSER="C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" node scripts/e2e-browser-smoke.js
//
// B4-T1 扩展（仍为零依赖、按需运行、不进入 node --test tests）：
// - 性能基线：页面加载/首屏可用/发送→回复/面板刷新/附件/会话切换/删除/截断刷新耗时，写入 result.json 的 performance.timings；
// - 可访问性：Tab 顺序、Enter 打开弹窗、Escape 关闭、按钮可读名称、焦点可见样式（DOM 可判定项；其余列人工检查）；
// - 会话 UI 真实浏览器回归（B3-T2 深化）：2 条会话切换+刷新保持、删除二次确认（取消/确认）、>20 条时首屏 20 条并可点击「加载更多」加载到全部（B4-T4）。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3107;
const HOST = '127.0.0.1';
const BASE = `http://${HOST}:${PORT}`;

function argValue(name, def) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return def;
}
function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const OUT_DIR = path.resolve(argValue('--out', path.join(ROOT, 'docs', `e2e-browser-smoke-${today()}`)));
const SHOT_DIR = path.join(OUT_DIR, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const logLines = [];
function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}`;
  console.log(line);
  logLines.push(line);
}
function saveLog(extra) {
  try {
    if (extra) logLines.push(extra);
    fs.writeFileSync(path.join(OUT_DIR, 'e2e-smoke.log'), logLines.join('\n') + '\n', 'utf8');
  } catch (_) { /* ignore */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  if (process.env.E2E_BROWSER === 'none') return null; // 自测 skip 路径：强制「检测不到浏览器」
  if (process.env.E2E_BROWSER && fs.existsSync(process.env.E2E_BROWSER)) return process.env.E2E_BROWSER;
  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local ? path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium');
  }
  for (const c of candidates) {
    if (!c) continue;
    try { if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; } catch (_) { /* ignore */ }
  }
  return null;
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, HOST);
  });
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, HOST, () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}
function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('timeout')));
  });
}

class CDP {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
    this.handlers = [];
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')));
      this.ws.addEventListener('message', (ev) => {
        let msg;
        try {
          const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
          msg = JSON.parse(raw);
        } catch (_) { return; }
        if (msg.id) {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        } else {
          for (const h of this.handlers) { try { h(msg); } catch (_) { /* ignore */ } }
        }
      });
      this.ws.addEventListener('close', () => {
        for (const p of this.pending.values()) p.reject(new Error('CDP 连接已关闭'));
        this.pending.clear();
      });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(fn) { this.handlers.push(fn); }
  close() { try { this.ws.close(); } catch (_) { /* ignore */ } }
}

async function main() {
  const startedAt = Date.now();
  log(`A6/B4-T1 浏览器冒烟开始；输出目录：${OUT_DIR}`);
  const browserPath = findBrowser();
  if (!browserPath) {
    log('[skip] 未检测到本机 Edge/Chrome（可通过 E2E_BROWSER 指定可执行文件路径）');
    saveLog();
    fs.writeFileSync(path.join(OUT_DIR, 'result.json'), JSON.stringify({ status: 'skipped', reason: 'no-browser', at: new Date().toISOString() }, null, 2));
    return 0;
  }
  if (typeof WebSocket !== 'function') {
    log('[skip] 当前 Node 没有全局 WebSocket（需要 Node 22+），无法走 CDP');
    saveLog();
    fs.writeFileSync(path.join(OUT_DIR, 'result.json'), JSON.stringify({ status: 'skipped', reason: 'no-websocket', at: new Date().toISOString() }, null, 2));
    return 0;
  }
  if (!(await portFree(PORT))) {
    log(`[fail] 端口 ${PORT} 已被占用（本脚本要求隔离服务端口 ${PORT} 空闲）`);
    saveLog();
    return 1;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-e2e-smoke-'));
  const envFile = path.join(tmpDir, '.env');
  fs.writeFileSync(envFile, '', 'utf8');
  const serverEnv = {
    ...process.env,
    PORT: String(PORT),
    HOST,
    USE_MOCK: '1',
    LLM_PROVIDER: 'local',
    ENV_PATH: envFile,
    DATA_DIR: tmpDir,
    DB_PATH: path.join(tmpDir, 'app.db'),
    WEATHER_BASE_URL: 'http://127.0.0.1:1/v1',
  };
  log(`隔离服务：${BASE}（DATA_DIR=${tmpDir}，USE_MOCK=1，LLM_PROVIDER=local）`);
  const server = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d.toString(); });
  server.stderr.on('data', (d) => { serverLog += d.toString(); });

  let browser = null;
  let cdp = null;
  let browserVersion = '';
  const checks = [];
  const shots = [];
  const requests = [];
  const responses = [];
  const consoleExceptions = [];
  const consoleErrors = [];
  const logErrors = [];
  const timings = {};
  const dialogLog = [];
  let dialogMode = 'accept'; // 'accept' | 'dismiss'，由会话删除用例切换

  function record(step, ok, detail) {
    checks.push({ step, ok: Boolean(ok), detail: detail || '' });
    log(`${ok ? 'PASS' : 'FAIL'} ${step}${detail ? ' — ' + detail : ''}`);
    if (!ok) throw new Error(`检查失败：${step}${detail ? ' — ' + detail : ''}`);
  }
  async function evalJs(expression) {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r && r.exceptionDetails) {
      const desc = (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || 'evaluate exception';
      throw new Error(`${desc} :: ${expression.slice(0, 160)}`);
    }
    return r && r.result ? r.result.value : undefined;
  }
  async function waitFor(expression, opts = {}) {
    const timeout = opts.timeout || 15000;
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < timeout) {
      try {
        last = await evalJs(expression);
        if (last) return last;
      } catch (e) { last = 'ERR ' + e.message; }
      await sleep(150);
    }
    throw new Error(`等待超时（${timeout}ms）：${opts.label || expression}；last=${JSON.stringify(last)}`);
  }
  async function shot(name) {
    const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOT_DIR, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    shots.push({ name, file: path.relative(ROOT, file) });
    log(`截图：${path.relative(ROOT, file)}`);
  }
  async function click(selector) {
    const ok = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
    if (!ok) throw new Error(`点击失败，未找到元素：${selector}`);
  }
  async function typeAndSend(text) {
    // 上一轮 SSE 收尾时会短暂保持 sending=true（此时 sendMessage 会直接 return），先等发送按钮可用
    await waitFor(`document.getElementById('send-btn') && !document.getElementById('send-btn').disabled`, { timeout: 20000, label: '发送按钮可用' });
    const ok = await evalJs(`(() => {
      const ta = document.getElementById('chat-input');
      if (!ta) return false;
      ta.value = ${JSON.stringify(text)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const btn = document.getElementById('send-btn');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!ok) throw new Error('发送消息失败（找不到输入框/发送按钮）');
  }
  async function apiChat(message, conversationId) {
    const res = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, userId: 1, ...(conversationId ? { conversationId } : {}) }),
    });
    return res.json();
  }
  async function pressKey(key, code, vk) {
    const extra = key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {};
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, ...extra, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  }
  async function waitNode(fn, opts = {}) {
    const timeout = opts.timeout || 8000;
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { if (fn()) return true; } catch (_) { /* retry */ }
      await sleep(100);
    }
    throw new Error(`等待条件超时（${timeout}ms）：${opts.label || ''}`);
  }

  let exitCode = 0;
  try {
    // 1) 等隔离服务健康
    let health = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      try {
        const r = await httpGet(`${BASE}/api/health`);
        if (r.status === 200) { health = JSON.parse(r.body); break; }
      } catch (_) { /* retry */ }
      await sleep(300);
    }
    if (!health) throw new Error('隔离服务未在 30s 内就绪：\n' + serverLog.slice(-800));
    log(`隔离服务健康：version=${health.version} mode=${health.mode} provider=${health.provider || ''}`);

    // 2) 启动无头浏览器 + 连接 CDP
    const dbgPort = await freePort();
    const profileDir = path.join(tmpDir, 'browser-profile');
    const browserArgs = [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-background-networking', '--hide-scrollbars',
      `--remote-debugging-port=${dbgPort}`, '--remote-allow-origins=*',
      `--user-data-dir=${profileDir}`, '--window-size=1440,900', 'about:blank',
    ];
    browser = spawn(browserPath, browserArgs, { stdio: 'ignore' });
    log(`浏览器：${browserPath}`);
    let target = null;
    const bt0 = Date.now();
    while (Date.now() - bt0 < 20000) {
      try {
        const ver = await httpGet(`http://127.0.0.1:${dbgPort}/json/version`);
        if (ver.status === 200) {
          const v = JSON.parse(ver.body);
          browserVersion = v.Browser || '';
          const list = JSON.parse((await httpGet(`http://127.0.0.1:${dbgPort}/json/list`)).body);
          target = (Array.isArray(list) ? list : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (target) break;
        }
      } catch (_) { /* retry */ }
      await sleep(300);
    }
    if (!target) throw new Error('无法连接浏览器 CDP（20s 内未拿到 page target）');
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.open();
    cdp.on((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params && msg.params.exceptionDetails;
        consoleExceptions.push((d && (d.exception && d.exception.description || d.text)) || 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params && msg.params.type === 'error') {
        consoleErrors.push((msg.params.args || []).map((a) => a.value || a.description || '').join(' '));
      } else if (msg.method === 'Log.entryAdded' && msg.params && msg.params.entry && msg.params.entry.level === 'error') {
        logErrors.push(msg.params.entry.text || '');
      } else if (msg.method === 'Page.javascriptDialogOpening') {
        // B4-T1：会话删除的 window.confirm 由 CDP 接管；按 dialogMode 接受/取消。
        const rec = { type: msg.params.type, message: msg.params.message, action: dialogMode, at: Date.now() };
        dialogLog.push(rec);
        cdp.send('Page.handleJavaScriptDialog', { accept: dialogMode === 'accept' }).catch(() => {});
      } else if (msg.method === 'Network.requestWillBeSent') {
        requests.push({ method: msg.params.request.method, url: msg.params.request.url, postData: msg.params.request.postData || '' });
      } else if (msg.method === 'Network.responseReceived') {
        responses.push({ url: msg.params.response.url, status: msg.params.response.status, mime: msg.params.response.mimeType });
      }
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Network.enable');
    await cdp.send('DOM.enable');

    // --- E1 首次进入 ---
    const e1t0 = Date.now();
    await cdp.send('Page.navigate', { url: `${BASE}/` });
    await waitFor(`document.readyState === 'complete'`, { timeout: 20000, label: '页面 load' });
    timings.pageLoadMs = Date.now() - e1t0;
    await waitFor(`document.querySelectorAll('#messages .msg').length >= 1
      && /\\d+ \\/ 7/.test((document.getElementById('workbench-progress') || {}).textContent || '')
      && document.getElementById('app-version').textContent.trim() !== '—'`, { timeout: 20000, label: '首屏就绪' });
    timings.firstUsableMs = Date.now() - e1t0;
    const init = await evalJs(`({
      title: document.title,
      msgCount: document.querySelectorAll('#messages .msg').length,
      welcome: (document.querySelector('#messages .msg') || {}).textContent || '',
      progress: document.getElementById('workbench-progress').textContent,
      version: document.getElementById('app-version').textContent,
      chats: document.querySelectorAll('.left-col, .chat-col, .right-col').length,
    })`);
    record('E1 首次进入', init.title.includes('途灵') && init.msgCount >= 1 && init.chats === 3 && init.version !== '—',
      JSON.stringify({ title: init.title, msgs: init.msgCount, progress: init.progress, version: init.version, cols: init.chats }));
    await shot('01-first-load.png');

    // --- E2 发送 / 流式渲染 ---
    const beforeAssistant = await evalJs(`document.querySelectorAll('#messages .msg.assistant').length`);
    const e2t0 = Date.now();
    await typeAndSend('我想去成都玩3天，12月25日出发，预算5000');
    await waitFor(`(() => {
      const as = document.querySelectorAll('#messages .msg.assistant');
      if (as.length < ${beforeAssistant + 1}) return false;
      const last = as[as.length - 1];
      return !last.querySelector('.typing') && last.textContent.length > 15
        && /成都/.test((document.getElementById('workbench-summary') || {}).textContent || '')
        && /3 天/.test((document.getElementById('workbench-summary') || {}).textContent || '');
    })()`, { timeout: 30000, label: '规划回复渲染完成' });
    timings.sendReplyMs = Date.now() - e2t0;
    const plan = await evalJs(`({
      last: (() => { const as = document.querySelectorAll('#messages .msg.assistant'); return as[as.length - 1].textContent || ''; })(),
      summary: document.getElementById('workbench-summary').textContent,
      progress: document.getElementById('workbench-progress').textContent,
    })`);
    const streamRes = responses.find((r) => /\/api\/chat\/stream/.test(r.url) && r.status === 200);
    record('E2 发送/流式渲染', /成都/.test(plan.last) && plan.last.length > 15 && Boolean(streamRes) && streamRes.mime.includes('text/event-stream'),
      JSON.stringify({ replyHead: plan.last.slice(0, 60), progress: plan.progress, sseMime: streamRes && streamRes.mime }));
    await shot('02-plan-stream.png');

    // --- E3 附件 ---
    const attachName = 'e2e-attach-附件.txt';
    const attachPath = path.join(tmpDir, attachName);
    fs.writeFileSync(attachPath, 'E2E-ATTACH-OK 成都三日游 附件冒烟\n', 'utf8');
    const doc = await cdp.send('DOM.getDocument', { depth: 1 });
    const q = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-input' });
    if (!q.nodeId) throw new Error('未找到 #file-input');
    const e3t0 = Date.now();
    await cdp.send('DOM.setFileInputFiles', { files: [attachPath], nodeId: q.nodeId });
    await waitFor(`document.querySelectorAll('#attachment-stage .attach-item').length >= 1`, { timeout: 8000, label: '附件进入暂存区' });
    timings.attachmentStageMs = Date.now() - e3t0;
    const beforeAttachAssistant = await evalJs(`document.querySelectorAll('#messages .msg.assistant').length`);
    const e3t1 = Date.now();
    await typeAndSend('请识别并总结这个附件');
    await waitFor(`(() => {
      const as = document.querySelectorAll('#messages .msg.assistant');
      if (as.length < ${beforeAttachAssistant + 1}) return false;
      const last = as[as.length - 1];
      return !last.querySelector('.typing') && last.textContent.length > 10
        && document.querySelectorAll('.msg-attachments').length >= 1;
    })()`, { timeout: 30000, label: '附件消息完成' });
    timings.attachmentReplyMs = Date.now() - e3t1;
    const att = await evalJs(`({
      stage: document.querySelectorAll('#attachment-stage .attach-item').length,
      links: [...document.querySelectorAll('.msg-attachments .msg-attach-file')].map((x) => x.textContent),
      badges: [...document.querySelectorAll('.msg-attachments .ocr-badge, .msg .ocr-badge')].map((x) => x.textContent),
      attachBlocks: document.querySelectorAll('.msg-attachments').length,
    })`);
    const uploadReq = requests.find((r) => r.method === 'POST' && /\/api\/attachments$/.test(r.url));
    const chatAttachReq = requests.find((r) => /\/api\/chat\/stream/.test(r.url) && /attachments/.test(r.postData || ''));
    record('E3 附件上传与渲染', att.stage === 0 && att.links.some((t) => t.includes('e2e-attach-附件.txt')) && Boolean(uploadReq) && Boolean(chatAttachReq),
      JSON.stringify({ links: att.links, badges: att.badges, upload: Boolean(uploadReq), chatHasAttachments: Boolean(chatAttachReq) }));
    await shot('03-attachment.png');

    // --- E4 确认卡（保存行程） ---
    await typeAndSend('保存行程');
    await waitFor(`document.querySelector('.confirm-card button[data-decision="accept"]') !== null`, { timeout: 20000, label: '确认卡出现' });
    const confirmInfo = await evalJs(`({
      head: (document.querySelector('.confirm-card .confirm-head') || {}).textContent || '',
      summary: (document.querySelector('.confirm-card .confirm-summary') || {}).textContent || '',
      buttons: document.querySelectorAll('.confirm-card button[data-decision]').length,
    })`);
    await shot('04-confirm-card.png');
    const readWb = () => evalJs(`({
      progress: (document.getElementById('workbench-progress') || {}).textContent || '',
      done: [...document.querySelectorAll('#workbench-stages .wb-stage.done')].map((b) => b.dataset.stage),
      summary: (document.getElementById('workbench-summary') || {}).textContent || '',
    })`);
    const wbBeforeConfirm = await readWb();
    const e4t0 = Date.now();
    await click('.confirm-card button[data-decision="accept"]');
    await waitFor(`document.querySelector('.confirm-card.accepted') !== null
      && document.querySelectorAll('#trip-box .trip-card').length >= 1`, { timeout: 20000, label: '确认保存完成' });
    timings.confirmSaveMs = Date.now() - e4t0;
    const wbAfterConfirm = await readWb();
    const saved = await evalJs(`({
      status: (document.querySelector('.confirm-card .confirm-status') || {}).textContent || '',
      tripCount: document.getElementById('trip-count').textContent,
      cards: document.querySelectorAll('#trip-box .trip-card').length,
    })`);
    const progressNum = (w) => Number(String(w.progress).split('/')[0].trim()) || 0;
    record('E4 确认卡', confirmInfo.buttons === 2 && /保存/.test(confirmInfo.head) && /已保存|写入/.test(saved.status) && saved.cards >= 1
      && progressNum(wbAfterConfirm) >= progressNum(wbBeforeConfirm)
      && wbAfterConfirm.done.includes('saved')
      && /成都/.test(wbAfterConfirm.summary),
      JSON.stringify({ head: confirmInfo.head, status: saved.status, tripCount: saved.tripCount, wbBeforeConfirm, wbAfterConfirm }));
    await shot('05-after-save.png');

    // --- E5 多行程 / 当前面板 ---
    const p2 = await apiChat('我想去重庆玩2天，12月26日出发，预算3000');
    if (!p2 || !p2.conversationId) throw new Error('创建第二个行程失败：' + JSON.stringify(p2).slice(0, 200));
    const s2 = await apiChat('保存行程', p2.conversationId);
    if (!s2 || !s2.confirmation || !s2.confirmation.token) throw new Error('第二个行程未返回确认 token：' + JSON.stringify(s2).slice(0, 200));
    const confRes = await fetch(`${BASE}/api/confirm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: s2.confirmation.token, decision: 'accept', userId: 1 }),
    });
    const confJson = await confRes.json();
    if (!confRes.ok || !confJson.ok) throw new Error('第二个行程确认失败：' + JSON.stringify(confJson).slice(0, 200));

    const e5t0 = Date.now();
    await cdp.send('Page.reload');
    await waitFor(`document.readyState === 'complete'`, { timeout: 20000, label: 'reload 完成' });
    await waitFor(`document.querySelectorAll('#trip-box .trip-card').length >= 2
      && /\\d+ \\/ 7/.test((document.getElementById('workbench-progress') || {}).textContent || '')`, { timeout: 20000, label: '多行程面板就绪' });
    timings.panelRefreshMs = Date.now() - e5t0;
    const multi = await evalJs(`({
      cards: [...document.querySelectorAll('#trip-box .trip-card')].map((c) => c.textContent.replace(/\\s+/g, ' ').trim()),
      current: document.querySelectorAll('#trip-box .trip-card.current').length,
      packingSource: document.getElementById('packing-source').textContent,
      reminderSource: document.getElementById('sidebar-reminder-source').textContent,
    })`);
    await shot('06-multi-trips.png');
    const clicked = await evalJs(`(() => {
      const b = document.querySelector('.trip-current-btn:not(.is-current)') || document.querySelector('.trip-current-btn');
      if (!b) return false;
      b.click();
      return true;
    })()`);
    await waitFor(`document.querySelectorAll('#trip-box .trip-card.current').length === 1`, { timeout: 12000, label: '设为当前行程生效' });
    await waitFor(`(document.getElementById('toast').textContent || '').trim().length > 0`, { timeout: 10000, label: '切换当前行程提示' });
    const afterSwitch = await evalJs(`({
      current: document.querySelectorAll('#trip-box .trip-card.current').length,
      badge: (document.querySelector('#trip-box .trip-card.current .trip-current-badge') || {}).textContent || '',
      toast: document.getElementById('toast').textContent,
      packingSource: document.getElementById('packing-source').textContent,
      reminderSource: document.getElementById('sidebar-reminder-source').textContent,
    })`);
    record('E5 多行程当前面板', multi.cards.length >= 2 && afterSwitch.current === 1 && multi.packingSource === multi.reminderSource
      && Boolean(clicked) && afterSwitch.toast.trim().length > 0,
      JSON.stringify({ cards: multi.cards.length, currentBefore: multi.current, currentAfter: afterSwitch.current, source: multi.packingSource, toast: afterSwitch.toast.slice(0, 80) }));
    await shot('07-multi-trips-after-switch.png');

    // --- E6 AI 弹窗（焦点 + Tab 陷阱 + Esc） ---
    // 真实点击会让按钮获得焦点（openAiModal 记下 activeElement，关闭时还原）
    const e6t0 = Date.now();
    const aiBtnClicked = await evalJs(`(() => { const b = document.getElementById('btn-ai'); if (!b) return false; b.focus(); b.click(); return true; })()`);
    if (!aiBtnClicked) throw new Error('点击 AI 设置按钮失败');
    await waitFor(`!document.getElementById('ai-modal').classList.contains('hidden')`, { timeout: 8000, label: 'AI 弹窗打开' });
    timings.modalOpenMs = Date.now() - e6t0;
    await sleep(500);
    const modal = await evalJs(`(() => {
      const m = document.getElementById('ai-modal');
      const lb = m.getAttribute('aria-labelledby');
      return {
        hidden: m.classList.contains('hidden'),
        role: m.getAttribute('role'),
        ariaModal: m.getAttribute('aria-modal'),
        labelledBy: lb || '',
        labelText: lb ? ((document.getElementById(lb) || {}).textContent || '') : '',
        activeInside: m.contains(document.activeElement),
        status: (document.getElementById('ai-status-line') || {}).textContent || '',
      };
    })()`);
    let modalTrap = true;
    for (let i = 0; i < 8; i++) {
      await pressKey('Tab', 'Tab', 9);
      const inside = await evalJs(`document.getElementById('ai-modal').contains(document.activeElement)`);
      if (!inside) { modalTrap = false; break; }
    }
    await shot('08-ai-modal.png');
    await pressKey('Escape', 'Escape', 27);
    await waitFor(`document.getElementById('ai-modal').classList.contains('hidden')`, { timeout: 8000, label: 'Esc 关闭 AI 弹窗' });
    const focusBack = await evalJs(`document.activeElement && document.activeElement.id === 'btn-ai'`);
    record('E6 AI 弹窗', !modal.hidden && modal.role === 'dialog' && modal.ariaModal === 'true' && modal.activeInside && Boolean(focusBack) && modalTrap && modal.labelText.trim().length > 0,
      JSON.stringify({ role: modal.role, ariaModal: modal.ariaModal, labelledBy: modal.labelledBy, labelText: modal.labelText, activeInside: modal.activeInside, modalTrap, focusBack, status: modal.status.slice(0, 40) }));

    // --- E7 窄屏 ---
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 480, height: 900, deviceScaleFactor: 1, mobile: true });
    await sleep(500);
    const narrow = await evalJs(`({
      iw: window.innerWidth,
      dir: getComputedStyle(document.querySelector('.layout')).flexDirection,
      chatOrder: getComputedStyle(document.querySelector('.chat-col')).order,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      chatWidth: Math.round(document.querySelector('.chat-col').getBoundingClientRect().width),
    })`);
    await shot('09-narrow-480.png');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 768, height: 900, deviceScaleFactor: 1, mobile: true });
    await sleep(400);
    const narrow768 = await evalJs(`({
      iw: window.innerWidth,
      dir: getComputedStyle(document.querySelector('.layout')).flexDirection,
      chatOrder: getComputedStyle(document.querySelector('.chat-col')).order,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    })`);
    await shot('10-narrow-768.png');
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    record('E7 窄屏响应式', narrow.iw === 480 && narrow.dir === 'column' && narrow.chatOrder === '-1'
      && narrow768.dir === 'column' && narrow768.chatOrder === '-1',
      JSON.stringify({ w480: narrow, w768: narrow768 }));

    // --- E9 可访问性（键盘/名称/焦点样式） ---
    const a11y = await evalJs(`(() => {
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
      };
      const nameOf = (el) => {
        const lb = el.getAttribute('aria-labelledby');
        const lbText = lb ? ((document.getElementById(lb) || {}).textContent || '') : '';
        return (el.getAttribute('aria-label') || lbText || el.getAttribute('title') || el.textContent || '').trim();
      };
      const buttons = [...document.querySelectorAll('button')].filter(isVisible);
      const unnamed = buttons.filter((b) => !nameOf(b)).map((b) => b.id || b.className || '(button)');
      const core = ['btn-new-conv', 'btn-ai', 'btn-debug', 'btn-reset'].map((id) => {
        const b = document.getElementById(id);
        return { id, name: b ? nameOf(b) : '', tabIndex: b ? b.tabIndex : null };
      });
      return { visibleButtons: buttons.length, unnamed, core };
    })()`);
    await evalJs(`document.getElementById('btn-new-conv').focus()`);
    await pressKey('Tab', 'Tab', 9);
    const tab1 = await evalJs(`({ id: document.activeElement && document.activeElement.id, focusVisible: document.activeElement ? document.activeElement.matches(':focus-visible') : false, outlineWidth: document.activeElement ? getComputedStyle(document.activeElement).outlineWidth : '', outlineStyle: document.activeElement ? getComputedStyle(document.activeElement).outlineStyle : '', boxShadow: document.activeElement ? getComputedStyle(document.activeElement).boxShadow : '' })`);
    await pressKey('Tab', 'Tab', 9);
    const tab2 = await evalJs(`document.activeElement && document.activeElement.id`);
    await evalJs(`document.getElementById('btn-ai').focus()`);
    await pressKey('Enter', 'Enter', 13);
    await waitFor(`!document.getElementById('ai-modal').classList.contains('hidden')`, { timeout: 8000, label: 'Enter 打开 AI 弹窗' });
    const enterActiveInside = await evalJs(`document.getElementById('ai-modal').contains(document.activeElement)`);
    await pressKey('Escape', 'Escape', 27);
    await waitFor(`document.getElementById('ai-modal').classList.contains('hidden')`, { timeout: 8000, label: 'Escape 关闭 AI 弹窗（键盘）' });
    const a11yFocusRing = tab1.outlineWidth !== '0px' || tab1.boxShadow !== 'none';
    record('E9 可访问性：键盘 Tab/Enter/Escape、按钮名称、焦点样式', a11y.unnamed.length === 0 && a11y.core.every((x) => x.name && x.tabIndex >= 0) && tab1.id === 'btn-ai' && tab2 === 'btn-debug' && Boolean(enterActiveInside) && a11yFocusRing,
      JSON.stringify({ visibleButtons: a11y.visibleButtons, unnamed: a11y.unnamed.slice(0, 5), core: a11y.core, tab1: { id: tab1.id, focusVisible: tab1.focusVisible, outlineWidth: tab1.outlineWidth, outlineStyle: tab1.outlineStyle, boxShadow: tab1.boxShadow }, tab2, enterActiveInside, focusRing: a11yFocusRing }));

    // --- E10 会话 UI 真实浏览器回归：切换/刷新保持/删除确认 ---
    const convA = await apiChat('你好，浏览器会话A');
    const convB = await apiChat('你好，浏览器会话B');
    if (!convA.conversationId || !convB.conversationId || convA.conversationId === convB.conversationId) throw new Error('创建两条浏览器会话失败');
    await cdp.send('Page.reload');
    await waitFor(`document.readyState === 'complete'`, { timeout: 20000, label: '会话回归 reload 完成' });
    await waitFor(`document.querySelectorAll('#conv-list .conv-card').length >= 2`, { timeout: 20000, label: '会话列表渲染' });
    const listBefore = await evalJs(`({ cards: document.querySelectorAll('#conv-list .conv-card').length, count: (document.getElementById('conv-count') || {}).textContent || '' })`);

    const switchT0 = Date.now();
    const switchTarget = await evalJs(`(() => {
      const b = document.querySelector('#conv-list .conv-card:not(.current) .conv-switch-btn');
      if (!b) return null;
      const id = b.dataset.convId;
      b.click();
      return id;
    })()`);
    if (!switchTarget) throw new Error('没有可切换的非当前会话');
    await waitFor(`localStorage.getItem('tuling.conversationId') === ${JSON.stringify(switchTarget)}
      && document.getElementById('conv-label').textContent.includes('会话 #${switchTarget}')
      && document.querySelectorAll('#messages .msg').length >= 2`, { timeout: 15000, label: '切换会话完成' });
    timings.conversationSwitchMs = Date.now() - switchT0;

    const switchReloadT0 = Date.now();
    await cdp.send('Page.reload');
    await waitFor(`document.readyState === 'complete'`, { timeout: 20000, label: '切换后 reload 完成' });
    await waitFor(`localStorage.getItem('tuling.conversationId') === ${JSON.stringify(switchTarget)}
      && document.getElementById('conv-label').textContent.includes('会话 #${switchTarget}')
      && document.querySelectorAll('#messages .msg').length >= 2
      && document.querySelectorAll('#conv-list .conv-card.current').length === 1
      && document.querySelector('#conv-list .conv-card.current').dataset.convId === ${JSON.stringify(switchTarget)}`, { timeout: 20000, label: '刷新后会话仍保持' });
    timings.conversationSwitchReloadMs = Date.now() - switchReloadT0;
    await shot('11-conversation-list.png');

    const delTarget = await evalJs(`(() => {
      const c = document.querySelector('#conv-list .conv-card:not(.current)');
      return c ? c.dataset.convId : null;
    })()`);
    if (!delTarget) throw new Error('没有可删除的非当前会话');
    const beforeDeleteCards = await evalJs(`document.querySelectorAll('#conv-list .conv-card').length`);
    dialogMode = 'dismiss';
    dialogLog.length = 0;
    const delClickCancel = await evalJs(`(() => {
      const b = document.querySelector('#conv-list .conv-card[data-conv-id="${delTarget}"] .conv-delete-btn');
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!delClickCancel) throw new Error('未找到删除按钮（取消用例）');
    await waitNode(() => dialogLog.length > 0, { timeout: 5000, label: '删除取消确认框' });
    await sleep(350);
    const afterCancel = await evalJs(`({
      cards: document.querySelectorAll('#conv-list .conv-card').length,
      exists: !!document.querySelector('#conv-list .conv-card[data-conv-id="${delTarget}"]'),
      current: (document.querySelector('#conv-list .conv-card.current') || {}).dataset ? document.querySelector('#conv-list .conv-card.current').dataset.convId : null,
    })`);
    const cancelNoWrite = afterCancel.cards === beforeDeleteCards && afterCancel.exists === true
      && requests.filter((r) => r.method === 'DELETE' && r.url.includes(`/api/conversations/${delTarget}`)).length === 0;

    dialogMode = 'accept';
    dialogLog.length = 0;
    const delT0 = Date.now();
    await evalJs(`document.querySelector('#conv-list .conv-card[data-conv-id="${delTarget}"] .conv-delete-btn').click()`);
    await waitNode(() => dialogLog.some((x) => x.action === 'accept'), { timeout: 5000, label: '删除确认框（确认）' });
    await waitFor(`document.querySelectorAll('#conv-list .conv-card').length === ${beforeDeleteCards - 1}
      && !document.querySelector('#conv-list .conv-card[data-conv-id="${delTarget}"]')`, { timeout: 10000, label: '确认删除非当前会话' });
    timings.conversationDeleteMs = Date.now() - delT0;
    const afterNonCurrentDelete = await evalJs(`({
      cards: document.querySelectorAll('#conv-list .conv-card').length,
      label: document.getElementById('conv-label').textContent,
      current: (document.querySelector('#conv-list .conv-card.current') || {}).dataset ? document.querySelector('#conv-list .conv-card.current').dataset.convId : null,
      stored: localStorage.getItem('tuling.conversationId'),
      msgs: document.querySelectorAll('#messages .msg').length,
    })`);

    const beforeCurrentDelete = await evalJs(`document.querySelectorAll('#conv-list .conv-card').length`);
    dialogMode = 'accept';
    dialogLog.length = 0;
    const curDelT0 = Date.now();
    await evalJs(`document.querySelector('#conv-list .conv-card.current .conv-delete-btn').click()`);
    await waitNode(() => dialogLog.some((x) => x.action === 'accept'), { timeout: 5000, label: '删除当前会话确认框' });
    await waitFor(`localStorage.getItem('tuling.conversationId') === null
      && document.getElementById('conv-label').textContent.trim() === '新会话'
      && document.querySelectorAll('#conv-list .conv-card.current').length === 0
      && document.querySelectorAll('#conv-list .conv-card').length === ${beforeCurrentDelete - 1}`, { timeout: 10000, label: '删除当前会话回新会话' });
    timings.conversationCurrentDeleteMs = Date.now() - curDelT0;
    const afterCurrentDelete = await evalJs(`({
      cards: document.querySelectorAll('#conv-list .conv-card').length,
      label: document.getElementById('conv-label').textContent,
      stored: localStorage.getItem('tuling.conversationId'),
      currentCards: document.querySelectorAll('#conv-list .conv-card.current').length,
      msgText: document.getElementById('messages').textContent || '',
    })`);

    record('E10 会话 UI：切换/刷新保持、删除取消不删、确认删除非当前/当前会话', listBefore.cards >= 2 && Boolean(switchTarget) && Boolean(delTarget)
      && cancelNoWrite && afterNonCurrentDelete.cards === beforeDeleteCards - 1
      && afterNonCurrentDelete.current === switchTarget && afterNonCurrentDelete.stored === switchTarget && afterNonCurrentDelete.msgs >= 2
      && afterCurrentDelete.currentCards === 0 && afterCurrentDelete.stored === null
      && afterCurrentDelete.label.trim() === '新会话' && /你好，我是/.test(afterCurrentDelete.msgText),
      JSON.stringify({ listBefore, switchTarget, delTarget, afterCancel, afterNonCurrentDelete, afterCurrentDelete: { cards: afterCurrentDelete.cards, label: afterCurrentDelete.label, stored: afterCurrentDelete.stored, currentCards: afterCurrentDelete.currentCards } }));
    await shot('12-conversation-after-delete.png');

    // --- E11 >20 条会话：默认首屏 20 条 → 点击加载更多 → 可加载到全部 ---
    const batchT0 = Date.now();
    const batchIds = [];
    for (let i = 0; i < 21; i++) {
      const r = await apiChat(`你好，批量会话${i}`);
      if (!r || !r.conversationId) throw new Error(`批量创建会话失败：${i}`);
      batchIds.push(r.conversationId);
    }
    timings.conversationBatchCreateMs = Date.now() - batchT0;
    const truncReloadT0 = Date.now();
    await cdp.send('Page.reload');
    await waitFor(`document.readyState === 'complete'`, { timeout: 20000, label: '会话分页用例 reload 完成' });
    await waitFor(`document.querySelectorAll('#conv-list .conv-card').length === 20`, { timeout: 20000, label: '会话列表首屏 20 条' });
    timings.conversationTruncateReloadMs = Date.now() - truncReloadT0;
    const initialPage = await evalJs(`({
      cards: document.querySelectorAll('#conv-list .conv-card').length,
      count: (document.getElementById('conv-count') || {}).textContent || '',
      buttonVisible: (() => { const b = document.getElementById('conv-load-more'); return !!b && !b.classList.contains('hidden') && !b.disabled; })(),
    })`);
    let loadMoreClicks = 0;
    const loadMoreT0 = Date.now();
    for (let i = 0; i < 10; i++) {
      const canLoadMore = await evalJs(`(() => {
        const b = document.getElementById('conv-load-more');
        return !!b && !b.classList.contains('hidden') && !b.disabled;
      })()`);
      if (!canLoadMore) break;
      const beforeCards = await evalJs(`document.querySelectorAll('#conv-list .conv-card').length`);
      await click('#conv-load-more');
      await waitFor(`document.querySelectorAll('#conv-list .conv-card').length > ${beforeCards}
        || (() => { const b = document.getElementById('conv-load-more'); return b && b.classList.contains('hidden'); })()`, { timeout: 15000, label: '加载更多会话完成' });
      loadMoreClicks += 1;
    }
    timings.conversationLoadMoreMs = Date.now() - loadMoreT0;
    const apiList = await (await fetch(`${BASE}/api/conversations?userId=1&limit=100`)).json();
    const apiCount = Array.isArray(apiList.conversations) ? apiList.conversations.length : -1;
    const finalPage = await evalJs(`({
      cards: document.querySelectorAll('#conv-list .conv-card').length,
      count: (document.getElementById('conv-count') || {}).textContent || '',
      buttonHidden: (() => { const b = document.getElementById('conv-load-more'); return !b || b.classList.contains('hidden'); })(),
    })`);
    record('E11 >20 条会话加载更多（首屏 20，可加载到全部）', initialPage.cards === 20 && initialPage.buttonVisible && loadMoreClicks > 0
      && apiCount > 20 && finalPage.cards === apiCount && finalPage.buttonHidden,
      JSON.stringify({ initial: initialPage, final: finalPage, apiCount, loadMoreClicks, batchCreated: batchIds.length }));
    await shot('13-conversations-loaded-all.png');

    // --- E12 切换会话：行李清单/当前行程表/行前提醒跟随当前会话的 currentTrip ---
    const syncT0 = Date.now();
    const aFirst = await apiChat('去成都玩3天，预算3000，2027年1月10日出发');
    const aId = aFirst.conversationId;
    await apiChat('帮我列个行李清单', aId);
    const bFirst = await apiChat('去西安玩2天，预算2000，2027年2月10日出发');
    const bId = bFirst.conversationId;
    await apiChat('帮我列个行李清单', bId);
    await cdp.send('Page.reload');
    await waitFor(`document.readyState === 'complete'`, { timeout: 20000, label: '会话面板同步用例 reload 完成' });
    await waitFor(`document.querySelector('#conv-list .conv-switch-btn[data-conv-id="${aId}"]') !== null`, { timeout: 20000, label: 'A 会话卡片可见' });
    const readPanels = async () => evalJs(`({
      pack: document.getElementById('packing-box').innerHTML,
      packSrc: document.getElementById('packing-source').textContent,
      itinerary: document.getElementById('itinerary-box').innerHTML,
      reminder: document.getElementById('sidebar-reminder-box').innerHTML,
      reminderSrc: document.getElementById('sidebar-reminder-source').textContent,
    })`);
    await click(`#conv-list .conv-switch-btn[data-conv-id="${aId}"]`);
    await waitFor(`document.getElementById('packing-source').textContent.includes('成都') && document.getElementById('sidebar-reminder-source').textContent.includes('成都')`, { timeout: 20000, label: 'A 面板同步' });
    const panelsA = await readPanels();
    await click(`#conv-list .conv-switch-btn[data-conv-id="${bId}"]`);
    await waitFor(`document.getElementById('packing-source').textContent.includes('西安') && document.getElementById('sidebar-reminder-source').textContent.includes('西安')`, { timeout: 20000, label: 'B 面板同步' });
    const panelsB = await readPanels();
    await click(`#conv-list .conv-switch-btn[data-conv-id="${aId}"]`);
    await waitFor(`document.getElementById('packing-source').textContent.includes('成都') && document.getElementById('sidebar-reminder-source').textContent.includes('成都')`, { timeout: 20000, label: '切回 A 面板同步' });
    const panelsA2 = await readPanels();
    timings.conversationPanelSyncMs = Date.now() - syncT0;
    const noBInA = !panelsA.pack.includes('西安') && !panelsA.itinerary.includes('西安') && !panelsA.reminder.includes('西安');
    const noAInB = !panelsB.pack.includes('成都') && !panelsB.itinerary.includes('成都') && !panelsB.reminder.includes('成都');
    const itineraryChanged = panelsA.itinerary.length > 0 && panelsB.itinerary.length > 0 && panelsA.itinerary !== panelsB.itinerary;
    record('E12 切换会话三块面板跟随 currentTrip（A↔B 不串数据）', noBInA && noAInB && itineraryChanged && panelsA2.itinerary === panelsA.itinerary,
      JSON.stringify({ aId, bId, aSources: [panelsA.packSrc, panelsA.reminderSrc], bSources: [panelsB.packSrc, panelsB.reminderSrc], itineraryChanged, cutA: panelsA2.itinerary === panelsA.itinerary }));
    await shot('14-conversation-panels-sync.png');

    // --- E13 超长文本：行李清单/当前行程表/行前提醒在桌面与 320/375/480 不溢出 ---
    const longFixture = {
      destination: '超长目的地标题'.repeat(40),
      sourceLabel: '超长当前行程来源标注'.repeat(30),
      packItems: [
        { category: '超长分类标签'.repeat(30), name: '长中文段落'.repeat(80) },
        { category: '长英文URL分类', name: 'https://example.com/' + 'a'.repeat(260) + '?q=' + '1234567890'.repeat(20) },
        { category: '长标题分类', name: 'LONG_TITLE_' + 'X'.repeat(220) },
      ],
      itinerary: [{
        day: 1, date: '2027-01-01', title: '超长行程标题'.repeat(50),
        items: [
          { time: '09:00', name: '超长行程名称'.repeat(60), note: '超长备注'.repeat(60) },
          { time: '10:00', name: 'https://example.com/' + 'b'.repeat(220), note: '1234567890'.repeat(25) },
        ],
      }],
      reminder: {
        countdownText: '还有 3 天',
        tips: ['超长提醒'.repeat(80), 'https://example.com/' + 'c'.repeat(240), '1234567890'.repeat(30)],
        packCount: 3,
        packGroups: [
          { category: '超长清单分类'.repeat(30), names: ['超长清单项'.repeat(60), 'https://example.com/' + 'd'.repeat(220)] },
        ],
      },
    };
    await evalJs(`(async () => {
      const m = await import('/js/render-sidebar.js');
      const wb = { completed: 1, total: 7, stages: [], next: [], itinerary: [], currentTrip: { source: 'draft', sourceLabel: ${JSON.stringify(longFixture.sourceLabel)}, destination: ${JSON.stringify(longFixture.destination)}, days: 2, packItems: ${JSON.stringify(longFixture.packItems)}, itinerary: ${JSON.stringify(longFixture.itinerary)}, reminder: ${JSON.stringify(longFixture.reminder)} } };
      m.renderPacking(wb);
      m.renderSidebarReminder(wb);
      m.renderItinerary(wb);
      return true;
    })()`);
    const longResults = {};
    for (const width of [1440, 480, 375, 320]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 900 });
      await sleep(220);
      longResults[width] = await evalJs(`(() => {
        const ids = ['packing-panel', 'sidebar-reminder-panel', 'itinerary-panel'];
        const boxes = ['packing-box', 'sidebar-reminder-box', 'itinerary-box'];
        const overs = [];
        for (const id of ids.concat(boxes)) {
          const el = document.getElementById(id);
          if (el && el.scrollWidth > el.clientWidth + 1) overs.push({ id, sw: el.scrollWidth, cw: el.clientWidth });
        }
        const buttons = [...document.querySelectorAll('#packing-panel button, #sidebar-reminder-panel button, #sidebar-reminder-panel summary, #itinerary-panel button')].map((b) => ({ text: (b.textContent || '').slice(0, 24), sw: b.scrollWidth, cw: b.clientWidth }));
        const offenders = [];
        for (const el of document.querySelectorAll('body *')) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.right > document.documentElement.clientWidth + 1) {
            offenders.push({ tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 60), right: Math.round(r.right), width: Math.round(r.width) });
            if (offenders.length >= 10) break;
          }
        }
        return {
          iw: window.innerWidth,
          docClient: document.documentElement.clientWidth,
          docScroll: document.documentElement.scrollWidth,
          pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          overflowEls: overs,
          buttons,
          offenders,
        };
      })()`);
      if (width === 320) await shot('15-long-text-320.png');
      if (width === 480) await shot('15-long-text-480.png');
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await sleep(150);
    const longPass = [1440, 480, 375, 320].every((w) => {
      const r = longResults[w];
      return r.docScroll <= r.docClient && r.overflowEls.length === 0 && r.buttons.every((b) => b.sw <= b.cw + 1);
    });
    record('E13 超长文本不溢出（320/375/480/1440）', longPass, JSON.stringify(longResults));

    // --- E14 P1b：新会话不得回退到全局 selected/唯一/最近行程 ---
    const tripsInfo = await (await fetch(`${BASE}/api/trips?userId=1&limit=20`)).json();
    const selectedGlobalId = tripsInfo.currentTripId || (tripsInfo.trips && tripsInfo.trips[0] && tripsInfo.trips[0].id) || null;
    if (selectedGlobalId) {
      await fetch(`${BASE}/api/current-trip`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 1, tripId: selectedGlobalId }),
      });
    }
    await click('#btn-new-conv');
    await waitFor(`localStorage.getItem('tuling.conversationId') === null
      && (document.getElementById('workbench-progress') || {}).textContent === '0 / 7'
      && document.querySelectorAll('#packing-box .pack-item').length === 0
      && document.querySelectorAll('#itinerary-box .itin-day').length === 0
      && /尚未确定目的地/.test((document.getElementById('workbench-summary') || {}).textContent || '')`, { timeout: 15000, label: 'P1b 新会话空态' });
    const p1b = await evalJs(`({
      stored: localStorage.getItem('tuling.conversationId'),
      progress: (document.getElementById('workbench-progress') || {}).textContent || '',
      packItems: document.querySelectorAll('#packing-box .pack-item').length,
      itinDays: document.querySelectorAll('#itinerary-box .itin-day').length,
      reminderBadges: document.querySelectorAll('#sidebar-reminder-box .srem-badge').length,
      packingText: (document.getElementById('packing-box') || {}).textContent || '',
      itineraryText: (document.getElementById('itinerary-box') || {}).textContent || '',
      reminderText: (document.getElementById('sidebar-reminder-box') || {}).textContent || '',
      summary: (document.getElementById('workbench-summary') || {}).textContent || '',
    })`);
    const p1bPass = Boolean(selectedGlobalId) && p1b.stored === null && p1b.progress === '0 / 7'
      && p1b.packItems === 0 && p1b.itinDays === 0 && p1b.reminderBadges === 0
      && /还没有行程/.test(p1b.itineraryText)
      && /生成行程后/.test(p1b.reminderText)
      && /尚未确定目的地/.test(p1b.summary);
    record('E14 新会话不回退全局行程（P1b）', p1bPass, JSON.stringify({ selectedGlobalId, ...p1b }));
    await shot('16-new-session-p1b.png');

    // --- E8 控制台健康 ---
    record('E8 控制台无未捕获异常/错误', consoleExceptions.length === 0 && consoleErrors.length === 0 && logErrors.length === 0,
      JSON.stringify({ exceptions: consoleExceptions.slice(0, 3), consoleErrors: consoleErrors.slice(0, 3), logErrors: logErrors.slice(0, 3) }));

    // 产物
    const result = {
      status: 'pass',
      at: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      base: BASE,
      isolation: { PORT, HOST, USE_MOCK: '1', LLM_PROVIDER: 'local', DATA_DIR: path.basename(tmpDir) },
      browser: { path: browserPath, version: browserVersion },
      node: process.version,
      checks,
      screenshots: shots,
      performance: {
        timings,
        note: '毫秒；本机 headless 单次实测，仅作基线参考，不设硬阈值/不阻塞开发',
      },
      accessibility: {
        automated: checks.filter((c) => c.step.startsWith('E9 ')).map((c) => ({ step: c.step, ok: c.ok, detail: c.detail })),
        manual: [
          '屏幕阅读器对会话卡片/删除按钮的完整播报语义（自动仅检查可读名称）',
          '颜色对比度与高对比度/缩放 200% 下的可读性',
          'textarea#chat-input 目前依赖 placeholder 提示，是否需要补充显式 aria-label（本轮不改前端）',
          '所有主题/字体缩放下的焦点可见样式一致性（自动仅检查当前主题的 outline/box-shadow）',
        ],
      },
      dialogs: dialogLog,
      network: {
        totalRequests: requests.length,
        chatStream: requests.filter((r) => /\/api\/chat\/stream/.test(r.url)).length,
        attachmentUploads: requests.filter((r) => /\/api\/attachments$/.test(r.url) && r.method === 'POST').length,
      },
      console: { exceptions: consoleExceptions, errors: consoleErrors, logErrors },
    };
    fs.writeFileSync(path.join(OUT_DIR, 'result.json'), JSON.stringify(result, null, 2), 'utf8');
    log(`完成：${checks.length} 项检查全部通过；截图 ${shots.length} 张；耗时 ${Math.round((Date.now() - startedAt) / 1000)}s`);
    return 0;
  } catch (e) {
    log('[fail] ' + (e && e.stack ? e.stack : e));
    exitCode = 1;
    try {
      if (cdp) await shot('99-failure.png');
    } catch (_) { /* ignore */ }
    fs.writeFileSync(path.join(OUT_DIR, 'result.json'), JSON.stringify({
      status: 'fail', at: new Date().toISOString(), error: String(e && e.message || e),
      checks, screenshots: shots, console: { exceptions: consoleExceptions, errors: consoleErrors, logErrors },
    }, null, 2), 'utf8');
    return exitCode;
  } finally {
    saveLog();
    try { if (cdp) cdp.close(); } catch (_) { /* ignore */ }
    try {
      if (browser && browser.pid) {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore' });
        else browser.kill('SIGKILL');
      }
    } catch (_) { /* ignore */ }
    try { if (server && server.pid) server.kill(); } catch (_) { /* ignore */ }
    await sleep(400);
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); break; } catch (_) { await sleep(300); }
    }
  }
}

main().then((code) => { process.exitCode = code; }).catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  saveLog();
  process.exitCode = 1;
});
