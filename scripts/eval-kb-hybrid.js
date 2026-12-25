// 知识库混合检索评测：同一组查询分别走 BM25 与 BM25+向量，输出对比结果。
// 需要先在 AI 设置中配置 Embedding 模型并完成索引；未启用时自动回退 BM25，并在结果中标注。
const fs = require('fs');
const path = require('path');
const knowledge = require('../server/knowledge');

const ROOT = path.join(__dirname, '..');
const cases = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/datasets/kb-test.json'), 'utf8'));

function rankOf(results, expected) {
  const ids = results.map((r) => r.id);
  for (const id of expected) {
    const idx = ids.indexOf(id);
    if (idx >= 0) return idx + 1;
  }
  return 0;
}

function summarize(rows, key) {
  const hit1 = rows.filter((r) => r[key].rank === 1).length;
  const hit3 = rows.filter((r) => r[key].rank >= 1 && r[key].rank <= 3).length;
  const mrr = rows.reduce((sum, r) => sum + (r[key].rank ? 1 / r[key].rank : 0), 0);
  return {
    hitAt1: Number((hit1 / rows.length).toFixed(3)),
    hitAt3: Number((hit3 / rows.length).toFixed(3)),
    mrr: Number((mrr / rows.length).toFixed(3)),
  };
}

(async () => {
  await knowledge.warmup();
  const status = knowledge.indexStatus();
  if (!status.enabled || !status.ready) {
    console.error('向量索引未就绪，无法做混合检索评测。');
    console.error(`enabled=${status.enabled} ready=${status.ready} error=${status.error || '—'}`);
    console.error('请先配置 Embedding 模型，并执行 POST /api/knowledge/reindex。');
    process.exit(2);
  }

  const rows = [];
  for (const item of cases) {
    const bm25 = await knowledge.searchSmart(item.query, item.city, 5, { mode: 'bm25' });
    const hybrid = await knowledge.searchWithMeta(item.query, item.city, 5, { mode: 'hybrid' });
    rows.push({
      query: item.query,
      city: item.city,
      expected: item.expected,
      bm25: {
        rank: rankOf(bm25, item.expected),
        top3: bm25.slice(0, 3).map((r) => ({ id: r.id, title: r.title, score: r.score })),
      },
      hybrid: {
        rank: rankOf(hybrid.results, item.expected),
        mode: hybrid.mode,
        fallback: hybrid.fallback,
        top3: hybrid.results.slice(0, 3).map((r) => ({
          id: r.id, title: r.title, score: r.score, bm25: r.bm25, vector: r.vector,
        })),
      },
    });
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    cases: cases.length,
    index: knowledge.indexStatus(),
    bm25: summarize(rows, 'bm25'),
    hybrid: summarize(rows, 'hybrid'),
    fallbacks: rows.filter((r) => r.hybrid.fallback).length,
    rows,
    stats: knowledge.stats(),
  };

  const docs = path.join(ROOT, 'docs');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'eval-kb-hybrid.json'), JSON.stringify(summary, null, 2), 'utf8');

  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  const lines = [
    '# 知识库混合检索评测报告',
    '',
    `生成时间：${new Date().toLocaleString('zh-CN')}`,
    `测试查询：${cases.length} 条，知识库条目：${summary.stats.total} 条。`,
    `向量模型：${summary.index.model || '—'}（${summary.index.dim || '—'} 维），索引 ${summary.index.indexed}/${summary.index.docs} 条。`,
    '',
    '| 指标 | BM25 | BM25 + 向量 |',
    '|---|---:|---:|',
    `| Hit@1 | ${pct(summary.bm25.hitAt1)} | ${pct(summary.hybrid.hitAt1)} |`,
    `| Hit@3 | ${pct(summary.bm25.hitAt3)} | ${pct(summary.hybrid.hitAt3)} |`,
    `| MRR | ${summary.bm25.mrr.toFixed(3)} | ${summary.hybrid.mrr.toFixed(3)} |`,
    '',
    `回退 BM25 的查询：${summary.fallbacks}/${cases.length}。`,
    '',
    '## 逐条结果',
    '',
    '| 查询 | 城市 | 期望条目 | BM25 排名 | 混合排名 | 混合 Top1（分数） |',
    '|---|---|---|---:|---:|---|',
  ];
  for (const row of rows) {
    const top = row.hybrid.top3[0];
    const score = top
      ? `${top.score}（BM25 ${top.bm25 ?? '—'} / 向量 ${top.vector ?? '—'}）`
      : '-';
    lines.push(`| ${row.query} | ${row.city || '-'} | ${row.expected.join(',')} | ${row.bm25.rank || '未命中'} | ${row.hybrid.rank || '未命中'} | ${top ? `${top.title} ${score}` : '-'} |`);
  }
  lines.push('');
  lines.push('## 说明');
  lines.push('');
  lines.push('- BM25：字符 bigram + 标题/标签/城市加权；混合：BM25 归一化分数与向量余弦按 `KNOWLEDGE_HYBRID_ALPHA` 融合。');
  lines.push('- 同一组 20 条查询来自自建测试集，句子与知识库同分布，指标偏乐观，不代表真实用户问法。');
  lines.push('- 评测只衡量“能否检索到正确条目”，不代表回答事实正确；票价、预约与开放时间以官方为准。');
  lines.push('- 未配置向量模型时脚本拒绝运行；线上索引失败时对话与检索会自动回退 BM25。');

  fs.writeFileSync(path.join(docs, 'eval-kb-hybrid.md'), lines.join('\n'), 'utf8');
  console.log('混合检索评测完成');
  console.log(`  BM25   Hit@1 ${pct(summary.bm25.hitAt1)}  Hit@3 ${pct(summary.bm25.hitAt3)}  MRR ${summary.bm25.mrr}`);
  console.log(`  Hybrid Hit@1 ${pct(summary.hybrid.hitAt1)}  Hit@3 ${pct(summary.hybrid.hitAt3)}  MRR ${summary.hybrid.mrr}`);
  if (summary.fallbacks) console.log(`  回退 BM25：${summary.fallbacks} 条`);
})().catch((e) => {
  console.error('评测失败：', e.message);
  process.exit(1);
});
