// B3-T1 / O3：补齐测试盲区
// 1) 附件 20MB 大小边界（恰好 20MB 允许；20MB+1 拒绝）
// 2) OCR 非法 mode + 有效附件 → 4xx 明确错误、不 500、不落脏数据（暴露并修复：原实现静默忽略非法 mode）
// 3) 隔离重启恢复：临时 DATA_DIR/DB_PATH、PORT=3107、USE_MOCK=1；写会话/行程/附件 → 重启 → 数据仍在
// 4) 缺省参数契约：/api/messages、/api/trips、/api/conversations、/api/knowledge/search 缺省行为（与 B1-T1 一致）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-cov-gap-'));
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
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

async function api(pathname, opts = {}) {
  const res = await fetch(base + pathname, {
    method: opts.method || 'GET',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* ignore */ }
  return { status: res.status, body: json, text };
}
const chat = (message, userId, extra = {}) => api('/api/chat', { method: 'POST', body: { message, userId, ...extra } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}
async function waitHealth(port, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return true;
    } catch (_) { /* retry */ }
    await sleep(200);
  }
  return false;
}

test('附件大小边界：恰好 20MB 允许、20MB+1 拒绝（400 明确错误，不落盘）', async () => {
  const uid = 9301;
  const MAX = 20 * 1024 * 1024;
  const exact = 'a'.repeat(MAX);
  const okRes = await api('/api/attachments', { method: 'POST', body: { name: 'boundary-exact-20mb.txt', text: exact, userId: uid } });
  assert.equal(okRes.status, 200, `恰好 20MB 应 200，实际 ${okRes.status} ${okRes.text.slice(0, 160)}`);
  assert.equal(okRes.body.attachment.size, MAX, '附件 size 应为 20MB');
  const id = okRes.body.attachment.id;

  const over = 'a'.repeat(MAX + 1);
  const overRes = await api('/api/attachments', { method: 'POST', body: { name: 'boundary-over-20mb.txt', text: over, userId: uid } });
  assert.equal(overRes.status, 400, `20MB+1 应 400，实际 ${overRes.status}`);
  assert.equal(overRes.body.ok, false);
  assert.match(overRes.text, /文件过大|上限 20MB|20\.0MB/, '应明确提示超限');
  const list = await api(`/api/attachments?userId=${uid}`);
  assert.ok((list.body.attachments || []).some((a) => a.id === id), '边界内附件应在列表');
  assert.ok(!(list.body.attachments || []).some((a) => a.name === 'boundary-over-20mb.txt'), '超限附件不应落盘/入列表');

  // 清理大文件，避免占用临时目录
  const del = await api(`/api/attachments/${id}?userId=${uid}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
});

test('OCR 非法 mode 但附件有效：400 明确错误、不 500、不落脏数据、不改全局模式', async () => {
  const uid = 9302;
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const up = await api('/api/attachments', { method: 'POST', body: { name: 'ocr-gap.png', base64: png, kind: 'image', userId: uid } });
  assert.equal(up.status, 200, up.text.slice(0, 160));
  const id = up.body.attachment.id;

  const statusBefore = await api('/api/ocr/status');
  const beforeCount = (await api(`/api/attachments?userId=${uid}`)).body.attachments.length;

  // 有效附件 + 非法 mode
  const badById = await api('/api/ocr', { method: 'POST', body: { id, mode: 'bogus-mode', userId: uid } });
  assert.equal(badById.status, 400, `非法 mode 应 400，实际 ${badById.status} ${badById.text.slice(0, 160)}`);
  assert.equal(badById.body.ok, false);
  assert.match(badById.text, /模式|mode/i, `错误应明确提到模式：${badById.text.slice(0, 160)}`);

  // base64 入口同样先校验 mode，不能先保存成脏附件
  const badByB64 = await api('/api/ocr', { method: 'POST', body: { base64: png, name: 'ocr-dirty.png', mode: 'bogus-mode', userId: uid } });
  assert.equal(badByB64.status, 400, `非法 mode(base64) 应 400，实际 ${badByB64.status} ${badByB64.text.slice(0, 160)}`);
  assert.match(badByB64.text, /模式|mode/i);
  const afterCount = (await api(`/api/attachments?userId=${uid}`)).body.attachments.length;
  assert.equal(afterCount, beforeCount, '非法 mode 不应产生新附件（不落脏数据）');

  const statusAfter = await api('/api/ocr/status');
  assert.equal(statusAfter.body.mode, statusBefore.body.mode, '单次非法 mode 不应改变全局 OCR 模式');

  await api(`/api/attachments/${id}?userId=${uid}`, { method: 'DELETE' });
});

test('隔离重启恢复：临时 DATA_DIR/PORT=3107 启动 → 写会话/行程/附件 → 停止 → 同配置重启 → 数据仍在', async () => {
  assert.equal(await portFree(3107), true, '测试前端口 3107 应空闲');
  const rst = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-cov-restart-'));
  const envFile = path.join(rst, '.env');
  fs.writeFileSync(envFile, '');
  const env = {
    ...process.env,
    PORT: '3107', HOST: '127.0.0.1', USE_MOCK: '1', LLM_PROVIDER: 'local',
    ENV_PATH: envFile, DATA_DIR: rst, DB_PATH: path.join(rst, 'app.db'),
    WEATHER_BASE_URL: 'http://127.0.0.1:1/v1',
  };
  const start = async () => {
    const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: 'ignore' });
    const ok = await waitHealth(3107);
    if (!ok) { try { child.kill(); } catch (_) {} throw new Error('隔离服务未就绪（3107）'); }
    return child;
  };
  const stop = async (child) => {
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      child.once('exit', fin);
      try { child.kill(); } catch (_) { fin(); }
      setTimeout(fin, 1500);
    });
    for (let i = 0; i < 50; i++) {
      if (await portFree(3107)) return;
      await sleep(100);
    }
    throw new Error('停止后端口 3107 未释放');
  };
  const b = 'http://127.0.0.1:3107';
  const post = async (p, body) => {
    const r = await fetch(b + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  let child = null;
  try {
    const uid = 9303;
    child = await start();
    const plan = await post('/api/chat', { message: '我想去成都玩3天，12月25日出发，预算5000', userId: uid });
    assert.equal(plan.status, 200);
    const cid = plan.body.conversationId;
    const save = await post('/api/chat', { message: '保存行程', userId: uid, conversationId: cid });
    const token = save.body && save.body.confirmation && save.body.confirmation.token;
    assert.ok(token, '保存应返回 token');
    const conf = await post('/api/confirm', { token, decision: 'accept', userId: uid });
    assert.equal(conf.status, 200);
    assert.equal(conf.body.decision, 'accepted');
    const tripId = conf.body.trip && conf.body.trip.id;
    assert.ok(tripId);

    const att = await post('/api/attachments', { name: 'restart-note.txt', text: 'RESTART-OK 持久化附件', userId: uid });
    assert.equal(att.status, 200);
    const attId = att.body.attachment.id;

    await stop(child);
    child = await start();

    const state = await (await fetch(`${b}/api/state?userId=${uid}`)).json();
    assert.ok((state.trips || []).some((t) => t.id === tripId), '重启后行程仍在 /api/state');
    const trips = await (await fetch(`${b}/api/trips?userId=${uid}&limit=20`)).json();
    assert.ok((trips.trips || []).some((t) => t.id === tripId), '重启后行程仍在 /api/trips');
    const msgs = await (await fetch(`${b}/api/messages?conversationId=${cid}&userId=${uid}`)).json();
    assert.ok(msgs.conversation && msgs.conversation.id === cid, '重启后会话仍在');
    assert.ok(Array.isArray(msgs.messages) && msgs.messages.length >= 2, '重启后消息仍在');
    const fileRes = await fetch(`${b}/api/attachments/${attId}/file?userId=${uid}`);
    assert.equal(fileRes.status, 200, '重启后附件仍可下载');
    assert.match(await fileRes.text(), /RESTART-OK 持久化附件/);
  } finally {
    if (child) await stop(child).catch(() => {});
    try { fs.rmSync(rst, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test('缺省参数契约：/api/messages、/api/trips、/api/conversations、/api/knowledge/search 缺省行为一致', async () => {
  const uid = 9304;
  for (const msg of ['我想去成都玩3天，12月25日出发', '我想去重庆玩2天，12月26日出发']) {
    const p = await chat(msg, uid);
    assert.equal(p.status, 200);
    const s = await chat('保存行程', uid, { conversationId: p.body.conversationId });
    const token = s.body && s.body.confirmation && s.body.confirmation.token;
    assert.ok(token);
    const c = await api('/api/confirm', { method: 'POST', body: { token, decision: 'accept', userId: uid } });
    assert.equal(c.status, 200);
  }
  const tripsD = await api(`/api/trips?userId=${uid}`);
  const trips20 = await api(`/api/trips?userId=${uid}&limit=20`);
  assert.equal(tripsD.body.trips.length, trips20.body.trips.length);
  assert.equal(tripsD.body.trips.length, 2);

  const convD = await api(`/api/conversations?userId=${uid}`);
  const conv20 = await api(`/api/conversations?userId=${uid}&limit=20`);
  assert.equal(convD.body.conversations.length, conv20.body.conversations.length);
  assert.ok(convD.body.conversations.length >= 2);

  const kbD = await api(`/api/knowledge/search?q=${encodeURIComponent('行李')}`);
  const kb5 = await api(`/api/knowledge/search?q=${encodeURIComponent('行李')}&topN=5`);
  assert.equal(kbD.body.results.length, kb5.body.results.length);
  assert.ok(kbD.body.results.length > 1);

  const emptyMsgs = await api(`/api/messages?conversationId=999999&userId=${uid}`);
  assert.equal(emptyMsgs.status, 200);
  assert.deepEqual({ conversation: emptyMsgs.body.conversation, messages: emptyMsgs.body.messages }, { conversation: null, messages: [] });
  const noCid = await api('/api/messages');
  assert.equal(noCid.status, 400);
});
