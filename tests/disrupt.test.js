// 行程中断/提前返程：不能被误判成票据解析
//
// 对应真实缺陷：用户说「我走错飞机票了明天就得回去」，
// 系统回了「这段文字里没有识别出车次/航班、日期或站点…」——答非所问。
// 根因：句子里含“机票”，触发了票据意图；而真正的语义是“要改行程”。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-disrupt-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const intent = require('../server/intent');
const slots = require('../server/slots');

const TODAY = new Date(2026, 11, 12);

// 已有行程时，这些都应判为 adjust_trip
const DISRUPT_CASES = [
  '我走错飞机票了明天就得回去',
  '我改签了明天就得回去',
  '我买错票了，明天就得回去',
  '行程要提前结束，明天就得回去',
  '我明天就得回去',
  '明天就得回去了',
  '临时有事得提前回去',
];

test('行程中断/提前返程判为 adjust_trip，不走票据解析', async () => {
  for (const text of DISRUPT_CASES) {
    const r = await intent.recognize(text, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, 'adjust_trip', `${text} → ${r.intent} (${r.source})`);
  }
});

test('票据原句仍然正常走规划/解析，不被中断规则吃掉', async () => {
  const ticketTexts = [
    'G1012 11月30日 长沙到广州 08:30-11:05 二等座 314元',
    'D2286 12月25日 上海虹桥到杭州东 09:15-10:05',
    '我的航班是CA1234，12月25日北京到成都',
  ];
  for (const text of ticketTexts) {
    const r = await intent.recognize(text, { hasDraft: true, useLlm: false });
    assert.notEqual(r.intent, 'adjust_trip', `${text} 不应被判成行程变更，实际 ${r.intent}`);
  }
});

test('单纯问退票/改签费用不算行程变更', async () => {
  const r = await intent.recognize('改签费用怎么算', { hasDraft: true, useLlm: false });
  assert.notEqual(r.source, 'disrupt-rule', '费用咨询不是行程变更');
});

test('没有草稿时中断规则不生效（保持原有行为）', async () => {
  const r = await intent.recognize('我走错飞机票了明天就得回去', { hasDraft: false, useLlm: false });
  assert.notEqual(r.source, 'disrupt-rule');
});

test('「改签了明天就得回去」不会造出假城市', () => {
  const s = slots.extractSlots('我改签了明天就得回去', TODAY);
  assert.equal(s.destination, null, `实际 ${JSON.stringify(s.destination)}`);
});

test('正常目的地表达不受影响', () => {
  const cases = [
    ['明天去成都', '成都'],
    ['12月25日去北京玩3天', '北京'],
    ['从上海飞成都', '成都'],
    ['改去西安吧', '西安'],
    ['我想去韶关三天，预算八千', '韶关'],
    ['我要去惠州三天，预算八千', '惠州'],
    ['打算去深圳三天，预算八千', '深圳'],
    ['我想去喀什玩三天', '喀什'],
  ];
  for (const [text, want] of cases) {
    const s = slots.extractSlots(text, TODAY);
    assert.equal(s.destination, want, `${text} → ${s.destination}`);
  }
});

test('意愿前缀兜底不会把泛指或返程短语当成目的地', () => {
  for (const text of [
    '我想去一个地方玩三天',
    '我想去这个地方玩三天',
    '我想去那里玩三天',
    '我想要回去三天',
    '我改签了明天就得回去',
  ]) {
    assert.equal(slots.extractCity(text), null, `${text} → ${slots.extractCity(text)}`);
  }
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
