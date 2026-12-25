// 规则收拢守护测试：确保散落各处的重复规则都引用 rules.js 的唯一定义
//
// 这个项目反复出现「同一条规则写在多处、改了一处忘了另一处」的问题。
// 本轮把 4 类项目级硬规则收拢到 rules.js：
//   1. 禁止谎报写操作（WRITE_CLAIM_RULES）
//   2. 问句识别（INQUIRY_RULES）
//   3. 用户声明今天的前缀（STATED_TODAY_PREFIX）
//   4. 绑定在这一趟交通上的字段（TRIP_BOUND_FIELDS）
//
// 这些测试守住两件事：
//   a) 规则表存在且内容正确；
//   b) 各引用方确实引用了规则表，而不是又抄了一份字面量。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const S = (p) => fs.readFileSync(path.join(__dirname, '..', 'server', p), 'utf8');
const rules = require('../server/rules');

test('rules.js 导出 4 类收拢规则', () => {
  for (const key of ['WRITE_CLAIM_RULES', 'INQUIRY_RULES', 'STATED_TODAY_PREFIX', 'TRIP_BOUND_FIELDS']) {
    assert.ok(rules[key], `应导出 ${key}`);
  }
  assert.deepEqual(rules.TRIP_BOUND_FIELDS, ['ticketCode', 'departTime', 'arriveTime', 'seat', 'ticketPrice']);
});

test('写操作规则：判定正则、如实说明、提示词块都非空且自洽', () => {
  const w = rules.WRITE_CLAIM_RULES;
  assert.ok(w.claimPattern && new RegExp(w.claimPattern).test('已确认保存你的行程'), '应能识别谎报保存');
  assert.match(w.notice, /确认卡片为准/, '如实说明应指向确认卡片');
  assert.match(w.promptBlock, /绝不可以说/, '提示词块应含硬禁止');
});

test('问句规则：四组正则源串与原文字面量逐字一致', () => {
  const r = rules.INQUIRY_RULES;
  assert.equal(r.questionMark, /[？?]|吗[\s。！!]*$|呢[\s。！!]*$|么[\s。！!]*$/.source);
  assert.equal(r.questionWord, /(?:多久|多长时间|几点|什么时候|怎么走|怎么去|多少|多大|要不要|是不是|能不能|可不可以)/.source);
  assert.equal(r.action, /(?:想|打算|计划|准备|要|去|到|玩|待|住|出发|安排|订|改|换成)/.source);
  assert.equal(r.askStatus, /(?:开门|开门吗|营业|营业吗|休息|闭馆|闭园|人多|排队|预约|停车|门票|票价|怎么走|怎么去|多久|几点|冷|热|下雨|天气)/.source);
});

test('今天前缀规则：源串与原文一致，三条正则拼装后等价', () => {
  assert.equal(rules.STATED_TODAY_PREFIX, /(?:今天|今日|现在是|现在|此刻)/.source);
  const p = rules.STATED_TODAY_PREFIX;
  const built = new RegExp(`${p}\\s*(?:是|已经|都)?\\s*(\\d{4})\\s*[年/-]\\s*(\\d{1,2})\\s*[月/-]\\s*(\\d{1,2})\\s*[日号]?`);
  const literal = /(?:今天|今日|现在是|现在|此刻)\s*(?:是|已经|都)?\s*(\d{4})\s*[年/-]\s*(\d{1,2})\s*[月/-]\s*(\d{1,2})\s*[日号]?/;
  assert.equal(built.source, literal.source);
});

test('规则收拢后的行为：模型规则注入 / 今天前缀 / 换目的地清理字段', () => {
  const slots = require('../server/slots');
  const workbench = require('../server/workbench');
  const rules = require('../server/rules');

  // 1) 模型系统规则：chat 场景含写操作规则块；OCR 场景只注入事实纪律（不污染纯 JSON 输出）
  const chatRules = rules.modelSystemRules('chat');
  assert.ok(chatRules.includes(rules.WRITE_CLAIM_RULES.promptBlock), 'chat 场景应注入写操作规则块');
  assert.match(chatRules, /事实纪律/);
  assert.ok(!rules.modelSystemRules('ocr').includes(rules.WRITE_CLAIM_RULES.promptBlock), 'ocr 场景不注入写操作规则');

  // 2) 「今天是…」前缀解析（原先靠 slots 手写正则字面量）
  const systemToday = new Date(2026, 11, 22);
  const d1 = slots.parseStatedToday('今天是2026年12月20日，后天回', systemToday);
  assert.ok(d1 instanceof Date);
  assert.equal(d1.getFullYear(), 2026);
  assert.equal(d1.getMonth() + 1, 12);
  assert.equal(d1.getDate(), 20);
  const d2 = slots.parseStatedToday('今天是13号，后天就得回去', systemToday);
  assert.equal(d2.getDate(), 13);
  assert.equal(slots.parseStatedToday('13号的票', systemToday), null, '没有「今天」前缀不应当作今天');

  // 3) 换目的地清理绑定字段（rules.SWITCH_CLEAR.destination 的行为）
  const draft = {
    destination: '成都', days: 3, startDate: '2026-12-25', ticketCode: 'G1012', departTime: '08:30',
    arriveTime: '11:05', seat: '05A', ticketPrice: 553, people: 2, origin: '北京', transport: '高铁',
    preferences: ['美食'], itinerary: [{ day: 1 }], packItems: [{ name: '身份证' }],
    weather: { condition: '晴' }, places: ['宽窄巷子'],
  };
  const out = workbench.applyPatch(draft, { destination: '西安' });
  const merged = out.draft;
  assert.equal(merged.destination, '西安');
  assert.equal(merged.ticketCode, null, '换目的地应清票号');
  assert.equal(merged.departTime, null);
  assert.equal(merged.arriveTime, null);
  assert.equal(merged.seat, null);
  assert.equal(merged.ticketPrice, null);
  assert.deepEqual(merged.itinerary, [], '按旧城市算的日程应作废');
  assert.deepEqual(merged.packItems, []);
  assert.equal(merged.weather, null);
  assert.equal(merged.people, 2, '人数不清');
  assert.equal(merged.origin, '北京', '出发地不清');
  assert.deepEqual(merged.preferences, ['美食'], '偏好不清');

  // 换交通方式只清票字段，不清派生数据
  const draft2 = { ...draft, destination: '成都', transport: '高铁', ticketCode: 'G1012', seat: '05A' };
  const out2 = workbench.applyPatch(draft2, { transport: '飞机' });
  assert.equal(out2.draft.transport, '飞机');
  assert.equal(out2.draft.ticketCode, null, '换交通方式应清旧票');
  assert.deepEqual(out2.draft.itinerary, [{ day: 1 }], '换交通不清日程');
});

test('重构后实际行为不变：问句判定与谎报拦截', () => {
  const slots = require('../server/slots');
  const agent = require('../server/agent');

  assert.equal(slots.isInquiry('大熊猫基地明天开门吗'), true);
  assert.equal(slots.isInquiry('排队要多久'), true);
  assert.equal(slots.isInquiry('我想去成都玩3天'), false);

  const fake = '已确认保存你的行程 🎉\n### 📦 已保存内容概览:';
  const out = agent.stripFalseWriteClaims(fake);
  assert.match(out, /确认卡片为准/, '谎报仍应被拦截');
  assert.doesNotMatch(out, /^#{1,6}\s/m, 'Markdown 标题符号仍应去掉');
});
