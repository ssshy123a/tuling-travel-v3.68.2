// 数据库 JSON 字段的容错解析工具（零依赖，不 require 任何项目模块，避免循环依赖）。
//
// 背景：trips / conversation_state / confirmations 等表的 JSON 文本字段由多版本写入，
// 一旦某条记录损坏，直接 JSON.parse 会让整个列表或接口抛 SyntaxError 变成 500。
// 约定：
//   - 数组字段回退 []（safeJsonArray）
//   - 对象字段回退 null 或调用方提供的 fallback（safeJsonObject）
//   - 空值 / 空串直接返回 fallback；非字符串按原值返回（视作已解析值）

function safeJsonParse(raw, fallback = null) {
  if (raw == null || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function safeJsonArray(raw) {
  const value = safeJsonParse(raw, []);
  return Array.isArray(value) ? value : [];
}

function safeJsonObject(raw, fallback = null) {
  const value = safeJsonParse(raw, fallback);
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  return fallback;
}

module.exports = { safeJsonParse, safeJsonArray, safeJsonObject };
