// 运行日志回归：行李确认/检查清单消息被误判为票据（ticket），
// 触发 ticket.parse 并把已有 5 天草稿改成 2 天。
// 对应日志：messages 289/291/293/295、tool_calls 210-213、memory_events 21-24。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-log-ticket-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const db = require('../server/db');
const guard = require('../server/intent-guard');
const intent = require('../server/intent');
const workbench = require('../server/workbench');

const CHECK_MSG = '请检查行李清单：带好身份证、车票信息、手机充电器及保暖衣物，准备前往成都（12月26日出发，5天行程）';
const CONFIRM_MSG = '请确认已带好身份证、车票信息、手机充电器及保暖衣物，准备前往成都（12月26日出发，5天行程）';
const CONFIRM_2D_MSG = '请确认已带好身份证、车票信息、手机充电器及保暖衣物，准备前往成都（12月26日出发，2天行程）';

test('行李确认/清单消息里的日期和“车票信息”不算票据证据', () => {
  for (const msg of [CHECK_MSG, CONFIRM_MSG, CONFIRM_2D_MSG]) {
    assert.equal(guard.hasTicketContent(msg), false, msg);
  }
  // 真票据仍要识别
  assert.equal(guard.hasTicketContent('G1012 11月30日 长沙到广州 08:30 二等座 314元'), true);
  assert.equal(guard.hasTicketContent('11月30日 出发'), true);
});

test('行李确认/清单消息识别为行李清单，不是票据', async () => {
  for (const msg of [CHECK_MSG, CONFIRM_MSG, CONFIRM_2D_MSG]) {
    const r = await intent.recognize(msg, { hasDraft: true, useLlm: false });
    assert.notEqual(r.intent, 'ticket', msg);
    assert.equal(r.intent, 'generate_packing_list', `${msg} → ${r.intent}`);
  }
});

test('已有 5 天行程收到行李确认消息：不调用 ticket.parse、不改 2 天、不写票据记忆', async () => {
  let cid = null;
  const run = async (m) => {
    const r = await agent.handleChat(m, 1, cid, {});
    if (r.conversationId) cid = r.conversationId;
    return r;
  };
  await run('我要去成都');
  await run('五天');
  await run('后天出发');
  let r = await run('帮我列个行李清单');
  const before = {
    days: r.workbench.days,
    startDate: r.workbench.startDate,
    endDate: r.workbench.endDate,
  };
  assert.equal(before.days, 5, '前置行程应为 5 天');

  r = await run(CHECK_MSG);
  assert.notEqual(r.intent, 'ticket', '清单消息不能判成票据');
  assert.notEqual(r.action, 'ticket_linked');
  assert.equal(r.workbench.days, 5, '天数不能被改成 2');
  assert.equal(r.workbench.startDate, before.startDate);
  assert.equal(r.workbench.endDate, before.endDate);

  r = await run(CONFIRM_MSG);
  assert.notEqual(r.intent, 'ticket');
  assert.notEqual(r.action, 'ticket_linked');
  assert.equal(r.workbench.days, 5);
  assert.equal(r.workbench.endDate, before.endDate);

  const ticketCalls = db.all("SELECT id FROM tool_calls WHERE tool_name = 'ticket.parse'");
  assert.equal(ticketCalls.length, 0, '不应触发 ticket.parse');
  const linkEvents = db.all("SELECT id FROM memory_events WHERE type = 'workbench_link'");
  assert.equal(linkEvents.length, 0, '不应写入票据联动记忆');
  const remembered = db.all('SELECT id FROM user_memory');
  assert.equal(remembered.length, 0, '不应写入目的地/交通偏好');
});

test('已有草稿时弱解析票据不覆盖原天数，并重算自洽日期区间', () => {
  // 对应日志中的误解析结果：只有目的地/日期，code/departTime/seat/price 全为空
  const weakTicket = { parsed: true, type: '车票', destination: '广州', date: '2026-12-12' };
  const fresh = workbench.ticketToDraft(weakTicket);
  assert.equal(fresh.days, 2, '新草稿默认 2 天');
  assert.equal(fresh.endDate, '2026-12-13');

  const kept = workbench.ticketToDraft(weakTicket, { days: 5 });
  assert.equal(kept.days, 5, '已有 5 天草稿不能缩成 2 天');
  assert.equal(kept.startDate, '2026-12-12');
  assert.equal(kept.endDate, '2026-12-16');
  assert.equal(kept.dateRange, '2026-12-12 至 2026-12-16');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* Windows 下 sqlite 句柄可能未释放 */ }
});