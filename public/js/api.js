// 途灵前端 · 网络层：SSE 解析（readSSE）、JSON 请求封装（apiJson）与 AI 配置 / 知识索引请求。
// 本模块不依赖 DOM 与其他业务模块；调用方负责把返回值落到界面状态。
async function readSSE(response, handlers) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const dispatch = (raw) => {
    let event = 'message';
    let data = '';
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (!data) return;
    let parsed;
    try { parsed = JSON.parse(data); } catch (_) { return; }
    const fn = handlers[event];
    if (fn) fn(parsed);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      dispatch(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 2);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) dispatch(buffer);
}

/* ---------- SSE 解析结束 ---------- */

/* ---------- 请求封装 ---------- */

/**
 * 发起 JSON 请求并解析响应：返回 { resp, data }（data 解析失败时为 {}）。
 * 是否抛错由调用方按业务决定，保持各调用点原有错误文案。
 */
async function apiJson(url, { method = 'GET', body } = {}) {
  const init = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const resp = await fetch(url, init);
  const data = await resp.json().catch(() => ({}));
  return { resp, data };
}

/* ---------- AI 配置 / 知识索引请求 ---------- */

async function fetchAiStatusAndProviders() {
  const [statusResp, providersResp] = await Promise.all([
    fetch('/api/ai/status'),
    fetch('/api/ai/providers'),
  ]);
  const status = await statusResp.json();
  const providers = await providersResp.json();
  return { statusResp, status, providers };
}

async function saveAiConfigRequest(body) {
  return apiJson('/api/ai/config', { method: 'POST', body });
}

async function testAiConfigRequest(body) {
  return apiJson('/api/ai/test', { method: 'POST', body });
}

async function reindexKnowledgeRequest() {
  return apiJson('/api/knowledge/reindex', { method: 'POST' });
}

async function resetAiConfigRequest() {
  return apiJson('/api/ai/config', { method: 'DELETE' });
}

export {
  readSSE, apiJson, fetchAiStatusAndProviders, saveAiConfigRequest, testAiConfigRequest,
  reindexKnowledgeRequest, resetAiConfigRequest,
};
