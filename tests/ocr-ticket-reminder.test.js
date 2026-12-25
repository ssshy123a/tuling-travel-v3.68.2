// P6：OCR 识别车票 → 写入当前会话当前行程/草稿的「行前提醒」，并保证会话隔离与去重。
// 测试隔离：临时 DATA_DIR/DB_PATH/ENV_PATH + USE_MOCK=1；OCR 使用 mock 文本（不调用真实付费 OCR）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-ocr-ticket-rem-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.PORT = '0';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';
process.env.OCR_MODE = 'windows';

const db = require('../server/db');
const ocr = require('../server/ocr');
const { createServer } = require('../server/index');

// mock OCR：忽略图片内容，按测试设置返回识别文本
let MOCK_OCR_TEXT = '';
ocr.recognizeAttachment = async () => ({
  ok: true, text: MOCK_OCR_TEXT, language: 'zh-Hans-CN', lines: [], engine: 'mock', error: '',
});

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

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* non-json */ }
  return { status: res.status, body: json, text };
}

async function uploadTicket(name, userId) {
  const r = await api('/api/attachments', {
    method: 'POST',
    body: { name, mime: 'image/png', base64: Buffer.from('fake-ticket-png').toString('base64'), userId },
  });
  assert.equal(r.status, 200, `上传 ${name} 应成功：${r.text.slice(0, 100)}`);
  return r.body.attachment.id;
}

async function planTrip(userId, message) {
  const r = await api('/api/chat', { method: 'POST', body: { message, userId } });
  assert.equal(r.status, 200);
  assert.ok(r.body.conversationId, '应创建会话');
  return r.body.conversationId;
}

function ticketReminderOf(wb) {
  return wb && wb.currentTrip && wb.currentTrip.reminder ? wb.currentTrip.reminder : null;
}

const TICKET_G1012 = [
  '中国铁路电子客票',
  '车次 G1012',
  '出发站 成都东站  到达站 重庆北站',
  '出发时间 2026年12月25日 08:30开',
  '席别 二等座  05车12A号',
  '票价 314元  检票口A12',
].join('\n');

test('P6 OCR：车票图片识别结果写入当前会话行前提醒，GET 工作台/刷新后仍在，原附件保留', async () => {
  const uid = 811;
  MOCK_OCR_TEXT = TICKET_G1012;
  const cid = await planTrip(uid, '我想去重庆玩3天，预算4000');
  const att = await uploadTicket('G1012-ticket.png', uid);

  const r = await api('/api/chat', {
    method: 'POST',
    body: { message: '帮我看看这张图片', attachments: [att], userId: uid, conversationId: cid },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.intent, 'ocr_recognition');
  assert.equal(r.body.action, 'ocr_ticket_linked');
  assert.match(r.body.reply, /G1012/, '回复应展示车票识别结果');
  assert.match(r.body.reply, /成都/, '回复应包含站名/城市');
  assert.match(r.body.reply, /2026-12-25/, '回复应包含出发日期');
  assert.match(r.body.reply, /行前提醒/, '回复应说明已写入行前提醒');

  // 聊天响应 workbench
  const rem = ticketReminderOf(r.body.workbench);
  assert.ok(rem, 'workbench 应返回 currentTrip.reminder');
  assert.equal(rem.tickets.length, 1, '行前提醒应包含 1 条车票提醒');
  const t = rem.tickets[0];
  assert.equal(t.code, 'G1012');
  assert.equal(t.from, '成都');
  assert.equal(t.to, '重庆');
  assert.equal(t.fromStation, '成都东站');
  assert.equal(t.toStation, '重庆北站');
  assert.equal(t.date, '2026-12-25');
  assert.equal(t.departTime, '08:30');
  assert.equal(t.seat, '05车12A号');
  assert.equal(t.seatClass, '二等座');
  assert.equal(t.price, 314);
  assert.equal(t.attachmentId, att, '提醒应记录来源附件 id');
  assert.equal(t.attachmentName, 'G1012-ticket.png', '提醒应记录来源附件名');
  assert.ok(rem.tips.some((tip) => /车票提醒/.test(tip) && /G1012/.test(tip) && /成都东站/.test(tip)
    && /重庆北站/.test(tip) && /2026-12-25/.test(tip) && /G1012-ticket\.png/.test(tip)),
  `提醒要点应含日期/车次/站名/来源附件：${JSON.stringify(rem.tips)}`);

  // GET 工作台（刷新/重取）持久化
  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.status, 200);
  const persisted = ticketReminderOf(wb.body);
  assert.equal(persisted.tickets.length, 1);
  assert.equal(persisted.tickets[0].code, 'G1012');
  assert.equal(persisted.tickets[0].attachmentId, att);
  assert.equal(wb.body.currentTrip.source, 'draft');
  assert.ok(persisted.tips.some((tip) => /G1012/.test(tip)));

  // 草稿保存了结构化提醒（会话级持久化）
  const state = await api(`/api/state?userId=${uid}&conversationId=${cid}`);
  assert.equal(state.status, 200);
  assert.ok(state.body.draft && Array.isArray(state.body.draft.ticketReminders), '草稿应保存 ticketReminders');
  assert.equal(state.body.draft.ticketReminders.length, 1);
  assert.equal(state.body.draft.ticketReminders[0].attachmentId, att);

  // 原附件不得被删除
  const list = await api(`/api/attachments?userId=${uid}`);
  assert.ok(list.body.attachments.some((x) => x.id === att), '识别车票不得删除原附件');
});

