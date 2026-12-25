const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-free-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');

const config = require('../server/config');
const aiConfig = require('../server/ai-config');

test('默认提供商与预设均带免费标记', () => {
  const list = aiConfig.providers();
  const byId = Object.fromEntries(list.map((p) => [p.id, p]));

  assert.ok(byId.zhipu, '智谱预设应存在');
  assert.equal(byId.zhipu.free, true, '智谱应标记为免费');
  assert.equal(byId.zhipu.visionModel, 'glm-4v-flash', '智谱视觉模型应为免费版');
  assert.equal(byId.zhipu.embeddingModel, '', '智谱默认不应预填收费 embedding');

  assert.ok(byId.pollinations, 'Pollinations 预设应存在');
  assert.equal(byId.pollinations.free, true);
  assert.equal(byId.pollinations.requiresKey, false, 'Pollinations 不应要求 Key');
  assert.equal(byId.pollinations.keyOptional, true);
});

test('免费预设的免费说明非空', () => {
  const byId = Object.fromEntries(aiConfig.providers().map((p) => [p.id, p]));
  for (const id of ['zhipu', 'pollinations']) {
    assert.ok(byId[id].freeNote && byId[id].freeNote.length > 8, `${id} 应有免费说明`);
  }
});

test('免 Key 提供商不填 Key 也能通过校验', () => {
  const out = aiConfig.normalizeInput({
    provider: 'pollinations',
    baseUrl: 'https://text.pollinations.ai/openai',
    model: 'openai',
    apiKey: '',
  });
  assert.equal(out.provider, 'pollinations');
  assert.equal(out.apiKey, '');
});

test('需要 Key 的提供商缺少 Key 时应报错', () => {
  assert.throws(
    () => aiConfig.normalizeInput({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: '' }),
    /需要 API Key/,
  );
});

test('智谱预设不预填收费 embedding，保证默认零费用', () => {
  assert.equal(config.presets.zhipu.embeddingModel, '');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
