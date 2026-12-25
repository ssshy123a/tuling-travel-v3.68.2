// OpenAI 兼容大模型客户端：支持智谱 GLM、DeepSeek、OpenAI、Moonshot、SiliconFlow、Ollama 与自定义服务。
// 未配置 Key / 服务时由上层回退到本地规则编排，不影响离线演示。
const config = require('./config');
const rules = require('./rules');

class LlmError extends Error {
  constructor(message, code = 'LLM_ERROR') {
    super(message);
    this.name = 'LlmError';
    this.code = code;
  }
}

function normalizeProvider(provider) {
  const p = String(provider || 'local').toLowerCase();
  if (p === 'openai-compatible' || p === 'openai_compatible') return 'custom';
  if (p === 'glm') return 'zhipu';
  return p;
}

function resolve(options = {}) {
  const provider = normalizeProvider(options.provider || config.llmProvider);
  const baseUrl = String(options.baseUrl !== undefined ? options.baseUrl : config.llmBaseUrl || '')
    .trim()
    .replace(/\/+$/, '');
  const model = String(options.model !== undefined ? options.model : config.llmModel || '').trim();
  const apiKey = options.apiKey !== undefined ? String(options.apiKey || '').trim() : config.llmApiKey;
  const keyOptional = provider === 'ollama' || provider === 'custom'
    || Boolean((config.presets[provider] || {}).keyOptional);
  const enabled = provider !== 'local' && Boolean(baseUrl && model) && (Boolean(apiKey) || keyOptional);
  return { provider, baseUrl, model, apiKey, enabled };
}

function resolveEmbedding(options = {}) {
  const provider = normalizeProvider(options.provider || config.llmProvider);
  const baseUrl = String(options.embeddingBaseUrl !== undefined
    ? options.embeddingBaseUrl
    : config.llmEmbeddingBaseUrl || config.llmBaseUrl || '')
    .trim()
    .replace(/\/+$/, '');
  const model = String(options.embeddingModel !== undefined
    ? options.embeddingModel
    : config.llmEmbeddingModel || '').trim();
  const apiKey = options.embeddingApiKey !== undefined
    ? String(options.embeddingApiKey || '').trim()
    : (config.llmEmbeddingApiKey || config.llmApiKey || '');
  const keyOptional = provider === 'ollama' || provider === 'custom'
    || Boolean((config.presets[provider] || {}).keyOptional);
  const enabled = provider !== 'local' && Boolean(baseUrl && model) && (Boolean(apiKey) || keyOptional);
  return { provider, baseUrl, model, apiKey, enabled };
}

// 视觉模型（用于大模型 OCR）：默认使用 OCR_LLM_* 配置，可回退到对话模型配置。
function resolveVision(options = {}) {
  const provider = normalizeProvider(options.provider || config.llmProvider);
  const baseUrl = String(options.baseUrl !== undefined ? options.baseUrl
    : (config.ocrVisionBaseUrl || config.llmBaseUrl || ''))
    .trim()
    .replace(/\/+$/, '');
  const model = String(options.model !== undefined ? options.model
    : (config.ocrVisionModel || config.llmModel || ''))
    .trim();
  const apiKey = options.apiKey !== undefined ? String(options.apiKey || '').trim()
    : (config.ocrVisionApiKey || config.llmApiKey || '');
  const keyOptional = provider === 'ollama' || provider === 'custom'
    || Boolean((config.presets[provider] || {}).keyOptional);
  const enabled = provider !== 'local' && Boolean(baseUrl && model) && (Boolean(apiKey) || keyOptional);
  return { provider, baseUrl, model, apiKey, enabled };
}

function isEnabled() {
  return Boolean(config.llmEnabled && resolve().enabled);
}

function isEmbeddingEnabled() {
  return Boolean(config.embeddingEnabled && resolveEmbedding().enabled);
}

function authHeaders(rc) {
  const headers = { 'Content-Type': 'application/json' };
  if (rc.apiKey) headers.Authorization = `Bearer ${rc.apiKey}`;
  return headers;
}

function endpoint(rc) {
  if (!rc.baseUrl) throw new LlmError('未配置模型 Base URL', 'NO_BASE_URL');
  return rc.baseUrl.endsWith('/chat/completions') ? rc.baseUrl : `${rc.baseUrl}/chat/completions`;
}

function embeddingEndpoint(rc) {
  if (!rc.baseUrl) throw new LlmError('未配置向量模型 Base URL', 'NO_BASE_URL');
  return rc.baseUrl.endsWith('/embeddings') ? rc.baseUrl : `${rc.baseUrl}/embeddings`;
}

