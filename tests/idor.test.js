// 静态断言保留说明（分类：安全不变量）：保护 index.js 的 apply-ticket/workbench/calendar 等路由都调用 ownsConversation 归属校验；路由分支多，静态列出全部校验调用点防止新增路由漏校验；行为侧不泄漏断言见 current-trip-server/current-trip-panels。
// IDOR 归属校验回归
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const idx = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');

test('三处会话入口均有归属校验', () => {
  assert.match(idx, /function ownsConversation\(/, '应有归属校验函数');
  assert.match(idx, /ownsConversation\(convId, userId\)/, 'apply-ticket 应校验');
  assert.match(idx, /ownsConversation\(convId, userId\)/, 'workbench 应校验');
  assert.match(idx, /ownsConversation\(Number\(draftCalMatch\[1\]\), calUserId\)/, 'calendar 应校验');
});

test('附件归属（D10/Q7=A）：跨用户列表/详情/下载/DELETE 均被拒，本人可用；删除会话仍清理附件', async () => {
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-idor-att-'));
  process.env.ENV_PATH = path.join(tmp, '.env');
  fs.writeFileSync(process.env.ENV_PATH, '');
  process.env.DATA_DIR = tmp;
  process.env.DB_PATH = path.join(tmp, 'app.db');
  process.env.USE_MOCK = '1';
  process.env.LLM_PROVIDER = 'local';
  process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

  const db = require('../server/db');
  const { createServer } = require('../server/index');
  db.open();
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (p, o = {}) => {
    const res = await fetch(base + p, {
      method: o.method || 'GET',
      headers: o.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch (_) { /* non-json */ }
    return { status: res.status, body, text };
  };
  try {
    const up = async (name, text, userId) => (await api('/api/attachments', { method: 'POST', body: { name, text, userId } })).body.attachment;
    const a = await up('a.txt', 'A 的私有附件', 701);
    const b = await up('b.txt', 'B 的附件', 702);
    assert.ok(a && a.id && b && b.id);

    const listB = (await api('/api/attachments?userId=702')).body.attachments;
    assert.ok(listB.some((x) => x.id === b.id), 'B 能看到自己的附件');
    assert.ok(!listB.some((x) => x.id === a.id), 'B 列表不应含 A 的附件');
    const listA = (await api('/api/attachments?userId=701')).body.attachments;
    assert.ok(listA.some((x) => x.id === a.id));
    assert.ok(!listA.some((x) => x.id === b.id));
    const listDefault = (await api('/api/attachments')).body.attachments;
    assert.ok(!listDefault.some((x) => x.id === a.id || x.id === b.id), '缺省 userId=1 不应看到 701/702 的附件');

    const infoB = (await api(`/api/attachments/info?ids=${a.id},${b.id}&userId=702`)).body.attachments;
    assert.deepEqual(infoB.map((x) => x.id), [b.id], 'info 只返回本人的附件');
    const infoGuess = await api(`/api/attachments/info?ids=${a.id}&userId=702`);
    assert.equal(infoGuess.body.attachments.length, 0, 'B 用 info 猜 A 的 id 也拿不到');

    const fileB = await fetch(`${base}/api/attachments/${a.id}/file?userId=702`);
    assert.ok([403, 404].includes(fileB.status), `B 下载 A 的附件应 403/404，实际 ${fileB.status}`);

    const fileA = await fetch(`${base}/api/attachments/${a.id}/file?userId=701`);
    assert.equal(fileA.status, 200, 'A 仍可下载');
    assert.equal(await fileA.text(), 'A 的私有附件');

    const delB = await api(`/api/attachments/${a.id}?userId=702`, { method: 'DELETE' });
    assert.ok([403, 404].includes(delB.status), `B 删 A 的附件应 403/404，实际 ${delB.status}`);
    assert.equal((await fetch(`${base}/api/attachments/${a.id}/file?userId=701`)).status, 200, 'A 的附件未被 B 删掉');

    // 回归：删除会话仍清理该会话引用过的附件
    const chat = await api('/api/chat', { method: 'POST', body: { message: '看看这个附件', userId: 701, attachments: [a.id] } });
    assert.equal(chat.status, 200);
    const cid = chat.body.conversationId;
    assert.ok(cid);
    const delConv = await api(`/api/conversations/${cid}?userId=701`, { method: 'DELETE' });
    assert.equal(delConv.body.deleted, true, '会话应被删除');
    const afterDel = await fetch(`${base}/api/attachments/${a.id}/file?userId=701`);
    assert.equal(afterDel.status, 404, '删除会话后本会话附件应 404（既有清理回归）');
  } finally {
    await new Promise((r) => server.close(r));
    try { db.close(); } catch (_) { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
