// 票据意图边界：提到「票」≠ 要解析票据
//
// 对应真实缺陷：用户说「我想去旅行，帮我规划一下（可以说目的地、天数，也可以上传票务截图）」
// 系统却回「这段文字里没有识别出车次/航班、日期或站点，请把车票或机票短信原文整段粘贴进来」。
//
// 根因：票据规则的 pattern 里有裸「票据/车票/机票」，命中即走票据解析，
// 不管句子里到底有没有票据内容。用户只是在描述功能/问能力。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-ticket-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');

/** 走完整链路拿意图，与真实用户点击发送等价 */
async function intentOf(message) {
  const r = await agent.handleChat(message, 1, null, {});
  return r.intent;
}

test('描述功能时提到票据，不该走票据解析', async () => {
  const cases = [
    '我想去旅行，帮我规划一下（可以说目的地、天数，也可以上传票务截图）',
    '我想去旅行，帮我规划一下，也可以上传票据截图',
    '我想去旅行，帮我规划一下，也可以上传车票',
    '我想去旅行，帮我规划一下，也可以传机票截图',
    '帮我规划行程，支持上传票据',
  ];
  for (const text of cases) {
    const intent = await intentOf(text);
    assert.notEqual(intent, 'ticket', `${text} → ${intent}`);
  }
});

test('描述功能时提到票据，应落到规划意图', async () => {
  const r = await agent.handleChat('我想去旅行，帮我规划一下，也可以上传票据截图', 1, null, {});
  assert.equal(r.intent, 'plan_trip');
  // 回复里不该出现“请把车票或机票短信原文整段粘贴进来”
  assert.ok(!/请把车票或机票短信原文/.test(r.reply || ''), r.reply);
});

test('询问是否支持票据识别，不该走票据解析', async () => {
  for (const text of ['这个app能解析票据吗', '你能识别车票吗', '支持上传机票截图吗']) {
    const intent = await intentOf(text);
    assert.notEqual(intent, 'ticket', `${text} → ${intent}`);
  }
});

test('真实票据内容仍然走票据解析', async () => {
  const cases = [
    'G1012 11月30日 长沙到广州 08:30-11:05 二等座 314元',
    '帮我看看这张机票 CA1234 12月25日 北京到成都 09:00 起飞 经济舱 1280元',
    'D2288 12-25 上海虹桥到杭州东 14:30 二等座 73元',
    '我的车票信息：K1234 北京西到西安 2026-12-25 20:15 硬卧 320元',
    '航班号 MU5678 12月25日 上海浦东到成都天府 10:30 公务舱 2300元',
  ];
  for (const text of cases) {
    const intent = await intentOf(text);
    assert.equal(intent, 'ticket', `${text} → ${intent}`);
  }
});

test('订票/退票/改签仍不走票据解析', async () => {
  for (const text of ['帮我订一张明天去长沙的票', '退票要多少钱', '改签费用怎么算']) {
    const intent = await intentOf(text);
    assert.notEqual(intent, 'ticket', `${text} → ${intent}`);
  }
});

test('行程中断叙述仍不走票据解析', async () => {
  // 行程中断规则要求已有草稿（没有行程就谈不上“提前回去”），
  // 所以先建一个行程，再说这句话。
  const first = await agent.handleChat('去北京玩7天', 1, null, {});
  const r = await agent.handleChat('我走错飞机票了明天就得回去', 1, first.conversationId, {});
  assert.equal(r.intent, 'adjust_trip');
  assert.notEqual(r.action, 'ticket_needs_text');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
