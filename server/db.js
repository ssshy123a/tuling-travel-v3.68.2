// 数据层：纯本地 SQLite（node:sqlite），所有读写都落在本地库。
// v3.57 起已移除云数据库同步能力（无 /api/cloud/* 接口、无 cloud 模块）。
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');
const { KNOWLEDGE } = require('./seed/knowledge');
const { SCHEMA, TABLES, TABLE_NAMES, quoteIdent } = require('./schema');

let db = null;

function now() {
  return new Date().toISOString();
}

function open() {
  if (db) return db;
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);
  migrate();
  seed();
  return db;
}

/**
 * 老库补列。CREATE TABLE IF NOT EXISTS 不会改动已存在的表，
 * 所以给 trips 新增 people 列时必须单独 ALTER 一次。
 */
function migrate() {
  // 通用补列：旧库缺字段时 CREATE TABLE IF NOT EXISTS 不会补，必须逐列 ALTER。
  // 覆盖所有可能随版本新增字段的表，避免旧库上启动失败或保存失败。
  const EXTRA_COLUMNS = {
    trips: {
      date_range: 'TEXT', start_date: 'TEXT', end_date: 'TEXT', days: 'INTEGER',
      budget: 'REAL', people: 'INTEGER', transport: 'TEXT', preferences_json: 'TEXT',
      itinerary_json: 'TEXT', pack_items_json: 'TEXT', weather_json: 'TEXT',
    },
    users: { nickname: "TEXT NOT NULL DEFAULT '演示用户'", created_at: "TEXT NOT NULL DEFAULT ''", current_trip_id: 'INTEGER' },
    conversation_state: { pending_action: 'TEXT', pending_options: 'TEXT', last_saved_trip_id: 'INTEGER', last_saved_snapshot_json: 'TEXT' },
    memory_events: { payload_json: "TEXT" },
  };
  for (const [table, columns] of Object.entries(EXTRA_COLUMNS)) {
    try {
      const cols = db.prepare('PRAGMA table_info(' + table + ')').all().map((c) => c.name);
      for (const [name, type] of Object.entries(columns)) {
        if (!cols.includes(name)) {
          db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type);
          console.log('[db] ' + table + ' 补列：' + name);
        }
      }
    } catch (err) {
      // 表不存在（全新库会在 open 里 CREATE）或补列失败都不阻断启动
      console.warn('[db] ' + table + ' 补列失败：', err.message);
    }
  }
}
function seed() {
  const d = db;
  const userCount = d.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (!userCount) {
    d.prepare('INSERT INTO users (nickname, created_at) VALUES (?, ?)').run('演示用户', now());
  }
  // 知识库按 id 幂等写入：更新内容/标签后重启即可生效
  const stmt = d.prepare(`
    INSERT INTO knowledge (id, category, city, title, content, tags, source, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    -- 不覆盖已有条目：用户/后续版本对知识库的修改在重启后保留
    ON CONFLICT(id) DO NOTHING
  `);
  const ts = now();
  for (const item of KNOWLEDGE) {
    stmt.run(item.id, item.category, item.city, item.title, item.content,
      (item.tags || []).join(' '), item.source, ts);
  }
  d.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('schema_version', '3');
}

function rawAll(sql, ...params) {
  return open().prepare(sql).all(...params);
}

function rawGet(sql, ...params) {
  return open().prepare(sql).get(...params);
}

function rawRun(sql, ...params) {
  return open().prepare(sql).run(...params);
}

function all(sql, ...params) {
  return rawAll(sql, ...params);
}

function get(sql, ...params) {
  return rawGet(sql, ...params);
}

function run(sql, ...params) {
  return rawRun(sql, ...params);
}

function rawTx(fn) {
  const d = open();
  d.exec('BEGIN IMMEDIATE');
  try {
    const result = fn(d);
    d.exec('COMMIT');
    return result;
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  }
}

function tx(fn) {
  return rawTx(fn);
}

function init() {
  open();
  return db;
}

function close() {
  if (db) {
    db.close();
    db = null;
  }
}

// 演示重置：只清理用户数据，保留知识库
function resetDemo(userId = 1) {
  tx((d) => {
    // 先收集该用户的会话 id，按归属精确清理，避免误删其他用户数据
    const convIds = d.prepare('SELECT id FROM conversations WHERE user_id = ?').all(userId).map((r) => r.id);
    d.prepare('DELETE FROM messages WHERE user_id = ?').run(userId);
    d.prepare('DELETE FROM chat_logs WHERE user_id = ?').run(userId);
    // tool_calls / conversation_state 无 user_id 列：按会话 id 精确删除，不再全表清
    for (const cid of convIds) {
      d.prepare('DELETE FROM tool_calls WHERE conversation_id = ?').run(cid);
      d.prepare('DELETE FROM conversation_state WHERE conversation_id = ?').run(cid);
    }
    d.prepare('DELETE FROM trips WHERE user_id = ?').run(userId);
    d.prepare('DELETE FROM user_memory WHERE user_id = ?').run(userId);
    d.prepare('DELETE FROM memory_events WHERE user_id = ?').run(userId);
    d.prepare('DELETE FROM confirmations WHERE user_id = ?').run(userId);
    d.prepare('DELETE FROM conversations WHERE user_id = ?').run(userId);
    // 重置后所有行程都已删除，用户的「当前行程」选择一并清空
    d.prepare('UPDATE users SET current_trip_id = NULL WHERE id = ?').run(userId);
  });
}

module.exports = {
  open, init, all, get, run, tx, now, close, resetDemo,
  getDb: open,
  get dbPath() { return config.dbPath; },
  SCHEMA, TABLES,
};
