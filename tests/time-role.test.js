// 时段角色识别：分清「出发时间」与「游玩时间」
//
// 对应真实复现过的缺陷：
//   「早上8点出发，下午3点到」两个都记成无差别 point、都挂今天；
//   「第一天上午9点去宽窄巷子」游玩时间挂到今天而不是行程首日；
//   说出发时刻后 departTime 一直是 null；
//   「上午逛博物馆，下午逛街」只识别到第一个粗粒度时段。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-timerole-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');
const workbench = require('../server/workbench');

const SAT = new Date(2026, 11, 12); // 2026-12-12 周六
const TRIP = '2026-12-25';           // 行程首日

const rolesOf = (text, opts = {}) => slots.extractTimeWindows(text, SAT, opts);

// ---------- 角色识别 ----------

test('出发时间与到达时间分开识别', () => {
  const w = rolesOf('早上8点出发，下午3点到');
  assert.equal(w.length, 2);
  assert.equal(w[0].time, '08:00');
  assert.equal(w[0].role, 'depart');
  assert.equal(w[1].time, '15:00');
  assert.equal(w[1].role, 'arrive');
});

test('游玩时间不会被误判成出发', () => {
  const w = rolesOf('第一天上午9点去宽窄巷子，下午3点去熊猫基地');
  assert.equal(w.length, 2);
  for (const item of w) {
    assert.equal(item.role, 'visit', `${item.time} 应是游玩，实际 ${item.role}`);
  }
});

test('用餐与入住各自独立成角色', () => {
  const meal = rolesOf('中午12点吃午饭');
  assert.equal(meal[0].role, 'meal');
  const checkin = rolesOf('下午3点入住酒店');
  assert.equal(checkin[0].role, 'checkin');
});

test('交通语境下时刻归为出发，不算游玩', () => {
  const w = rolesOf('买下午3点的高铁票');
  assert.equal(w[0].role, 'depart', `实际 ${w[0].role}`);
  const g = rolesOf('G1234 12月25日 08:30 出发 11:00 到达');
  assert.equal(g[0].role, 'depart');
  assert.equal(g[1].role, 'arrive');
});

// ---------- 多时段不再丢失 ----------

test('多个粗粒度时段全部保留', () => {
  const w = rolesOf('上午逛博物馆，下午逛街');
  const parts = w.filter((x) => x.kind === 'part').map((x) => x.dayPart);
  assert.deepEqual(parts, ['上午', '下午'], `实际 ${JSON.stringify(parts)}`);
});

test('三个粗粒度时段也能全部保留', () => {
  const w = rolesOf('早上去西湖，中午吃饭，下午灵隐寺');
  const parts = w.filter((x) => x.kind === 'part').map((x) => x.dayPart);
  assert.deepEqual(parts, ['早上', '中午', '下午']);
});

// ---------- 日期归属 ----------

test('「第一天」的时段挂到行程首日，不是今天', () => {
  const w = rolesOf('第一天上午9点去宽窄巷子', { tripStartDate: TRIP });
  assert.equal(w[0].date, TRIP, `实际 ${w[0].date}`);
  assert.equal(w[0].dayIndex, 1);
});

test('第二天挂到行程次日', () => {
  const w = rolesOf('第二天下午3点去熊猫基地', { tripStartDate: TRIP });
  assert.equal(w[0].date, '2026-12-26');
});

test('同句多个时刻共享「第N天」归属', () => {
  const w = rolesOf('第一天上午9点去宽窄巷子，下午3点去熊猫基地', { tripStartDate: TRIP });
  assert.equal(w[0].date, TRIP);
  assert.equal(w[1].date, TRIP, '同句第二个时段也应归到第一天');
});

test('「第二天」只影响其后的时段，不回溯前面的出发时间', () => {
  const w = rolesOf('晚上8点的飞机，第二天早上9点开始玩', { tripStartDate: TRIP });
  assert.equal(w[0].role, 'depart');
  assert.equal(w[0].date, TRIP, '出发当晚仍是首日');
  assert.equal(w[1].role, 'visit');
  assert.equal(w[1].date, '2026-12-26', '第二天早上应是次日');
});

