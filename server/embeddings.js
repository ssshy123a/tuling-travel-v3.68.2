// AI 向量索引：把知识库条目写入 SQLite 向量缓存，供混合检索使用。
// 向量模型不可用或索引未就绪时，上层自动回退 BM25，不影响离线演示。
const crypto = require('crypto');
const db = require('./db');
const config = require('./config');
const llm = require('./llm');

const memory = {
  model: '',
  dim: 0,
  vectors: new Map(),
  hashes: new Map(),
  ready: false,
  updatedAt: null,
  error: null,
};

let building = null;
let generation = 0;
const queryCache = new Map();

function docHash(doc) {
  return crypto.createHash('sha1')
    .update([
      doc.id, doc.title, doc.category, doc.city,
      doc.tags || '', doc.content, doc.source,
    ].join('\u0001'))
    .digest('hex');
}

function docText(doc) {
  return [doc.title, doc.category, doc.city, doc.tags || '', doc.content]
    .filter(Boolean)
    .join('\n');
}

function vectorToBuffer(vector) {
  return Buffer.from(new Float32Array(vector).buffer);
}

function bufferToVector(value) {
  const bytes = value instanceof Uint8Array ? value : Buffer.from(value);
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return new Float32Array(copy);
}

function loadStored(model) {
  const rows = db.all(
    'SELECT knowledge_id, dim, vector, content_hash FROM knowledge_embeddings WHERE model = ?',
    model,
  );
  const map = new Map();
  for (const row of rows) {
    try {
      const vector = bufferToVector(row.vector);
      if (vector.length === row.dim) {
        map.set(row.knowledge_id, { vector, hash: row.content_hash, dim: row.dim });
      }
    } catch (_) {
      // 单条损坏不影响其它条目，后续会重新生成
    }
  }
  return map;
}

function saveVectors(model, items) {
  const ts = db.now();
  db.tx((d) => {
    const stmt = d.prepare(`
      INSERT INTO knowledge_embeddings (knowledge_id, model, dim, vector, content_hash, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(knowledge_id, model) DO UPDATE SET
        dim = excluded.dim,
        vector = excluded.vector,
        content_hash = excluded.content_hash,
        updated_at = excluded.updated_at
    `);
    for (const item of items) {
      stmt.run(item.id, model, item.vector.length, vectorToBuffer(item.vector), item.hash, ts);
    }
  });
}

function deleteStale(model, docs) {
  const ids = docs.map((doc) => doc.id);
  if (!ids.length) {
    db.run('DELETE FROM knowledge_embeddings WHERE model = ?', model);
    return;
  }
  const placeholders = ids.map(() => '?').join(',');
  db.run(
    `DELETE FROM knowledge_embeddings WHERE model = ? AND knowledge_id NOT IN (${placeholders})`,
    model,
    ...ids,
  );
}

function applyStoredToMemory(model, docs, stored) {
  memory.model = model;
  memory.vectors.clear();
  memory.hashes.clear();
  let dim = 0;
  for (const doc of docs) {
    const hit = stored.get(doc.id);
    if (!hit || hit.hash !== docHash(doc)) continue;
    memory.vectors.set(doc.id, hit.vector);
    memory.hashes.set(doc.id, hit.hash);
    dim = hit.vector.length;
  }
  memory.dim = dim;
  memory.ready = docs.length > 0 && memory.vectors.size === docs.length;
  memory.updatedAt = new Date().toISOString();
}

function invalidate() {
  generation += 1;
  memory.model = '';
  memory.dim = 0;
  memory.vectors.clear();
  memory.hashes.clear();
  memory.ready = false;
  memory.updatedAt = null;
  memory.error = null;
  queryCache.clear();
}