test('P6 会话隔离：同用户 A 的车票只进 A，B 上传不影响 A，切换/刷新不串', async () => {
  const uid = 812;
  MOCK_OCR_TEXT = TICKET_G1012;
  const cidA = await planTrip(uid, '我想去重庆玩3天，预算4000');
  const cidB = await planTrip(uid, '我想去西安玩2天，预算3000');

  const attA = await uploadTicket('A-ticket.png', uid);
  let r = await api('/api/chat', {
    method: 'POST', body: { message: '帮我看看这张图片', attachments: [attA], userId: uid, conversationId: cidA },
  });
  assert.equal(r.body.action, 'ocr_ticket_linked');

  // B 未上传前：没有 A 的车票
  let wbB = await api(`/api/workbench?userId=${uid}&conversationId=${cidB}`);
  assert.equal(ticketReminderOf(wbB.body).tickets.length, 0, 'B 不应出现 A 的车票提醒');
  assert.ok(!JSON.stringify(wbB.body.currentTrip).includes('G1012'), 'B 工作台不得串入 A 车票');
  assert.equal(wbB.body.currentTrip.destination, '西安');

  // B 上传另一张车票
  MOCK_OCR_TEXT = [
    '中国铁路电子客票',
    '车次 G2026',
    '出发站 西安北站  到达站 成都东站',
    '出发时间 2027年1月5日 09:10开',
    '席别 一等座  03车05F号',
    '票价 260元',
  ].join('\n');
  const attB = await uploadTicket('B-ticket.png', uid);
  r = await api('/api/chat', {
    method: 'POST', body: { message: '帮我看看这张图片', attachments: [attB], userId: uid, conversationId: cidB },
  });
  assert.equal(r.body.action, 'ocr_ticket_linked');

  // B 有 B 的，A 仍只有 A 的
  wbB = await api(`/api/workbench?userId=${uid}&conversationId=${cidB}`);
  const bTickets = ticketReminderOf(wbB.body).tickets;
  assert.equal(bTickets.length, 1);
  assert.equal(bTickets[0].code, 'G2026');
  assert.equal(bTickets[0].attachmentName, 'B-ticket.png');
  assert.ok(!JSON.stringify(wbB.body.currentTrip).includes('G1012'), 'B 不得出现 A 车票');

  const wbA = await api(`/api/workbench?userId=${uid}&conversationId=${cidA}`);
  const aTickets = ticketReminderOf(wbA.body).tickets;
  assert.equal(aTickets.length, 1, 'A 仍只有 1 条自己的车票');
  assert.equal(aTickets[0].code, 'G1012');
  assert.equal(aTickets[0].attachmentId, attA);
  assert.ok(!JSON.stringify(wbA.body.currentTrip).includes('G2026'), 'A 不得出现 B 车票');
  assert.equal(wbA.body.currentTrip.destination, '重庆', 'B 的票据不得改动 A 的草稿');

  // 再取一次（模拟刷新/切换）仍隔离
  const againA = await api(`/api/workbench?userId=${uid}&conversationId=${cidA}`);
  const againB = await api(`/api/workbench?userId=${uid}&conversationId=${cidB}`);
  assert.equal(ticketReminderOf(againA.body).tickets[0].code, 'G1012');
  assert.equal(ticketReminderOf(againB.body).tickets[0].code, 'G2026');
});

