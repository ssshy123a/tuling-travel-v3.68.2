// 配置读取：零依赖解析 .env；真实模型/接口通过环境变量开启，缺省离线可演示
const fs = require('fs');
const path = require('path');

function loadEnv(file) {
  const env = {};
  if (!fs.existsSync(file)) return env;
  fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .forEach((line) => {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) return;
      let raw = m[2].trim();
      // 行内注释：值后的 # ... 去掉（保留引号内的 #）
      if (/^["']/.test(raw)) {
        const q = raw[0]; const end = raw.indexOf(q, 1);
        raw = end >= 0 ? raw.slice(1, end) : raw.slice(1);
      } else {
        raw = raw.replace(/\s+#.*$/, '');
      }
      env[m[1]] = raw.trim();
    });
  return env;
}

const envPath = process.env.ENV_PATH || path.join(__dirname, '.env');
const fileEnv = loadEnv(envPath);

function value(key, fallback = '') {
  if (process.env[key] !== undefined && process.env[key] !== '') return process.env[key];
  if (fileEnv[key] !== undefined && fileEnv[key] !== '') return fileEnv[key];
  return fallback;
}

function flag(key, fallback = false) {
  const v = value(key, '');
  if (v === '') return fallback;
  return /^(1|true|yes|on)$/i.test(v);
}

const dataDir = value('DATA_DIR', path.join(__dirname, 'data'));
const useMock = flag('USE_MOCK', false);

// 兼容旧的 ZHIPU_* 变量，同时支持任意 OpenAI 兼容服务。
const legacyKey = value('ZHIPU_API_KEY', '');
const genericKey = value('LLM_API_KEY', '');
const requestedProvider = value('LLM_PROVIDER', '').toLowerCase();
const providerAliases = {
  'openai-compatible': 'custom',
  'openai_compatible': 'custom',
  glm: 'zhipu',
  dashscope: 'qwen',
  aliyun: 'qwen',
  tongyi: 'qwen',
};
const rawProvider = Object.prototype.hasOwnProperty.call(providerAliases, requestedProvider)
  ? providerAliases[requestedProvider]
  : requestedProvider;
// 白名单校验：非法 provider 回退 local，防止 __proto__ 等原型污染
const KNOWN_PROVIDERS = new Set(['local', 'custom', 'zhipu', 'qwen', 'openai', 'deepseek', 'moonshot', 'siliconflow', 'ollama', 'pollinations']);
const provider = KNOWN_PROVIDERS.has(rawProvider)
  ? rawProvider
  : (genericKey ? 'custom' : legacyKey ? 'zhipu' : 'local');

const PRESETS = {
  // 智谱免费方案（更智能·推荐）：GLM-4.7-Flash 是 30B 级 SOTA 免费文本模型，
  // 强化多轮对话上下文与工具调用；GLM-4V-Flash 视觉免费。国内直连。
  // embedding 留空：向量检索为收费能力，留空后自动回退 BM25，保证整条链路零费用。
  zhipu: {
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.7-flash',
    embeddingModel: '',
    visionModel: 'glm-4v-flash',
    free: true,
    smart: true,
    freeNote: '更智能推荐：GLM-4.7-Flash（30B 级免费模型，多轮上下文更强）+ GLM-4V-Flash 视觉，均免费；需在 bigmodel.cn 免费注册获取 Key。',
  },
  // Pollinations：无需 API Key 即可调用（匿名免费额度），作为零配置兜底；暂不支持图片输入。
  pollinations: {
    baseUrl: 'https://text.pollinations.ai/openai',
    model: 'openai',
    embeddingModel: '',
    visionModel: '',
    keyOptional: true,
    free: true,
    freeNote: '无需 API Key，匿名免费额度即可对话；不支持图片输入（OCR 请用智谱或系统内置）。',
  },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', embeddingModel: '' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', embeddingModel: 'text-embedding-3-small' },
  moonshot: { baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', embeddingModel: '' },
  siliconflow: { baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct', embeddingModel: 'BAAI/bge-m3' },
  qwen: {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-flash',
    embeddingModel: 'text-embedding-v3',
    embeddingBatch: 10,
  },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', embeddingModel: 'nomic-embed-text', visionModel: 'qwen2.5vl:7b' },
  custom: { baseUrl: '', model: '', embeddingModel: '', visionModel: '' },
};

// 视觉模型预设：用于大模型 OCR（图片文字识别）。不同提供商的视觉模型名不同。
const VISION_MODELS = {
  zhipu: 'glm-4v-flash',
  deepseek: '', // DeepSeek 当前 chat 接口不支持图片输入，留空时回退 Windows OCR
  openai: 'gpt-4o-mini',
  moonshot: 'moonshot-v1-8k-vision-preview',
  siliconflow: 'Qwen/Qwen2.5-VL-72B-Instruct',
  qwen: 'qwen-vl-ocr',
  ollama: 'qwen2.5vl:7b',
  custom: '',
};
for (const [id, visionModel] of Object.entries(VISION_MODELS)) {
  if (PRESETS[id] && !PRESETS[id].visionModel) PRESETS[id].visionModel = visionModel;
}

const preset = PRESETS[provider] || PRESETS.custom;
const apiKey = provider === 'local' ? '' : (genericKey || legacyKey);
const baseUrl = value('LLM_BASE_URL', value('GLM_BASE_URL', preset.baseUrl));
const model = value('LLM_MODEL', value('GLM_MODEL', preset.model));
const keyOptional = provider === 'ollama' || provider === 'custom'
  || Boolean((PRESETS[provider] || {}).keyOptional);
const llmEnabled = !useMock && provider !== 'local' && Boolean(baseUrl && model) && (Boolean(apiKey) || keyOptional);

// AI 检索：向量模型与聊天模型共用提供商/Key，可用 LLM_EMBEDDING_* 单独覆盖。
const embeddingModel = provider === 'local' ? '' : value('LLM_EMBEDDING_MODEL', preset.embeddingModel || '');
const embeddingBaseUrl = provider === 'local' ? '' : value('LLM_EMBEDDING_BASE_URL', baseUrl);
const embeddingApiKey = provider === 'local' ? '' : value('LLM_EMBEDDING_API_KEY', apiKey);
const embeddingEnabled = !useMock && provider !== 'local'
  && Boolean(embeddingBaseUrl && embeddingModel)
  && (Boolean(embeddingApiKey) || keyOptional);
// OCR 引擎：windows = 系统内置离线 OCR（默认）；llm = 大模型视觉识别；hybrid = 大模型优先，失败回退系统 OCR。
const ocrModeRaw = value('OCR_MODE', 'windows').toLowerCase();
const ocrMode = ['windows', 'llm', 'hybrid'].includes(ocrModeRaw) ? ocrModeRaw : 'windows';
const ocrVisionModel = value('OCR_LLM_MODEL', provider === 'local' ? '' : (preset.visionModel || ''));
const ocrVisionBaseUrl = value('OCR_LLM_BASE_URL', baseUrl);
const ocrVisionApiKey = value('OCR_LLM_API_KEY', apiKey);
const ocrLlmEnabled = !useMock && provider !== 'local'
  && Boolean(ocrVisionBaseUrl && ocrVisionModel)
  && (Boolean(ocrVisionApiKey) || keyOptional);

const searchModeRaw = value('KNOWLEDGE_SEARCH_MODE', 'hybrid').toLowerCase();
const searchMode = ['bm25', 'vector', 'hybrid'].includes(searchModeRaw) ? searchModeRaw : 'hybrid';
const hybridAlpha = Math.max(0, Math.min(1, Number(value('KNOWLEDGE_HYBRID_ALPHA', 0.55)) || 0.55));

function intEnv(key, fallback, min, max) {
  const n = Number(value(key, fallback));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

const config = {
  port: (() => {
    const n = Number(value('PORT', 3000));
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 3000;
  })(),
  host: value('HOST', '127.0.0.1'),
  dataDir,
  dbPath: value('DB_PATH', path.join(dataDir, 'app.db')),
  envPath,
  useMock,
  llmProvider: provider,
  llmApiKey: apiKey,
  llmBaseUrl: baseUrl,
  llmModel: model,
  llmEnabled,
  llmEmbeddingModel: embeddingModel,
  llmEmbeddingBaseUrl: embeddingBaseUrl,
  llmEmbeddingApiKey: embeddingApiKey,
  embeddingEnabled,
  knowledgeSearchMode: searchMode,
  knowledgeHybridAlpha: hybridAlpha,
  // OCR 引擎配置
  ocrMode,
  ocrVisionModel,
  ocrVisionBaseUrl,
  ocrVisionApiKey,
  ocrLlmEnabled,
  knowledgeEmbeddingBatch: Math.max(1, Math.min(64, Number(value('KNOWLEDGE_EMBEDDING_BATCH', preset.embeddingBatch || 16)) || 16)),
  embeddingTimeoutMs: intEnv('LLM_EMBEDDING_TIMEOUT_MS', 30000, 100, 600000),
  // 旧字段保留，避免已有脚本/测试失效
  glmApiKey: apiKey,
  glmModel: model,
  glmBaseUrl: baseUrl,
  // 免 Key 公共免费服务（如 Pollinations）长回复较慢，默认给更宽松的超时
  llmTimeoutMs: intEnv('LLM_TIMEOUT_MS',
    (PRESETS[provider] || {}).keyOptional ? 45000 : 25000, 100, 600000),
  // 单次回复的最大输出长度。默认放宽到 4096，避免长行程被截断；
  // 若仍被 finish_reason=length 截断，agent 会自动续写补齐。
  llmMaxTokens: Math.max(512, Math.min(16384, Number(value('LLM_MAX_TOKENS', 4096)) || 4096)),
  // 长回复续写的最多轮数（每轮都会追加一段，直到模型自然结束）
  llmContinuationRounds: Math.max(0, Math.min(6, Number(value('LLM_CONTINUATION_ROUNDS', 3)) || 3)),
  weatherTimeoutMs: intEnv('WEATHER_TIMEOUT_MS', 5000, 100, 300000),
  weatherCacheTtlMs: intEnv('WEATHER_CACHE_TTL_MS', 10 * 60 * 1000, 0, 86400000),
  // 外部天气接口；网络不可用时自动回退到本地气候估计，并在结果里标明来源
  weatherBaseUrl: value('WEATHER_BASE_URL', 'https://api.open-meteo.com/v1'),
  // 地图导航与景点详情；公共交通使用高德 Web 服务，其余默认为免 Key 公开服务
  mapEnabled: !flag('MAP_NAV_DISABLED', false),
  mapTimeoutMs: intEnv('MAP_TIMEOUT_MS', 8000, 500, 60000),
  mapCacheTtlMs: intEnv('MAP_CACHE_TTL_MS', 24 * 3600 * 1000, 1000, 30 * 24 * 3600 * 1000),
  mapPhotonBase: value('MAP_PHOTON_BASE', 'https://photon.komoot.io').replace(/\/+$/, ''),
  mapNominatimBase: value('MAP_NOMINATIM_BASE', 'https://nominatim.openstreetmap.org').replace(/\/+$/, ''),
  mapOsrmBase: value('MAP_OSRM_BASE', 'https://routing.openstreetmap.de').replace(/\/+$/, ''),
  mapTileBase: value('MAP_TILE_BASE', 'https://tile.openstreetmap.de').replace(/\/+$/, ''),
  mapTileFallbackBases: value('MAP_TILE_FALLBACK_BASES', 'https://tile.openstreetmap.org')
    .split(',').map((item) => item.trim().replace(/\/+$/, '')).filter(Boolean),
  mapAmapBase: value('MAP_AMAP_BASE', 'https://restapi.amap.com').replace(/\/+$/, ''),
  amapWebKey: value('AMAP_WEB_KEY', '').trim(),
  mapWikipediaBase: value('MAP_WIKIPEDIA_BASE', 'https://zh.wikipedia.org').replace(/\/+$/, ''),
  mapCommonsBase: value('MAP_COMMONS_BASE', 'https://commons.wikimedia.org').replace(/\/+$/, ''),
  mapUserAgent: value('MAP_USER_AGENT', 'TulingTravel/3.68.2 (educational course project; local demo)'),
  allowRemoteAiConfig: flag('ALLOW_REMOTE_AI_CONFIG', false),
  doctor: value('NODE_ENV', 'development') === 'test',
  presets: PRESETS,
};

config.mode = config.llmEnabled ? 'ai' : 'local';
config.version = '3.68.2';

module.exports = config;
