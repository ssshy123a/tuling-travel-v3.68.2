const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-wb-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const workbench = require('../server/workbench');

const TICKET = {
  parsed: true, type: '车票', code: 'G1012', from: '长沙南', destination: '广州南',
  date: '2026-12-12', departTime: '08:30', arriveTime: '11:05', price: 314,
};

test('票据信息映射为行程草稿字段', () => {
  const patch = workbench.ticketToDraft(TICKET);
  // 站名后缀会被清洗：广州南 → 广州，否则天气与景点检索查不到数据
  assert.equal(patch.destination, '广州');
  assert.equal(patch.startDate, '2026-12-12');
  assert.equal(patch.transport, '高铁');
  assert.equal(patch.ticketCode, 'G1012');
  assert.equal(patch.days, 2);
  assert.equal(patch.origin, '长沙');
  // 起止日与天数必须自洽，否则摘要会出现「12-12 起 2 天」配旧结束日
  assert.equal(patch.endDate, '2026-12-13');
  assert.equal(patch.dateRange, '2026-12-12 至 2026-12-13');
});

test('OCR 文本兜底提取目的地', () => {
  const patch = workbench.ocrToDraft('G1012 去成都 08:30 出发', null);
  assert.equal(patch.destination, '成都');
});

test('工作台阶段与下一步随草稿推进', () => {
  const empty = workbench.summary({}, {});
  assert.equal(empty.completed, 0);
  assert.equal(empty.total, 7);
  assert.equal(empty.next[0].key, 'source');

  const withDraft = workbench.summary({ destination: '广州', days: 2, source: 'ticket', ticketCode: 'G1012', itinerary: [{ day: 1 }] }, {});
  assert.equal(withDraft.next[0].key, 'packing');
  assert.ok(withDraft.completed >= 3);

  const packing = workbench.summary({ destination: '广州', days: 2, source: 'ticket', ticketCode: 'G1012', itinerary: [{ day: 1 }], packItems: [{ name: '身份证' }] }, {});
  assert.equal(packing.next[0].key, 'reminder');

  const done = workbench.summary({
    destination: '广州', days: 2, source: 'ticket', ticketCode: 'G1012', itinerary: [{ day: 1 }], packItems: [{ name: '身份证' }],
    reminderReady: true, calendarReady: true, savedTripId: 5,
  }, {});
  assert.equal(done.completed, 7);
  assert.equal(done.next[0].key, 'done');
});

test('离线建议按草稿上下文动态生成，不含写死目的地', () => {
  const s = workbench.summary({
    destination: '成都', days: 5, dateRange: '01-10 起 5 天', budget: 3000,
    transport: '飞机', preferences: ['带老人', '不吃辣'], source: 'ticket', ticketCode: 'CA1234',
  }, {});
  const message = s.next[0].message;
  assert.ok(message.includes('成都'), `建议应含目的地：${message}`);
  assert.ok(message.includes('5 天'), `建议应含天数：${message}`);
  assert.ok(message.includes('带老人'), `建议应含偏好：${message}`);
  assert.ok(!message.includes('长沙'), '不应出现写死的目的地');
});

test('不同草稿生成不同建议（非固定模板）', () => {
  const a = workbench.summary({ destination: '厦门', days: 3, source: 'ticket' }, {});
  const b = workbench.summary({ destination: '哈尔滨', days: 6, source: 'ticket' }, {});
  assert.notEqual(a.next[0].message, b.next[0].message);
  assert.ok(a.next[0].message.includes('厦门'));
  assert.ok(b.next[0].message.includes('哈尔滨'));
});

test('summary 支持注入外部智能建议', () => {
  const smartNext = [{ key: 'packing', label: '带好防晒', message: '成都 5 天晒，帮我列行李清单' }];
  const s = workbench.summary({ destination: '成都', days: 5, source: 'ticket', itinerary: [{ day: 1 }] }, {}, {
    next: smartNext, nextEngine: 'llm',
  });
  assert.deepEqual(s.next, smartNext);
  assert.equal(s.nextEngine, 'llm');
});

