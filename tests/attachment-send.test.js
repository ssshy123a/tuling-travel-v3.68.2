// 静态断言保留说明（分类：接线契约）：保护 sendMessage 切片内的附件提示变量与「不得从 data 读取 attachmentOmitted/Truncated」的字段契约；发送流程需 SSE/DOM 桩，完整行为由本文件 vm 行为断言与 tests/api-contract.test.js 覆盖。
// 附件发送回归：旧版单文件前端的 sendMessage 曾引用未定义的 data.attachmentOmitted/Truncated，
// 导致任何带附件的消息在上传阶段就抛 ReferenceError、请求发不出去。
// 这里既做静态断言，也把 readSSE + sendMessage 切出来用最小 DOM/fetch 桩跑真实行为。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { readFrontendSource } = require('./helpers/frontend-source');

// 前端已拆分为 public/js 下的原生 ES module（无构建）；静态断言读拼接后的源码。
const appSrc = readFrontendSource();

// 只截取 readSSE 与 sendMessage 两个顶层函数（按函数边界注释），避免执行模块顶层的 DOM 初始化。
const sseStart = appSrc.indexOf('async function readSSE');
const sseEnd = appSrc.indexOf('/* ---------- SSE 解析结束 ---------- */', sseStart);
const sendStart = appSrc.indexOf('async function sendMessage');
const sendEnd = appSrc.indexOf('/* ---------- 发送消息结束 ---------- */', sendStart);
const functionsSrc = `${appSrc.slice(sseStart, sseEnd)}\n${appSrc.slice(sendStart, sendEnd)}`;

function makeEl() {
  const el = {
    className: '', innerHTML: '', textContent: '', title: '', style: {}, dataset: {},
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {},
    appendChild(child) { this.children.push(child); return child; },
    remove() {},
    querySelector() { return makeEl(); },
    querySelectorAll() { return []; },
  };
  return el;
}

