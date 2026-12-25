const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const os = require('os');
const path = require('path');

// 隔离本机 server/.env，避免真实 Key 影响协议单测
process.env.ENV_PATH = path.join(os.tmpdir(), `tuling-llm-env-${process.pid}-${Date.now()}.env`);

let llm;
let stub;
let received = [];

test.before(async () => {
  stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body || '{}');
      received.push({ url: req.url, auth: req.headers.authorization, payload });
      if (req.url.endsWith('/embeddings')) {
        const inputs = Array.isArray(payload.input) ? payload.input : [payload.input];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: inputs.map((_, i) => ({ index: i, embedding: [0.1 + i * 0.01, 0.2, 0.3] })),
          usage: { total_tokens: 3 },
        }));
        return;
      }
      if (payload.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (payload.tools && payload.tools.length) {
          res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"weather.get_forecast","arguments":"{\\"city\\":"}}]}}]}\n\n');
          res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"长沙\\"}"}}]}}]}\n\n');
          res.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        } else {
          res.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n');
          res.write('data: {"choices":[{"delta":{"content":"好"}}]}\n\n');
          res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n');
        }
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      if (payload.messages && payload.messages[0] && payload.messages[0].content.includes('意图分类器')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: { content: '{"intent":"plan_trip","confidence":0.91}' } }], usage: {} }));
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'bad key' } }));
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  process.env.ZHIPU_API_KEY = 'test-key';
  process.env.GLM_BASE_URL = `http://127.0.0.1:${stub.address().port}/v4`;
  process.env.GLM_MODEL = 'glm-4-flash';
  process.env.LLM_EMBEDDING_MODEL = 'stub-embed';
  process.env.LLM_EMBEDDING_BASE_URL = `http://127.0.0.1:${stub.address().port}/v4`;
  llm = require('../server/llm');
});

test.after(async () => {
  await new Promise((r) => stub.close(r));
});

test('流式对话会累计 delta 并透传增量', async () => {
  const chunks = [];
  const res = await llm.streamChat(
    [{ role: 'user', content: '你好' }],
    { onDelta: (c) => chunks.push(c) },
  );
  assert.equal(res.content, '你好');
  assert.deepEqual(chunks, ['你', '好']);
  assert.equal(res.usage.completion_tokens, 2);
  assert.equal(received[0].auth, 'Bearer test-key');
  assert.equal(received[0].url, '/v4/chat/completions');
});

test('流式工具调用会拼接分片参数', async () => {
  const res = await llm.streamChat(
    [{ role: 'user', content: '长沙天气' }],
    { tools: [{ type: 'function', function: { name: 'weather.get_forecast', parameters: { type: 'object' } } }] },
  );
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].function.name, 'weather.get_forecast');
  assert.deepEqual(JSON.parse(res.toolCalls[0].function.arguments), { city: '长沙' });
});

test('chatJSON 解析意图分类结果', async () => {
  const res = await llm.chatJSON([{ role: 'system', content: '你是意图分类器' }, { role: 'user', content: '去长沙' }]);
  assert.equal(res.data.intent, 'plan_trip');
  assert.equal(res.data.confidence, 0.91);
});

test('embedding 返回向量、维度与模型名', async () => {
  const res = await llm.embed(['长沙下雨', '行李清单']);
  assert.equal(res.vectors.length, 2);
  assert.equal(res.dim, 3);
  assert.equal(res.model, 'stub-embed');
  assert.equal(received.at(-1).url, '/v4/embeddings');
  assert.equal(received.at(-1).payload.model, 'stub-embed');
  assert.equal(received.at(-1).auth, 'Bearer test-key');
});

test('接口错误会转换为带 code 的 LlmError', async () => {
  const original = llm.chatJSON;
  // 走非流式且不是分类器提示，触发 stub 的 401 分支
  await assert.rejects(
    () => llm.chatJSON([{ role: 'user', content: '普通请求' }]),
    (e) => e.code === 'HTTP_401',
  );
  assert.equal(original, llm.chatJSON);
});

test('输出上限可配置，且默认放宽到 4096 以上', () => {
  const config = require('../server/config');
  assert.ok(config.llmMaxTokens >= 4096, `默认输出上限应不小于 4096，实际 ${config.llmMaxTokens}`);
  assert.ok(config.llmMaxTokens <= 16384, '输出上限不应超过 16384');
  assert.ok(config.llmContinuationRounds >= 0, '续写轮数应为非负数');
});

test('流式返回保留 finishReason 供续写判断', async () => {
  const res = await llm.streamChat([{ role: 'user', content: '你好' }], { maxTokens: 64 });
  assert.ok(res && typeof res === 'object');
  assert.ok('finishReason' in res, 'streamChat 应返回 finishReason 字段');
  assert.ok(typeof res.content === 'string');
});
