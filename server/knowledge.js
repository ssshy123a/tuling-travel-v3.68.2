// 知识库检索：SQLite 存储 + BM25 关键词 + AI 向量检索，返回可追溯来源。
// 向量模型不可用时自动回退 BM25，保证离线演示与真实模型两种模式都能工作。
const config = require('./config');
const db = require('./db');
const embeddings = require('./embeddings');

const K1 = 1.5;
const B = 0.75;

function tokenize(text) {
  const t = String(text || '').toLowerCase();
  const tokens = [];
  const latin = t.match(/[a-z0-9]+/g) || [];
  tokens.push(...latin);
  const segs = t.match(/[\u4e00-\u9fa5]+/g) || [];
  for (const seg of segs) {
    if (seg.length <= 6) tokens.push(`W:${seg}`);
    for (let i = 0; i < seg.length - 1; i += 1) tokens.push(seg.slice(i, i + 2));
  }
  return tokens;
}

function loadDocs() {
  return db.all('SELECT * FROM knowledge ORDER BY id');
}

function buildIndex(docs) {
  const df = new Map();
  const docTokens = [];
  const lengths = [];
  for (const doc of docs) {
    const hay = `${doc.title} ${doc.category} ${doc.city} ${doc.tags || ''} ${doc.content}`;
    const tokens = tokenize(hay);
    const tf = new Map();
    for (const token of tokens) tf.set(token, (tf.get(token) || 0) + 1);
    docTokens.push(tf);
    lengths.push(tokens.length);
    for (const token of new Set(tokens)) df.set(token, (df.get(token) || 0) + 1);
  }
  const avgdl = lengths.reduce((a, b) => a + b, 0) / Math.max(lengths.length, 1);
  return { df, docTokens, lengths, avgdl, N: docs.length };
}

function snippet(content, tokens, maxLen = 130) {
  const plain = String(content || '');
  let pos = -1;
  for (const token of tokens) {
    if (token.startsWith('W:') || token.length < 2) continue;
    const idx = plain.indexOf(token);
    if (idx >= 0 && (pos < 0 || idx < pos)) pos = idx;
  }
  if (pos < 0) return plain.length > maxLen ? `${plain.slice(0, maxLen)}…` : plain;
  const start = Math.max(0, pos - 30);
  const end = Math.min(plain.length, start + maxLen);
  return (start > 0 ? '…' : '') + plain.slice(start, end) + (end < plain.length ? '…' : '');
}

function bm25Ranked(query, city, docs, options = {}) {
  const index = buildIndex(docs);
  const tokens = tokenize(`${query} ${city || ''}`);
  const unique = [...new Set(tokens)].filter((t) => t.length >= 2 || t.startsWith('W:'));

  const scored = docs.map((doc, i) => {
    const tf = index.docTokens[i];
    const dl = index.lengths[i];
    let score = 0;
    for (const token of unique) {
      const f = tf.get(token) || 0;
      if (!f) continue;
      const n = index.df.get(token) || 0;
      const idf = Math.log(1 + (index.N - n + 0.5) / (n + 0.5));
      score += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + B * (dl / index.avgdl))));
    }
    // 结构化加权：城市、标题、标签命中
    if (city && doc.city === city) score += 2.2;
    if (city && doc.city === '通用') score += 0.4;
    if (query && doc.title && query.includes(doc.title.slice(0, 3))) score += 1.0;
    if (doc.tags && unique.some((t) => !t.startsWith('W:') && doc.tags.includes(t))) score += 0.5;
    return { doc, score };
  });

  let filtered = scored;
  if (city && docs.some((d) => d.city === city)) {
    filtered = scored.filter(({ doc }) => doc.city === city || doc.city === '通用');
  }
  if (options.category) filtered = filtered.filter(({ doc }) => doc.category === options.category);

  return { ranked: filtered, unique };
}

function toResult(doc, unique, score, extra = {}) {
  return {
    id: doc.id,
    category: doc.category,
    city: doc.city,
    title: doc.title,
    content: doc.content,
    snippet: snippet(doc.content, unique),
    source: doc.source,
    score: Number(Number(score).toFixed(3)),
    ...extra,
  };
}

