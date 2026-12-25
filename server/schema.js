// 数据库结构：纯本地 SQLite（v3.57 起不再有云数据库同步表）。

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nickname TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER,
  user_id INTEGER,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','system','tool')),
  content TEXT NOT NULL,
  intent TEXT,
  confidence REAL,
  mode TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, id);

CREATE TABLE IF NOT EXISTS chat_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  conversation_id INTEGER,
  user_id INTEGER,
  model TEXT,
  mode TEXT,
  intent TEXT,
  latency_ms INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT,
  conversation_id INTEGER,
  tool_name TEXT NOT NULL,
  args_json TEXT,
  result_json TEXT,
  success INTEGER NOT NULL DEFAULT 1,
  latency_ms INTEGER,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_req ON tool_calls(request_id);

CREATE TABLE IF NOT EXISTS trips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  destination TEXT NOT NULL,
  date_range TEXT,
  start_date TEXT,
  end_date TEXT,
  days INTEGER,
  budget REAL,
  people INTEGER,
  transport TEXT,
  preferences_json TEXT,
  itinerary_json TEXT,
  pack_items_json TEXT,
  weather_json TEXT,
  status TEXT NOT NULL DEFAULT 'saved',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS confirmations (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  conversation_id INTEGER,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.8,
  source TEXT NOT NULL DEFAULT 'user_explicit',
  evidence TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, key)
);

CREATE TABLE IF NOT EXISTS memory_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_state (
  conversation_id INTEGER PRIMARY KEY,
  pending_intent TEXT,
  pending_slots_json TEXT,
  draft_json TEXT,
  -- 助手在上一轮末尾提议了一个动作（「需要我推荐几个高性价比美食吗？」），
  -- 用户下一轮回「需要/好/可以」时要能接上，不能回「没太理解这句话」。
  pending_action TEXT,
  -- 助手上一轮列出了编号选项（「1. 方案A 2. 方案B」），
  -- 用户回「第二个」时要能选中对应项。存 JSON 数组。
  pending_options TEXT,
  -- 刚确认保存的行程编号：用户紧接着反悔说"不保存/撤销"时可二次确认删除
  last_saved_trip_id INTEGER,
  -- 修改前快照：撤销保存时用它恢复原行程
  last_saved_snapshot_json TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS knowledge (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  city TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags TEXT,
  source TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_city ON knowledge(city);

-- AI 向量检索索引：按知识条目 + 向量模型缓存，内容变化时重新生成
CREATE TABLE IF NOT EXISTS knowledge_embeddings (
  knowledge_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  content_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (knowledge_id, model)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_embeddings_model ON knowledge_embeddings(model);

`;

// 业务表清单
const TABLES = [
  { name: 'meta', primaryKey: 'key' },
  { name: 'users', primaryKey: 'id' },
  { name: 'conversations', primaryKey: 'id' },
  { name: 'messages', primaryKey: 'id' },
  { name: 'chat_logs', primaryKey: 'id' },
  { name: 'tool_calls', primaryKey: 'id' },
  { name: 'trips', primaryKey: 'id' },
  { name: 'confirmations', primaryKey: 'token' },
  { name: 'user_memory', primaryKey: 'id' },
  { name: 'memory_events', primaryKey: 'id' },
  { name: 'conversation_state', primaryKey: 'conversation_id' },
  { name: 'knowledge', primaryKey: 'id' },
  { name: 'knowledge_embeddings', primaryKey: null },
];

const TABLE_NAMES = TABLES.map((t) => t.name);

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

module.exports = { SCHEMA, TABLES, TABLE_NAMES, quoteIdent };
