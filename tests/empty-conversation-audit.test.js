// B6-T1 / O8：历史空会话只读盘点 + 可选清理（仅临时 fixture；默认 dry-run）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { SCHEMA } = require('../server/schema');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'audit-empty-conversations.js');
const DOC = path.join(ROOT, 'docs', '空会话盘点与清理说明-2026-12-22.md');
const dirs = [];

function readBytes(p) {
  const fd = fs.openSync(p, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(size);
    let off = 0;
    while (off < size) off += fs.readSync(fd, buf, off, size - off, null);
    return buf;
  } finally { fs.closeSync(fd); }
}
function snap(p) {
  const st = fs.statSync(p);
  return { mtimeMs: st.mtimeMs, size: st.size, sha: crypto.createHash('sha256').update(readBytes(p)).digest('hex') };
}
function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}
function parseLastJson(stdout) {
  const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-empty-conv-'));
  dirs.push(dir);
  const dbPath = path.join(dir, 'app.db');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  const insConv = db.prepare('INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)');
  const insMsg = db.prepare('INSERT INTO messages (conversation_id, user_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)');
  const conv = (uid, title, ts) => Number(insConv.run(uid, title, ts, ts).lastInsertRowid);

  // c1/c2：真正空会话（无消息、无附件）；c3：有 user/assistant 消息；
  // c4：只有 system 消息；c5：消息里带附件引用；c6：无消息但有 conversation_state（不应自动删）。
  const c1 = conv(1, 'empty-a', '2027-01-01T00:00:00.000Z');
  const c2 = conv(1, 'empty-b', '2027-01-02T00:00:00.000Z');
  const c3 = conv(2, 'with-messages', '2027-01-03T00:00:00.000Z');
  insMsg.run(c3, 2, 'user', 'hello', '2027-01-03T00:00:01.000Z');
  insMsg.run(c3, 2, 'assistant', 'hi', '2027-01-03T00:00:02.000Z');
  const c4 = conv(2, 'only-system', '2027-01-04T00:00:00.000Z');
  insMsg.run(c4, 2, 'system', 'system prompt only', '2027-01-04T00:00:01.000Z');
  const c5 = conv(1, 'attachment-ref', '2027-01-05T00:00:00.000Z');
  insMsg.run(c5, 1, 'user', 'look\n<!--ATTACH:a1-->', '2027-01-05T00:00:01.000Z');
  const c6 = conv(2, 'state-only', '2027-01-06T00:00:00.000Z');
  db.prepare('INSERT INTO conversation_state (conversation_id, updated_at) VALUES (?, ?)').run(c6, '2027-01-06T00:00:01.000Z');

  db.close();
  return { dir, dbPath, backupPath: path.join(dir, 'app.db.bak'), ids: { c1, c2, c3, c4, c5, c6 } };
}

test('B6-T1 dry-run 只读盘点：准确统计无消息/仅系统/有消息/附件引用，且 DB 零写入', () => {
  const f = makeFixture();
  const before = snap(f.dbPath);
  const r = run(['--db', f.dbPath]);
  assert.equal(r.status, 0, r.stderr);
  const out = parseLastJson(r.stdout);
  assert.equal(out.mode, 'dry-run');
  assert.equal(out.total, 6);
  assert.equal(out.emptyNoMessages, 3, '无消息应为 3 条（c1/c2/c6）');
  assert.equal(out.onlySystemMessages, 1, '仅 system 消息应为 1 条（c4）');
  assert.equal(out.withNonSystemMessages, 2, '有非 system 消息应为 2 条（c3/c5）');
  assert.equal(out.attachmentReferenced, 1, '被附件引用的会话应为 1 条（c5）');
  assert.equal(out.candidates, 3, '无消息且无附件引用的候选为 3 条');
  assert.deepEqual(out.candidateIds, [f.ids.c1, f.ids.c2, f.ids.c6]);
  assert.equal(out.safeToDelete, 2, 'state-only 的 c6 不应自动成为可删');
  assert.deepEqual(out.safeToDeleteIds, [f.ids.c1, f.ids.c2]);
  assert.equal(out.blockedByRelatedRows.length, 1);
  assert.equal(out.blockedByRelatedRows[0].id, f.ids.c6);
  assert.equal(out.byUserId['1'].total, 3);
  assert.equal(out.byUserId['2'].total, 3);
  assert.deepEqual(out.candidateIds.includes(f.ids.c4), false, '仅 system 消息的会话不应误报为空会话');
  assert.deepEqual(snap(f.dbPath), before, 'dry-run 必须零写入（DB 内容/mtime/size 不变）');

  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--db/);
  assert.match(help.stdout, /--backup/);
});