function normalizeMode(mode) {
  const value = String(mode || config.knowledgeSearchMode || 'hybrid').toLowerCase();
  return ['bm25', 'vector', 'hybrid'].includes(value) ? value : 'hybrid';
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function search(query, city, topN = 3, options = {}) {
  const docs = loadDocs();
  if (!docs.length) return [];
  const { ranked, unique } = bm25Ranked(query, city, docs, options);
  if (!unique.length) return [];

  return ranked
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topN)
    .map(({ doc, score }) => toResult(doc, unique, score, {
      bm25: Number(score.toFixed(3)),
      vector: null,
      match: 'bm25',
    }));
}

async function searchSmart(query, city, topN = 3, options = {}) {
  const requested = normalizeMode(options.mode);
  if (requested === 'bm25') return search(query, city, topN, options);

  const status = embeddings.status();
  if (!status.enabled) return search(query, city, topN, options);

  if (!status.ready && !status.error) {
    await embeddings.ensureIndex();
  }
  if (!embeddings.isReady()) return search(query, city, topN, options);

  let queryVector = null;
  try {
    queryVector = await embeddings.embedQuery(query);
  } catch (_) {
    queryVector = null;
  }
  if (!queryVector) return search(query, city, topN, options);

  const docs = loadDocs();
  if (!docs.length) return [];
  const { ranked, unique } = bm25Ranked(query, city, docs, options);
  const bm25Max = ranked.reduce((max, item) => Math.max(max, item.score), 0);
  const alpha = clamp(
    Number.isFinite(options.alpha) ? options.alpha : config.knowledgeHybridAlpha,
    0,
    1,
  );

  const scored = ranked.map(({ doc, score }) => {
    const docVector = embeddings.getVector(doc.id);
    const cosine = docVector ? embeddings.cosine(queryVector, docVector) : 0;
    const bm25Norm = bm25Max > 0 ? score / bm25Max : 0;
    const vectorNorm = clamp(cosine, 0, 1);
    const finalScore = requested === 'vector'
      ? cosine
      : (alpha * vectorNorm + (1 - alpha) * bm25Norm);
    return {
      doc,
      score: finalScore,
      bm25: score,
      vector: cosine,
    };
  });

  return scored
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topN)
    .map(({ doc, score, bm25, vector }) => toResult(doc, unique, score, {
      bm25: Number(bm25.toFixed(3)),
      vector: Number(vector.toFixed(4)),
      match: requested,
    }));
}

async function searchWithMeta(query, city, topN = 3, options = {}) {
  const requested = normalizeMode(options.mode);
  const results = await searchSmart(query, city, topN, options);
  const index = embeddings.status();
  const used = results.length
    ? (results[0].match || requested)
    : (index.ready && requested !== 'bm25' ? requested : 'bm25');
  return {
    query,
    city: city || null,
    requestedMode: requested,
    mode: used,
    fallback: used !== requested,
    index,
    results,
  };
}

function getByIds(ids) {
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  return db.all(`SELECT * FROM knowledge WHERE id IN (${placeholders})`, ...ids);
}

function get(id) {
  const row = db.get('SELECT * FROM knowledge WHERE id = ?', id);
  if (!row) return null;
  return {
    id: row.id, category: row.category, city: row.city, title: row.title,
    content: row.content, tags: row.tags, source: row.source,
  };
}

function stats() {
  const row = db.get('SELECT COUNT(*) AS total, COUNT(DISTINCT city) AS cities, COUNT(DISTINCT category) AS categories FROM knowledge');
  return row;
}

function searchStatus() {
  return {
    mode: config.knowledgeSearchMode,
    alpha: config.knowledgeHybridAlpha,
    embedding: embeddings.status(),
  };
}

function indexStatus() {
  return embeddings.status();
}

function reindex() {
  return embeddings.reindex();
}

function warmup() {
  return embeddings.warmup();
}

function resetEmbeddingIndex() {
  embeddings.invalidate();
}

module.exports = {
  search, searchSmart, searchWithMeta, get, getByIds, stats, tokenize,
  searchStatus, indexStatus, reindex, warmup, resetEmbeddingIndex,
};
