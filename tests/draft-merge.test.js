// 草稿增量合并：工作台必须跟随对话变化，且不能丢信息
//
// 这些用例对应真实复现过的缺陷：
//   「算了，还是去西安吧」把预算清空、「我坐高铁」落进 unknown 什么都没写、
//   「我们是2个人」人数从没进过草稿、「从北京出发」把出发地当成目的地。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-merge-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const workbench = require('../server/workbench');
const slots = require('../server/slots');

const TODAY = new Date('2026-12-12');

test('局部补充只覆盖说到的字段，其余保留', () => {
  const draft = {
    destination: '杭州', days: 3, budget: 3000, startDate: '2026-12-19', endDate: '2026-12-21',
    preferences: ['不早起'], itinerary: [{ day: 1, items: [{ name: '西湖' }] }],
  };
  const r = workbench.applyPatch(draft, { transport: '飞机' });
  assert.equal(r.draft.transport, '飞机');
  // 关键：其它字段一个都不能丢
  assert.equal(r.draft.destination, '杭州');
  assert.equal(r.draft.days, 3);
  assert.equal(r.draft.budget, 3000);
  assert.equal(r.draft.startDate, '2026-12-19');
  assert.deepEqual(r.draft.preferences, ['不早起']);
  assert.equal(r.draft.itinerary.length, 1);
  assert.equal(r.changed.length, 0);
  assert.deepEqual(r.added, ['交通：飞机']);
});

test('改目的地保留预算、天数、交通与日程', () => {
  const draft = {
    destination: '杭州', days: 3, budget: 3000, transport: '飞机', people: 2,
    startDate: '2026-12-19', itinerary: [{ day: 1, items: [{ name: '西湖' }] }],
  };
  const r = workbench.applyPatch(draft, { destination: '西安' });
  assert.equal(r.draft.destination, '西安');
  assert.equal(r.draft.budget, 3000, '预算不能因为换城市被清空');
  assert.equal(r.draft.days, 3);
  assert.equal(r.draft.transport, '飞机');
  assert.equal(r.draft.people, 2);
  assert.ok(r.changed.some((c) => c.includes('目的地')), '应记录目的地变更');
});

test('出发地写入 origin，不会覆盖 destination', () => {
  const draft = { destination: '成都', days: 4 };
  const r = workbench.applyPatch(draft, { origin: '北京' });
  assert.equal(r.draft.origin, '北京');
  assert.equal(r.draft.destination, '成都', '出发地不能顶掉目的地');
});

test('人数是独立字段，能写进草稿与摘要', () => {
  const draft = { destination: '厦门', days: 5 };
  const r = workbench.applyPatch(draft, { people: 2 });
  assert.equal(r.draft.people, 2);
  const s = workbench.summary(r.draft, {});
  assert.equal(s.people, 2, '摘要必须暴露 people，否则前端看不到');
});

test('偏好按集合合并，重复不叠加', () => {
  const draft = { destination: '厦门', days: 5, preferences: ['不早起'] };
  const r1 = workbench.applyPatch(draft, { preferences: ['偏好拍照'] });
  assert.deepEqual(r1.draft.preferences, ['不早起', '偏好拍照']);
  const r2 = workbench.applyPatch(r1.draft, { preferences: ['偏好拍照'] });
  assert.deepEqual(r2.draft.preferences, ['不早起', '偏好拍照'], '重复偏好不应重复追加');
});

test('可以取消已有偏好', () => {
  const draft = { destination: '厦门', preferences: ['不早起', '偏好拍照'] };
  const r = workbench.applyPatch(draft, { removePreferences: ['不早起'] });
  assert.deepEqual(r.draft.preferences, ['偏好拍照']);
  assert.ok(r.changed.some((c) => c.includes('移除偏好')));
});

test('没有任何变化时 kept=true，不产生假的变更记录', () => {
  const draft = { destination: '杭州', days: 3, transport: '飞机' };
  const r = workbench.applyPatch(draft, { transport: '飞机' });
  assert.equal(r.kept, true);
  assert.equal(r.draft.lastChange, undefined);
});

test('合并后日期口径仍自洽（endDate 跟随天数）', () => {
  const draft = { destination: '杭州', days: 3, startDate: '2026-12-19', endDate: '2026-12-21' };
  const r = workbench.applyPatch(draft, { days: 5 });
  assert.equal(r.draft.days, 5);
  assert.equal(r.draft.endDate, '2026-12-23');
});

test('城市名在合并时统一清洗', () => {
  const r = workbench.applyPatch(null, { destination: '成都东', origin: '上海虹桥' });
  assert.equal(r.draft.destination, '成都');
  assert.equal(r.draft.origin, '上海虹桥');
});

test('extractPatch 只返回本轮真正说到的字段', () => {
  const p = slots.extractPatch('我坐飞机去', TODAY);
  assert.equal(p.transport, '飞机');
  assert.equal(p.destination, undefined, '不应凭空产生目的地');
  assert.equal(p.days, undefined);
  assert.equal(p.budget, undefined);
});

test('extractPatch 识别人数与出发地', () => {
  const p1 = slots.extractPatch('我们是2个人', TODAY);
  assert.equal(p1.people, 2);
  const p2 = slots.extractPatch('从北京出发', TODAY);
  assert.equal(p2.origin, '北京');
  assert.equal(p2.destination, undefined, '出发地不是目的地');
});

test('extractPatch 识别目的地变更', () => {
  for (const text of ['改去西安', '换成成都吧', '算了，还是去西安吧', '不去杭州了，改去西安']) {
    const p = slots.extractPatch(text, TODAY);
    assert.ok(p.destination, `${text} 应识别出目的地变更`);
  }
});

test('hasDraftableInfo 区分“有信息可写”与“纯提问”', () => {
  assert.equal(workbench.hasDraftableInfo({ transport: '飞机' }), true);
  assert.equal(workbench.hasDraftableInfo({ people: 2 }), true);
  assert.equal(workbench.hasDraftableInfo({ preferences: ['偏好拍照'] }), true);
  assert.equal(workbench.hasDraftableInfo({}), false);
  assert.equal(workbench.hasDraftableInfo({ timeWindows: [] }), false);
});

test('工作台摘要带出本次变更，前端可提示“刚改了什么”', () => {
  const draft = { destination: '杭州', days: 3, budget: 3000 };
  const r = workbench.applyPatch(draft, { budget: 5000 });
  const s = workbench.summary(r.draft, {});
  assert.ok(s.lastChange, '摘要应包含 lastChange');
  assert.ok(s.lastChange.changed.some((c) => c.includes('预算')), JSON.stringify(s.lastChange));
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