test('句子里自带日期时优先用句子里的', () => {
  const w = rolesOf('12月25日晚上8点出发，26日上午9点游览');
  assert.equal(w[0].date, '2026-12-25');
  assert.equal(w[1].date, '2026-12-26');
});

// ---------- 写进草稿时按角色分派 ----------

test('出发时间写 departTime，游玩时间写 dayTimes，互不覆盖', () => {
  let r = workbench.applyPatch(
    { destination: '成都', days: 3, startDate: TRIP, endDate: '2026-12-27' },
    { timeWindows: rolesOf('早上8点出发，下午3点到', { tripStartDate: TRIP }) },
  );
  assert.equal(r.draft.departTime, '08:00');
  assert.equal(r.draft.arriveTime, '15:00');
  assert.equal((r.draft.dayTimes || []).length, 0, '交通时刻不该进当天安排');

  // 再说游玩时段：departTime/arriveTime 必须保留
  r = workbench.applyPatch(r.draft, {
    timeWindows: rolesOf('第一天上午9点去宽窄巷子，下午3点去熊猫基地', { tripStartDate: TRIP }),
  });
  assert.equal(r.draft.departTime, '08:00', '游玩时段不能冲掉出发时间');
  assert.equal(r.draft.arriveTime, '15:00', '游玩时段不能冲掉到达时间');
  const dayTimes = r.draft.dayTimes || [];
  assert.equal(dayTimes.length, 2);
  assert.ok(dayTimes.every((w) => w.role === 'visit'));
});

test('只说游玩时段时不会占用 departTime', () => {
  const r = workbench.applyPatch(
    { destination: '成都', days: 3, startDate: TRIP },
    { timeWindows: rolesOf('上午9点去宽窄巷子', { tripStartDate: TRIP }) },
  );
  assert.equal(r.draft.departTime, undefined, '不能把游玩时间当成出发时间');
  assert.equal(r.draft.dayTimes.length, 1);
});

test('工作台摘要分别暴露 departTime / arriveTime / dayTimes', () => {
  const r = workbench.applyPatch(
    { destination: '成都', days: 3, startDate: TRIP, endDate: '2026-12-27' },
    { timeWindows: rolesOf('早上8点出发，下午3点到', { tripStartDate: TRIP }) },
  );
  const s = workbench.summary(r.draft, {});
  assert.equal(s.departTime, '08:00');
  assert.equal(s.arriveTime, '15:00');
  assert.ok(Array.isArray(s.dayTimes));
});

test('dayTimes 按日期与时刻排序', () => {
  const r = workbench.applyPatch(
    { destination: '成都', days: 3, startDate: TRIP },
    { timeWindows: rolesOf('第二天下午3点去熊猫基地，第一天上午9点去宽窄巷子', { tripStartDate: TRIP }) },
  );
  const list = r.draft.dayTimes || [];
  assert.equal(list.length, 2);
  assert.equal(list[0].date, TRIP, '第一天应排在前');
  assert.equal(list[1].date, '2026-12-26');
});

// ---------- 不能因为增强而误伤 ----------

test('时段不会被当成日期或天数', () => {
  const s = slots.extractSlots('下午3点去成都', SAT);
  assert.equal(s.days, null);
  assert.equal(s.startDate, null);
  assert.equal(s.timeWindows[0].time, '15:00');
});

test('车票时间区间仍识别为 span 且有角色', () => {
  const w = rolesOf('G1234 09:30-11:05 到达');
  assert.equal(w[0].kind, 'span');
  assert.equal(w[0].from, '09:30');
  assert.equal(w[0].to, '11:05');
  assert.ok(w[0].role, '区间也要带角色');
});

test('晚上7点半这类中文半点仍正确', () => {
  const w = rolesOf('晚上7点半出发');
  assert.equal(w[0].time, '19:30');
  assert.equal(w[0].role, 'depart');
});

// ---------- 多轮分段补充：累积而不是覆盖 ----------

