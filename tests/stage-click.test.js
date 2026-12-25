// 静态断言保留说明（分类：事件接线/布局/删除性回归）：保护阶段按钮渲染与 data-msg、发送中防重复、工具箱/云面板已删除、三栏顺序；阶段 message 真实推进行为已由本文件前两项行为测试覆盖；refreshSeq 并发行为已由 frontend-behavior 行为测试覆盖（B4-T2）。
const { readFrontendSource } = require('./helpers/frontend-source');
// 工作台点击阶段可推进 + 发送中防重复（v3.56）
// 需求：用户对话时偶尔点击工作台模块，要能及时跟上流程。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-stageclick-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const workbench = require('../server/workbench');

function conv() {
  let cid = null;
  return async (m) => {
    const r = await agent.handleChat(m, 1, cid, {});
    if (r.conversationId) cid = r.conversationId;
    return r;
  };
}

test('summary.stages 每项都带可执行 message（点击阶段能触发动作）', () => {
  const s = workbench.summary({ destination: '成都', days: 3, startDate: '2026-12-25', itinerary: [{ day: 1, items: [{ name: 'a' }] }] }, {});
  for (const st of s.stages) {
    assert.equal(typeof st.message, 'string', `${st.key} 应有 message`);
    assert.ok(st.message.length > 0, `${st.key} message 不能为空`);
    assert.equal(typeof st.actionLabel, 'string');
  }
});

test('按阶段 message 发送，能真实推进对应阶段', async () => {
  const chat = conv();
  let r = await chat('我想去成都玩3天，12月25日出发，预算5000');
  assert.equal(r.workbench.completed, 3, '规划后 3/7');

  // 点「行李清单」
  let st = r.workbench.stages.find((s) => s.key === 'packing');
  assert.equal(st.done, false);
  r = await chat(st.message);
  assert.equal(r.intent, 'generate_packing_list');
  assert.equal(r.action, 'packing_generated');
  assert.equal(r.workbench.stages.find((s) => s.key === 'packing').done, true, '行李阶段应完成');

  // 点「出发提醒」
  st = r.workbench.stages.find((s) => s.key === 'reminder');
  r = await chat(st.message);
  assert.equal(r.action, 'reminder_built');
  assert.equal(r.workbench.stages.find((s) => s.key === 'reminder').done, true);

  // 点「日历导出」
  st = r.workbench.stages.find((s) => s.key === 'calendar');
  r = await chat(st.message);
  assert.equal(r.action, 'calendar_exported');
  assert.equal(r.workbench.stages.find((s) => s.key === 'calendar').done, true);

  // 点「保存行程」→ 弹确认卡片（不能跳过确认直接保存）
  st = r.workbench.stages.find((s) => s.key === 'saved');
  r = await chat(st.message);
  assert.equal(r.action, 'awaiting_confirmation', '保存必须走确认卡片');
  assert.ok(r.confirmation?.token);
});

test('前端：阶段渲染为可点击按钮，发送中忽略重复触发，刷新带防倒退序号', () => {
  const src = readFrontendSource();
  assert.match(src, /<button class="wb-stage /, '阶段应渲染成 button');
  assert.match(src, /data-msg="\$\{escapeHtml\(s\.message \|\| ''\)\}"/, '按钮应携带阶段 message');
  assert.match(src, /if \(appState\.sending\) return;/, '发送中应忽略点击');
  // B4-T2：refreshSeq 的防旧响应覆盖已改为行为测试（frontend-behavior：并发 refreshState 旧响应不覆盖新状态）。
  // 已删除工具箱与云数据库模块
  assert.ok(!src.includes('renderCloud'), '云数据库前端代码应已删除');
  assert.ok(!src.includes('bindToolboxTabs'), '工具箱前端代码应已删除');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(!html.includes('toolbox-panel'), '页面不应再有工具箱面板');
  assert.ok(!html.includes('cloud-panel'), '页面不应再有云数据库面板');
  // 规划页保持左栏 → 对话 → 右栏；已保存行程移至独立页面，不再挤占规划侧栏。
  assert.ok(html.indexOf('class="left-col"') < html.indexOf('class="chat-col"'), '左栏应在对话左侧');
  assert.ok(html.indexOf('class="chat-col"') < html.indexOf('class="right-col"'), '右栏应在对话右侧');
  const left=html.slice(html.indexOf('class="left-col"'), html.indexOf('class="chat-col"'));
  const right=html.slice(html.indexOf('class="right-col"'));
  assert.ok(left.includes('itinerary-panel') && left.includes('packing-panel') && !left.includes('conversations-panel'), '左栏只保留当前行程表与行李清单');
  assert.ok(right.includes('workbench-panel') && right.includes('mapnav-panel') && right.includes('长期记忆'), '右栏含工作台、地图导航与长期记忆');
  const conversationPage = html.slice(html.indexOf('id="conversations-page"'), html.indexOf('id="saved-trips-page"'));
  assert.ok(conversationPage.includes('id="conversations-panel"') && conversationPage.includes('id="conv-list"'), '会话拥有独立页面容器');
  const savedPage = html.slice(html.indexOf('id="saved-trips-page"'));
  assert.ok(savedPage.includes('id="trips-panel"') && savedPage.includes('id="trip-box"'), '已保存行程拥有独立页面容器');
});

test('server 云数据库模块与接口已删除（v3.57）', () => {
  const srv = path.join(__dirname, '..', 'server');
  for (const f of ['cloud.js', 'turso.js']) {
    assert.equal(fs.existsSync(path.join(srv, f)), false, `server/${f} 应已删除`);
  }
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'scripts', 'cloud-sync.js')), false, 'scripts/cloud-sync.js 应已删除');
  const idx = fs.readFileSync(path.join(srv, 'index.js'), 'utf8');
  assert.ok(!idx.includes('/api/cloud/'), 'index.js 不应再有 /api/cloud/* 路由');
  const db = fs.readFileSync(path.join(srv, 'db.js'), 'utf8');
  assert.ok(!db.includes('cloudStatus') && !db.includes("require('./cloud')"), 'db.js 不应再依赖云数据库模块');
  const schema = fs.readFileSync(path.join(srv, 'schema.js'), 'utf8');
  assert.ok(!schema.includes('cloud_state'), 'schema.js 不应再有 cloud_state 表');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
