// 用户确认返程日：助手追问「是12月14日返程吗？」后，用户只回「12月14日」。
//
// 截图问题：这句纯日期被当成"新出发日"，出发日从 12-13 改到 12-14、
// 结束日推到 12-15，整条行程都错了。用户其实是在确认助手问过的返程日。
//
// 修复：纯日期 + 上一轮助手问句里提到同一日期 → 理解为确认返程日，
// 保持出发日不变，按返程日压缩行程。
const test = require('node:test');
const assert = require('node:assert/strict');

// 动态日期基准：避免测试写死某一天，隔天跑就变红
const __TODAY__ = (() => { const d = new Date(); d.setHours(0,0,0,0); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; })();
const __TOMORROW__ = (() => { const d = new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate()+1); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; })();
// 中文「M月D日」动态写法（消息文案里用，避免写死某一天的月日）
const __TOMORROW_CN__ = (() => { const d = new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate()+1); return `${d.getMonth()+1}月${d.getDate()}日`; })();
const __DAY_AFTER_CN__ = (() => { const d = new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate()+2); return `${d.getMonth()+1}月${d.getDate()}日`; })();

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-returndate-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');

test('确认返程日：纯日期回复不改出发日，按返程日压缩', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('我想去成都玩3天，今天出发');
  const prev = await run(`我${__TOMORROW_CN__}就得回去`);
  assert.equal(prev.workbench.startDate, __TODAY__);

  const r = await run(__TOMORROW_CN__);
  assert.equal(r.action, 'return_date_confirmed', '应识别为确认返程日');
  assert.equal(r.workbench.startDate, __TODAY__, '出发日不能被改');
  assert.equal(r.workbench.endDate, __TOMORROW__, '返程日应为确认的日期');
  assert.equal(r.workbench.days, 2);
  assert.match(r.reply, new RegExp(`返程日定为 ${__TOMORROW_CN__}`), '回复应说明确认结果');
});

test('防误伤：带问题的句子不算纯日期确认', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('我想去成都玩3天，今天出发');
  await run(`我${__TOMORROW_CN__}就得回去`);
  const r = await run(`${__TOMORROW_CN__}有什么安排`);
  assert.notEqual(r.action, 'return_date_confirmed', '不是纯日期，不该走确认分支');
});

test('防误伤：上一轮没问日期时，纯日期仍按新出发日处理', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('我想去成都玩3天');
  const r = await run(__TOMORROW_CN__);
  assert.notEqual(r.action, 'return_date_confirmed');
  assert.equal(r.workbench.startDate, __TOMORROW__, '无追问时应按新出发日（原行为）');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
