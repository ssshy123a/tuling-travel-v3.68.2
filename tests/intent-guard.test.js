// 意图守卫：规则命中 ≠ 意图成立
//
// 这个项目反复出现同一类缺陷：规则命中了一个关键词，但用户想做的不是那件事。
// 以前每发现一个就补一条正则，散落在 intent.js / agent.js / slots.js 五处。
// intent-guard.js 把它们收拢成一层：每个意图声明成立条件，不成立就降级。
//
// 这些用例覆盖的全部是历史上真实出过问题的说法。
const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('../server/intent-guard');

const { checkIntent, resolve } = guard;

function ctxOf(text, extra = {}) {
  return { text, raw: text, slots: {}, hasDraft: false, hasSavedTrip: false, ...extra };
}

test('票据：只提到「票」不算，必须有票据硬内容', () => {
  // 描述功能
  const a = resolve('ticket', ctxOf('帮我规划一下，也可以上传票务截图', { hasTicketContent: false }));
  assert.equal(a.intent, null);
  assert.match(a.rejected[0].reason, /上传功能/);

  // 问能力
  const b = resolve('ticket', ctxOf('能不能上传票截图', { hasTicketContent: false }));
  assert.equal(b.intent, null);

  // 真票据
  const c = resolve('ticket', ctxOf('G1012 11月30日 长沙到广州 08:30 二等座 314元', { hasTicketContent: true }));
  assert.equal(c.intent, 'ticket');
});

test('票据：订票退票不是解析票据', () => {
  const r = resolve('ticket', ctxOf('帮我订一张去北京的机票', { hasTicketContent: true }));
  assert.equal(r.intent, null);
  assert.match(r.rejected[0].reason, /订票|退票/);
});

test('票据：行程中断叙述不算票据', () => {
  const r = resolve('ticket', ctxOf('我走错飞机票了明天就得回去', {
    hasTicketContent: true,
    tripDisrupted: true,
  }));
  assert.equal(r.intent, null);
  assert.match(r.rejected[0].reason, /中断/);
});

test('取消保存：换目的地不是取消', () => {
  const r = resolve('cancel_save', ctxOf('算了还是去重庆吧'));
  assert.equal(r.intent, 'adjust_trip', '应降级为调整行程');

  const keep = resolve('cancel_save', ctxOf('算了不保存了'));
  assert.equal(keep.intent, 'cancel_save');
});

test('保存：明确否定不保存', () => {
  const r = resolve('save_trip', ctxOf('不用保存了'));
  assert.equal(r.intent, 'cancel_save');
});

test('规划：问已有行程不算新建', () => {
  const r = resolve('plan_trip', ctxOf('我的行程还在吗', { asksExistingTrip: true }));
  assert.equal(r.intent, 'view_trips');

  const ok = resolve('plan_trip', ctxOf('去成都玩3天'));
  assert.equal(ok.intent, 'plan_trip');
});

test('查看行程：必须有指代、询问语气或查看动词', () => {
  for (const t of ['行程还在吗', '我的行程呢', '我有哪些行程', '查看我的行程', '我的行程是什么']) {
    assert.equal(resolve('view_trips', ctxOf(t)).intent, 'view_trips', t);
  }
  // 没有指向已有行程的，不算查看
  const r = resolve('view_trips', ctxOf('行程怎么安排'));
  assert.equal(r.intent, 'plan_trip', '应降级为规划');
});

test('天气：雨天去哪玩属于攻略检索', () => {
  const r = resolve('query_weather', ctxOf('下雨天去哪玩'));
  assert.equal(r.intent, 'knowledge_search');
});

test('日历/提醒：没有行程时不成立', () => {
  assert.equal(resolve('calendar_export', ctxOf('导出日历')).intent, null);
  assert.equal(resolve('reminder', ctxOf('做个提醒')).intent, null);
  assert.equal(resolve('calendar_export', ctxOf('导出日历', { hasDraft: true })).intent, 'calendar_export');
  assert.equal(resolve('reminder', ctxOf('做个提醒', { hasSavedTrip: true })).intent, 'reminder');
});

test('无守卫的意图原样通过', () => {
  for (const intent of ['adjust_trip', 'generate_packing_list', 'chitchat', 'feedback', 'unknown']) {
    assert.equal(resolve(intent, ctxOf('随便说点什么')).intent, intent, intent);
  }
});

test('降级链不会死循环', () => {
  // plan_trip → view_trips → plan_trip 是环，必须能停下来
  const r = resolve('plan_trip', ctxOf('行程怎么安排', { asksExistingTrip: true }));
  assert.ok(r.intent === null || typeof r.intent === 'string');
  assert.ok(r.rejected.length <= 3, `降级次数 ${r.rejected.length}`);
});

test('守卫抛错不阻断主流程', () => {
  const broken = { ...ctxOf('x') };
  Object.defineProperty(broken, 'text', {
    get() { throw new Error('boom'); },
  });
  // view_trips 的守卫要读 ctx.text，会抛错 → 应按成立放行，并留痕
  const r = checkIntent('view_trips', broken);
  assert.equal(r.ok, true, '守卫出错应按成立放行');
  assert.ok(r.guardError, '应记录错误');
});

test('resolve 遇到守卫抛错也放行', () => {
  const broken = { ...ctxOf('x') };
  Object.defineProperty(broken, 'text', {
    get() { throw new Error('boom'); },
  });
  const r = resolve('view_trips', broken);
  assert.equal(r.intent, 'view_trips');
});

test('hasTicketContent 能认出各类票据特征', () => {
  const { hasTicketContent } = guard;
  const yes = [
    'G1012',
    'CA1234 航班',
    '11月30日 出发',
    '2026-12-25',
    '08:30 开',
    '长沙南到广州南',
    '二等座',
    '票价 314 元',
  ];
  for (const t of yes) assert.equal(hasTicketContent(t), true, t);

  const no = ['帮我规划一下行程', '我想去成都', '可以上传票务截图吗'];
  for (const t of no) assert.equal(hasTicketContent(t), false, t);
});