test('时间变更后按新日期重排 Day1..N，不沿用旧日期', () => {
  const draft = {
    destination: '西安', days: 2, startDate: '2026-12-12', endDate: '2026-12-13',
    places: [{ name: '兵马俑' }, { name: '大雁塔' }, { name: '城墙' }],
    itinerary: [
      { day: 1, date: '2026-12-12', items: [{ name: '兵马俑' }] },
      { day: 2, date: '2026-12-13', items: [{ name: '大雁塔' }] },
    ],
  };
  const near = workbench.nearbyPlan(draft, { startDate: '2026-12-20', dateRange: '12月20日' });
  assert.equal(near.startDate, '2026-12-20');
  assert.equal(near.endDate, '2026-12-21');
  assert.equal(near.itinerary[0].date, '2026-12-20');
  assert.equal(near.itinerary[1].date, '2026-12-21');
  // 旧日期不应残留
  assert.ok(!near.itinerary.some((d) => d.date === '2026-12-12'));
});

test('改日期同时改天数时，结束日与 Day 日期一起更新', () => {
  const draft = {
    destination: '成都', days: 2, startDate: '2026-12-12',
    itinerary: [
      { day: 1, date: '2026-12-12', items: [{ name: '宽窄巷子' }] },
      { day: 2, date: '2026-12-13', items: [{ name: '锦里' }] },
    ],
  };
  const near = workbench.nearbyPlan(draft, { startDate: '2027-01-05', days: 3 });
  assert.equal(near.startDate, '2027-01-05');
  assert.equal(near.endDate, '2027-01-07');
  assert.equal(near.itinerary.length, 3);
  assert.equal(near.itinerary[0].date, '2027-01-05');
  assert.equal(near.itinerary[2].date, '2027-01-07');
});

test('工作台摘要包含关键联动字段', () => {
  const s = workbench.summary({
    destination: '广州', days: 2, dateRange: '12-12 起 2 天', budget: 2000,
    transport: '高铁', origin: '长沙', ticketCode: 'G1012', preferences: ['不吃辣'],
  }, {});
  assert.equal(s.destination, '广州');
  assert.equal(s.origin, '长沙');
  assert.equal(s.ticketCode, 'G1012');
  assert.deepEqual(s.preferences, ['不吃辣']);
});

test('行程版本快照与历史压栈', () => {
  const draft = {
    destination: '长沙', days: 2, budget: 800,
    itinerary: [{
      day: 1,
      items: [{
        name: '橘子洲', indoor: false,
        travelMode: 'transit', travelLabel: '公交 / 地铁', travelReason: '当天首站',
      }],
    }],
  };
  const snap = workbench.snapshot(draft, '初始');
  assert.equal(snap.destination, '长沙');
  assert.equal(snap.itinerary[0].items[0].name, '橘子洲');
  assert.equal(snap.itinerary[0].items[0].travelMode, 'transit');
  assert.equal(snap.itinerary[0].items[0].travelLabel, '公交 / 地铁');

  let d = workbench.pushRevision(draft, '调整前');
  assert.equal(d.revisions.length, 1);
  // 内容相同不重复记录
  d = workbench.pushRevision(d, '调整前');
  assert.equal(d.revisions.length, 1);
  // 天数变化后再压一版
  d = workbench.pushRevision({ ...d, days: 4 }, '改成4天');
  assert.equal(d.revisions.length, 2);
});

test('相近方案：延长天数复用原景点而非换一批', () => {
  const draft = {
    destination: '长沙', days: 2, budget: 800,
    itinerary: [
      { day: 1, items: [{ name: '橘子洲' }, { name: '岳麓山' }] },
      { day: 2, items: [{ name: '湖南博物院' }] },
    ],
  };
  const withHistory = workbench.pushRevision(draft, '初始');
  const near = workbench.nearbyPlan(withHistory, { days: 4 });
  assert.equal(near.days, 4);
  assert.equal(near.itinerary.length, 4);
  const allNames = near.itinerary.flatMap((d) => d.items.map((i) => i.name));
  // 原有景点全部保留
  for (const name of ['橘子洲', '岳麓山', '湖南博物院']) {
    assert.ok(allNames.includes(name), `应保留原景点 ${name}`);
  }
});

