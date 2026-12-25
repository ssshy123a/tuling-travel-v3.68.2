// 意图识别与槽位抽取离线评测：生成 docs/eval-intent.json 与 docs/eval-intent.md
// 口径：朴素贝叶斯小模型为历史算法，仅作离线算法对比基线，不参与线上意图判断；
// 线上链路 = 规则 → 上下文改写 → 守卫 → 可选大模型兜底（本脚本强制 useLlm:false，离线复现）。
const fs = require('fs');
const path = require('path');
const intent = require('../server/intent');
const slotsUtil = require('../server/slots');

const ROOT = path.join(__dirname, '..');
const testCases = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/datasets/intent-test.json'), 'utf8'));
const slotCases = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/datasets/slots-test.json'), 'utf8'));
const LABELS = Object.keys(intent.INTENTS);

function metrics(pairs) {
  const total = pairs.length;
  const correct = pairs.filter((p) => p.actual === p.predicted).length;
  const perClass = {};
  for (const label of LABELS) {
    const tp = pairs.filter((p) => p.actual === label && p.predicted === label).length;
    const fp = pairs.filter((p) => p.actual !== label && p.predicted === label).length;
    const fn = pairs.filter((p) => p.actual === label && p.predicted !== label).length;
    const precision = tp + fp ? tp / (tp + fp) : 0;
    const recall = tp + fn ? tp / (tp + fn) : 0;
    const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
    perClass[label] = { support: tp + fn, precision: Number(precision.toFixed(3)), recall: Number(recall.toFixed(3)), f1: Number(f1.toFixed(3)) };
  }
  // Macro-F1 只在测试集中实际出现的意图上取平均；支持数为 0 的类别不参与平均
  // （INTENTS 新增意图后，否则未覆盖类别会按 0 分计入，虚低指标）
  const supportedLabels = LABELS.filter((l) => perClass[l].support > 0);
  const macroF1 = supportedLabels.length
    ? supportedLabels.reduce((sum, l) => sum + perClass[l].f1, 0) / supportedLabels.length
    : 0;
  const confusion = {};
  for (const label of LABELS) {
    confusion[label] = {};
    for (const pred of LABELS) confusion[label][pred] = 0;
  }
  for (const p of pairs) confusion[p.actual][p.predicted] += 1;
  return {
    total,
    correct,
    accuracy: Number((correct / total).toFixed(3)),
    macroF1: Number(macroF1.toFixed(3)),
    perClass,
    confusion,
  };
}

function compareSlots(expected, actual) {
  const fields = ['destination', 'days', 'budget', 'dateRange', 'transport', 'people'];
  const result = { correct: 0, total: 0, details: [] };
  for (const field of fields) {
    if (!(field in expected)) continue;
    result.total += 1;
    const ok = JSON.stringify(expected[field]) === JSON.stringify(actual[field]);
    if (ok) result.correct += 1;
    result.details.push({ field, expected: expected[field], actual: actual[field], ok });
  }
  if ('preferences' in expected) {
    result.total += 1;
    const exp = [...(expected.preferences || [])].sort();
    const act = [...(actual.preferences || [])].sort();
    const ok = JSON.stringify(exp) === JSON.stringify(act);
    if (ok) result.correct += 1;
    result.details.push({ field: 'preferences', expected: exp, actual: act, ok });
  }
  result.allCorrect = result.details.every((d) => d.ok);
  return result;
}

