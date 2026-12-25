// 回归：SiliconFlow 在提供商标注中完整支持，重启读取 .env 后不应被降级成 custom
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-siliconflow-'));

// 隔离本机 server/.env 与可能存在的覆盖变量，让断言基于 SiliconFlow 预设
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
for (const k of [
  'LLM_BASE_URL', 'LLM_MODEL', 'LLM_EMBEDDING_MODEL', 'LLM_EMBEDDING_BASE_URL', 'LLM_EMBEDDING_API_KEY',
  'ZHIPU_API_KEY', 'GLM_BASE_URL', 'GLM_MODEL', 'OCR_LLM_MODEL', 'OCR_LLM_BASE_URL', 'OCR_LLM_API_KEY',
]) delete process.env[k];
process.env.LLM_PROVIDER = 'siliconflow';
process.env.LLM_API_KEY = ['test', 'siliconflow', 'key'].join('-');
process.env.USE_MOCK = '0';

const config = require('../server/config');
const aiConfig = require('../server/ai-config');
const llm = require('../server/llm');

// 在独立子进程里用指定环境变量重新加载 config，模拟“重启后读 .env”
function loadProviderWithEnv(overrides) {
  const envFile = path.join(tmp, `env-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(envFile, '');
  const env = { ...process.env };
  for (const k of [
    'LLM_PROVIDER', 'LLM_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL', 'ZHIPU_API_KEY', 'GLM_BASE_URL', 'GLM_MODEL',
    'LLM_EMBEDDING_MODEL', 'LLM_EMBEDDING_BASE_URL', 'LLM_EMBEDDING_API_KEY', 'USE_MOCK',
  ]) delete env[k];
  env.ENV_PATH = envFile;
  Object.assign(env, overrides);
  const script = `const c = require(${JSON.stringify(path.join(ROOT, 'server', 'config.js'))});`
    + 'process.stdout.write(JSON.stringify({ provider: c.llmProvider, baseUrl: c.llmBaseUrl, model: c.llmModel }));';
  const out = execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  return JSON.parse(out);
}

test('LLM_PROVIDER=siliconflow 加载 config 后保持 siliconflow，预设与视觉/向量模型齐全', () => {
  assert.equal(config.llmProvider, 'siliconflow', '重启后不应降级成 custom');
  assert.equal(config.llmBaseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(config.llmModel, 'Qwen/Qwen2.5-7B-Instruct');
  assert.equal(config.llmEmbeddingModel, 'BAAI/bge-m3');
  assert.equal(config.ocrVisionModel, 'Qwen/Qwen2.5-VL-72B-Instruct');
  assert.equal(config.llmEnabled, true, '配置了 Key 时应启用大模型');
});

test('从 .env 文件读取 LLM_PROVIDER=siliconflow 也不降级（模拟重启）', () => {
  const envFile = path.join(tmp, 'restart.env');
  const fileKey = ['test', 'file', 'key'].join('-');
  fs.writeFileSync(envFile, `LLM_PROVIDER=siliconflow\nLLM_API_KEY=${fileKey}\nUSE_MOCK=0\n`);
  const env = { ...process.env };
  for (const k of [
    'LLM_PROVIDER', 'LLM_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL', 'ZHIPU_API_KEY', 'GLM_BASE_URL', 'GLM_MODEL',
    'LLM_EMBEDDING_MODEL', 'LLM_EMBEDDING_BASE_URL', 'LLM_EMBEDDING_API_KEY', 'USE_MOCK', 'ENV_PATH',
  ]) delete env[k];
  env.ENV_PATH = envFile;
  const script = `const c = require(${JSON.stringify(path.join(ROOT, 'server', 'config.js'))}); process.stdout.write(JSON.stringify({`
    + ' provider: c.llmProvider, baseUrl: c.llmBaseUrl, model: c.llmModel, embedding: c.llmEmbeddingModel, vision: c.ocrVisionModel, enabled: c.llmEnabled }));';
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }));
  assert.equal(out.provider, 'siliconflow');
  assert.equal(out.baseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(out.model, 'Qwen/Qwen2.5-7B-Instruct');
  assert.equal(out.embedding, 'BAAI/bge-m3');
  assert.equal(out.vision, 'Qwen/Qwen2.5-VL-72B-Instruct');
  assert.equal(out.enabled, true);
});

test('ai-config 的 providerList / status / normalizeInput 全链路包含 siliconflow', () => {
  const list = aiConfig.providers();
  const sf = list.find((p) => p.id === 'siliconflow');
  assert.ok(sf, 'providerList 应包含 siliconflow');
  assert.equal(sf.label, 'SiliconFlow');
  assert.equal(sf.baseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(sf.model, 'Qwen/Qwen2.5-7B-Instruct');
  assert.equal(sf.embeddingModel, 'BAAI/bge-m3');
  assert.equal(sf.embeddingBatch, 16);
  assert.equal(sf.visionModel, 'Qwen/Qwen2.5-VL-72B-Instruct');
  assert.equal(sf.supportsEmbedding, true);
  assert.equal(sf.requiresKey, true);
  assert.equal(sf.keyOptional, false);

  const st = aiConfig.status();
  assert.equal(st.provider, 'siliconflow');
  assert.equal(st.providerLabel, 'SiliconFlow');

  const norm = aiConfig.normalizeInput({
    provider: 'siliconflow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    apiKey: 'sk-test-2',
  });
  assert.equal(norm.provider, 'siliconflow');
  assert.equal(norm.embeddingModel, 'BAAI/bge-m3');
  assert.equal(norm.embeddingBaseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(norm.embeddingApiKey, 'sk-test-2');
});

test('llm.normalizeProvider 支持 SiliconFlow 大小写归一', () => {
  assert.equal(llm.normalizeProvider('SiliconFlow'), 'siliconflow');
  assert.equal(llm.normalizeProvider('SILICONFLOW'), 'siliconflow');
  assert.equal(llm.normalizeProvider('siliconflow'), 'siliconflow');
});

test('非法 provider（__proto__ / constructor）加载时仍按白名单回退，不成为已知提供商', () => {
  const proto = loadProviderWithEnv({ LLM_PROVIDER: '__proto__', LLM_API_KEY: 'sk-test' });
  assert.equal(proto.provider, 'custom', '有通用 Key 的非法 provider 应回退 custom');
  const ctor = loadProviderWithEnv({ LLM_PROVIDER: 'constructor', LLM_API_KEY: 'sk-test' });
  assert.equal(ctor.provider, 'custom');
  const noKey = loadProviderWithEnv({ LLM_PROVIDER: '__proto__' });
  assert.equal(noKey.provider, 'local', '无 Key 的非法 provider 应回退 local');
  const unknown = loadProviderWithEnv({ LLM_PROVIDER: 'totally-unknown', LLM_API_KEY: 'sk-test' });
  assert.equal(unknown.provider, 'custom');
});

test('ai-config.normalizeInput 拒绝原型链属性等非法 provider', () => {
  const base = { baseUrl: 'https://example.com/v1', model: 'm', apiKey: 'sk-test' };
  assert.throws(() => aiConfig.normalizeInput({ ...base, provider: '__proto__' }), /不支持的 AI 提供商/);
  assert.throws(() => aiConfig.normalizeInput({ ...base, provider: 'constructor' }), /不支持的 AI 提供商/);
  assert.throws(() => aiConfig.normalizeInput({ ...base, provider: 'toString' }), /不支持的 AI 提供商/);
  assert.throws(() => aiConfig.normalizeInput({ ...base, provider: 'totally-unknown' }), /不支持的 AI 提供商/);
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
