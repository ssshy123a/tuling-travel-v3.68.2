// 途灵前端 · 共享工具与常量：DOM 引用、标签映射、HTML 转义 / 轻量 Markdown、
// 时间与大小格式化、toast、输入框高度。所有模块都从这里取共享工具，不依赖其他业务模块。
import { escapeHtml, safeUrl, inline, renderRich } from './pure.js?v=20261227a';

const $ = (id) => document.getElementById(id);

const INTENT_LABELS = {
  plan_trip: '规划行程',
  query_weather: '查询天气',
  generate_packing_list: '行李清单',
  adjust_trip: '行程调整',
  save_trip: '保存行程',
  view_trips: '查看行程',
  cancel_save: '取消保存',
  feedback: '反馈记忆',
  chitchat: '闲聊',
  unknown: '未识别',
  reminder: '出发提醒',
  ticket: '票据解析',
  calendar_export: '日历导出',
  merge_preferences: '偏好合并',
  knowledge_search: '知识检索',
  ocr_recognition: '图片文字识别',
  tool_route: 'AI 工具调用',
};

const SOURCE_LABELS = {
  rule: '规则层',
  model: '小模型（历史算法，不参与决策）',
  'slot-rule': '槽位规则',
  'rule+pending': '规则 + 多轮',
  'model+pending': '小模型 + 多轮（历史）',
  glm: '大模型',
  llm: '大模型',
  ai: '大模型',
};

const PROVIDER_LABELS = {
  zhipu: '智谱 GLM',
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  moonshot: 'Moonshot',
  siliconflow: 'SiliconFlow',
  qwen: '通义千问 Qwen',
  ollama: 'Ollama',
  custom: '自定义 AI',
  local: '本地模式',
};

const SEARCH_MODE_LABELS = {
  hybrid: '混合检索',
  vector: '向量检索',
  bm25: 'BM25 关键词',
};

const MATCH_LABELS = {
  hybrid: '混合',
  vector: '向量',
  bm25: 'BM25',
};

const isAiMode = (mode) => Boolean(mode && mode !== 'local');
const providerLabel = (provider) => PROVIDER_LABELS[provider] || provider || 'AI';

const TOOL_LABELS = {
  'weather.get_forecast': '天气查询',
  'map.search_place': '景点检索',
  'budget.estimate': '预算估算',
  'packing.generate': '清单生成',
  'trip.prepare_save': '保存预检',
  'trip.commit': '写入行程',
  'reminder.build': '出发提醒',
  'ticket.parse': '票据解析',
  'calendar.export': '日历导出',
  'preference.merge': '偏好合并',
  'cost.split': '费用分摊',
  'knowledge.search': '知识检索',
  'web.answer': '旅行知识问答',
};

const MEMORY_SOURCE_LABELS = {
  user_explicit: '用户明说',
  feedback: '来自反馈',
  inferred: '推断',
  trip: '行程',
  trip_history: '历史行程',
};

const MEMORY_KIND_LABELS = {
  preference: '偏好',
  pace: '节奏',
  dietary: '饮食',
  budget: '预算',
  transport: '交通',
  destination: '目的地',
};


const messagesEl = $('messages');
const formEl = $('chat-form');
const inputEl = $('chat-input');
const sendBtn = $('send-btn');


function scrollBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}


function formatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1048576).toFixed(1)}MB`;
}

function isImageFile(file) {
  return /^image\//.test(file.type) || /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name);
}


function intentLabel(intent) {
  return INTENT_LABELS[intent] || intent || '未知';
}

function sourceLabel(source) {
  return SOURCE_LABELS[source] || source || '—';
}

function formatMs(ms) {
  if (ms == null) return '—';
  if (ms < 1) return '<1ms';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}


let toastTimer = null;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function resizeInput() {
  inputEl.style.height = 'auto';
  inputEl.style.height = `${Math.min(inputEl.scrollHeight, 140)}px`;
}


export {
  $, INTENT_LABELS, SOURCE_LABELS, PROVIDER_LABELS, SEARCH_MODE_LABELS, MATCH_LABELS,
  isAiMode, providerLabel, TOOL_LABELS, MEMORY_SOURCE_LABELS, MEMORY_KIND_LABELS,
  messagesEl, formEl, inputEl, sendBtn,
  escapeHtml, safeUrl, inline, renderRich, scrollBottom,
  formatSize, isImageFile, intentLabel, sourceLabel, formatMs, formatTime, toast, resizeInput,
};