(async () => {
  const rulePairs = [];
  const modelBaselinePairs = [];
  const chainPairs = [];
  const failures = [];

  for (const item of testCases) {
    const rule = intent.ruleClassify(item.text);
    // 朴素贝叶斯小模型：历史算法，仅作离线算法对比基线
    const modelBaseline = intent.modelClassify(item.text);
    // 当前线上链路：规则 → 上下文改写 → 守卫 →（可选大模型兜底）；本评测强制离线，不含大模型层
    const chain = await intent.recognize(item.text, { useLlm: false });
    rulePairs.push({ actual: item.intent, predicted: rule ? rule.intent : 'unknown' });
    modelBaselinePairs.push({ actual: item.intent, predicted: modelBaseline.intent });
    chainPairs.push({ actual: item.intent, predicted: chain.intent });
    if (chain.intent !== item.intent) {
      failures.push({
        text: item.text, expected: item.intent, predicted: chain.intent,
        rule: rule ? rule.intent : null,
        modelBaseline: modelBaseline.intent, modelBaselineConfidence: modelBaseline.confidence,
      });
    }
  }

  const ruleMetrics = metrics(rulePairs);
  const modelBaselineMetrics = metrics(modelBaselinePairs);
  const chainMetrics = metrics(chainPairs);

  const slotDetails = [];
  let slotFieldCorrect = 0;
  let slotFieldTotal = 0;
  let slotCaseCorrect = 0;
  for (const item of slotCases) {
    const actual = slotsUtil.extractSlots(item.text);
    const cmp = compareSlots(item, actual);
    slotFieldCorrect += cmp.correct;
    slotFieldTotal += cmp.total;
    if (cmp.allCorrect) slotCaseCorrect += 1;
    if (!cmp.allCorrect) {
      slotDetails.push({ text: item.text, mismatches: cmp.details.filter((d) => !d.ok) });
    }
  }

  const output = {
    generatedAt: new Date().toISOString(),
    dataset: { intentCases: testCases.length, slotCases: slotCases.length },
    evaluation: {
      mode: 'offline',
      llmIncluded: false,
      note: '朴素贝叶斯小模型为历史算法，仅作「离线算法对比基线」，不参与线上意图判断；线上链路 = 规则 → 上下文改写 → 守卫 → 可选大模型兜底（本评测关闭大模型层）。',
    },
    intent: {
      ruleOnly: ruleMetrics,
      modelOnlyBaseline: modelBaselineMetrics,
      onlineChain: chainMetrics,
      failures,
    },
    slots: {
      cases: slotCases.length,
      fieldAccuracy: Number((slotFieldCorrect / slotFieldTotal).toFixed(3)),
      caseAccuracy: Number((slotCaseCorrect / slotCases.length).toFixed(3)),
      mismatches: slotDetails,
    },
    model: intent.modelInfo(),
  };

  const docs = path.join(ROOT, 'docs');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'eval-intent.json'), JSON.stringify(output, null, 2), 'utf8');

  const lines = [];
  lines.push('# 意图识别与槽位抽取评测报告（离线）');
  lines.push('');
  lines.push(`生成时间：${new Date().toLocaleString('zh-CN')}`);
  lines.push(`测试集：意图 ${testCases.length} 条（与训练集不重叠），槽位 ${slotCases.length} 条。`);
  lines.push('');
  lines.push('> 口径说明：报告中的「朴素贝叶斯小模型」为历史算法，仅作离线算法对比基线，不参与线上意图判断；「当前线上链路」本次以离线模式复现（关闭大模型层）。');
  lines.push('> 当前线上链路：规则 → 上下文改写 → 守卫 → 可选大模型兜底。');
  lines.push('');
  lines.push('## 1. 离线算法对比基线与线上识别链路（离线模式）');
  lines.push('');
  lines.push('| 方案 | 准确率 | Macro-F1 |');
  lines.push('|---|---:|---:|');
  lines.push(`| 规则层单独使用（离线基线） | ${(ruleMetrics.accuracy * 100).toFixed(1)}% | ${ruleMetrics.macroF1.toFixed(3)} |`);
  lines.push(`| 朴素贝叶斯小模型单独使用（离线算法对比基线，历史算法，不参与线上） | ${(modelBaselineMetrics.accuracy * 100).toFixed(1)}% | ${modelBaselineMetrics.macroF1.toFixed(3)} |`);
  lines.push(`| 当前线上链路：规则 + 上下文改写 + 槽位规则 + 守卫（离线模式，不含大模型） | ${(chainMetrics.accuracy * 100).toFixed(1)}% | ${chainMetrics.macroF1.toFixed(3)} |`);
  lines.push('');
  lines.push('## 2. 分类别指标（当前线上链路 · 离线模式）');
  lines.push('');
  lines.push('| 意图 | 支持数 | Precision | Recall | F1 |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const label of LABELS) {
    const m = chainMetrics.perClass[label];
    lines.push(`| ${label} | ${m.support} | ${m.precision} | ${m.recall} | ${m.f1} |`);
  }
  lines.push('');
  lines.push('### 混淆矩阵（行=真实，列=预测）');
  lines.push('');
  lines.push(`| 真实 \\ 预测 | ${LABELS.join(' | ')} |`);
  lines.push(`|---|${LABELS.map(() => '---:').join('|')}|`);
  for (const label of LABELS) {
    lines.push(`| ${label} | ${LABELS.map((p) => chainMetrics.confusion[label][p]).join(' | ')} |`);
  }
  lines.push('');
  if (failures.length) {
    lines.push('### 未命中样例');
    lines.push('');
    lines.push('| 输入 | 期望 | 预测 | 规则层 | 小模型（离线基线） | 小模型置信度（离线基线） |');
    lines.push('|---|---|---|---|---|---:|');
    for (const f of failures) {
      lines.push(`| ${f.text} | ${f.expected} | ${f.predicted} | ${f.rule || '-'} | ${f.modelBaseline} | ${f.modelBaselineConfidence} |`);
    }
    lines.push('');
  }
  lines.push('## 3. 槽位抽取');
  lines.push('');
  lines.push(`- 字段级准确率：**${(output.slots.fieldAccuracy * 100).toFixed(1)}%**（${slotFieldCorrect}/${slotFieldTotal}）`);
  lines.push(`- 整句全对率：**${(output.slots.caseAccuracy * 100).toFixed(1)}%**（${slotCaseCorrect}/${slotCases.length}）`);
  lines.push('');
  if (slotDetails.length) {
    lines.push('| 输入 | 字段 | 期望 | 实际 |');
    lines.push('|---|---|---|---|');
    for (const item of slotDetails) {
      for (const m of item.mismatches) {
        lines.push(`| ${item.text} | ${m.field} | ${JSON.stringify(m.expected)} | ${JSON.stringify(m.actual)} |`);
      }
    }
    lines.push('');
  }
  lines.push('## 4. 说明');
  lines.push('');
  lines.push('- 线上链路（v3.1 起）：规则 → 上下文改写 → 守卫 → 可选大模型兜底；本报告为离线复现，`recognize` 以 `useLlm:false` 调用，不含大模型层。');
  lines.push('- 朴素贝叶斯小模型（`modelClassify`）为历史算法，仅用于离线评测对比与状态面板展示，不参与线上意图判断（`recognize` 返回 `modelScores` 恒为 `{}`）。');
  lines.push('- 小模型训练集：' + JSON.stringify(output.model.classes));
  lines.push(`- 词表规模：${output.model.vocabSize}，算法：${output.model.algorithm}（离线基线）`);
  lines.push('- 规则层负责高精度常见表达；上下文改写在已有草稿时把「改成N天 / 预算改成 / 换一天」等归入 adjust_trip；槽位规则在目的地与天数/预算同时出现时兜底规划意图；守卫拦截票务、超范围等冲突。');
  lines.push('- Macro-F1 在测试集实际出现的意图（支持数 > 0）上取平均；测试集未覆盖的新意图（支持数 0）不计入 Macro-F1。');

  fs.writeFileSync(path.join(docs, 'eval-intent.md'), lines.join('\n'), 'utf8');

  console.log('意图评测完成（离线模式，不含大模型层）');
  console.log(`  规则层（离线基线）：${(ruleMetrics.accuracy * 100).toFixed(1)}%`);
  console.log(`  朴素贝叶斯小模型（离线算法对比基线，不参与线上）：${(modelBaselineMetrics.accuracy * 100).toFixed(1)}%`);
  console.log(`  当前线上链路（规则 + 上下文改写 + 槽位规则 + 守卫）：${(chainMetrics.accuracy * 100).toFixed(1)}%（Macro-F1 ${chainMetrics.macroF1}）`);
  console.log(`  槽位字段：${(output.slots.fieldAccuracy * 100).toFixed(1)}%，整句：${(output.slots.caseAccuracy * 100).toFixed(1)}%`);
  if (failures.length) {
    console.log(`  未命中 ${failures.length} 条，详见 docs/eval-intent.md`);
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
