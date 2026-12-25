// 统一响应组装
//
// 为什么需要这个：
//
// v3.23 出过一次崩溃——`handleChat` 里两条提前返回的分支把字段写成 `trace`，
// 前端读的是 `toolTrace`，于是 `undefined.map()` 让整条消息崩成「出错了」。
// 回复内容其实是好的，但用户看到的是红色报错。
//
// 根因不是某个人写错，而是**返回结构靠人记着对齐**：
// 后端每个 return 各写一遍对象，前端假定字段一定存在，两者之间没有契约。
// 分支越多，漏字段的概率越大；加一条测试只能覆盖已写的那几条路径。
//
// 解法：所有响应必须经过 buildResponse()。字段在这里定义一次、填一次默认值，
// 调用点只传「这次有什么不同」。新增字段时改这一处，所有路径自动带上。
//
// 配套：tests/response-contract.test.js 会检查各路径字段完整性。

/**
 * 前端会直接读取、且必须始终是数组的字段。
 *
 * 这些字段一旦是 undefined，前端 `.map()` 就崩，所以这里强制兜底为空数组。
 * 新增前端会遍历的字段时，加到这一组里。
 */
const ARRAY_FIELDS = ['toolTrace', 'knowledgeRefs', 'artifacts'];

/**
 * 组装一条完整的对话响应。
 *
 * @param {object} input
 * @param {string} input.reply         必填，回复正文
 * @param {string} input.intent        意图名
 * @param {string} input.action        动作名
 * @param {object} [input.patch]       本次路径特有的差异字段
 * @returns {object} 结构完整、可直接返回给前端的响应
 */
function buildResponse(input = {}) {
  const { reply, intent, action, patch = {}, ...rest } = input;

  if (typeof reply !== 'string' || !reply.length) {
    // 宁可抛错也不返回半成品：半成品会让前端崩在更难定位的地方
    throw new Error('buildResponse 需要非空的 reply');
  }

  const base = {
    ok: true,
    requestId: null,
    conversationId: null,
    intent: intent || 'unknown',
    confidence: 0.3,
    source: 'rule',
    slots: {},
    reply,
    action: action || 'unknown',
    needClarify: false,
    needConfirm: false,
    confirmation: null,
    artifacts: [],
    toolTrace: [],
    knowledgeRefs: [],
    knowledgeSearch: null,
    draft: null,
    workbench: null,
    memory: null,
    mode: 'local',
    model: 'rule-only',
    truncated: false,
    continued: null,
    latencyMs: 0,
  };

  // 合并顺序：默认值 → 额外字段 → patch（patch 优先）
  const merged = { ...base, ...rest, ...patch };

  // 数组字段强制为数组：这是防崩的关键，不允许任何调用点传 undefined
  for (const field of ARRAY_FIELDS) {
    if (!Array.isArray(merged[field])) merged[field] = [];
  }

  // 拒绝写法不一致：只允许 toolTrace，不许 trace
  if ('trace' in merged) {
    throw new Error('响应里不允许 trace 字段，请用 toolTrace');
  }

  return merged;
}

module.exports = { buildResponse, ARRAY_FIELDS };