function makeSandbox({ events, uploadResult = [{ id: 7, name: '行程.txt', isImage: false }] }) {
  const toasts = [];
  const fetchCalls = [];
  const calls = { upload: 0, renderMsgAttachments: 0 };
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl());
    return elements.get(id);
  };
  const sseText = events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
  const bytes = new TextEncoder().encode(sseText);
  const stagedFiles = [{ previewUrl: null }];
  const appState = {
    conversationId: null, sending: false, lastMeta: null, lastDone: null, debugTools: [], debugRefs: [], state: null,
  };

  const sandbox = {
    console,
    TextDecoder,
    setTimeout,
    clearTimeout,
    URL: { revokeObjectURL() {} },
    requestAnimationFrame: (fn) => { fn(); return 0; },
    document: { getElementById: (id) => el(id), createElement: () => makeEl() },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    appState,
    inputEl: { value: '', style: {}, scrollHeight: 0 },
    stagedFiles,
    escapeHtml: (s) => String(s),
    TOOL_LABELS: {},
    formatMs: (ms) => `${ms || 0}ms`,
    renderRich: (t) => `<rich>${t}</rich>`,
    renderDebugMeta() {},
    renderWorkbench() {},
    renderSuggestion() {},
    renderDebugTools() {},
    renderDebugRefs() {},
    updateDebugJson() {},
    addConfirmCard() {},
    decorateMessage() {},
    addArtifactCards() {},
    scrollBottom() {},
    refreshState: async () => {},
    renderStage() {},
    resizeInput() {},
    $: (id) => el(id),
    toast: (message) => { toasts.push(String(message)); },
    uploadStaged: async () => { calls.upload += 1; return uploadResult; },
    renderMsgAttachments: () => { calls.renderMsgAttachments += 1; },
    addMessage: () => ({ bubble: makeEl() }),
    addTyping: () => ({ wrap: makeEl(), bubble: makeEl() }),
    setSending: (v) => { appState.sending = Boolean(v); },
    setConversation: (id) => { appState.conversationId = id; },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts });
      let used = false;
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            async read() {
              if (used) return { done: true, value: undefined };
              used = true;
              return { done: false, value: bytes };
            },
          }),
        },
      };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${functionsSrc}\n;globalThis.__test = { sendMessage, readSSE };`,
    sandbox,
    { filename: 'sendMessage test slice' },
  );
  return {
    exports: sandbox.__test,
    toasts,
    fetchCalls,
    calls,
    appState,
    stagedFiles,
    elements,
  };
}

// B4-T2：原「静态：sendMessage 不再出现未定义的 data.attachmentOmitted / data.attachmentTruncated」已移除。
// 行为覆盖见下方 4 个用例：meta/done 的 attachmentOmitted/attachmentTruncated 分别触发提示、
// 只提示一次、meta 缺字段时由 done 兜底；不再锁变量声明/赋值源码文本。

test('行为：带附件发送能发出请求；meta 与 done 都带限制信息时只提示一次', async () => {
  const s = makeSandbox({
    events: [
      ['meta', { conversationId: 5, intent: 'plan_trip', attachmentOmitted: 2, attachmentTruncated: true }],
      ['done', {
        ok: true, conversationId: 5, reply: '收到附件内容。',
        attachmentOmitted: 2, attachmentTruncated: true, toolTrace: [], knowledgeRefs: [], latencyMs: 3,
      }],
    ],
  });
  await s.exports.sendMessage('看看附件', {});

  assert.equal(s.calls.upload, 1, '应完成附件上传流程');
  assert.equal(s.fetchCalls.length, 1, '带附件消息必须真正发出对话请求');
  assert.equal(s.fetchCalls[0].url, '/api/chat/stream');
  const body = JSON.parse(s.fetchCalls[0].opts.body);
  assert.equal(body.message, '看看附件');
  assert.deepEqual(body.attachments, [7], '对话请求应携带附件 id');
  assert.deepEqual(s.toasts, ['还有 2 个附件未纳入本轮，请分批发送；部分附件内容过长已截断']);
  assert.equal(s.stagedFiles.length, 0, '上传完成后暂存列表应清空');
  assert.equal(s.calls.renderMsgAttachments, 1, '上传完成后应渲染附件（既有行为：meta 不重复渲染本地已有的附件）');
  assert.equal(s.appState.sending, false, '发送流程结束后应恢复可发送状态');
});

test('行为：仅附件超限时只提示未纳入数量', async () => {
  const s = makeSandbox({
    events: [
      ['meta', { conversationId: 6, attachmentOmitted: 3, attachmentTruncated: false }],
      ['done', { ok: true, conversationId: 6, reply: '好的。', attachmentOmitted: 3, attachmentTruncated: false, toolTrace: [], knowledgeRefs: [], latencyMs: 1 }],
    ],
  });
  await s.exports.sendMessage('看看附件', {});
  assert.deepEqual(s.toasts, ['还有 3 个附件未纳入本轮，请分批发送']);
});

test('行为：仅附件被截断时只提示截断', async () => {
  const s = makeSandbox({
    events: [
      ['meta', { conversationId: 7, attachmentOmitted: 0, attachmentTruncated: true }],
      ['done', { ok: true, conversationId: 7, reply: '好的。', attachmentOmitted: 0, attachmentTruncated: true, toolTrace: [], knowledgeRefs: [], latencyMs: 1 }],
    ],
  });
  await s.exports.sendMessage('看看附件', {});
  assert.deepEqual(s.toasts, ['部分附件内容过长已截断']);
});

test('行为：未超限也未截断时不弹任何附件提示', async () => {
  const s = makeSandbox({
    events: [
      ['meta', { conversationId: 8, attachmentOmitted: 0, attachmentTruncated: false }],
      ['done', { ok: true, conversationId: 8, reply: '好的。', attachmentOmitted: 0, attachmentTruncated: false, toolTrace: [], knowledgeRefs: [], latencyMs: 1 }],
    ],
  });
  await s.exports.sendMessage('看看附件', {});
  assert.deepEqual(s.toasts, []);
  assert.equal(s.fetchCalls.length, 1);
});

test('行为：meta 未携带限制字段时用 done 兜底，且仍只提示一次', async () => {
  const s = makeSandbox({
    events: [
      ['meta', { conversationId: 9, intent: 'plan_trip' }],
      ['done', {
        ok: true, conversationId: 9, reply: '好的。',
        attachmentOmitted: 1, attachmentTruncated: true, toolTrace: [], knowledgeRefs: [], latencyMs: 1,
      }],
    ],
  });
  await s.exports.sendMessage('看看附件', {});
  assert.deepEqual(s.toasts, ['还有 1 个附件未纳入本轮，请分批发送；部分附件内容过长已截断']);
  assert.equal(s.fetchCalls.length, 1);
});
