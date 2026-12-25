// P5：行程工作台 UI 精简——用户可见界面不再展示「本轮更新」提示；
// 保留后端 lastChange 字段与数据兼容（API 仍返回），不改聊天回复与保存语义。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createBrowserStub, installBrowserGlobals, loadFrontendModules } = require('./helpers/frontend-dom');

async function withFrontend(fn) {
  const dom = createBrowserStub({ localStorage: {} });
  const restore = installBrowserGlobals(dom);
  let mods;
  try {
    mods = await loadFrontendModules();
    await new Promise((r) => setTimeout(r, 25));
    await fn({ dom, mods });
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
}

test('P5 前端：工作台摘要不渲染「本轮更新」文案/模块，其余摘要信息正常展示', async () => {
  await withFrontend(async ({ dom, mods }) => {
    const wb = {
      completed: 4,
      total: 7,
      stages: [],
      next: [],
      destination: '成都',
      days: 3,
      startDate: '2026-12-25',
      endDate: '2026-12-27',
      budget: 5000,
      transport: '高铁',
      people: 2,
      preferences: ['美食'],
      timeWindows: [],
      dayTimes: [],
      lastChange: { at: '2026-12-24T10:00:00.000Z', changed: ['预算 3000 → 5000', '天数 2 → 3'] },
      currentTrip: {
        source: 'draft', tripId: null, destination: '成都', days: 3,
        startDate: '2026-12-25', endDate: '2026-12-27',
        itinerary: [], packItems: [],
        reminder: { countdownText: '还有 1 天出发', tips: [], packCount: 0, packGroups: [], note: '' },
      },
    };
    mods.sidebar.renderWorkbench(wb);
    const html = dom.document.getElementById('workbench-summary').innerHTML;
    assert.match(html, /成都/, '目的地仍应显示');
    assert.match(html, /预算 5000 元/, '预算仍应显示');
    assert.match(html, /美食/, '偏好标签仍应显示');
    assert.doesNotMatch(html, /本轮更新/, '用户界面不得出现「本轮更新」文案');
    assert.doesNotMatch(html, /wb-change/, '不得渲染本轮更新模块');
    assert.doesNotMatch(html, /预算 3000 → 5000|天数 2 → 3/, 'lastChange.changed 内容不得显示给用户');
    // 数据兼容：渲染不应改动/删除输入对象上的 lastChange
    assert.deepEqual(wb.lastChange.changed, ['预算 3000 → 5000', '天数 2 → 3'], 'lastChange 数据应保持原样');
  });
});

/* ============================ 后端 API 兼容（隔离环境） ============================ */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-lastchange-ui-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.PORT = '0';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const db = require('../server/db');
const { createServer } = require('../server/index');

let server;
let base;

test.before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('P5 服务端兼容：/api/chat 与 /api/workbench 仍返回 lastChange.changed（字段未下架）', async () => {
  const chatRes = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '我想去成都玩3天，预算5000，喜欢美食', userId: 1 }),
  });
  assert.equal(chatRes.status, 200);
  const chat = await chatRes.json();
  assert.equal(chat.ok, true);
  const changed = chat.workbench && chat.workbench.lastChange && chat.workbench.lastChange.changed;
  assert.ok(Array.isArray(changed) && changed.length > 0, '聊天响应 workbench.lastChange.changed 应仍返回');
  assert.ok(changed.some((c) => /成都|目的地/.test(c)), `lastChange 应记录本轮变化：${JSON.stringify(changed)}`);

  const cid = chat.conversationId;
  assert.ok(Number.isInteger(Number(cid)) && Number(cid) > 0, '应创建会话以读取 workbench');
  const wbRes = await fetch(`${base}/api/workbench?userId=1&conversationId=${cid}`);
  assert.equal(wbRes.status, 200);
  const wb = await wbRes.json();
  assert.ok(wb.lastChange && Array.isArray(wb.lastChange.changed), 'GET /api/workbench 仍应返回 lastChange');
  assert.deepEqual(wb.lastChange.changed, changed, 'GET 与聊天响应的 lastChange.changed 应一致');
  assert.equal(wb.destination, '成都');
  assert.equal(Number(wb.days), 3);
});
