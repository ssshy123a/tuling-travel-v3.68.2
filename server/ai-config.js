// AI 提供商配置：读写 server/.env、热更新运行配置、测试连接
const fs = require('fs');
const path = require('path');
const config = require('./config');
const llm = require('./llm');
const knowledge = require('./knowledge');

const LABELS = {
  zhipu: '智谱 GLM-4.7-Flash（免费·更智能推荐）',
  pollinations: 'Pollinations（免 Key 免费）',
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  moonshot: 'Moonshot',
  siliconflow: 'SiliconFlow',
  qwen: '通义千问 Qwen',
  ollama: '本地 Ollama',
  custom: '自定义 OpenAI 兼容服务',
  local: '本地规则模式',
};

const REQUIRES_KEY = new Set(['zhipu', 'deepseek', 'openai', 'moonshot', 'siliconflow', 'qwen']);

function providerList() {
  const list = [{
    id: 'local',
    label: LABELS.local,
    baseUrl: '',
    model: '',
    requiresKey: false,
    keyOptional: true,
    free: true,
  }];
  for (const [id, preset] of Object.entries(config.presets)) {
    list.push({
      id,
      label: LABELS[id] || id,
      baseUrl: preset.baseUrl,
      model: preset.model,
      embeddingModel: preset.embeddingModel || '',
      embeddingBatch: preset.embeddingBatch || 16,
      supportsEmbedding: Boolean(preset.embeddingModel),
      requiresKey: REQUIRES_KEY.has(id) && !preset.keyOptional,
      keyOptional: !REQUIRES_KEY.has(id) || Boolean(preset.keyOptional),
      visionModel: preset.visionModel || '',
      free: Boolean(preset.free),
      smart: Boolean(preset.smart),
      freeNote: preset.freeNote || '',
    });
  }
  return list;
}

function status() {
  const s = llm.status();
  return {
    ...s,
    providerLabel: LABELS[s.provider] || s.provider,
    providers: providerList(),
    embedding: llm.embeddingStatus(),
    knowledgeSearch: knowledge.searchStatus(),
  };
}

function normalizeUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('Base URL 不能为空');
  let url;
  try { url = new URL(raw); } catch (_) { throw new Error('Base URL 不是合法 URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Base URL 只支持 http/https');
  return raw.replace(/\/+$/, '');
}

function normalizeInput(input = {}) {
  // 拒绝值中的换行/控制字符：防止保存配置时向 .env 注入任意键（持久化配置改写）
  const unsafe = /[\x00-\x1f\x7f]/;
  for (const k of ['provider', 'baseUrl', 'model', 'apiKey', 'embeddingModel', 'embeddingBaseUrl', 'embeddingApiKey']) {
    if (input[k] != null && unsafe.test(String(input[k]))) throw new Error(`配置字段 ${k} 不能包含换行或控制字符`);
  }
  const provider = llm.normalizeProvider(input.provider || config.llmProvider);
  if (provider === 'local') {
    return {
      provider: 'local', baseUrl: '', model: '', apiKey: '',
      embeddingModel: '', embeddingBaseUrl: '', embeddingApiKey: '',
    };
  }
  // 只认预设表上的自有键，避免 __proto__ / constructor 等原型链属性被当成合法提供商
  const preset = Object.prototype.hasOwnProperty.call(config.presets, provider) ? config.presets[provider] : null;
  if (!preset) throw new Error(`不支持的 AI 提供商：${provider}`);
  const sameProvider = provider === config.llmProvider;
  const baseUrl = normalizeUrl(input.baseUrl || (sameProvider ? config.llmBaseUrl : '') || preset.baseUrl);
  const model = String(input.model || (sameProvider ? config.llmModel : '') || preset.model || '').trim();
  if (!model) throw new Error('模型名称不能为空');

  let apiKey = input.apiKey !== undefined ? String(input.apiKey).trim() : '';
  // 同一提供商下允许不重复输入 Key；切换提供商时必须重新提供
  if (!apiKey && provider === config.llmProvider && input.keepKey !== false) {
    apiKey = config.llmApiKey || '';
  }
  if (REQUIRES_KEY.has(provider) && !preset.keyOptional && !apiKey) {
    throw new Error(`${LABELS[provider] || provider} 需要 API Key`);
  }

  // 向量模型默认跟随提供商预设；留空表示只使用 BM25 关键词检索。
  const embeddingModel = String(
    input.embeddingModel !== undefined
      ? input.embeddingModel || ''
      : (sameProvider ? config.llmEmbeddingModel : preset.embeddingModel || ''),
  ).trim();
  const embeddingBaseUrl = embeddingModel
    ? normalizeUrl(
      input.embeddingBaseUrl
      || input.baseUrl
      || (sameProvider ? config.llmEmbeddingBaseUrl : '')
      || baseUrl,
    )
    : '';
  let embeddingApiKey = input.embeddingApiKey !== undefined
    ? String(input.embeddingApiKey || '').trim()
    : '';
  if (!embeddingApiKey && embeddingModel && input.apiKey) {
    embeddingApiKey = String(input.apiKey).trim();
  }
  if (!embeddingApiKey && embeddingModel && sameProvider && input.keepKey !== false) {
    embeddingApiKey = config.llmEmbeddingApiKey || '';
  }
  if (!embeddingApiKey && embeddingModel) embeddingApiKey = apiKey;

  return {
    provider, baseUrl, model, apiKey,
    embeddingModel, embeddingBaseUrl, embeddingApiKey,
  };
}