test('分多轮补充不同天的安排，前面的一直保留', () => {
  let draft = { destination: '成都', days: 3, startDate: TRIP, endDate: '2026-12-27' };
  let r = workbench.applyPatch(draft, {
    timeWindows: rolesOf('第一天上午9点去宽窄巷子，下午3点去熊猫基地', { tripStartDate: TRIP }),
  });
  assert.equal(r.draft.dayTimes.length, 2);
  draft = r.draft;

  r = workbench.applyPatch(draft, {
    timeWindows: rolesOf('第二天中午12点吃火锅', { tripStartDate: TRIP }),
  });
  assert.equal(r.draft.dayTimes.length, 3, '第二天的补充不能冲掉第一天');
  const dates = r.draft.dayTimes.map((w) => w.date);
  assert.ok(dates.includes(TRIP) && dates.includes('2026-12-26'));
});

test('同一天同一时刻重复说不会产生重复记录', () => {
  let r = workbench.applyPatch({ destination: '成都', startDate: TRIP }, {
    timeWindows: rolesOf('上午9点去宽窄巷子', { tripStartDate: TRIP }),
  });
  r = workbench.applyPatch(r.draft, {
    timeWindows: rolesOf('上午9点去宽窄巷子', { tripStartDate: TRIP }),
  });
  assert.equal(r.draft.dayTimes.length, 1, '同一时刻应覆盖而不是叠加');
});

test('同句里有时刻时，不再额外生成同 dayPart 的粗粒度条目', () => {
  const w = rolesOf('第一天上午9点去宽窄巷子，下午3点去熊猫基地', { tripStartDate: TRIP });
  assert.equal(w.length, 2, `不应出现没有时刻的“下午”冗余项：${JSON.stringify(w.map((x) => x.time || x.dayPart))}`);
  assert.ok(w.every((x) => x.time), '两条都应是具体时刻');
});

test('新一轮明确说的粗粒度时段要保留，不被旧的同日时刻吃掉', () => {
  let r = workbench.applyPatch({ destination: '成都', startDate: TRIP }, {
    timeWindows: rolesOf('下午3点去熊猫基地', { tripStartDate: TRIP }),
  });
  assert.equal(r.draft.dayTimes.length, 1);
  // 用户另起一轮只说“下午逛春熙路”，这是新信息，必须保留
  r = workbench.applyPatch(r.draft, {
    timeWindows: rolesOf('下午逛春熙路', { tripStartDate: TRIP }),
  });
  assert.equal(r.draft.dayTimes.length, 2, `实际 ${JSON.stringify(r.draft.dayTimes.map((x) => x.text))}`);
});

test('纯粗粒度时段仍能保留（上午/下午都给）', () => {
  const w = rolesOf('上午逛博物馆，下午逛街', { tripStartDate: TRIP });
  assert.equal(w.length, 2);
  assert.deepEqual(w.map((x) => x.dayPart), ['上午', '下午']);
});

// ---------- 同一句多个时刻：不能按文本去重 ----------

test('同一句里的两个「N点」都能识别（按位置去重）', () => {
  const w = rolesOf('第二天中午12点吃火锅，下午2点去春熙路', { tripStartDate: TRIP });
  const times = w.filter((x) => x.time).map((x) => x.time);
  assert.deepEqual(times, ['12:00', '14:00'], `实际 ${JSON.stringify(times)}`);
});

test('多个时刻按原文顺序输出', () => {
  const w = rolesOf('上午9点西湖，下午3点灵隐寺，晚上7点吃饭', { tripStartDate: TRIP });
  assert.deepEqual(w.map((x) => x.time), ['09:00', '15:00', '19:00']);
});

test('「下午2点」正确换算为 14:00，不被当成粗粒度', () => {
  const w = rolesOf('下午2点去春熙路', { tripStartDate: TRIP });
  assert.equal(w.length, 1, `不应产生多余的“下午”条目：${JSON.stringify(w.map((x) => x.time || x.dayPart))}`);
  assert.equal(w[0].time, '14:00');
  assert.equal(w[0].kind, 'point');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
