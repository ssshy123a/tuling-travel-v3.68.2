const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

// 使用隔离的 DATA_DIR，避免污染真实数据
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-attach-'));
process.env.ENV_PATH = path.join(tmp, 'empty.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const attachments = require('../server/attachments');
const ocr = require('../server/ocr');

test('附件保存与读取：图片', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  const item = attachments.save({ name: '测试图.png', base64: png });
  assert.equal(item.name, '测试图.png');
  assert.equal(item.isImage, true);
  assert.equal(item.size, 16);
  const found = attachments.getRaw(item.id);
  assert.ok(found);
  assert.equal(found.buf.length, 16);
  assert.equal(attachments.resolveIds([item.id]).length, 1);
  assert.equal(attachments.remove(item.id), true);
  assert.equal(attachments.getRaw(item.id), null);
});

test('附件保存与读取：文本文件', () => {
  const item = attachments.save({ name: '行程.txt', text: '长沙三天，预算2000' });
  assert.equal(item.isImage, false);
  const found = attachments.getRaw(item.id);
  assert.match(found.buf.toString('utf8'), /长沙三天/);
  assert.equal(attachments.list()[0].id, item.id);
  attachments.remove(item.id);
});

test('拒绝不支持的文件类型与空内容', () => {
  assert.throws(() => attachments.save({ name: 'bad.exe', text: 'x' }), /不支持的文件类型/);
  assert.throws(() => attachments.save({ name: 'empty.txt' }), /内容为空/);
});

test('附件归属（D10/Q7=A）：ownerUserId 落库，list/resolveIds/getRaw/remove 按 userId 过滤', () => {
  const a = attachments.save({ name: 'owner-a.txt', text: 'A 的私有附件', userId: 601 });
  const b = attachments.save({ name: 'owner-b.txt', text: 'B 的私有附件', userId: 602 });

  const listA = attachments.list(601);
  assert.ok(listA.some((x) => x.id === a.id), 'A 列表应有自己的附件');
  assert.ok(!listA.some((x) => x.id === b.id), 'A 列表不应含 B 的附件');
  const listB = attachments.list(602);
  assert.ok(listB.some((x) => x.id === b.id));
  assert.ok(!listB.some((x) => x.id === a.id));

  assert.deepEqual(attachments.resolveIds([a.id, b.id], 601).map((x) => x.id), [a.id], 'info 只返回本人项');
  assert.ok(attachments.getRaw(a.id, 601), '本人可读');
  assert.equal(attachments.getRaw(b.id, 601), null, '他人附件不可读');

  assert.equal(attachments.remove(b.id, 601), false, '他人附件不能删');
  assert.ok(attachments.getRaw(b.id, 602), 'B 的附件仍在');
  assert.equal(attachments.remove(b.id, 602), true, '本人可删');

  // 兼容：不传 userId 的旧调用/历史附件归默认用户 1
  const legacy = attachments.save({ name: 'legacy.txt', text: 'legacy' });
  assert.ok(attachments.list(1).some((x) => x.id === legacy.id), '旧数据/缺省 owner 视为 userId=1');
  assert.ok(!attachments.list(2).some((x) => x.id === legacy.id));
  assert.equal(attachments.getRaw(legacy.id, 2), null);
  attachments.remove(legacy.id, 1);
  attachments.remove(a.id, 601);
});

test('OCR 模块在 Windows 上可用并提供上下文文本', () => {
  assert.equal(typeof ocr.available(), 'boolean');
  assert.equal(typeof ocr.contextText, 'function');
  const text = ocr.contextText({ ok: true, text: '长沙三天', language: 'zh-Hans-CN' });
  assert.match(text, /图片文字识别/);
  assert.match(text, /长沙三天/);
  assert.equal(ocr.contextText({ ok: false, text: '' }), '');
});

test('A5c：旧附件（无 ownerUserId）兼容 —— 视为 userId=1 可读、不强制拒绝、不自动迁移', () => {
  const upDir = path.join(tmp, 'uploads');
  fs.mkdirSync(upDir, { recursive: true });
  const idxFile = path.join(upDir, 'index.json');
  const backup = fs.existsSync(idxFile) ? fs.readFileSync(idxFile, 'utf8') : null;
  const legacy = {
    id: 'legacy-a5c', name: 'old.txt', stored: 'legacy-a5c.txt', ext: '.txt',
    mime: 'text/plain; charset=utf-8', size: 3, kind: 'file', isImage: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  fs.writeFileSync(path.join(upDir, 'legacy-a5c.txt'), 'old');
  fs.writeFileSync(idxFile, JSON.stringify([legacy], null, 2));
  const modPath = require.resolve('../server/attachments');
  const savedCache = require.cache[modPath];
  delete require.cache[modPath];
  try {
    const fresh = require('../server/attachments');
    assert.ok(fresh.list(1).some((x) => x.id === 'legacy-a5c'), '旧无 owner 附件应视为 userId=1 可读');
    assert.ok(!fresh.list(2).some((x) => x.id === 'legacy-a5c'), '不应被 userId=2 看到');
    assert.equal(fresh.getRaw('legacy-a5c', 2), null, '他人读旧附件应为 null（路由→404）');
    const found1 = fresh.getRaw('legacy-a5c', 1);
    assert.ok(found1 && found1.buf.toString('utf8') === 'old', '本人可读旧附件内容');
    assert.deepEqual(fresh.resolveIds(['legacy-a5c'], 1).map((x) => x.id), ['legacy-a5c']);
    assert.equal(fresh.resolveIds(['legacy-a5c'], 2).length, 0);
    // 未迁移：读操作不改写 index.json（旧条目仍无 ownerUserId 字段）
    const afterRead = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
    assert.equal(afterRead[0].ownerUserId, undefined, '读操作不应静默改写旧索引（不迁移）');
    assert.equal(fresh.remove('legacy-a5c', 2), false, '他人不可删');
    assert.equal(fresh.remove('legacy-a5c', 1), true, '本人可删');
  } finally {
    delete require.cache[modPath];
    if (savedCache) require.cache[modPath] = savedCache;
    if (backup == null) fs.rmSync(idxFile, { force: true });
    else fs.writeFileSync(idxFile, backup, 'utf8');
  }
});

test('A5c：文档记录附件归属与旧附件策略（DEPLOY/README/openapi）', () => {
  const base = path.join(__dirname, '..');
  const deploy = fs.readFileSync(path.join(base, 'DEPLOY.md'), 'utf8');
  const readme = fs.readFileSync(path.join(base, 'README.md'), 'utf8');
  const openapi = fs.readFileSync(path.join(base, 'docs', 'openapi.yaml'), 'utf8');
  assert.match(deploy, /附件归属/, 'DEPLOY 应有附件归属说明');
  assert.match(deploy, /ownerUserId/, 'DEPLOY 应写 ownerUserId');
  assert.match(deploy, /旧附件|历史附件/, 'DEPLOY 应说明旧附件策略');
  assert.match(readme, /附件归属/, 'README 应有附件归属说明');
  assert.match(readme, /ownerUserId/, 'README 应写 ownerUserId');
  assert.match(readme, /旧附件|历史附件/, 'README 应说明旧附件策略');
  const userIdParams = (openapi.match(/name: userId/g) || []).length;
  assert.ok(userIdParams >= 5, `openapi 应为附件接口补充 userId（当前 ${userIdParams} 处，至少 2 原有 + 3 附件）`);
  assert.match(openapi, /附件归属|ownerUserId/, 'openapi 应说明附件归属');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
