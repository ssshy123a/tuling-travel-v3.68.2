// AI function calling 集成测试：用本地 stub 模型验证“模型选工具 → 执行 → 二次生成回复”的完整链路。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-ai-tools-'));
process.env.DB_PATH = path.join(TMP, 'ai-tools.db');
process.env.ENV_PATH = path.join(TMP, '.env');
process.env.USE_MOCK = '0';
process.env.LLM_PROVIDER = 'custom';
process.env.LLM_MODEL = 'stub-model';
process.env.LLM_API_KEY = 'test-key';

let stub;
let db;
let agent;
let conversationId;
const received = [];

test.before(async () => {
  stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const payload = JSON.parse(body || '{}');
      received.push(payload);
      if (!payload.stream) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'unexpected non-stream request' } }));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (Array.isArray(payload.tools) && payload.tools.length) {
        const args = JSON.stringify({ query: '长沙雨天室内景点' });
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_kb_1',
                type: 'function',
                function: { name: 'knowledge_search', arguments: args },
              }],
            },
          }],
        })}\n\n`);
        res.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      } else {
        res.write('data: {"choices":[{"delta":{"content":"根据知识库，"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"长沙雨天可以去湖南博物院。"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  process.env.LLM_BASE_URL = `http://127.0.0.1:${stub.address().port}/v1`;

  db = require('../server/db');
  agent = require('../server/agent');
  const info = db.run(
    'INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
    1, 'AI 工具测试', new Date().toISOString(), new Date().toISOString(),
  );
  conversationId = Number(info.lastInsertRowid);
});

test.after(async () => {
  if (stub) await new Promise((resolve) => stub.close(resolve));
  if (db) db.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('大模型通过 function calling 调用知识检索并生成最终回复', async () => {
  const trace = [];
  const result = await agent.runAiToolRoute({
    message: '长沙雨天室内景点推荐',
    slotData: { destination: '长沙' },
    userId: 1,
    ctx: { requestId: 'req-ai-tools-test', conversationId, userId: 1 },
    trace,
    mem: { summary: '' },
  });

  assert.ok(result, '应返回工具路由结果');
  assert.equal(result.action, 'tool_route');
  assert.equal(result.usedLlm, true);
  assert.equal(result.toolNames[0], 'knowledge.search');
  assert.ok(trace.some((t) => t.tool === 'knowledge.search' && t.ok));
  assert.equal(result.artifacts[0].type, 'knowledge');
  assert.ok(result.artifacts[0].data.count > 0);
  assert.match(result.reply, /知识库/);

  const toolCallPayload = received.find((p) => Array.isArray(p.tools) && p.tools.length);
  assert.ok(toolCallPayload, '第一次模型请求应携带工具');
  assert.ok(toolCallPayload.tools.some((t) => t.function.name === 'knowledge_search'));
  assert.ok(!toolCallPayload.tools.some((t) => t.function.name === 'trip_commit'));

  const finalPayload = received.find((p) => p.stream && (!p.tools || !p.tools.length));
  assert.ok(finalPayload, '第二次模型请求不应再携带工具');
  assert.match(finalPayload.messages[0].content, /结构化事实/);
});
