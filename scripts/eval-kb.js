// 知识库检索评测：hit@1、hit@3、MRR；输出 docs/eval-kb.json 与 docs/eval-kb.md
const fs = require('fs');
const path = require('path');
const knowledge = require('../server/knowledge');

const ROOT = path.join(__dirname, '..');
const cases = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/datasets/kb-test.json'), 'utf8'));

let hit1 = 0;
let hit3 = 0;
let mrr = 0;
const rows = [];

for (const item of cases) {
  const results = knowledge.search(item.query, item.city, 5);
  const ids = results.map((r) => r.id);
  let rank = 0;
  for (const expected of item.expected) {
    const idx = ids.indexOf(expected);
    if (idx >= 0) { rank = idx + 1; break; }
  }
  if (rank === 1) hit1 += 1;
  if (rank >= 1 && rank <= 3) hit3 += 1;
  if (rank > 0) mrr += 1 / rank;
  rows.push({
    query: item.query,
    city: item.city,
    expected: item.expected,
    rank,
    top3: results.slice(0, 3).map((r) => ({ id: r.id, title: r.title, score: r.score })),
  });
}

const summary = {
  generatedAt: new Date().toISOString(),
  cases: cases.length,
  hitAt1: Number((hit1 / cases.length).toFixed(3)),
  hitAt3: Number((hit3 / cases.length).toFixed(3)),
  mrr: Number((mrr / cases.length).toFixed(3)),
  rows,
  stats: knowledge.stats(),
};

const docs = path.join(ROOT, 'docs');
fs.mkdirSync(docs, { recursive: true });
fs.writeFileSync(path.join(docs, 'eval-kb.json'), JSON.stringify(summary, null, 2), 'utf8');

const lines = [
  '# 知识库检索评测报告',
  '',
  `生成时间：${new Date().toLocaleString('zh-CN')}`,
  `测试查询：${cases.length} 条，知识库条目：${summary.stats.total} 条。`,
  '',
  '| 指标 | 结果 |',
  '|---|---:|',
  `| Hit@1 | ${(summary.hitAt1 * 100).toFixed(1)}% |`,
  `| Hit@3 | ${(summary.hitAt3 * 100).toFixed(1)}% |`,
  `| MRR | ${summary.mrr.toFixed(3)} |`,
  '',
  '## 逐条结果',
  '',
  '| 查询 | 城市 | 期望条目 | 排名 | Top1 |',
  '|---|---|---|---:|---|',
];
for (const row of rows) {
  const top = row.top3[0];
  lines.push(`| ${row.query} | ${row.city || '-'} | ${row.expected.join(',')} | ${row.rank || '未命中'} | ${top ? `${top.title}（${top.id}, ${top.score}）` : '-'} |`);
}
lines.push('');
lines.push('## 说明');
lines.push('');
lines.push('- 检索算法：BM25（字符 bigram + 标题/标签/城市加权），城市过滤后合并“通用”条目。');
lines.push('- BM25 与向量混合检索的对比见 `docs/eval-kb-hybrid.md`（需配置 Embedding 模型）。');
lines.push('- 知识库来源为课程演示整理的内置攻略，涉及预约、票价与开放时间的内容以官方渠道为准。');
lines.push('- 该评测只衡量“能否检索到正确条目”，不代表回答的事实正确性；生成质量仍需人工核对。');

fs.writeFileSync(path.join(docs, 'eval-kb.md'), lines.join('\n'), 'utf8');
console.log('知识库评测完成');
console.log(`  Hit@1 ${(summary.hitAt1 * 100).toFixed(1)}%  Hit@3 ${(summary.hitAt3 * 100).toFixed(1)}%  MRR ${summary.mrr}`);
if (rows.some((r) => !r.rank)) console.log(`  未命中 ${rows.filter((r) => !r.rank).length} 条，详见 docs/eval-kb.md`);
