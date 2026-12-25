// B3-T5 / O8：旧附件 ownerUserId 只读盘点 + 可选回填（默认 dry-run）。
// 用临时 DB + 临时 uploads/index.json fixture；不触碰 server/data/app.db。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'audit-attachment-owners.js');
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
  return { mtimeMs: fs.statSync(p).mtimeMs, size: fs.statSync(p).size, sha: crypto.createHash('sha256').update(readBytes(p)).digest('hex') };
}

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-att-owner-'));
  dirs.push(tmp);
  const uploads = path.join(tmp, 'uploads');
  fs.mkdirSync(uploads, { recursive: true });
  const dbPath = path.join(tmp, 'app.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, nickname TEXT, created_at TEXT);
    CREATE TABLE conversations (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER, user_id INTEGER, role TEXT, content TEXT, created_at TEXT);
    INSERT INTO users (id, nickname, created_at) VALUES (1, 'user1', '2026-01-01'), (2, 'user2', '2026-01-01');
    INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (10, 1, 'c1', '2026-01-01', '2026-01-01'), (20, 2, 'c2', '2026-01-01', '2026-01-01');
    INSERT INTO messages (conversation_id, user_id, role, content, created_at) VALUES
      (10, 1, 'user', '请看 <!--ATTACH:a1,owned1-->', '2026-01-01'),
      (20, 2, 'user', '再来 <!--ATTACH:a2-->', '2026-01-01'),
      (10, 1, 'user', '重复引用 <!--ATTACH:a1-->', '2026-01-01'),
      (20, 2, 'user', '幽灵 <!--ATTACH:ghost-->', '2026-01-01');
  `);
  db.close();

  const mk = (id, name, extra = {}) => ({ id, name, stored: name, ext: path.extname(name), mime: 'text/plain', size: 3, kind: 'file', isImage: false, createdAt: '2026-01-01T00:00:00.000Z', ...extra });
  const index = [
    mk('a1', 'a1.txt'),
    mk('a2', 'a2.txt', { ownerUserId: null }),
    mk('bad1', 'bad1.txt', { ownerUserId: 0 }),
    mk('owned1', 'owned.txt', { ownerUserId: 3 }),
    mk('missingfile', 'gone.txt', { ownerUserId: 2 }),
  ];
  for (const n of ['a1.txt', 'a2.txt', 'bad1.txt', 'owned.txt', 'orphan.txt']) fs.writeFileSync(path.join(uploads, n), 'abc');
  fs.writeFileSync(path.join(uploads, 'index.json'), JSON.stringify(index, null, 2), 'utf8');
  return { tmp, dbPath, uploads, indexPath: path.join(uploads, 'index.json') };
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}
function parseLastJson(stdout) {
  const i = stdout.indexOf('\n');
  if (i < 0) return JSON.parse(stdout);
  // apply 模式先输出一行 beforeApply JSON，再输出报告 JSON
  try { return JSON.parse(stdout); } catch (_) { return JSON.parse(stdout.slice(i + 1)); }
}

test('B3-T5 dry-run：只读打开 DB，统计 owner/用户/会话/DB-vs-磁盘差异；DB 与 index 零写入', () => {
  const f = makeFixture();
  const db0 = snap(f.dbPath);
  const idx0 = snap(f.indexPath);
  const file0 = snap(path.join(f.uploads, 'a1.txt'));

  const r = run(['--data-dir', f.tmp]);
  assert.equal(r.status, 0, `dry-run 应 exit 0：${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.mode, 'dry-run');
  assert.equal(out.db.openedReadOnly, true, 'DB 应以只读方式打开');
  assert.equal(out.index.total, 5);
  assert.equal(out.index.ownerPresent, 2);
  assert.equal(out.index.ownerMissing, 2);
  assert.equal(out.index.ownerInvalid, 1);
  assert.deepEqual(out.index.effectiveByOwnerUserId, { 1: 3, 2: 1, 3: 1 });
  assert.equal(out.db.users, 2);
  assert.equal(out.db.conversations, 2);
  assert.equal(out.db.messages, 4);
  assert.equal(out.db.referencedDistinct, 4);
  assert.deepEqual(out.db.referencedByUserId, { 1: 2, 2: 2 });
  assert.deepEqual(out.db.referencedByConversationId, { 10: 2, 20: 2 });
  assert.deepEqual(out.diff.dbReferencedMissingInIndex, ['ghost']);
  assert.deepEqual(out.diff.indexNotReferencedInDb, ['bad1', 'missingfile']);
  assert.deepEqual(out.diff.missingFiles, ['gone.txt']);
  assert.deepEqual(out.diff.orphanFiles, ['orphan.txt']);
  assert.equal(out.wouldUpdate, 3);
  assert.equal(out.updatedIds.length, 0);

  const db1 = snap(f.dbPath);
  const idx1 = snap(f.indexPath);
  const file1 = snap(path.join(f.uploads, 'a1.txt'));
  assert.deepEqual(db1, db0, 'dry-run 后 DB 内容/mtime 必须完全不变');
  assert.deepEqual(idx1, idx0, 'dry-run 后 index.json 必须完全不变');
  assert.deepEqual(file1, file0, 'dry-run 后附件文件必须不变');
});

