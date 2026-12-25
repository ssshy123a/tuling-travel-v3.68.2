// 新行程改出发日后，旧的票绑定信息必须清空
//
// 真实截图：用票据建了 11-30 的高铁行程（G1012 08:30→11:05 二等座），
// 用户接着提新需求「成都5天、预算8000、今天出发」。出发日从 11-30 改成今天，
// 那张票显然作废，工作台却还挂着 G1012、08:30→11:05——
// 用户抱怨「有新行程后，出行方式依旧是之前行程的」。
//
// 规则：票是「某一天某一趟车」绑定的，改了出发日就作废；
// 连同交通方式一起清（用户需要重新说坐高铁还是飞机）；
// origin（出发地）和 people（人数）是"人"的属性，保留。
const test = require('node:test');
const assert = require('node:assert/strict');

// 动态日期基准：避免测试写死某一天，隔天跑就变红
const __TODAY__ = (() => { const d = new Date(); d.setHours(0,0,0,0); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; })();
const __TOMORROW__ = (() => { const d = new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate()+1); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; })();

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-newtrip-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const workbench = require('../server/workbench');
const agent = require('../server/agent');

test('改出发日 + 有票 → 票与交通清空，出发地/人数保留', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元');
  await run('我想去成都玩5天，预算8000');
  const r = await run('今天出发');

  assert.equal(r.workbench.startDate, __TODAY__, '出发日应改成今天');
  assert.equal(r.workbench.ticketCode, null, '旧车次应清空');
  assert.equal(r.workbench.departTime, null, '旧出发时刻应清空');
  assert.equal(r.workbench.arriveTime, null, '旧到达时刻应清空');
  assert.equal(r.workbench.seat, null, '旧座位应清空');
  assert.equal(r.workbench.transport, null, '旧交通方式应清空（新行程要重选）');
  // 人的属性保留
  assert.equal(r.workbench.origin, '长沙', '出发地应保留');
  assert.equal(r.workbench.days, 5, '天数应保留');
  assert.equal(r.workbench.budget, 8000, '预算应保留');
  // 回复应说明清理
  assert.match(r.reply, /清空|那趟票/, '回复应说明票信息被清空');
});

test('只改天数预算、不动出发日 → 票与交通保留（防误伤）', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元');
  const r = await run('我想去成都玩5天，预算8000');

  assert.equal(r.workbench.startDate, '2026-11-30', '出发日未变');
  assert.equal(r.workbench.ticketCode, 'G1012', '票应保留');
  assert.equal(r.workbench.transport, '高铁', '交通应保留');
  assert.equal(r.workbench.days, 5);
  assert.equal(r.workbench.budget, 8000);
});

test('无票时改出发日 → 正常修改，不误伤', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('我想去成都玩3天');
  await run('12月25日出发');
  const r = await run('改成12月28日出发');

  assert.equal(r.workbench.startDate, '2026-12-28');
  assert.equal(r.workbench.ticketCode, null);
});

test('applyPatch 单元：出发日变更且带票 → 清票字段与交通', () => {
  const draft = {
    destination: '成都', startDate: '2026-11-30', days: 2,
    ticketCode: 'G1012', departTime: '08:30', arriveTime: '11:05', seat: '二等座', ticketPrice: 314,
    transport: '高铁', origin: '长沙', people: 2, source: 'ticket',
  };
  const r = workbench.applyPatch(draft, { startDate: __TODAY__ }, { reason: '测试' });
  assert.equal(r.draft.ticketCode, null);
  assert.equal(r.draft.departTime, null);
  assert.equal(r.draft.arriveTime, null);
  assert.equal(r.draft.seat, null);
  assert.equal(r.draft.ticketPrice, null);
  assert.equal(r.draft.transport, null, '交通应清空');
  assert.equal(r.draft.source, 'chat');
  // 人的属性保留
  assert.equal(r.draft.origin, '长沙');
  assert.equal(r.draft.people, 2);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