test('B6-T1 清理模式默认拒绝：缺 --yes / 缺 --backup / 缺显式 --db 均退出非 0 且不写 DB', () => {
  const f = makeFixture();
  fs.copyFileSync(f.dbPath, f.backupPath);
  const before = snap(f.dbPath);
  const backupBefore = snap(f.backupPath);

  const noYes = run(['--apply', '--db', f.dbPath, '--backup', f.backupPath]);
  assert.notEqual(noYes.status, 0);
  assert.deepEqual(snap(f.dbPath), before);

  const noBackup = run(['--apply', '--yes', '--db', f.dbPath]);
  assert.notEqual(noBackup.status, 0);
  assert.match(noBackup.stderr + noBackup.stdout, /backup|备份/i);
  assert.deepEqual(snap(f.dbPath), before);

  const noDb = run(['--apply', '--yes', '--backup', f.backupPath]);
  assert.notEqual(noDb.status, 0);
  assert.match(noDb.stderr + noDb.stdout, /--db|显式/i);
  assert.deepEqual(snap(f.dbPath), before);
  assert.deepEqual(snap(f.backupPath), backupBefore, '拒绝路径不应改备份');
});

test('B6-T1 显式 apply 仅删隔离 fixture 的安全空会话，保留非空/有引用/有状态会话及上传文件', () => {
  const f = makeFixture();
  fs.copyFileSync(f.dbPath, f.backupPath);
  const backupBefore = snap(f.backupPath);
  const uploadsDir = path.join(f.dir, 'uploads');
  fs.mkdirSync(uploadsDir);
  const uploadFile = path.join(uploadsDir, 'keep.bin');
  fs.writeFileSync(uploadFile, 'keep me');
  const uploadBefore = snap(uploadFile);

  const r = run(['--apply', '--yes', '--db', f.dbPath, '--backup', f.backupPath]);
  assert.equal(r.status, 0, r.stderr);
  const lines = String(r.stdout).trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length >= 2, true, 'apply 应先输出 beforeApply，再输出最终报告');
  const beforeApply = JSON.parse(lines[0]).beforeApply;
  assert.equal(beforeApply.candidates, 3);
  assert.equal(beforeApply.safeToDelete, 2);
  const out = JSON.parse(lines[lines.length - 1]);
  assert.equal(out.mode, 'apply');
  assert.equal(out.deletedCount, 2);
  assert.deepEqual(out.deletedIds, [f.ids.c1, f.ids.c2]);
  assert.deepEqual(out.backupPath, f.backupPath);

  const db = new DatabaseSync(f.dbPath);
  const left = db.prepare('SELECT id FROM conversations ORDER BY id').all().map((x) => x.id);
  assert.deepEqual(left, [f.ids.c3, f.ids.c4, f.ids.c5, f.ids.c6], '有消息/仅系统/附件引用/有状态会话应保留');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 4, '非空会话消息不应删除');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_state').get().n, 1, '有状态会话状态不应删除');
  db.close();
  assert.deepEqual(snap(f.backupPath), backupBefore, '备份文件不应被工具修改');
  assert.deepEqual(snap(uploadFile), uploadBefore, '上传文件不应被工具清理');
  assert.equal(fs.existsSync(uploadFile), true);
});

test('B6-T1 文档参数与脚本一致，并覆盖备份/WAL/口径/风险', () => {
  assert.ok(fs.existsSync(DOC), '应存在空会话盘点/清理说明文档');
  const text = readBytes(DOC).toString('utf8');
  assert.match(text, /audit-empty-conversations\.js/);
  assert.match(text, /--db/);
  assert.match(text, /--apply\s+--yes/);
  assert.match(text, /--backup/);
  assert.match(text, /dry-run/i);
  assert.match(text, /备份/);
  assert.match(text, /WAL|shm/i);
  assert.match(text, /停服|低写入/);
  assert.match(text, /无消息|仅.*system|仅系统/i);
  assert.match(text, /附件/);
  assert.match(text, /不自动|不删除|默认拒绝/);
});

test.after(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});
