// 途灵前端 · 全局状态与 localStorage 持久化（当前会话 / 当前行程选择）。
import { $ } from './utils.js?v=20261227a';

const STORAGE_KEY = 'tuling.conversationId';
const CURRENT_TRIP_KEY = 'tuling_current_trip_id';
const ACTIVE_PAGE_KEY = 'tuling.active_page';
const PAGES = new Set(['planning', 'conversations', 'trips']);
const appState = {
  conversationId: (() => {
    const raw = Number(localStorage.getItem(STORAGE_KEY));
    if (!Number.isInteger(raw) || raw <= 0) { try { localStorage.removeItem(STORAGE_KEY); } catch (_) {} return null; }
    return raw;
  })(),
  // 用户显式选中的当前行程（行李清单 / 行前提醒 / 已保存行程高亮共用）
  currentTripId: (() => {
    const raw = Number(localStorage.getItem(CURRENT_TRIP_KEY));
    if (!Number.isInteger(raw) || raw <= 0) { try { localStorage.removeItem(CURRENT_TRIP_KEY); } catch (_) {} return null; }
    return raw;
  })(),
  activePage: (() => {
    try {
      const value = localStorage.getItem(ACTIVE_PAGE_KEY);
      if (PAGES.has(value)) return value;
      localStorage.removeItem(ACTIVE_PAGE_KEY);
    } catch (_) {}
    return 'planning';
  })(),
  sending: false,
  lastMeta: null,
  lastDone: null,
  debugTools: [],
  debugRefs: [],
  state: null,
};

function setActivePage(page) {
  const value = PAGES.has(page) ? page : 'planning';
  appState.activePage = value;
  try { localStorage.setItem(ACTIVE_PAGE_KEY, value); } catch (_) {}
  return value;
}

function setConversation(id) {
  if (!id) return;
  appState.conversationId = Number(id);
  localStorage.setItem(STORAGE_KEY, String(id));
  $('conv-label').textContent = `会话 #${id}`;
}

function setCurrentTripId(id) {
  const n = Number(id);
  if (Number.isInteger(n) && n > 0) {
    appState.currentTripId = n;
    try { localStorage.setItem(CURRENT_TRIP_KEY, String(n)); } catch (_) {}
  } else {
    appState.currentTripId = null;
    try { localStorage.removeItem(CURRENT_TRIP_KEY); } catch (_) {}
  }
}

function workbenchUrl() {
  const trip = appState.currentTripId ? `&currentTripId=${appState.currentTripId}` : '';
  return `/api/workbench?conversationId=${appState.conversationId || ''}${trip}`;
}


export {
  STORAGE_KEY, CURRENT_TRIP_KEY, ACTIVE_PAGE_KEY, appState,
  setConversation, setCurrentTripId, setActivePage, workbenchUrl,
};
