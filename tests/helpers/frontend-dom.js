// 前端 ES module 行为测试的轻量浏览器桩（仅测试用，不改变浏览器加载路径）。
// 用法：
//   const dom = createBrowserStub({ localStorage: { 'tuling.conversationId': '5' } });
//   const restore = installBrowserGlobals(dom);       // 安装 document/window/localStorage/fetch 等桩
//   const mods = await loadFrontendModules();         // 复制 public/js/*.js 为 .mjs 并 import
//   ... 调 mods.chat / mods.sidebar / mods.main ...
//   restore(); mods.cleanup();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..', '..');
const JS_DIR = path.join(ROOT, 'public', 'js');

function createBrowserStub(options = {}) {
  const store = new Map(Object.entries(options.localStorage || {}));
  const els = new Map();
  const docHandlers = new Map();
  const dom = { document: null, window: { confirm: () => true }, localStorage: null, els, store };

  function createEl(tag) {
    const listeners = new Map();
    const classes = new Set();
    const attributes = new Map();
    const el = {
      tagName: tag, children: [], style: {}, dataset: {}, disabled: false, value: '', title: '',
      accept: '', files: [], textContent: '', _innerHTML: '', scrollTop: 0, scrollHeight: 10,
      removed: false, parentElement: { title: '' }, __trapBound: false,
      classList: {
        add(...cs) { cs.forEach((c) => classes.add(c)); },
        remove(...cs) { cs.forEach((c) => classes.delete(c)); },
        toggle(c, force) {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
        contains(c) { return classes.has(c); },
      },
      get innerHTML() { return this._innerHTML; },
      set innerHTML(v) { this._innerHTML = String(v); },
      appendChild(c) { this.children.push(c); if (c) c.parentElement = this; return c; },
      remove() { this.removed = true; },
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
      removeEventListener(type, fn) {
        const arr = listeners.get(type) || [];
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      },
      dispatch(type, ev = {}) {
        const e = {
          type, currentTarget: el, target: el, defaultPrevented: false, _stopped: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this._stopped = true; },
          ...ev,
        };
        for (const fn of (listeners.get(type) || []).slice()) fn(e);
        return e;
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      focus() { dom.document.activeElement = el; },
      click() { return this.dispatch('click'); },
      setAttribute(name, value) { attributes.set(String(name), String(value)); },
      getAttribute(name) { return attributes.has(String(name)) ? attributes.get(String(name)) : null; },
    };
    return el;
  }

  const document = {
    getElementById(id) { if (!els.has(id)) els.set(id, createEl('div')); return els.get(id); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    createElement(tag) { return createEl(tag); },
    addEventListener(type, fn) {
      if (!docHandlers.has(type)) docHandlers.set(type, []);
      docHandlers.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docHandlers.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatch(type, ev = {}) {
      const e = { type, target: null, currentTarget: document, preventDefault() {}, ...ev };
      for (const fn of (docHandlers.get(type) || []).slice()) fn(e);
      return e;
    },
    activeElement: null,
    body: null,
  };
  document.body = createEl('body');
  dom.document = document;
  dom.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  dom.createElement = (tag) => createEl(tag);
  return dom;
}

function jsonResponse(obj) {
  return {
    ok: true, status: 200,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
    body: null,
  };
}

function defaultFetch() {
  return async (url) => {
    const u = String(url);
    if (u.startsWith('/api/state')) {
      return jsonResponse({
        mode: 'local', version: '3.68.2', currentTripId: null, trips: [],
        memory: { facts: [], preferences: [], recentEvents: [] }, knowledge: {}, stats: {}, knowledgeSearch: {},
      });
    }
    if (u.startsWith('/api/health')) return jsonResponse({ mode: 'local', model: 'rule-only', version: '3.68.2' });
    if (u.startsWith('/api/workbench')) return jsonResponse({ completed: 0, total: 7, stages: [], next: [], destination: null });
    if (u.startsWith('/api/messages')) return jsonResponse({ conversation: null, messages: [] });
    return jsonResponse({ ok: true });
  };
}

function installBrowserGlobals(dom, fetchImpl) {
  const g = globalThis;
  const saved = {
    document: g.document, window: g.window, localStorage: g.localStorage,
    requestAnimationFrame: g.requestAnimationFrame, fetch: g.fetch,
    createObjectURL: g.URL.createObjectURL, revokeObjectURL: g.URL.revokeObjectURL,
  };
  g.document = dom.document;
  g.window = dom.window;
  g.localStorage = dom.localStorage;
  g.requestAnimationFrame = (fn) => { fn(); return 0; };
  g.URL.createObjectURL = () => 'blob:x';
  g.URL.revokeObjectURL = () => {};
  g.fetch = fetchImpl || defaultFetch();
  return () => {
    g.document = saved.document;
    g.window = saved.window;
    g.localStorage = saved.localStorage;
    g.requestAnimationFrame = saved.requestAnimationFrame;
    g.fetch = saved.fetch;
    g.URL.createObjectURL = saved.createObjectURL;
    g.URL.revokeObjectURL = saved.revokeObjectURL;
  };
}

function copyModulesToTmp() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-fe-mod-'));
  const out = path.join(tmp, 'js');
  fs.mkdirSync(out);
  for (const f of fs.readdirSync(JS_DIR).filter((x) => x.endsWith('.js'))) {
    let s = fs.readFileSync(path.join(JS_DIR, f), 'utf8');
    s = s.replace(/from '\.\/([a-z-]+)\.js(?:\?[^']*)?'/g, "from './$1.mjs'");
    fs.writeFileSync(path.join(out, f.replace(/\.js$/, '.mjs')), s, 'utf8');
  }
  return { tmp, out };
}

async function loadFrontendModules() {
  const { tmp, out } = copyModulesToTmp();
  const load = (name) => import(pathToFileURL(path.join(out, `${name}.mjs`)).href);
  const main = await load('main');
  const [chat, sidebar, debug, state, api, pure] = await Promise.all([
    load('render-chat'), load('render-sidebar'), load('render-debug'), load('state'), load('api'), load('pure'),
  ]);
  return { main, chat, sidebar, debug, state, api, pure, tmp, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

// 只加载指定模块（不加载 main，避免入口 init 的异步刷新干扰初始状态断言）
async function loadFrontendModuleOnly(name) {
  const { tmp, out } = copyModulesToTmp();
  const module = await import(pathToFileURL(path.join(out, `${name}.mjs`)).href);
  return { module, tmp, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

module.exports = {
  createBrowserStub, installBrowserGlobals, loadFrontendModules, loadFrontendModuleOnly, defaultFetch, jsonResponse,
};
