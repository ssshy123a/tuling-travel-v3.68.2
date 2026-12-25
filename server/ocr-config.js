// OCR 运行配置：读写 OCR_MODE / OCR_LLM_MODEL / OCR_LLM_BASE_URL / OCR_LLM_API_KEY
// 与 AI 配置共用 .env，热更新 config，使切换立即生效。
const fs = require('fs');
const path = require('path');
const config = require('./config');
const llm = require('./llm');
const ocr = require('./ocr');

function status() {
  return ocr.status();
}

function normalizeInput(input = {}) {
  // 拒绝控制字符：防止通过 OCR 配置接口向 .env 注入任意键
  const unsafe = /[\x00-\x1f\x7f]/;
  for (const k of ['mode', 'model', 'baseUrl', 'apiKey']) {
    if (input[k] != null && unsafe.test(String(input[k]))) throw new Error(`配置字段 ${k} 不能包含换行或控制字符`);
  }
  const mode = String(input.mode || config.ocrMode || 'windows').toLowerCase();
  if (!['windows', 'llm', 'hybrid'].includes(mode)) throw new Error('OCR 模式只能是 windows / llm / hybrid');
  const vision = llm.resolveVision();
  const model = input.model !== undefined
    ? String(input.model || '').trim()
    : (config.ocrVisionModel || vision.model || '');
  const baseUrl = input.baseUrl !== undefined
    ? String(input.baseUrl || '').trim().replace(/\/+$/, '')
    : (config.ocrVisionBaseUrl || vision.baseUrl || config.llmBaseUrl || '');
  const apiKey = input.apiKey !== undefined
    ? String(input.apiKey || '').trim()
    : (config.ocrVisionApiKey || vision.apiKey || '');
  if ((mode === 'llm' || mode === 'hybrid') && !model) {
    throw new Error('大模型 OCR 需要填写视觉模型名称（如 qwen-vl-ocr / gpt-4o-mini）');
  }
  return { mode, model, baseUrl, apiKey };
}

function sanitizeEnvValue(v) {
  return String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]/g, '');
}

function writeEnv(values) {
  const file = config.envPath;
  const managed = new Set(['OCR_MODE', 'OCR_LLM_MODEL', 'OCR_LLM_BASE_URL', 'OCR_LLM_API_KEY']);
  let lines = [];
  if (fs.existsSync(file)) lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const kept = lines.filter((line) => {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
    if (m && managed.has(m[1])) return false;
    // 去掉旧的 OCR 配置注释，避免重复累积
    if (/^#\s*途灵 OCR 配置/.test(line)) return false;
    return true;
  });
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  kept.push('');
  kept.push('# 途灵 OCR 配置（由 API 写入；也可手动编辑）');
  kept.push(`OCR_MODE=${sanitizeEnvValue(values.mode)}`);
  kept.push(`OCR_LLM_MODEL=${sanitizeEnvValue(values.model)}`);
  kept.push(`OCR_LLM_BASE_URL=${sanitizeEnvValue(values.baseUrl)}`);
  kept.push(`OCR_LLM_API_KEY=${sanitizeEnvValue(values.apiKey)}`);
  kept.push('');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, kept.join('\n'), 'utf8');
}

function applyToConfig(values) {
  config.ocrMode = values.mode;
  config.ocrVisionModel = values.model;
  config.ocrVisionBaseUrl = values.baseUrl;
  config.ocrVisionApiKey = values.apiKey;
  const provider = llm.normalizeProvider(config.llmProvider);
  const keyOptional = provider === 'ollama' || provider === 'custom';
  config.ocrLlmEnabled = provider !== 'local'
    && Boolean(values.baseUrl && values.model)
    && Boolean(values.apiKey || keyOptional);
}

function save(input) {
  const values = normalizeInput(input);
  writeEnv(values);
  applyToConfig(values);
  return status();
}

function reset() {
  const preset = config.presets[config.llmProvider] || {};
  const values = {
    mode: 'windows',
    model: preset.visionModel || '',
    baseUrl: config.llmBaseUrl || '',
    apiKey: config.ocrVisionApiKey || config.llmApiKey || '',
  };
  writeEnv(values);
  applyToConfig(values);
  return status();
}

module.exports = { status, save, reset, normalizeInput };
