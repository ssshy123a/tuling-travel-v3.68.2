const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DB_PATH = path.join(os.tmpdir(), `tuling-kb-${Date.now()}.db`);
process.env.DB_PATH = DB_PATH;
process.env.USE_MOCK = '1';

const db = require('../server/db');
const knowledge = require('../server/knowledge');

const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'datasets/kb-test.json'), 'utf8'));

test.after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB_PATH + suffix); } catch (_) { /* ignore */ }
  }
});

test('知识库已写入 SQLite 并有分类统计', () => {
  const stats = knowledge.stats();
  assert.ok(stats.total >= 30);
  assert.ok(stats.cities >= 10);
  assert.ok(stats.categories >= 4);
});

test('查询返回来源与片段，城市过滤不串城市', () => {
  const r = knowledge.search('长沙下雨天去哪里', '长沙', 3);
  assert.ok(r.length > 0);
  assert.equal(r[0].id, 'cs-2');
  assert.ok(r.every((x) => x.city === '长沙' || x.city === '通用'));
  assert.ok(r[0].source);
  assert.ok(r[0].snippet);
});

test('未启用向量模型时 searchSmart 自动回退 BM25', async () => {
  const r = await knowledge.searchSmart('长沙下雨天去哪里', '长沙', 3);
  assert.ok(r.length > 0);
  assert.equal(r[0].match, 'bm25');
  assert.equal(r[0].vector, null);
  const status = knowledge.searchStatus();
  assert.equal(status.embedding.enabled, false);
});

test('检索测试集 Hit@3 不低于 90%', () => {
  let hit = 0;
  for (const item of cases) {
    const ids = knowledge.search(item.query, item.city, 3).map((r) => r.id);
    if (item.expected.some((id) => ids.includes(id))) hit += 1;
  }
  assert.ok(hit / cases.length >= 0.9, `Hit@3 = ${hit}/${cases.length}`);
});