function sanitizeEnvValue(v) {
  return String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]/g, '');
}

function writeEnv(values) {
  const file = config.envPath;
  const managed = new Set([
    'LLM_PROVIDER', 'LLM_BASE_URL', 'LLM_MODEL', 'LLM_API_KEY', 'USE_MOCK',
    'LLM_EMBEDDING_MODEL', 'LLM_EMBEDDING_BASE_URL', 'LLM_EMBEDDING_API_KEY',
    'ZHIPU_API_KEY', 'GLM_BASE_URL', 'GLM_MODEL',
  ]);
  let lines = [];
  if (fs.existsSync(file)) {
    lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  }
  const kept = lines.filter((line) => {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
    return !m || !managed.has(m[1]);
  });
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  kept.push('', '# 途灵 AI 配置（由 API 写入；也可手动编辑）');
  kept.push(`LLM_PROVIDER=${sanitizeEnvValue(values.provider)}`);
  kept.push(`LLM_BASE_URL=${sanitizeEnvValue(values.baseUrl)}`);
  kept.push(`LLM_MODEL=${sanitizeEnvValue(values.model)}`);
  kept.push(`LLM_API_KEY=${sanitizeEnvValue(values.apiKey)}`);
  kept.push(`LLM_EMBEDDING_MODEL=${values.embeddingModel || ''}`);
  kept.push(`LLM_EMBEDDING_BASE_URL=${values.embeddingBaseUrl || ''}`);
  kept.push(`LLM_EMBEDDING_API_KEY=${values.embeddingApiKey || ''}`);
  kept.push('USE_MOCK=0');
  kept.push('');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, kept.join('\n'), 'utf8');
}

function applyToConfig(values) {
  config.llmProvider = values.provider;
  config.llmBaseUrl = values.baseUrl;
  config.llmModel = values.model;
  config.llmApiKey = values.apiKey;
  config.llmEmbeddingModel = values.embeddingModel || '';
  config.llmEmbeddingBaseUrl = values.embeddingBaseUrl || '';
  config.llmEmbeddingApiKey = values.embeddingApiKey || '';
  config.useMock = false;
  const keyOptional = values.provider === 'ollama' || values.provider === 'custom'
    || Boolean((config.presets[values.provider] || {}).keyOptional);
  config.llmEnabled = values.provider !== 'local'
    && Boolean(values.baseUrl && values.model)
    && Boolean(values.apiKey || keyOptional);
  config.embeddingEnabled = values.provider !== 'local'
    && Boolean(values.embeddingBaseUrl && values.embeddingModel)
    && Boolean(values.embeddingApiKey || keyOptional);
  const preset = config.presets[values.provider] || {};
  config.knowledgeEmbeddingBatch = Math.max(
    1,
    Math.min(64, Number(values.embeddingBatch || preset.embeddingBatch || 16) || 16),
  );
  config.mode = config.llmEnabled ? 'ai' : 'local';
  // 旧字段同步，兼容已有模块
  config.glmApiKey = values.apiKey;
  config.glmBaseUrl = values.baseUrl;
  config.glmModel = values.model;
  knowledge.resetEmbeddingIndex();
}

function save(input) {
  const values = normalizeInput(input);
  writeEnv(values);
  applyToConfig(values);
  // 配置保存后异步重建向量索引，避免阻塞接口返回
  if (config.embeddingEnabled) {
    knowledge.warmup().catch(() => {});
  }
  return status();
}

function reset() {
  const values = {
    provider: 'local', baseUrl: '', model: '', apiKey: '',
    embeddingModel: '', embeddingBaseUrl: '', embeddingApiKey: '',
  };
  writeEnv(values);
  applyToConfig(values);
  return status();
}

async function test(input = {}) {
  const values = normalizeInput(input);
  if (values.provider === 'local') throw new Error('本地规则模式不需要测试模型连接');
  const result = await llm.testConnection(values);

  let embedding;
  if (values.embeddingModel && values.embeddingBaseUrl) {
    try {
      embedding = await llm.testEmbedding(values);
    } catch (e) {
      embedding = { ok: false, error: e.message, code: e.code || 'EMBEDDING_TEST_FAILED' };
    }
  } else {
    embedding = { ok: false, skipped: true, reason: '未配置检索模型，使用 BM25' };
  }

  return {
    ...result,
    providerLabel: LABELS[values.provider] || values.provider,
    embedding,
  };
}

module.exports = { status, providers: providerList, save, reset, test, normalizeInput, LABELS };