async function ensureIndex(options = {}) {
  if (!config.embeddingEnabled || !llm.isEmbeddingEnabled()) {
    return { ...status(), ok: false, reason: 'embedding-disabled' };
  }
  if (building && !options.force) return building;
  if (options.force) invalidate();

  const gen = generation;
  const model = config.llmEmbeddingModel;
  const task = (async () => {
    const docs = db.all('SELECT * FROM knowledge ORDER BY id');
    const stored = loadStored(model);
    const missing = docs.filter((doc) => {
      const hit = stored.get(doc.id);
      return !hit || hit.hash !== docHash(doc);
    });

    if (!missing.length) {
      deleteStale(model, docs);
      applyStoredToMemory(model, docs, stored);
      memory.error = null;
      return { ...status(), ok: true, rebuilt: 0 };
    }

    const batchSize = Math.max(1, config.knowledgeEmbeddingBatch || 16);
    let rebuilt = 0;
    for (let i = 0; i < missing.length; i += batchSize) {
      if (gen !== generation) return { ...status(), ok: false, reason: 'invalidated' };
      const batch = missing.slice(i, i + batchSize);
      const res = await llm.embed(batch.map(docText), { timeoutMs: config.embeddingTimeoutMs });
      if (gen !== generation) return { ...status(), ok: false, reason: 'invalidated' };
      saveVectors(model, batch.map((doc, index) => ({
        id: doc.id,
        hash: docHash(doc),
        vector: res.vectors[index],
      })));
      for (let j = 0; j < batch.length; j += 1) {
        stored.set(batch[j].id, {
          vector: res.vectors[j],
          hash: docHash(batch[j]),
          dim: res.dim,
        });
      }
      rebuilt += batch.length;
      if (options.onProgress) {
        options.onProgress({ done: rebuilt, total: missing.length });
      }
    }

    deleteStale(model, docs);
    applyStoredToMemory(model, docs, stored);
    memory.error = null;
    return { ...status(), ok: true, rebuilt };
  })();

  building = task;
  try {
    return await task;
  } catch (e) {
    memory.error = e.message;
    memory.ready = false;
    return { ...status(), ok: false, error: e.message, code: e.code || 'EMBEDDING_INDEX_FAILED' };
  } finally {
    if (building === task) building = null;
  }
}

function isReady() {
  return Boolean(
    memory.ready
    && memory.model
    && memory.model === config.llmEmbeddingModel
    && memory.vectors.size > 0,
  );
}

async function embedQuery(text) {
  if (!isReady()) return null;
  const query = String(text || '').trim();
  if (!query) return null;
  const key = `${memory.model}\u0000${query}`;
  if (queryCache.has(key)) {
    const cached = queryCache.get(key);
    queryCache.delete(key);
    queryCache.set(key, cached);
    return cached;
  }
  const res = await llm.embed([query]);
  const vector = res.vectors[0];
  queryCache.set(key, vector);
  if (queryCache.size > 200) {
    queryCache.delete(queryCache.keys().next().value);
  }
  return vector;
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom ? dot / denom : 0;
}

function getVector(id) {
  return memory.vectors.get(id) || null;
}

function status() {
  const model = config.llmEmbeddingModel || '';
  let docs = 0;
  let stored = 0;
  try {
    docs = db.get('SELECT COUNT(*) AS n FROM knowledge').n;
    if (model) {
      stored = db.get('SELECT COUNT(*) AS n FROM knowledge_embeddings WHERE model = ?', model).n;
    }
  } catch (_) {
    // 数据库尚未打开时返回可读的零值
  }
  return {
    enabled: Boolean(config.embeddingEnabled && llm.isEmbeddingEnabled()),
    ready: isReady(),
    model,
    dim: memory.dim || null,
    docs,
    indexed: memory.vectors.size,
    stored,
    searchMode: config.knowledgeSearchMode,
    hybridAlpha: config.knowledgeHybridAlpha,
    building: Boolean(building),
    error: memory.error,
    updatedAt: memory.updatedAt,
  };
}

function warmup() {
  if (!config.embeddingEnabled) return Promise.resolve(status());
  return ensureIndex();
}

function reindex() {
  return ensureIndex({ force: true });
}

module.exports = {
  ensureIndex, warmup, reindex, invalidate, status,
  embedQuery, cosine, getVector, isReady, docText, docHash,
};