test('相近方案：缩短天数只保留前两天', () => {
  const draft = {
    destination: '长沙', days: 3,
    itinerary: [
      { day: 1, items: [{ name: '橘子洲' }] },
      { day: 2, items: [{ name: '岳麓山' }] },
      { day: 3, items: [{ name: '世界之窗' }] },
    ],
  };
  const withHistory = workbench.pushRevision(draft, '初始');
  const near = workbench.nearbyPlan(withHistory, { days: 2 });
  assert.equal(near.itinerary.length, 2);
  const names = near.itinerary.flatMap((d) => d.items.map((i) => i.name));
  assert.ok(names.includes('橘子洲'));
  assert.ok(!names.includes('世界之窗'));
});

test('变更对比能说明保留与改动', () => {
  const prev = {
    destination: '长沙', days: 2, budget: 800, transport: '高铁',
    itinerary: [{ day: 1, items: [{ name: '橘子洲' }] }],
  };
  const curr = {
    destination: '长沙', days: 4, budget: 800, transport: '高铁',
    itinerary: [{ day: 1, items: [{ name: '橘子洲' }] }, { day: 2, items: [{ name: '岳麓山' }] }],
  };
  const diff = workbench.diffRevisions(prev, curr);
  assert.ok(diff.changed.some((c) => c.includes('天数')), '应指出天数变化');
  assert.ok(diff.kept.some((k) => k.includes('长沙')), '应指出目的地未变');
  assert.ok(diff.kept.some((k) => k.includes('橘子洲')), '应指出保留原景点');
  assert.ok(diff.added.includes('岳麓山'), '应指出新增景点');
});

// ---------- v3.4 新增：识别错误与工作台语义 ----------

test('票据站名后缀被清洗，天气与景点检索才查得到', () => {
  const patch = workbench.ticketToDraft({
    parsed: true, type: '车票', code: 'G1971', from: '上海虹桥', destination: '成都东',
    date: '2026-12-25', departTime: '08:30',
  });
  assert.equal(patch.destination, '成都');
  assert.equal(patch.origin, '上海虹桥');
});

test('摘要里的日期口径自洽，不出现旧 dateRange', () => {
  const s = workbench.summary({
    destination: '成都', days: 3, startDate: '2026-12-25', endDate: '2026-12-28',
    dateRange: '2026-12-19 起 3 天',
  }, {});
  assert.equal(s.startDate, '2026-12-25');
  // 与 startDate 冲突的旧说法被改写，避免工作台自相矛盾
  assert.ok(!s.dateRange.includes('12-19'), `dateRange 应被修正：${s.dateRange}`);
});

test('每个阶段的建议都能直接推进该阶段（key 与语义一致）', () => {
  const cases = [
    [{}, 'source', /规划|线索|去/],
    [{ destination: '杭州' }, 'draft', /去杭州|规划/],
    [{ destination: '杭州', days: 3 }, 'itinerary', /杭州|行程/],
    [{ destination: '杭州', days: 3, itinerary: [{ day: 1, items: [{ name: '西湖' }] }] }, 'packing', /行李|带/],
    [{ destination: '杭州', days: 3, itinerary: [{ day: 1 }], packItems: [{ name: '伞' }] }, 'reminder', /提醒/],
    [{ destination: '杭州', days: 3, itinerary: [{ day: 1 }], packItems: [{ name: '伞' }], reminderReady: true }, 'calendar', /日历/],
    [{ destination: '杭州', days: 3, itinerary: [{ day: 1 }], packItems: [{ name: '伞' }], reminderReady: true, calendarReady: true }, 'saved', /保存/],
  ];
  for (const [draft, key, re] of cases) {
    const next = workbench.nextActions(draft, {})[0];
    assert.equal(next.key, key, `阶段应为 ${key}，实际 ${next.key}`);
    assert.ok(re.test(next.message), `${key} 的 message 应体现该阶段动作：${next.message}`);
  }
});

test('模型给出的跑题建议会被拒，回退规则版', () => {
  // packing 阶段却给出“查天气”的话术 → 不采纳
  const bad = workbench.validateSmartAction('packing', {
    label: '查天气', message: '明天杭州有强阵雨，记得带伞。',
  }, [{ key: 'packing', label: '生成行李清单', message: '帮我列一下去杭州要带什么' }]);
  assert.equal(bad, null);

  // 符合阶段动作词、带上目的地的建议 → 采纳
  const good = workbench.validateSmartAction('packing', {
    label: '备雨具', message: '杭州3天有雨，帮我列一份带雨具的行李清单',
  }, [{ key: 'packing', label: '生成行李清单', message: '帮我列一下去杭州要带什么' }]);
  assert.ok(good);
  assert.equal(good.key, 'packing');
});