test('B3-T5 --apply 缺 --yes 必须拒绝且零写入；--apply --yes --to-user 显式回填缺失/非法 owner', () => {
  const f = makeFixture();
  const idx0 = snap(f.indexPath);
  const db0 = snap(f.dbPath);
  const file0 = snap(path.join(f.uploads, 'a1.txt'));

  const refused = run(['--apply', '--data-dir', f.tmp]);
  assert.notEqual(refused.status, 0, '--apply 缺 --yes 应非 0 退出');
  assert.match(refused.stderr + refused.stdout, /--yes/, '应提示需要 --yes');
  assert.deepEqual(snap(f.indexPath), idx0, '被拒绝的 --apply 不得写 index.json');
  assert.deepEqual(snap(f.dbPath), db0, '被拒绝的 --apply 不得写 DB');

  const applied = run(['--apply', '--yes', '--to-user', '2', '--data-dir', f.tmp]);
  assert.equal(applied.status, 0, `apply 应 exit 0：${applied.stderr}`);
  const lines = applied.stdout.trim().split('\n');
  const pre = JSON.parse(lines[0]);
  assert.equal(pre.beforeApply.wouldUpdate, 3, '写库前应输出影响行数 3');
  const out = parseLastJson(applied.stdout);
  assert.equal(out.mode, 'apply');
  assert.equal(out.applied, true);
  assert.equal(out.toUser, 2);
  assert.equal(out.updatedIds.length, 3);
  assert.deepEqual([...out.updatedIds].sort(), ['a1', 'a2', 'bad1']);

  const after = JSON.parse(readBytes(f.indexPath).toString('utf8'));
  const byId = Object.fromEntries(after.map((x) => [x.id, x]));
  assert.equal(byId.a1.ownerUserId, 2, '缺失 owner 的 a1 回填为 2');
  assert.equal(byId.a2.ownerUserId, 2, 'null owner 的 a2 回填为 2');
  assert.equal(byId.bad1.ownerUserId, 2, '非法 owner 的 bad1 回填为 2');
  assert.equal(byId.owned1.ownerUserId, 3, '已有合法 owner 不应被覆盖');
  assert.equal(byId.missingfile.ownerUserId, 2, '已有合法 owner 不应被覆盖（即使文件缺失）');
  assert.deepEqual(snap(path.join(f.uploads, 'a1.txt')), file0, 'apply 不应修改附件文件');
  assert.equal(fs.existsSync(path.join(f.uploads, 'orphan.txt')), true, 'apply 不应删除孤儿文件');
  assert.deepEqual(snap(f.dbPath), db0, 'apply 不应修改 DB');

  const again = run(['--data-dir', f.tmp]);
  assert.equal(again.status, 0);
  const out2 = JSON.parse(again.stdout);
  assert.equal(out2.index.ownerMissing, 0);
  assert.equal(out2.index.ownerInvalid, 0);
  assert.equal(out2.wouldUpdate, 0);
  assert.deepEqual(out2.index.effectiveByOwnerUserId, { 2: 4, 3: 1 });
});

