// API 契约行为测试（替代相关静态源码断言）：
// - GET /api/workbench 的 currentTrip 字段结构；
// - currentTripId / PUT /api/current-trip 的归属校验（跨用户行程不得泄漏、不得写入）；
// - /api/chat/stream 的 meta/done 附件提示字段（attachmentOmitted / attachmentTruncated）；
// - 参数收敛（stream userId）与确认/工具接口的 4xx 契约（确认过期 410 / 工具黑名单 403）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-api-contract-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const db = require('../server/db');
const { createServer } = require('../server/index');

let server;
let base;

test.before(async () => {
  db.open();
  server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((r) => server.close(r));
  try { db.close(); } catch (_) { /* ignore */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function addConversation(userId) {
  const now = new Date().toISOString();
  return Number(db.run(
    'INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
    userId, `契约会话${Date.now()}`, now, now,
  ).lastInsertRowid);
}

async function api(pathname, opts = {}) {
  const res = await fetch(base + pathname, {
    method: opts.method || 'GET',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* ignore */ }
  return { status: res.status, body: json, text, headers: res.headers };
}

function addTrip(userId, over = {}) {
  const now = new Date().toISOString();
  const info = db.run(
    `INSERT INTO trips (user_id, destination, date_range, start_date, end_date, days, budget, people, transport,
      preferences_json, itinerary_json, pack_items_json, weather_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'saved', ?)`,
    userId, over.destination || '成都', over.dateRange || '', over.startDate || null, over.endDate || null,
    over.days || 2, over.budget || 3000, over.people || 2, over.transport || '高铁',
    JSON.stringify(over.preferences || []), JSON.stringify(over.itinerary || []),
    JSON.stringify(over.packItems || []), JSON.stringify(over.weather || null), now,
  );
  return Number(info.lastInsertRowid);
}

function parseSSE(text) {
  return text.split(/\n\n/).filter((b) => b.trim()).map((block) => {
    let event = 'message';
    let data = '';
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    let parsed = null;
    try { parsed = data ? JSON.parse(data) : null; } catch (_) { parsed = null; }
    return { event, data: parsed };
  });
}

async function upload(name, content, userId = 1) {
  const r = await api('/api/attachments', {
    method: 'POST',
    // D10/Q7=A：附件按 userId 归属；上传时带 userId，聊天/下载才能解析到自己的附件
    body: { name, mime: 'text/plain', base64: Buffer.from(content, 'utf8').toString('base64'), userId },
  });
  assert.equal(r.status, 200, `上传 ${name} 应成功：${r.text.slice(0, 80)}`);
  return r.body.attachment.id;
}

test('契约：GET /api/workbench 无草稿/无行程时仍返回完整 currentTrip 结构与 reminder 字段', async () => {
  const r = await api('/api/workbench?userId=401');
  assert.equal(r.status, 200);
  assert.equal(r.body.hasDraft, false);
  assert.deepEqual(r.body.itinerary, [], '行程表口径不变：无草稿时为空');
  const ct = r.body.currentTrip;
  assert.ok(ct && typeof ct === 'object', '响应必须包含顶层 currentTrip');
  assert.equal(ct.source, 'none');
  assert.equal(typeof ct.sourceLabel, 'string');
  assert.equal(ct.tripId, null);
  assert.equal(ct.destination, null);
  assert.deepEqual(ct.packItems, []);
  const rem = ct.reminder;
  assert.ok(rem && typeof rem === 'object');
  assert.equal(typeof rem.countdownText, 'string');
  assert.equal(typeof rem.ready, 'boolean');
  assert.ok(Array.isArray(rem.tips) && Array.isArray(rem.packGroups));
  assert.equal(typeof rem.packCount, 'number');
});

test('契约：currentTripId / PUT /api/current-trip 严格校验归属，跨用户行程不泄漏、不写入', async () => {
  const uid = 402;
  const otherUid = 403;
  const mine = addTrip(uid, { destination: '成都', days: 2, packItems: [{ category: '证件', name: '身份证' }] });
  const others = addTrip(otherUid, {
    destination: '上海', days: 3, packItems: [{ category: '其他', name: '他人数据' }],
  });
  const cid = addConversation(uid);

  // GET：显式传入他人行程 → 被忽略并回到空态（不自动回退唯一/最近，也不含他人数据）
  let r = await api(`/api/workbench?userId=${uid}&conversationId=${cid}&currentTripId=${others}`);
  assert.equal(r.status, 200);
  assert.notEqual(r.body.currentTrip.tripId, others, '不得返回他人行程');
  assert.equal(r.body.currentTrip.source, 'none');
  assert.equal(r.body.currentTrip.tripId, null);
  assert.ok(!JSON.stringify(r.body.currentTrip).includes('他人数据'));
  assert.ok(!JSON.stringify(r.body.currentTrip).includes('上海'));

  // PUT：设置他人行程必须被拒绝，且不写入 users.current_trip_id
  r = await api('/api/current-trip', { method: 'PUT', body: { userId: uid, tripId: others } });
  assert.ok(r.status >= 400 && r.status < 500, `他人行程应 4xx，实际 ${r.status}`);
  assert.equal(r.body.ok, false);
  const row = db.get('SELECT current_trip_id FROM users WHERE id = ?', uid);
  assert.equal(row ? row.current_trip_id : null, null, '拒绝后不得写入选择');

  // PUT 自己的行程 → 成功；/api/state 与后续 /api/workbench 同源
  r = await api('/api/current-trip', { method: 'PUT', body: { userId: uid, tripId: mine } });
  assert.equal(r.status, 200);
  assert.equal(r.body.currentTripId, mine);
  r = await api(`/api/state?userId=${uid}`);
  assert.equal(r.body.currentTripId, mine);
  r = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(r.body.currentTrip.source, 'selected_trip');
  assert.equal(r.body.currentTrip.tripId, mine);
  assert.deepEqual(r.body.currentTrip.packItems, [{ category: '证件', name: '身份证' }]);

  // 清除
  r = await api('/api/current-trip', { method: 'PUT', body: { userId: uid, tripId: null } });
  assert.equal(r.status, 200);
  assert.equal(r.body.currentTripId, null);
  r = await api(`/api/state?userId=${uid}`);
  assert.equal(r.body.currentTripId, null);

  // P4：删除他人行程必须 404 且不删数据；删除本人行程成功、详情随后 404
  r = await api(`/api/trips/${others}?userId=${uid}`, { method: 'DELETE' });
  assert.equal(r.status, 404);
  assert.equal(r.body.ok, false);
  assert.ok(db.get('SELECT id FROM trips WHERE id = ? AND user_id = ?', others, otherUid), '删除他人行程不得删数据');
  r = await api(`/api/trips/${mine}?userId=${uid}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.deleted, true);
  assert.equal(r.body.currentTripId, null);
  r = await api(`/api/trips/${mine}?userId=${uid}`);
  assert.equal(r.status, 404);
});

test('契约：/api/chat/stream 的 meta/done 携带附件提示字段（超过 5 个附件 → attachmentOmitted=1）', async () => {
  const uid = 404;
  const ids = [];
  for (let i = 0; i < 6; i += 1) ids.push(await upload(`tiny-${i}.txt`, `hello-${i}`, uid));
  const r = await api('/api/chat/stream', { method: 'POST', body: { message: '看看附件', userId: uid, attachments: ids } });
  assert.equal(r.status, 200);
  const events = parseSSE(r.text);
  const meta = events.find((e) => e.event === 'meta');
  const done = events.find((e) => e.event === 'done');
  assert.ok(meta && meta.data, '应有 meta 事件');
  assert.ok(done && done.data, '应有 done 事件');
  assert.equal(meta.data.attachmentOmitted, 1, '6 个附件只纳入 5 个，应报告 omitted=1');
  assert.equal(meta.data.attachmentTruncated, false, '短文本不应截断');
  assert.equal(meta.data.attachments.length, 5);
  assert.equal(done.data.attachmentOmitted, 1, 'done 事件应与 meta 同字段');
  assert.equal(done.data.attachmentTruncated, false);
});

test('契约：/api/chat/stream 附件正文过长时 attachmentTruncated=true（meta 与 done 一致）', async () => {
  const uid = 405;
  const big = '长'.repeat(7000);
  const ids = [];
  for (let i = 0; i < 5; i += 1) ids.push(await upload(`big-${i}.txt`, big, uid));
  const r = await api('/api/chat/stream', { method: 'POST', body: { message: '看看附件', userId: uid, attachments: ids } });
  assert.equal(r.status, 200);
  const events = parseSSE(r.text);
  const meta = events.find((e) => e.event === 'meta');
  const done = events.find((e) => e.event === 'done');
  assert.ok(meta && meta.data && done && done.data);
  assert.equal(meta.data.attachmentOmitted, 0);
  assert.equal(meta.data.attachmentTruncated, true, '5×7000 字应触发总长度截断标记');
  assert.equal(done.data.attachmentTruncated, true);
  assert.equal(meta.data.attachments.length, 5);
  assert.ok(meta.data.attachments.every((a) => a.truncated === true), '单文件 >6000 字应标记截断');
});

test('契约：/api/chat/stream 的 userId 非法值收敛为默认用户 1（不 500）', async () => {
  const r = await api('/api/chat/stream', { method: 'POST', body: { message: '你好', userId: { broken: true } } });
  assert.equal(r.status, 200);
  const events = parseSSE(r.text);
  const done = events.find((e) => e.event === 'done');
  assert.ok(done && done.data && done.data.conversationId, '应正常返回会话');
  const conv = db.get('SELECT user_id FROM conversations WHERE id = ?', done.data.conversationId);
  assert.equal(conv.user_id, 1, '非法 userId 应收敛为 1');
});

test('契约：确认接口 4xx（无效 token 400 CONFIRM_FAILED / 过期 token 410 TOKEN_EXPIRED）与工具黑名单 403', async () => {
  let r = await api('/api/confirm', { method: 'POST', body: { token: 'not-a-token', userId: 406, decision: 'accept' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.code, 'CONFIRM_FAILED');

  const token = 'cfm_expired_contract';
  const now = new Date().toISOString();
  const past = new Date(Date.now() - 3600 * 1000).toISOString();
  db.run(
    `INSERT INTO confirmations (token, user_id, conversation_id, action, payload_json, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    token, 406, null, 'save_trip', '{}', 'pending', now, past,
  );
  r = await api('/api/confirm', { method: 'POST', body: { token, userId: 406, decision: 'accept' } });
  assert.equal(r.status, 410, '过期确认应 410');
  assert.equal(r.body.code, 'TOKEN_EXPIRED');

  for (const name of ['trip.commit', 'trip.prepare_save']) {
    r = await api(`/api/tools/${name}`, { method: 'POST', body: { token: 'x' } });
    assert.equal(r.status, 403, `${name} 应被通用工具路由拒绝`);
    assert.equal(r.body.code, 'TOOL_FORBIDDEN');
  }
});

test('契约：未知工具（含原型链键）返回 404 未知工具/TOOL_NOT_FOUND；天气工具缺参 400 / 合法 200（D13）', async () => {
  for (const name of ['__proto__', 'constructor', 'toString', 'no_such_tool']) {
    const r = await api(`/api/tools/${name}`, { method: 'POST', body: {} });
    assert.equal(r.status, 404, `${name} status=${r.status}`);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.error, '未知工具');
    assert.equal(r.body.code, 'TOOL_NOT_FOUND');
    assert.ok(!/Cannot convert|undefined|null/i.test(String(r.body.error)), `不应泄露内部 JS 异常：${r.body.error}`);
  }
  let r = await api('/api/tools/weather.get_forecast', { method: 'POST', body: {} });
  assert.equal(r.status, 400);
  assert.match(String(r.body.error), /缺少参数/);
  r = await api('/api/tools/weather.get_forecast', { method: 'POST', body: { city: '成都', startDate: '2027-01-10', endDate: '2027-01-12' } });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 120));
  assert.equal(r.body.ok, true);
  assert.ok(r.body.result, '合法调用应返回 result');
});

test('契约：GET /api/workbench 有草稿时 currentTrip 为 draft 且与 workbench 字段同源', async () => {
  const uid = 407;
  // 直接写入会话草稿（conversation_state 为既有表结构）
  const now = new Date().toISOString();
  const conv = db.run('INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)', uid, '契约会话', now, now);
  const cid = Number(conv.lastInsertRowid);
  db.run(
    `INSERT INTO conversation_state (conversation_id, pending_intent, pending_slots_json, draft_json, pending_action, pending_options, last_saved_trip_id, last_saved_snapshot_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    cid, 'plan_trip', null,
    JSON.stringify({ destination: '杭州', days: 4, startDate: '2026-12-28', packItems: [{ category: '证件', name: '身份证' }], itinerary: [{ day: 1, items: [] }] }),
    null, null, null, null, now,
  );
  const r = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.hasDraft, true);
  assert.equal(r.body.currentTrip.source, 'draft');
  assert.equal(r.body.currentTrip.destination, '杭州');
  assert.equal(r.body.currentTrip.days, 4);
  assert.equal(r.body.currentTrip.packItems.length, 1);
  assert.equal(r.body.destination, '杭州', '草稿摘要与 currentTrip 同源');
});

test('契约：保存 accept 后 GET /api/workbench 进度不回退（completed 不降、saved.done=true）', async () => {
  const uid = 408;
  let r = await api('/api/chat', {
    method: 'POST',
    body: { message: '去成都玩3天，2027年1月10日出发，预算5000', userId: uid },
  });
  assert.equal(r.status, 200);
  const cid = r.body.conversationId;
  r = await api('/api/chat', { method: 'POST', body: { message: '帮我列个行李清单', userId: uid, conversationId: cid } });
  assert.equal(r.status, 200);
  r = await api('/api/chat', { method: 'POST', body: { message: '帮我做出发提醒', userId: uid, conversationId: cid } });
  assert.equal(r.status, 200);

  const before = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(before.status, 200);
  assert.ok(before.body.completed >= 5, `保存前 completed=${before.body.completed}`);
  assert.equal((before.body.stages.find((s) => s.key === 'saved') || {}).done, false);

  r = await api('/api/chat', { method: 'POST', body: { message: '保存行程', userId: uid, conversationId: cid } });
  assert.equal(r.status, 200);
  const token = r.body.confirmation && r.body.confirmation.token;
  assert.ok(token, '保存行程应返回 token');
  const confirm = await api('/api/confirm', { method: 'POST', body: { token, userId: uid, decision: 'accept' } });
  assert.equal(confirm.status, 200);

  const after = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(after.status, 200);
  assert.ok(after.body.completed >= before.body.completed, `保存后不能回退：${before.body.completed} → ${after.body.completed}`);
  assert.equal((after.body.stages.find((s) => s.key === 'saved') || {}).done, true, '保存后 saved 阶段应为 done');
  assert.equal(after.body.currentTrip.source, 'session_trip');
  assert.equal(after.body.hasDraft, false, '无草稿口径保持不变');

  const again = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(again.body.completed, after.body.completed, '再次 GET 不应倒退');
});

test('B4-T4 分页契约：会话默认 limit=20；offset 分页 + hasMore；非法/负数 offset 回退 0', async () => {
  const uid = 409;
  const now = new Date().toISOString();
  for (let i = 0; i < 25; i++) {
    db.run(
      'INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
      uid, `分页会话${i}`, now, `2027-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
    );
  }
  const p1 = await api(`/api/conversations?userId=${uid}`);
  assert.equal(p1.status, 200);
  assert.equal(p1.body.conversations.length, 20, '默认首屏仍应 20 条');
  assert.equal(p1.body.limit, 20);
  assert.equal(p1.body.offset, 0);
  assert.equal(p1.body.hasMore, true, '25 条时首屏应提示还有更多');
  assert.equal(new Set(p1.body.conversations.map((c) => c.id)).size, 20);

  const p2 = await api(`/api/conversations?userId=${uid}&limit=20&offset=20`);
  assert.equal(p2.status, 200);
  assert.equal(p2.body.conversations.length, 5, '第二页应返回剩余 5 条');
  assert.equal(p2.body.offset, 20);
  assert.equal(p2.body.hasMore, false, '末页 hasMore 应为 false');
  const ids1 = p1.body.conversations.map((c) => c.id);
  const ids2 = p2.body.conversations.map((c) => c.id);
  assert.equal(new Set([...ids1, ...ids2]).size, 25, '两页应覆盖全部 25 条且无重复');
  assert.ok(ids2.every((id) => !ids1.includes(id)), '第二页不应重复第一页');

  // 合法 limit 与 offset 组合
  const pMid = await api(`/api/conversations?userId=${uid}&limit=10&offset=10`);
  assert.equal(pMid.status, 200);
  assert.equal(pMid.body.conversations.length, 10);
  assert.equal(pMid.body.hasMore, true);

  // 非法/负数 offset：回退 0（与缺省一致）
  for (const bad of ['abc', '-5', '']) {
    const r = await api(`/api/conversations?userId=${uid}&offset=${encodeURIComponent(bad)}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.offset, 0, `offset=${JSON.stringify(bad)} 应回退 0`);
    assert.deepEqual(r.body.conversations.map((c) => c.id), ids1, `offset=${JSON.stringify(bad)} 应与首屏一致`);
  }
});

test('B6-T2 稳定分页：created_at cursor；分页中并发插入/更新不重复、不漏项', async () => {
  const uid = 410;
  const baseTime = Date.parse('2027-02-01T00:00:00.000Z');
  const ids = [];
  for (let i = 0; i < 25; i++) {
    const ts = new Date(baseTime + i * 60000).toISOString();
    ids.push(Number(db.run(
      'INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
      uid, `稳定分页${i}`, ts, ts,
    ).lastInsertRowid));
  }

  const p1 = await api(`/api/conversations?userId=${uid}`);
  assert.equal(p1.status, 200);
  assert.equal(p1.body.conversations.length, 20, '默认首屏仍 20 条');
  assert.equal(p1.body.hasMore, true);
  assert.ok(p1.body.nextCursor, '首屏应返回 nextCursor（createdAt + id）');
  assert.equal(p1.body.conversations[0].id, ids[24], '应按创建时间倒序（最新创建在前）');
  assert.equal(p1.body.conversations[19].id, ids[5], '首屏应覆盖最新创建的 20 条');
  const c1 = p1.body.conversations.map((c) => c.id);

  // 分页期间并发：插入一条更新的会话 + 更新一条后续页会话的 updated_at（不改 created_at）
  const newTs = new Date(baseTime + 30 * 60000).toISOString();
  const newId = Number(db.run(
    'INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
    uid, '并发新增会话', newTs, newTs,
  ).lastInsertRowid);
  db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', new Date(baseTime + 60 * 60000).toISOString(), ids[0]);

  const cursor = p1.body.nextCursor;
  const p2 = await api(`/api/conversations?userId=${uid}&limit=20&beforeCreatedAt=${encodeURIComponent(cursor.beforeCreatedAt)}&beforeId=${cursor.beforeId}`);
  assert.equal(p2.status, 200);
  assert.equal(p2.body.conversations.length, 5, '后续页应仍返回原有 5 条，不被并发新增挤掉');
  assert.deepEqual(p2.body.conversations.map((c) => c.id), ids.slice(0, 5).reverse(), '后续页应无遗漏且按创建时间倒序');
  assert.equal(p2.body.hasMore, false);
  assert.equal(p2.body.nextCursor, null);
  const c2 = p2.body.conversations.map((c) => c.id);
  assert.equal(new Set([...c1, ...c2]).size, 25, '两页合并应无重复且覆盖原始 25 条');
  assert.equal(c1.includes(newId), false, '并发新增会话不应出现在旧 cursor 的后续页');
  assert.equal(p2.body.conversations.some((c) => c.id === newId), false);

  // 刷新重新取首屏：新会话出现，cursor 更新
  const fresh = await api(`/api/conversations?userId=${uid}`);
  assert.equal(fresh.body.conversations[0].id, newId, '刷新后最新创建的会话应在首屏');
  assert.equal(fresh.body.conversations.length, 20);
  assert.ok(fresh.body.nextCursor, '刷新后仍有下一页');
});