test('时段写进工作台摘要，可与日期区分开', () => {
  const s = workbench.summary({
    destination: '成都', days: 2, startDate: '2026-12-14',
    timeWindows: [{ kind: 'point', time: '15:00', dayPart: '下午', date: '2026-12-14' }],
  }, {});
  assert.equal(s.timeWindows.length, 1);
  assert.ok(s.timeWindows[0].text.includes('15:00'), s.timeWindows[0].text);
  assert.ok(s.timeWindows[0].text.includes('12月14日'), s.timeWindows[0].text);
});

test('只改天数时结束日与 Day 日期一起更新（回归）', () => {
  const draft = {
    destination: '杭州', days: 3, startDate: '2026-12-19', endDate: '2026-12-21',
    itinerary: [
      { day: 1, date: '2026-12-19', items: [{ name: '西湖' }] },
      { day: 2, date: '2026-12-20', items: [{ name: '灵隐寺' }] },
      { day: 3, date: '2026-12-21', items: [{ name: '博物馆' }] },
    ],
  };
  // 起始日不变，只把天数 3 → 4
  const near = workbench.nearbyPlan(draft, { days: 4 });
  assert.equal(near.days, 4);
  assert.equal(near.startDate, '2026-12-19');
  assert.equal(near.endDate, '2026-12-22', '结束日必须跟着天数走');
  assert.equal(near.itinerary.length, 4);
  assert.equal(near.itinerary[3].date, '2026-12-22', '新增那天的日期要正确');
  // 摘要里 days 与 endDate 不能自相矛盾
  const s = workbench.summary(near, {});
  assert.equal(s.days, 4);
  assert.equal(s.endDate, '2026-12-22');
});

test('段落在 normalizeDraft 里被强制对齐（endDate = startDate + days - 1）', () => {
  const s = workbench.summary({
    destination: '成都', days: 4, startDate: '2026-12-19', endDate: '2026-12-20',
  }, {});
  assert.equal(s.endDate, '2026-12-22');
});

test('A3a：effectiveDraftForResponse 统一响应草稿/阶段草稿出口（聊天响应与 GET 共用）', () => {
  assert.equal(typeof workbench.effectiveDraftForResponse, 'function', '应导出 effectiveDraftForResponse');
  const d = { destination: '成都', days: 3, startDate: '2027-01-10', endDate: '2027-01-12' };
  const r1 = workbench.effectiveDraftForResponse({ draft: d }, 1, { userId: 1 });
  assert.equal(r1.baseDraft.destination, '成都');
  assert.equal(r1.stageDraft.destination, '成都');
  const r2 = workbench.effectiveDraftForResponse({ draft: d }, 1, { userId: 1, draftCleared: true });
  assert.equal(r2.baseDraft, null, '删除草稿后 baseDraft 必须为空（D8）');
  assert.equal(r2.stageDraft, null);

  // B3-T3：不再静态匹配 agent.js/index.js 中的函数调用名。
  // 调用点接线由行为测试覆盖：delete-draft.test.js（D8 删除草稿后聊天 workbench 不再带旧草稿）、
  // cross-consistency.test.js（chat 响应与 GET /api/workbench 关键字段一致）。
});

test('当前行程保留出行方式、票据与出发时间，供导航模块自动联动', () => {
  const currentTrip = workbench.resolveCurrentTripContext({
    userId: 1,
    state: {
      draft: {
        destination: '成都', transport: '高铁', startDate: '2026-12-27',
        departTime: '08:30', ticketCode: '',
      },
    },
  });
  assert.equal(currentTrip.destination, '成都');
  assert.equal(currentTrip.transport, '高铁');
  assert.equal(currentTrip.startDate, '2026-12-27');
  assert.equal(currentTrip.departTime, '08:30');
  assert.equal(currentTrip.ticketCode, null);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