test('B4-T5 --db/--uploads 显式隔离路径：dry-run 使用指定目录且零写入；help 列出参数', () => {
  const f = makeFixture();
  const altUploads = path.join(f.tmp, 'uploads-alt');
  fs.renameSync(f.uploads, altUploads);
  const emptyDataDir = path.join(f.tmp, 'empty-data');
  fs.mkdirSync(emptyDataDir);
  const altIndex = path.join(altUploads, 'index.json');
  const idx0 = snap(altIndex);
  const db0 = snap(f.dbPath);

  const r = run(['--data-dir', emptyDataDir, '--db', f.dbPath, '--uploads', altUploads]);
  assert.equal(r.status, 0, `--db/--uploads dry-run 应 exit 0：${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(path.resolve(out.dbPath), path.resolve(f.dbPath), '应使用 --db 指定的 DB');
  assert.equal(path.resolve(out.indexPath), path.resolve(altIndex), '应使用 --uploads 指定的 index.json');
  assert.equal(out.db.openedReadOnly, true);
  assert.equal(out.index.total, 5);
  assert.equal(out.index.ownerMissing, 2);
  assert.equal(out.index.ownerInvalid, 1);
  assert.deepEqual(snap(altIndex), idx0, 'dry-run 不应改写 --uploads 下的 index.json');
  assert.deepEqual(snap(f.dbPath), db0, 'dry-run 不应改写 --db 指定的 DB');

  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--uploads/, 'help 应列出 --uploads');
  assert.match(help.stdout, /--db/, 'help 应列出 --db');
});

test('B4-T5 错误路径：缺 DB / 非法 --to-user / 缺 index 均退出非 0 且不写入', () => {
  const f = makeFixture();
  const idx0 = snap(f.indexPath);

  const missingDb = run(['--db', path.join(f.tmp, 'missing.db'), '--uploads', f.uploads]);
  assert.notEqual(missingDb.status, 0, '缺 DB 应退出非 0');
  assert.deepEqual(snap(f.indexPath), idx0, '缺 DB 失败不应写 index.json');

  const badUser = run(['--apply', '--yes', '--to-user', '0', '--data-dir', f.tmp]);
  assert.notEqual(badUser.status, 0, '非法 --to-user 应退出非 0');
  assert.match(badUser.stderr + badUser.stdout, /to-user|正整数/, '应提示 --to-user 非法');
  assert.deepEqual(snap(f.indexPath), idx0, '非法 --to-user 不应写 index.json');

  const emptyUploads = path.join(f.tmp, 'uploads-empty');
  fs.mkdirSync(emptyUploads);
  const missingIndex = run(['--apply', '--yes', '--db', f.dbPath, '--uploads', emptyUploads]);
  assert.notEqual(missingIndex.status, 0, '缺 index.json 应退出非 0');
  assert.equal(fs.existsSync(path.join(emptyUploads, 'index.json')), false, '缺 index 时不应创建文件');
});

test('B3-T5 文档与脚本参数一致，且默认不自动迁移正式附件（只读策略说明）', () => {
  const doc = path.join(ROOT, 'docs', '旧附件owner盘点与回填说明-2026-12-22.md');
  assert.ok(fs.existsSync(doc), '应存在附件 owner 盘点/回填文档');
  const text = readBytes(doc).toString('utf8');
  assert.match(text, /audit-attachment-owners\.js/);
  assert.match(text, /--apply\s+--yes/);
  assert.match(text, /--uploads/, '文档应说明 --uploads 隔离路径');
  assert.match(text, /--db/, '文档应说明 --db 隔离路径');
  assert.match(text, /dry-run/);
  assert.match(text, /不自动迁移|默认不迁移|不会自动迁移/);
  assert.match(text, /备份/);
  assert.match(text, /WAL|shm/i, '文档应说明 WAL DB 缺 -shm 的失败风险');
  assert.match(text, /孤儿文件?只?报告?|孤儿.*不删除|不删除.*孤儿/, '文档应说明孤儿文件只报告不删除');
});

test.after(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});