test('P6 无当前行程：明确提示先规划/选择行程，不写入任何草稿/提示，不污染全局记忆与其它会话', async () => {
  const uid = 813;
  MOCK_OCR_TEXT = TICKET_G1012;
  const att = await uploadTicket('no-trip-ticket.png', uid);

  const r = await api('/api/chat', {
    method: 'POST',
    body: { message: '帮我看看这张图片', attachments: [att], userId: uid },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.intent, 'ocr_recognition');
  assert.notEqual(r.body.action, 'ocr_ticket_linked', '无行程时不应标记为已写入提醒');
  assert.match(r.body.reply, /尚未|没有|先规划|先.*行程/, '应明确提示先规划/选择行程');
  assert.match(r.body.reply, /行前提醒/, '应说明未写入行前提醒');
  assert.match(r.body.reply, /G1012/, '仍应展示已识别的车票信息');

  const cid = r.body.conversationId;
  assert.ok(cid, '应创建会话');
  const rem = ticketReminderOf(r.body.workbench);
  assert.ok(rem, '空行程也应有 reminder 结构');
  assert.equal(rem.tickets.length, 0, '无行程不得写入车票提醒');

  const state = await api(`/api/state?userId=${uid}&conversationId=${cid}`);
  assert.equal(state.status, 200);
  assert.ok(!state.body.draft, '无行程会话不应被车票凭空创建草稿');
  assert.deepEqual(state.body.trips, [], '不应创建/污染已保存行程');

  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(wb.body.currentTrip.source, 'none');
  assert.equal(ticketReminderOf(wb.body).tickets.length, 0);

  // 不写全局长期记忆（不得出现车票目的地/交通）
  const mem = await api(`/api/memory?userId=${uid}`);
  const memText = JSON.stringify(mem.body);
  assert.ok(!/重庆/.test(memText), `无行程车票不应写入全局长期记忆：${memText.slice(0, 200)}`);
  assert.ok(!/成都/.test(memText), '无行程车票不应写入全局长期记忆');
  assert.ok(!/高铁/.test(memText), '无行程车票不应写入全局长期记忆');
});

test('P6 重复识别去重：同一附件重复识别 / 同张车票换附件再识别，均不重复添加提醒并明确提示', async () => {
  const uid = 814;
  MOCK_OCR_TEXT = TICKET_G1012;
  const cid = await planTrip(uid, '我想去重庆玩3天，预算4000');
  const att1 = await uploadTicket('ticket-first.png', uid);

  let r = await api('/api/chat', {
    method: 'POST', body: { message: '帮我看看这张图片', attachments: [att1], userId: uid, conversationId: cid },
  });
  assert.equal(r.body.action, 'ocr_ticket_linked');
  assert.equal(ticketReminderOf(r.body.workbench).tickets.length, 1);

  // 同一附件再识别一次
  r = await api('/api/chat', {
    method: 'POST', body: { message: '再帮我看看这张图片', attachments: [att1], userId: uid, conversationId: cid },
  });
  assert.equal(r.status, 200);
  assert.match(r.body.reply, /已在.*行前提醒|已存在|未重复添加/, '重复识别应明确提示已存在');
  assert.equal(ticketReminderOf(r.body.workbench).tickets.length, 1, '同一附件重复识别不得重复追加');
  let wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(ticketReminderOf(wb.body).tickets.length, 1);

  // 同一张车票（相同车次/日期/区间/时间）用另一个附件再识别
  const att2 = await uploadTicket('ticket-second.png', uid);
  r = await api('/api/chat', {
    method: 'POST', body: { message: '帮我看看这张图片', attachments: [att2], userId: uid, conversationId: cid },
  });
  assert.match(r.body.reply, /已在.*行前提醒|已存在|未重复添加/);
  assert.equal(ticketReminderOf(r.body.workbench).tickets.length, 1, '同一张车票不得重复添加');
  wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(ticketReminderOf(wb.body).tickets.length, 1);
});

test('P6 字段缺失：OCR 识别不到的字段留空并提示，不编造', async () => {
  const uid = 815;
  MOCK_OCR_TEXT = [
    '铁路电子客票',
    '车次 G1234',
    '出发站 成都东站  到达站 重庆北站',
    '席别 二等座  05车12A号',
  ].join('\n');
  const cid = await planTrip(uid, '我想去重庆玩2天，预算3000');
  const att = await uploadTicket('no-date-ticket.png', uid);
  const r = await api('/api/chat', {
    method: 'POST', body: { message: '帮我看看这张图片', attachments: [att], userId: uid, conversationId: cid },
  });
  assert.equal(r.status, 200);
  assert.match(r.body.reply, /未识别|留空/, '缺失字段应提示未识别/留空，不编造');
  const rem = ticketReminderOf(r.body.workbench);
  assert.equal(rem.tickets.length, 1);
  const t = rem.tickets[0];
  assert.equal(t.code, 'G1234');
  assert.equal(t.date, null, '无法识别的日期应留空（null），不得编造');
  assert.equal(t.departTime, null, '无法识别的出发时间应留空（null）');
  assert.equal(t.fromStation, '成都东站');
  assert.equal(t.toStation, '重庆北站');
  assert.match(rem.tips[0], /日期待定|日期未识别/, '提醒中日期缺失应明确标注待定/未识别');
});

test('P6 前端：行前提醒面板渲染车票提醒（含日期/车次/站名/来源附件）', async () => {
  const { createBrowserStub, installBrowserGlobals, loadFrontendModules } = require('./helpers/frontend-dom');
  const dom = createBrowserStub();
  const restore = installBrowserGlobals(dom, async () => ({
    ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{}', body: null,
  }));
  let mods;
  try {
    mods = await loadFrontendModules();
    mods.sidebar.renderSidebarReminder({
      currentTrip: {
        source: 'draft', destination: '重庆', days: 3,
        startDate: '2026-12-25', endDate: '2026-12-27',
        reminder: {
          countdownText: '还有 1 天出发', ready: true, packCount: 0, packGroups: [],
          tickets: [{
            code: 'G1012', fromStation: '成都东站', toStation: '重庆北站', date: '2026-12-25',
            departTime: '08:30', seatClass: '二等座', seat: '05车12A号', attachmentName: 'G1012-ticket.png',
          }],
          tips: ['车票提醒：2026-12-25 G1012 成都东站 → 重庆北站 08:30 开，二等座 05车12A号（来源：G1012-ticket.png）'],
        },
      },
    });
    const html = dom.document.getElementById('sidebar-reminder-box').innerHTML;
    assert.match(html, /车票提醒/);
    assert.match(html, /G1012/);
    assert.match(html, /成都东站/);
    assert.match(html, /重庆北站/);
    assert.match(html, /2026-12-25/);
    assert.match(html, /G1012-ticket\.png/);
  } finally {
    if (mods) mods.cleanup();
    restore();
  }
});

test('P6 中文文件名「车票」触发票据意图时仍按 OCR 规则写入会话提醒；无行程则不写草稿', async () => {
  // 真实用户常把附图命名为「车票.png」：组合消息含「车票」会先命中票据意图，
  // 此时同样必须按当前会话范围写入行前提醒，不能绕过隔离/去重。
  const uid = 816;
  MOCK_OCR_TEXT = TICKET_G1012;
  const cid = await planTrip(uid, '我想去重庆玩3天，预算4000');
  const att = await uploadTicket('我的车票.png', uid);
  const r = await api('/api/chat', {
    method: 'POST', body: { message: '帮我看看这张图片', attachments: [att], userId: uid, conversationId: cid },
  });
  assert.equal(r.status, 200);
  assert.match(r.body.reply, /G1012/);
  assert.match(r.body.reply, /行前提醒/);
  assert.notEqual(r.body.action, 'ocr_recognition', '有行程应按已联动处理');
  const rem = ticketReminderOf(r.body.workbench);
  assert.equal(rem.tickets.length, 1, '中文文件名同样应写入车票提醒');
  assert.equal(rem.tickets[0].code, 'G1012');
  assert.equal(rem.tickets[0].attachmentName, '我的车票.png');
  const wb = await api(`/api/workbench?userId=${uid}&conversationId=${cid}`);
  assert.equal(ticketReminderOf(wb.body).tickets.length, 1);

  // 另一用户无当前行程：中文文件名同样不得写草稿/提醒
  const uid2 = 817;
  const att2 = await uploadTicket('我的车票2.png', uid2);
  const r2 = await api('/api/chat', {
    method: 'POST', body: { message: '帮我看看这张图片', attachments: [att2], userId: uid2 },
  });
  assert.equal(r2.status, 200);
  assert.match(r2.body.reply, /尚未.*当前会话|未写入行前提醒/);
  assert.equal(ticketReminderOf(r2.body.workbench).tickets.length, 0);
  const st2 = await api(`/api/state?userId=${uid2}&conversationId=${r2.body.conversationId}`);
  assert.ok(!st2.body.draft, '无行程不得因车票图片创建草稿');
});