function maskKey(key) {
  const k = String(arguments[0] || '');
  const v = String(key || '');
  if (!v) return '****';
  // 极短 key 不能回显原文，避免 /api/ai/status 泄露完整 key
  if (v.length <= 8) return '****';
  return '****' + v.slice(-4);
}

function timeoutSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function normalizeToolCalls(acc) {
  return [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => ({
      id: call.id || `call_${Math.random().toString(36).slice(2, 10)}`,
      type: 'function',
      function: { name: call.name, arguments: call.arguments || '{}' },
    }))
    .filter((c) => c.function.name);
}

function assertReady(rc, options) {
  if (!options.ignoreEnabled && !config.llmEnabled) {
    throw new LlmError('未启用大模型，已回退本地模式', 'NO_KEY');
  }
  if (!rc.enabled) {
    if (!rc.apiKey && rc.provider !== 'ollama' && rc.provider !== 'custom') {
      throw new LlmError('未配置 AI API Key，已回退本地模式', 'NO_KEY');
    }
    throw new LlmError('模型配置不完整（需要 Base URL 与模型名）', 'BAD_CONFIG');
  }
}

async function streamChat(messages, options = {}) {
  const rc = resolve(options);
  assertReady(rc, options);
  const {
    tools, temperature = 0.4, maxTokens = 1200, onDelta = () => {}, timeoutMs = config.llmTimeoutMs,
  } = options;

  const body = JSON.stringify({
    model: rc.model,
    messages,
    stream: true,
    temperature,
    max_tokens: maxTokens,
    ...(tools && tools.length ? { tools, tool_choice: 'auto' } : {}),
  });
  // 免 Key 的公共免费服务常有瞬时 429 限流，做指数退避重试（最多 3 次）。
  // 每次尝试使用独立超时信号，避免共用 signal 在退避后已过期。
  let response = null;
  let lastStatus = null;
  let lastText = '';
  let activeClear = () => {};
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { signal, clear } = timeoutSignal(timeoutMs);
    activeClear = clear;
    try {
      response = await fetch(endpoint(rc), { method: 'POST', headers: authHeaders(rc), signal, body });
    } catch (e) {
      clear();
      if (e.name === 'AbortError') throw new LlmError('模型请求超时', 'TIMEOUT');
      throw new LlmError(`模型网络错误：${e.message}`, 'NETWORK');
    }
    if (response.ok) { clear(); break; }
    lastStatus = response.status;
    lastText = await response.text().catch(() => '');
    clear();
    const retryable = response.status === 429 || response.status === 503;
    if (!retryable || attempt === 2) {
      throw new LlmError(`模型接口 ${response.status}：${lastText.slice(0, 180)}`, `HTTP_${response.status}`);
    }
    await new Promise((r) => setTimeout(r, 700 * (attempt + 1) ** 2));
  }
  if (!response || !response.ok) {
    throw new LlmError(`模型接口不可用${lastStatus ? `（${lastStatus}）` : ''}：${lastText.slice(0, 180)}`, `HTTP_${lastStatus || 'ERROR'}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  const toolAcc = new Map();
  let usage = null;
  let finishReason = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() || '';
      for (const part of parts) {
        const dataLines = part.split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim());
        for (const dataStr of dataLines) {
          if (!dataStr || dataStr === '[DONE]') continue;
          let payload;
          try { payload = JSON.parse(dataStr); } catch (_) { continue; }
          if (payload.usage) usage = payload.usage;
          const choice = payload.choices && payload.choices[0];
          if (!choice) continue;
          finishReason = choice.finish_reason || finishReason;
          const delta = choice.delta || {};
          if (delta.content) {
            content += delta.content;
            onDelta(delta.content);
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index != null ? tc.index : 0;
              if (!toolAcc.has(idx)) toolAcc.set(idx, { id: '', name: '', arguments: '' });
              const slot = toolAcc.get(idx);
              if (tc.id) slot.id = tc.id;
              if (tc.function) {
                if (tc.function.name) slot.name = tc.function.name;
                if (tc.function.arguments) slot.arguments += tc.function.arguments;
              }
            }
          }
        }
      }
    }
  } finally {
    activeClear();
  }

  return {
    ok: true,
    mode: 'ai',
    provider: rc.provider,
    model: rc.model,
    content: content.trim(),
    toolCalls: normalizeToolCalls(toolAcc),
    usage,
    finishReason,
  };
}

function stripJsonFence(text) {
  const raw = String(text || '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return (fenced ? fenced[1] : raw).trim();
}

function contentToText(content) {
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part.text || '')).join('');
  }
  return String(content || '');
}

async function chatJSON(messages, options = {}) {
  const rc = resolve(options);
  assertReady(rc, options);
  const { temperature = 0.1, maxTokens = 800, timeoutMs = config.llmTimeoutMs } = options;
  const { signal, clear } = timeoutSignal(timeoutMs);
  try {
    const response = await fetch(endpoint(rc), {
      method: 'POST',
      headers: authHeaders(rc),
      signal,
      body: JSON.stringify({
        model: rc.model,
        messages,
        stream: false,
        temperature,
        max_tokens: maxTokens,
      }),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new LlmError(`模型接口 ${response.status}：${text.slice(0, 180)}`, `HTTP_${response.status}`);
    }
    const data = await response.json();
    const content = contentToText(data.choices?.[0]?.message?.content);
    return {
      ok: true,
      mode: 'ai',
      provider: rc.provider,
      model: rc.model,
      data: JSON.parse(stripJsonFence(content)),
      usage: data.usage || null,
    };
  } catch (e) {
    if (e instanceof LlmError) throw e;
    if (e.name === 'AbortError') throw new LlmError('模型请求超时', 'TIMEOUT');
    if (e instanceof SyntaxError) throw new LlmError(`模型返回不是合法 JSON：${e.message}`, 'BAD_JSON');
    throw new LlmError(`模型请求失败：${e.message}`, 'NETWORK');
  } finally {
    clear();
  }
}

// 大模型 OCR：把图片以 OpenAI 兼容的 image_url(base64 data URI) 发给视觉模型，
// 要求模型只返回 JSON：{"text":"识别出的文字","language":"zh|en|auto"}。
// 兼容 qwen-vl-* / gpt-4o* / glm-4v* / moonshot-vision / Qwen2.5-VL 等。
async function ocrImage({ base64, mime = 'image/png', prompt = '', language = 'zh-Hans-CN' }, options = {}) {
  const rc = resolveVision(options);
  if (!rc.enabled) throw new LlmError('未配置视觉模型，无法使用大模型 OCR（可设置 OCR_LLM_MODEL）', 'NO_VISION_MODEL');
  const dataUri = `data:${mime || 'image/png'};base64,${String(base64 || '').replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '')}`;
  const langHint = language === 'en-US' ? '英文' : language === 'zh-Hans-CN' ? '中文' : '图片中的语言';
  const baseInstruction = prompt || [
    '你是一个 OCR 文字识别助手。请仔细识别图片中的所有文字，保持原有的换行与段落结构。',
    `图片主要语言为${langHint}，但也可能包含其他语言，请一并识别。`,
    '只输出 JSON，不要输出任何解释、Markdown 代码块或多余文字。',
    'JSON 格式：{"text":"识别出的完整文字（保留换行）","language":"zh 或 en 或 auto"}',
    '如果图片中没有可识别的文字，text 返回空字符串。',
  ].join('\n');
  // 全局规则对所有模型生效：OCR 也注入事实纪律（识别出的数字/文字必须原样，
  // 不得脑补）。ocr 场景只取事实纪律，不含写操作规则与 Markdown 规则，
  // 避免污染它要求的纯 JSON 输出。自定义 prompt 时也照样追加。
  const instruction = `${baseInstruction}\n\n${rules.modelSystemRules('ocr')}`;
  const { timeoutMs = config.llmTimeoutMs, maxTokens = 2000 } = options;
  const { signal, clear } = timeoutSignal(timeoutMs);
  try {
    const response = await fetch(endpoint(rc), {
      method: 'POST',
      headers: authHeaders(rc),
      signal,
      body: JSON.stringify({
        model: rc.model,
        stream: false,
        temperature: 0,
        max_tokens: maxTokens,
        messages: [
          { role: 'user', content: [
            { type: 'text', text: instruction },
            { type: 'image_url', image_url: { url: dataUri, detail: 'high' } },
          ] },
        ],
      }),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new LlmError(`视觉模型接口 ${response.status}：${text.slice(0, 180)}`, `HTTP_${response.status}`);
    }
    const data = await response.json();
    const content = contentToText(data.choices?.[0]?.message?.content);
    let parsed;
    try {
      parsed = JSON.parse(stripJsonFence(content));
    } catch (_) {
      // 部分视觉模型不严格遵守 JSON，退化为把整段回复当作识别文本
      parsed = { text: String(content || '').trim(), language: 'auto' };
    }
    const text = String(parsed.text || '').trim();
    if (!text && !options.allowEmpty) throw new LlmError('视觉模型未识别出文字', 'EMPTY_OCR');
    return {
      ok: true,
      text,
      language: String(parsed.language || 'auto'),
      engine: 'llm',
      provider: rc.provider,
      model: rc.model,
      usage: data.usage || null,
    };
  } catch (e) {
    if (e instanceof LlmError) throw e;
    if (e.name === 'AbortError') throw new LlmError('视觉模型请求超时', 'TIMEOUT');
    throw new LlmError(`视觉模型请求失败：${e.message}`, 'NETWORK');
  } finally {
    clear();
  }
}

async function embed(input, options = {}) {
  const rc = resolveEmbedding(options);
  if (!options.ignoreEnabled && !config.embeddingEnabled) {
    throw new LlmError('未启用 AI 向量检索，已回退 BM25', 'NO_EMBEDDING');
  }
  if (!rc.enabled) {
    throw new LlmError('向量模型配置不完整（需要 Base URL、模型名与 Key）', 'BAD_EMBEDDING_CONFIG');
  }

  const texts = (Array.isArray(input) ? input : [input])
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  if (!texts.length) {
    return { ok: true, provider: rc.provider, model: rc.model, vectors: [], dim: 0, usage: null };
  }

  const { signal, clear } = timeoutSignal(options.timeoutMs || config.embeddingTimeoutMs);
  let response;
  try {
    response = await fetch(embeddingEndpoint(rc), {
      method: 'POST',
      headers: authHeaders(rc),
      signal,
      body: JSON.stringify({
        model: rc.model,
        input: texts,
        encoding_format: 'float',
      }),
    });
  } catch (e) {
    clear();
    if (e.name === 'AbortError') throw new LlmError('向量模型请求超时', 'TIMEOUT');
    throw new LlmError(`向量模型网络错误：${e.message}`, 'NETWORK');
  }

  if (!response.ok) {
    clear();
    const text = await response.text().catch(() => '');
    throw new LlmError(`向量接口 ${response.status}：${text.slice(0, 180)}`, `HTTP_${response.status}`);
  }

  let data;
  try {
    data = await response.json();
  } catch (e) {
    clear();
    throw new LlmError(`向量接口返回不是合法 JSON：${e.message}`, 'BAD_EMBEDDING_RESPONSE');
  } finally {
    clear();
  }

  const rows = Array.isArray(data.data) ? [...data.data] : [];
  rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const vectors = rows.map((row) => row.embedding);
  if (vectors.length !== texts.length || vectors.some((v) => !Array.isArray(v) || !v.length)) {
    throw new LlmError('向量接口返回格式不正确', 'BAD_EMBEDDING_RESPONSE');
  }
  const dim = vectors[0].length;
  if (vectors.some((v) => v.length !== dim)) {
    throw new LlmError('向量接口返回的维度不一致', 'BAD_EMBEDDING_RESPONSE');
  }

  return {
    ok: true,
    provider: rc.provider,
    model: rc.model,
    vectors,
    dim,
    usage: data.usage || null,
  };
}

async function testEmbedding(overrides = {}) {
  const started = Date.now();
  const res = await embed(['途灵知识库检索测试'], {
    ...overrides,
    ignoreEnabled: true,
    timeoutMs: overrides.timeoutMs || 15000,
  });
  return {
    ok: true,
    provider: res.provider,
    model: res.model,
    latencyMs: Date.now() - started,
    dim: res.dim,
  };
}

function embeddingStatus() {
  const rc = resolveEmbedding();
  return {
    enabled: Boolean(config.embeddingEnabled && rc.enabled),
    provider: rc.provider,
    model: rc.model,
    baseUrl: rc.baseUrl,
    hasKey: Boolean(rc.apiKey),
    searchMode: config.knowledgeSearchMode,
    hybridAlpha: config.knowledgeHybridAlpha,
  };
}

async function testConnection(overrides = {}) {
  const started = Date.now();
  const res = await streamChat(
    [{ role: 'user', content: '只回复两个字：可用' }],
    {
      ...overrides,
      maxTokens: 16,
      temperature: 0,
      timeoutMs: overrides.timeoutMs || 15000,
      ignoreEnabled: true,
    },
  );
  return {
    ok: true,
    provider: res.provider,
    model: res.model,
    latencyMs: Date.now() - started,
    sample: res.content.slice(0, 80),
  };
}

function status() {
  const rc = resolve();
  return {
    enabled: Boolean(config.llmEnabled && rc.enabled),
    mode: config.mode,
    provider: rc.provider,
    model: rc.model,
    baseUrl: rc.baseUrl,
    hasKey: Boolean(rc.apiKey),
    keyMasked: maskKey(rc.apiKey),
    useMock: Boolean(config.useMock),
  };
}

module.exports = {
  isEnabled, isEmbeddingEnabled, streamChat, chatJSON, embed, testEmbedding,
  testConnection, status, embeddingStatus, resolve, resolveEmbedding, resolveVision,
  ocrImage, maskKey, normalizeProvider, LlmError,
};
