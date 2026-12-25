const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-ocr-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, [
  'LLM_PROVIDER=qwen',
  'LLM_BASE_URL=https://example.com/v1',
  'LLM_MODEL=qwen-flash',
  'LLM_API_KEY=test-key',
  'OCR_MODE=hybrid',
  'OCR_LLM_MODEL=qwen-vl-ocr',
  'OCR_LLM_BASE_URL=https://example.com/v1',
  'OCR_LLM_API_KEY=test-key',
].join('\n'));
process.env.DATA_DIR = tmp;

const config = require('../server/config');
const llm = require('../server/llm');
const ocr = require('../server/ocr');
const ocrConfig = require('../server/ocr-config');

test('OCR 模式与视觉模型配置读取', () => {
  assert.equal(config.ocrMode, 'hybrid');
  assert.equal(config.ocrVisionModel, 'qwen-vl-ocr');
  assert.equal(ocr.mode(), 'hybrid');
  assert.equal(ocr.llmAvailable(), true);
});

test('resolveVision 返回视觉模型配置', () => {
  const v = llm.resolveVision();
  assert.equal(v.model, 'qwen-vl-ocr');
  assert.equal(v.baseUrl, 'https://example.com/v1');
  assert.equal(v.enabled, true);
});

test('ocr.status 返回完整引擎信息', () => {
  const s = ocr.status();
  assert.equal(s.mode, 'hybrid');
  assert.equal(s.llm, true);
  assert.equal(s.visionModel, 'qwen-vl-ocr');
  assert.match(s.engine, /大模型优先/);
});

test('ocr-context 正确标注大模型引擎', () => {
  const text = ocr.contextText({ ok: true, text: '长沙三天', engine: 'llm', model: 'qwen-vl-ocr', language: 'zh' });
  assert.match(text, /大模型 qwen-vl-ocr/);
  assert.match(text, /长沙三天/);
});

test('ocr-config 校验模式与模型', () => {
  assert.throws(() => ocrConfig.normalizeInput({ mode: 'bad' }), /OCR 模式/);
  assert.throws(() => ocrConfig.normalizeInput({ mode: 'llm', model: '' }), /视觉模型/);
  const v = ocrConfig.normalizeInput({ mode: 'llm', model: 'gpt-4o-mini' });
  assert.equal(v.mode, 'llm');
  assert.equal(v.model, 'gpt-4o-mini');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
