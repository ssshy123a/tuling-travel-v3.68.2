// REST API 集成测试：系统、工具、知识库、对话、确认、行程、记忆、会话与 AI 配置
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP = path.join(os.tmpdir(), `tuling-api-${process.pid}-${Date.now()}`);
fs.mkdirSync(TMP, { recursive: true });
process.env.DB_PATH = path.join(TMP, 'api.db');
process.env.ENV_PATH = path.join(TMP, '.env');
process.env.USE_MOCK = '1';
process.env.PORT = '0';

const db = require('../server/db');
const { createServer } = require('../server/index');

let server;
let base;
let stub;
let conversationId = null;
let savedTripId = null;

async function api(pathname, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch (_) { json = null; }
  return { status: res.status, body: json, text, contentType: res.headers.get('content-type') || '' };
}

async function chat(message) {
  const r = await api('/api/chat', { method: 'POST', body: { message, conversationId } });
  assert.equal(r.status, 200);
  if (r.body.conversationId) conversationId = r.body.conversationId;
  return r.body;
}

test.before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (stub) await new Promise((resolve) => stub.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

/* ---------------- 系统 ---------------- */

test('服务索引与健康检查', async () => {
  const index = await api('/api');
  assert.equal(index.status, 200);
  assert.equal(index.body.service, 'tuling-travel');
  assert.equal(index.body.version, '3.68.2');
  assert.ok(index.body.endpoints.some((e) => e.path === '/api/chat/stream'));
  assert.ok(!index.body.endpoints.some((e) => e.path.startsWith('/api/cloud/')), 'v3.57 已删除 /api/cloud/* 接口');

  const health = await api('/api/health');
  assert.equal(health.body.ok, true);
  assert.equal(health.body.mode, 'local');
  assert.equal(health.body.aiEnabled, false);
  assert.equal(health.body.database, undefined, 'v3.57 起 health 不再返回云数据库状态');

  // v3.57：后端云数据库接口与模块已删除，旧路径应返回 404
  for (const [method, path] of [
    ['GET', '/api/cloud/status'], ['POST', '/api/cloud/test'],
    ['POST', '/api/cloud/sync'], ['POST', '/api/cloud/push'], ['POST', '/api/cloud/pull'],
  ]) {
    const gone = await api(path, method === 'GET' ? undefined : { method });
    assert.equal(gone.status, 404, `${method} ${path} 应已删除（404）`);
  }

  const v1 = await api('/api/v1/health');
  assert.equal(v1.status, 200);
  assert.equal(v1.body.ok, true);
});

test('OpenAPI 文档可访问且包含核心路径', async () => {
  const r = await api('/api/openapi.yaml');
  assert.equal(r.status, 200);
  assert.match(r.contentType, /yaml/);
  assert.match(r.text, /^openapi: 3\.0\.3/m);
  assert.match(r.text, /\/api\/chat\/stream:/);
  assert.match(r.text, /\/api\/ai\/config:/);
});

/* ---------------- 工具与知识库 ---------------- */

test('工具目录与工具直接调用', async () => {
  const list = await api('/api/tools');
  assert.equal(list.status, 200);
  const names = list.body.tools.map((t) => t.name);
  for (const name of [
    'weather.get_forecast', 'map.search_place', 'budget.estimate', 'packing.generate',
    'trip.prepare_save', 'trip.commit', 'reminder.build', 'ticket.parse', 'calendar.export',
    'preference.merge', 'knowledge.search',
  ]) {
    assert.ok(names.includes(name), `缺少工具 ${name}`);
  }
  const reminderTool = list.body.tools.find((t) => t.name === 'reminder.build');
  assert.equal(reminderTool.aiName, 'reminder_build');
  assert.equal(reminderTool.schema.type, 'object');
  assert.ok(reminderTool.schema.properties.tripId);

  const out = await api('/api/tools/budget.estimate', {
    method: 'POST',
    body: { args: { city: '长沙', days: 2, people: 2, transport: '高铁' } },
  });
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
  assert.equal(out.body.tool, 'budget.estimate');
  assert.ok(out.body.result.total > 0);
  assert.ok(out.body.latencyMs >= 0);

  const bad = await api('/api/tools/budget.estimate', { method: 'POST', body: { args: {} } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.ok, false);
});

test('知识库检索、统计与详情', async () => {
  const search = await api(`/api/knowledge/search?q=${encodeURIComponent('长沙下雨')}&city=${encodeURIComponent('长沙')}`);
  assert.equal(search.status, 200);
  assert.ok(search.body.results.length > 0);
  assert.ok(search.body.results[0].source);

  const stats = await api('/api/knowledge/stats');
  assert.equal(stats.status, 200);
  assert.ok(stats.body.total >= 30);

  const detail = await api(`/api/knowledge/${encodeURIComponent(search.body.results[0].id)}`);
  assert.equal(detail.status, 200);
  assert.ok(detail.body.item.title);

  const missing = await api('/api/knowledge/999999');
  assert.equal(missing.status, 404);
});

/* ---------------- 对话与确认 ---------------- */

test('规划行程返回意图、槽位、工具轨迹与知识来源', async () => {
  const r = await chat('下周末去长沙，两天，预算800，不想太早起');
  assert.equal(r.intent, 'plan_trip');
  assert.equal(r.draft.destination, '长沙');
  assert.equal(r.draft.days, 2);
  assert.ok(r.toolTrace.length >= 3);
  assert.ok(r.knowledgeRefs.length > 0);
  assert.ok(r.conversationId > 0);
});

test('保存需要确认 token，确认后才写入行程', async () => {
  const before = await api('/api/trips');
  const r = await chat('就按这个保存');
  assert.equal(r.intent, 'save_trip');
  assert.equal(r.needConfirm, true);
  assert.match(r.confirmation.token, /^cfm_/);

  const afterPrepare = await api('/api/trips');
  assert.equal(afterPrepare.body.trips.length, before.body.trips.length);

  const confirmed = await api('/api/confirm', {
    method: 'POST',
    body: { token: r.confirmation.token, decision: 'accept' },
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.decision, 'accepted');
  assert.ok(confirmed.body.trip.id > 0);
  savedTripId = confirmed.body.trip.id;

  const afterCommit = await api('/api/trips');
  assert.equal(afterCommit.body.trips.length, before.body.trips.length + 1);
});

test('取消保存不写库', async () => {
  conversationId = null;
  const planned = await chat('去厦门三天，预算2000');
  assert.equal(planned.intent, 'plan_trip');

  const r = await chat('就按这个保存');
  assert.equal(r.needConfirm, true);
  const before = (await api('/api/trips')).body.trips.length;
  const rejected = await api('/api/confirm', {
    method: 'POST',
    body: { token: r.confirmation.token, decision: 'reject' },
  });
  assert.equal(rejected.body.decision, 'rejected');
  assert.equal((await api('/api/trips')).body.trips.length, before);
});

test('行程详情、日历导出与状态接口', async () => {
  const trip = await api(`/api/trips/${savedTripId}`);
  assert.equal(trip.status, 200);
  assert.equal(trip.body.trip.destination, '长沙');

  const cal = await api(`/api/trips/${savedTripId}/calendar.ics`);
  assert.equal(cal.status, 200);
  assert.match(cal.contentType, /text\/calendar/);
  assert.match(cal.text, /BEGIN:VCALENDAR/);

  const state = await api('/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.body.mode, 'local');
  assert.ok(state.body.trips.some((t) => t.id === savedTripId));
  assert.ok(state.body.stats.messages > 0);
});

test('会话列表、消息读取与删除', async () => {
  const list = await api('/api/conversations');
  assert.equal(list.status, 200);
  assert.ok(list.body.conversations.some((c) => c.id === conversationId));

  const messages = await api(`/api/conversations/${conversationId}`);
  assert.equal(messages.status, 200);
  assert.ok(messages.body.messages.length >= 2);

  const legacy = await api(`/api/messages?conversationId=${conversationId}`);
  assert.equal(legacy.status, 200);
  assert.ok(legacy.body.messages.length >= 2);

  const removed = await api(`/api/conversations/${conversationId}`, { method: 'DELETE' });
  assert.equal(removed.body.deleted, true);
  const gone = await api(`/api/conversations/${conversationId}`);
  assert.equal(gone.status, 404);
});

/* ---------------- 记忆 ---------------- */

test('长期记忆的写入、读取与两种删除方式', async () => {
  const created = await api('/api/memory', {
    method: 'POST',
    body: { value: '喜欢海边', confidence: 0.9, evidence: 'API 测试' },
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.saved.value, '喜欢海边');
  assert.ok(created.body.memory.preferences.includes('喜欢海边'));

  const read = await api('/api/memory');
  assert.ok(read.body.memory.preferences.includes('喜欢海边'));

  const key = `preference:${encodeURIComponent('喜欢海边')}`;
  const removed = await api(`/api/memory/${key}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.changed, true);

  const again = await api('/api/memory/forget', {
    method: 'POST',
    body: { key: 'preference:不存在' },
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.changed, false);
});

/* ---------------- 附加能力 ---------------- */

test('提醒、票据解析与多人偏好合并', async () => {
  const reminder = await api('/api/reminder', {
    method: 'POST',
    body: { tripId: savedTripId },
  });
  assert.equal(reminder.status, 200);
  assert.equal(reminder.body.trip.id, savedTripId);
  assert.ok(Array.isArray(reminder.body.lines));
  assert.ok(Array.isArray(reminder.body.sections));
  assert.ok(reminder.body.sections.some((s) => s.title === '行前确认'));
  assert.ok(reminder.body.checklist.length >= 5);
  assert.match(reminder.body.countdownText, /出发|进行中|结束|待定/);
  assert.equal(reminder.body.calendarUrl, `/api/trips/${savedTripId}/calendar.ics`);

  const missingTrip = await api('/api/reminder', { method: 'POST', body: { tripId: 999999 } });
  assert.equal(missingTrip.status, 400);

  const badTrip = await api('/api/reminder', { method: 'POST', body: { tripId: 'abc' } });
  assert.equal(badTrip.status, 400);

  const ticket = await api('/api/ticket', {
    method: 'POST',
    body: { text: 'G1001 长沙南 08:30 广州南 11:05 2026-12-12 二等座 ￥314' },
  });
  assert.equal(ticket.status, 200);
  assert.equal(ticket.body.code, 'G1001');
  assert.equal(ticket.body.from, '长沙');
  assert.equal(ticket.body.destination, '广州');
  assert.equal(ticket.body.departTime, '08:30');
  assert.equal(ticket.body.arriveTime, '11:05');
  assert.equal(ticket.body.seat, '二等座');
  assert.equal(ticket.body.price, 314);
  assert.match(ticket.body.summary, /长沙 → 广州/);
  assert.equal(ticket.body.warnings.length, 0);

  const emptyTicket = await api('/api/ticket', { method: 'POST', body: { text: '  ' } });
  assert.equal(emptyTicket.status, 400);

  const merge = await api('/api/merge', {
    method: 'POST',
    body: {
      people: [
        { name: 'A', preferences: ['爱早起', '吃辣'] },
        { name: 'B', preferences: ['晚起', '怕辣'] },
        { name: 'C', preferences: ['偏好美食'] },
      ],
    },
  });
  assert.equal(merge.status, 200);
  assert.equal(merge.body.peopleCount, 3);
  assert.equal(merge.body.preferenceCount, 5);
  assert.ok(merge.body.conflicts.length >= 2);
  assert.ok(merge.body.merged.includes('偏好美食'));
  assert.ok(merge.body.people[0].preferences.includes('喜欢早起'));
  assert.ok(merge.body.people[1].preferences.includes('不早起'));
  assert.match(merge.body.summary, /3 人/);
  assert.ok(merge.body.conflicts.every((c) => c.suggestion));
  assert.ok(merge.body.conflicts.every((c) => Array.isArray(c.owners) && c.owners.length === 2));

  const badMerge = await api('/api/merge', { method: 'POST', body: { people: 'A' } });
  assert.equal(badMerge.status, 400);
});

test('聊天可以直接调用提醒、票据、偏好合并、知识检索与日历工具', async () => {
  // P2：工具链要读取已保存行程时必须先显式设为当前行程
  const setCurrent = await api('/api/current-trip', { method: 'PUT', body: { userId: 1, tripId: savedTripId } });
  assert.equal(setCurrent.status, 200);
  const reminder = await chat('帮我做出发提醒');
  assert.equal(reminder.intent, 'reminder');
  assert.equal(reminder.action, 'reminder_built');
  assert.ok(reminder.toolTrace.some((t) => t.tool === 'reminder.build' && t.ok));
  assert.equal(reminder.artifacts[0].type, 'reminder');
  assert.ok(reminder.artifacts[0].data.sections.length >= 3);

  const ticket = await chat('解析票据：G1012 11月30日 长沙到广州 08:30-11:05 二等座 314元');
  assert.equal(ticket.intent, 'ticket');
  assert.equal(ticket.action, 'ticket_linked');
  assert.ok(ticket.workbench, '票据解析应联动行程工作台');
  assert.equal(ticket.artifacts[0].data.code, 'G1012');
  assert.equal(ticket.artifacts[0].data.from, '长沙');
  assert.equal(ticket.artifacts[0].data.destination, '广州');

  const merge = await chat('合并偏好：小王：喜欢早起、美食；小李：不吃辣、不早起');
  assert.equal(merge.intent, 'merge_preferences');
  assert.equal(merge.action, 'preferences_merged');
  assert.equal(merge.artifacts[0].data.peopleCount, 2);
  assert.ok(merge.artifacts[0].data.conflicts.length >= 1);

  const vagueMerge = await chat('我们三个人预算不同怎么排');
  assert.equal(vagueMerge.intent, 'merge_preferences');
  assert.equal(vagueMerge.action, 'merge_needs_people');
  assert.equal(vagueMerge.artifacts.length, 0);

  const knowledge = await chat('长沙雨天有什么室内景点');
  assert.equal(knowledge.intent, 'knowledge_search');
  assert.equal(knowledge.action, 'knowledge_searched');
  assert.ok(knowledge.toolTrace.some((t) => t.tool === 'knowledge.search' && t.ok));
  assert.ok(knowledge.knowledgeRefs.length > 0);
  assert.equal(knowledge.artifacts[0].type, 'knowledge');

  const calendar = await chat('把行程导出到日历');
  assert.equal(calendar.intent, 'calendar_export');
  assert.equal(calendar.action, 'calendar_exported');
  // 当前会话只有未保存草稿时走会话级日历；不再因未显式选择而自动导出已保存行程
  assert.match(calendar.artifacts[0].data.downloadUrl, /^\/api\/(?:trips\/\d+|conversations\/\d+)\/calendar\.ics$/);

  // 「帮我订一张票」不是规划，也不是「没听懂」——是明确的超出能力范围
  const ticketOrder = await chat('帮我订一张明天去长沙的票');
  assert.equal(ticketOrder.intent, 'out_of_scope');
  assert.equal(ticketOrder.action, 'out_of_scope');
  await api('/api/current-trip', { method: 'PUT', body: { userId: 1, tripId: null } });
});

/* ---------------- 错误处理 ---------------- */

test('参数错误与未知接口返回结构化错误', async () => {
  const noMessage = await api('/api/chat', { method: 'POST', body: {} });
  assert.equal(noMessage.status, 400);
  assert.equal(noMessage.body.ok, false);

  const badToken = await api('/api/confirm', { method: 'POST', body: { token: 'cfm_missing' } });
  assert.equal(badToken.status, 400);
  assert.equal(badToken.body.ok, false);

  const unknown = await api('/api/not-exist');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.ok, false);

  const badJson = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{bad json',
  });
  assert.equal(badJson.status, 400);
});

/* ---------------- AI 配置（本地 stub） ---------------- */

test('AI 配置：保存、连接测试、对话切换与回退本地', async () => {
  stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(raw || '{}'); } catch (_) { /* ignore */ }
      if (req.url.endsWith('/embeddings')) {
        const inputs = Array.isArray(payload.input) ? payload.input : [payload.input];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: inputs.map((_, i) => ({ index: i, embedding: [1, 0.5 + i * 0.001, 0.25] })),
          usage: { total_tokens: inputs.length * 3 },
        }));
        return;
      }
      if (payload.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"这是 API 测试模型回复"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: '{"intent":"chitchat","confidence":0.9,"reason":"问候"}' } }],
      }));
    });
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const stubBase = `http://127.0.0.1:${stub.address().port}/v1`;

  const saved = await api('/api/ai/config', {
    method: 'POST',
    body: {
      provider: 'custom', baseUrl: stubBase, model: 'stub-model', apiKey: '',
      embeddingModel: 'stub-embed',
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.mode, 'ai');
  assert.equal(saved.body.enabled, true);
  assert.equal(saved.body.embedding.enabled, true);

  const status = await api('/api/ai/status');
  assert.equal(status.body.provider, 'custom');
  assert.equal(status.body.hasKey, false);
  assert.ok(status.body.providers.length >= 6);
  assert.equal(status.body.embedding.model, 'stub-embed');

  const reindex = await api('/api/knowledge/reindex', { method: 'POST' });
  assert.equal(reindex.status, 200);
  assert.equal(reindex.body.ok, true);
  assert.equal(reindex.body.indexed, reindex.body.docs);
  assert.equal(reindex.body.ready, true);

  const hybrid = await api(`/api/knowledge/search?q=${encodeURIComponent('长沙下雨天去哪里')}&city=${encodeURIComponent('长沙')}`);
  assert.equal(hybrid.status, 200);
  assert.equal(hybrid.body.mode, 'hybrid');
  assert.equal(hybrid.body.index.ready, true);
  assert.ok(hybrid.body.results.length > 0);
  assert.equal(hybrid.body.results[0].match, 'hybrid');
  assert.ok(hybrid.body.results[0].vector != null);
  assert.ok(hybrid.body.results[0].bm25 != null);

  const tested = await api('/api/ai/test', { method: 'POST', body: {} });
  assert.equal(tested.status, 200);
  assert.equal(tested.body.ok, true);
  assert.match(tested.body.sample, /API 测试模型回复/);

  const chatted = await chat('你好');
  assert.equal(chatted.mode, 'ai');
  assert.equal(chatted.model, 'stub-model');
  assert.match(chatted.reply, /API 测试模型回复/);

  const reset = await api('/api/ai/config', { method: 'DELETE' });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.mode, 'local');
  assert.equal(reset.body.enabled, false);

  const health = await api('/api/health');
  assert.equal(health.body.mode, 'local');
});

test('演示重置清空用户数据但保留知识库', async () => {
  const reset = await api('/api/demo/reset', { method: 'POST' });
  assert.equal(reset.body.ok, true);

  const state = await api('/api/state');
  assert.equal(state.body.trips.length, 0);
  assert.equal(state.body.memory.preferences.length, 0);
  assert.ok(state.body.knowledge.total >= 30);

  const trips = await api('/api/trips');
  assert.equal(trips.body.trips.length, 0);
});

/* ---------------- 参数健壮性（真实用户/异常客户端会传奇怪类型）---------------- */

test('chat 接口对非字符串 message 不返回 5xx', async () => {
  // 数组/对象直接穿到 SQLite 绑定层会抛 "Provided value cannot be bound"
  const cases = [
    { message: [1, 2, 3] },
    { message: { a: 1 } },
    { message: { text: '去成都玩3天' } },
    { message: 12345 },
  ];
  for (const body of cases) {
    const r = await api('/api/chat', { method: 'POST', body });
    assert.ok(r.status < 500, `${JSON.stringify(body)} → ${r.status} ${r.text.slice(0, 120)}`);
  }
});

test('chat 接口对非法 conversationId 不返回 5xx', async () => {
  const cases = [
    { conversationId: { a: 1 } },
    { conversationId: -1 },
    { conversationId: 1.5 },
    { conversationId: 'abc' },
  ];
  for (const extra of cases) {
    const r = await api('/api/chat', { method: 'POST', body: { message: '你好', ...extra } });
    assert.ok(r.status < 500, `${JSON.stringify(extra)} → ${r.status}`);
  }
});

test('数组 message 会被拼成文本而不是崩溃', async () => {
  const r = await api('/api/chat', { method: 'POST', body: { message: ['去成都', '玩3天'] } });
  assert.equal(r.status, 200);
  assert.ok(r.body.reply && r.body.reply.length > 0);
});

