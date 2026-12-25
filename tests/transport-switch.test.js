// 换交通方式时，工作台要跟着变，旧交通工具的票信息要清掉
//
// 真实截图：用户说「我走错飞机票了明天就得回去」，回复里已经把这句话
// 当成"行程要调整"处理了，但工作台还挂着「交通：高铁 G1012，出发 08:30
// → 到达 11:05，二等座」——那是走错的高铁票，不该冒充飞机信息。
//
// 两个独立缺陷：
//   1) adjust_trip 重排分支不收集 transport，本轮解析出的「飞机」被丢掉；
//   2) 换交通方式后，旧那趟车绑定的票字段（车次/时刻/座位）没有失效。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-transport-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const workbench = require('../server/workbench');
const agent = require('../server/agent');
const slots = require('../server/slots');

test('走错飞机票：交通更新为飞机，旧高铁票信息清空（重排分支）', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('我想去成都玩5天，预算8000，喜欢美食，2个人');
  const withTicket = await run('G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元');
  assert.equal(withTicket.workbench.transport, '高铁');
  assert.equal(withTicket.workbench.ticketCode, 'G1012');

  const r = await run('我走错飞机票了明天就得回去');
  assert.equal(r.workbench.transport, '飞机', '交通方式应更新为飞机');
  assert.equal(r.workbench.ticketCode, null, '旧高铁车次应清空');
  assert.equal(r.workbench.departTime, null, '旧出发时刻应清空');
  assert.equal(r.workbench.arriveTime, null, '旧到达时刻应清空');
  assert.equal(r.workbench.seat, null, '旧座位应清空');
  // 与"人"绑定的信息不该被误清
  assert.equal(r.workbench.people, 2, '人数应保留');
  assert.equal(r.workbench.budget, 8000, '预算应保留');
  assert.equal(r.workbench.origin, '长沙', '出发地应保留');
  // 回复应说明交通变了
  assert.match(r.reply, /交通方式|飞机/, '回复应提到交通方式变更');
});

test('只换交通方式（单字段分支）也要清空旧票', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('我想去成都玩3天');
  await run('G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元');
  const r = await run('我改成飞机吧');
  assert.equal(r.workbench.transport, '飞机');
  assert.equal(r.workbench.ticketCode, null, '旧车次应清空');
  assert.equal(r.workbench.departTime, null);
  assert.equal(r.workbench.arriveTime, null);
});

test('applyPatch：换交通方式清票字段，但不清目的地派生数据', () => {
  const draft = {
    destination: '成都', days: 3, transport: '高铁',
    ticketCode: 'G1012', departTime: '08:30', arriveTime: '11:05', seat: '二等座',
    places: [{ name: '熊猫基地' }], weather: { temp: 8 }, itinerary: [{ day: 1 }],
    source: 'ticket',
  };
  const r = workbench.applyPatch(draft, { transport: '飞机' }, { reason: '测试' });
  assert.equal(r.draft.transport, '飞机');
  assert.equal(r.draft.ticketCode, null, '车次应清空');
  assert.equal(r.draft.departTime, null, '出发时刻应清空');
  assert.equal(r.draft.arriveTime, null, '到达时刻应清空');
  assert.equal(r.draft.seat, null, '座位应清空');
  assert.equal(r.draft.source, 'chat', '来源应从 ticket 改为 chat');
  // 换交通工具不影响去成都玩什么
  assert.equal(r.draft.destination, '成都');
  assert.equal(r.draft.places.length, 1, '景点不该被清掉');
  assert.ok(r.draft.weather, '天气不该被清掉');
});

test('换城市仍正常清理（防回归）', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  await run('G1012 11月30日 长沙到成都 08:30-11:05 二等座 314元');
  const r = await run('算了还是去重庆吧');
  assert.equal(r.workbench.destination, '重庆');
  assert.equal(r.workbench.transport, '高铁', '交通方式是偏好，换城市应保留');
  assert.equal(r.workbench.ticketCode, null, '车次应清空');
  assert.equal(r.workbench.origin, '长沙', '出发地应保留');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
