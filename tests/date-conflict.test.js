// 返程日早于出发日的矛盾：不能编一个假行程
//
// 真实截图：原计划 12-20 出发去成都（5天），用户说「今天是13号，机票订错了，
// 后天就得回去」。后天=12-15，比出发日 12-20 还早——用户显然记错了什么。
//
// 旧行为：把「后天回去」当成出发日，和已有出发日冲突后，压成
// 「12-20 出发、12-20 结束」的 1 天假行程，还在回复里自相矛盾地说
// 「出发日比今天还晚，先按最短 1 天排」。用户看到的是一份根本不存在的行程。
//
// 正确行为：明确指出日期矛盾，请用户澄清，行程保持原样不动。
//
// 静态断言保留说明（分类：行为守护正则）：本文件唯一静态断言是提取 slots.js 的 RETURN_MARKER 正则源串，
// 直接对「回去/返程/出发」短语做正反匹配；原因：该正则是模块内部常量未导出，行为侧（agent 日期矛盾用例）
// 只覆盖部分短语，静态提取可逐条验证边界短语不误伤。日期断言全部改为相对今天动态生成，避免跨年失效。
// B4-T2 复核结论（2026-12-22）：仍保留例外。RETURN_MARKER 未导出；extractSlots 只能从带日期短语的
// endDate/explicitEnd 间接观察，像「就得回去」这类无日期边界短语无法通过公开行为区分；行为侧已有
// 日期矛盾用例（本文件下方 + date-conflict/agent 用例）。约束：若未来 slots.js 导出 RETURN_MARKER 或
// 提供可观察的返程分类 API，应改为行为测试；否则保留此例外并在治理文档登记。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-dateconflict-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');
const agent = require('../server/agent');

// 相对今天生成日期（不写死年份：写死 2026 会在跨年后变成过去日期，触发与本测试无关的过去日期规则）
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const cn = (d) => `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
const addDays = (base, n) => {
  const x = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  x.setDate(x.getDate() + n);
  return x;
};

test('RETURN_MARKER 能识别「回去」这类最常见的返程说法', () => {
  // 「回去」以前匹配不上（正则只认「回/回来/返程」），
  // 导致「后天就得回去」被当成出发日。
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'slots.js'), 'utf8');
  const m = src.match(/const RETURN_MARKER = \/(.+?)\/;/);
  assert.ok(m, '应能找到 RETURN_MARKER 定义');
  const re = new RegExp(m[1]);
  for (const phrase of ['后天就得回去', '明天回去', '12月15日回去', '就得回去']) {
    assert.equal(re.test(phrase), true, `应识别为返程：${phrase}`);
  }
  // 出发句不能被误判成返程
  for (const phrase of ['去成都', '我想去成都玩', '12月20日出发']) {
    assert.equal(re.test(phrase), false, `不该识别为返程：${phrase}`);
  }
});

test('矛盾日期：指出返程早于出发，行程保持原样', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  const today = new Date();
  const start = addDays(today, 20);      // 出发日：20 天后
  const stated = addDays(today, -7);     // 用户声称的「今天」：7 天前
  const back = addDays(stated, 2);       // 用户说的「后天回去」：早于出发日

  await run('我想去成都玩5天，预算8000');
  const before = await run(`${cn(start)}出发`);
  const r = await run(`今天是${cn(stated)}我机票订错了后天就得回去`);

  assert.equal(r.action, 'date_conflict', '应标记为日期矛盾');
  assert.equal(r.needClarify, true, '应要求澄清');
  // 行程不能被改成假的 1 天
  assert.equal(r.workbench.days, before.workbench.days, '天数应保持 5 天，不能压成 1 天');
  assert.equal(r.workbench.startDate, ymd(start), '出发日不应改变');
  // 回复要点明矛盾
  assert.match(r.reply, /返程比出发还早|日期对不上/, '应指出日期矛盾');
  assert.match(r.reply, new RegExp(ymd(back)), '应说出用户要返回的那天');
  // 不能出现假的 1 天行程
  assert.doesNotMatch(r.reply, /共 1 天/, '不能生成假的 1 天行程');
});

test('用户声明的今天优先于系统今天算相对日期', async () => {
  // 用户说「今天是 X」，后天应是 X+2，而不是系统今天+2
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  const today = new Date();
  const stated = addDays(today, -7);
  const start = addDays(today, 20);
  const backByStated = addDays(stated, 2);
  const backBySystem = addDays(today, 2);

  await run('我想去成都玩5天');
  await run(`${cn(start)}出发`);
  const r = await run(`今天是${cn(stated)}，后天就得回去`);

  assert.equal(r.action, 'date_conflict');
  // 回复里应出现用户口径的后天，而不是系统口径的后天
  assert.match(r.reply, new RegExp(ymd(backByStated)), '应按用户说的今天算后天');
  assert.doesNotMatch(r.reply, new RegExp(ymd(backBySystem)), '不该用系统今天算');
});

test('正常提前返程不被误伤（返程日晚于出发日）', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };

  // 用相对日期：后天出发、明天回去会矛盾，所以这里换成"今天出发、明天回去"，
  // 返程（明天）晚于出发（今天），属于正常压缩，不该判成日期矛盾。
  // 原写法把出发日写死成 12月13日，隔天跑就成了过去日期，必然触发矛盾。
  await run('我想去成都玩5天');
  await run('今天出发');
  const r = await run('明天就得回去');

  assert.equal(r.action, 'adjust_applied', '正常提前返程仍应执行');
  assert.equal(r.workbench.days, 2, '今天出发、明天回 = 2天');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
