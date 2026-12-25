const test = require('node:test');
const assert = require('node:assert/strict');
const context = require('../server/context');

test('历史对话构建为角色标注文本，且忽略附件标记', () => {
  const messages = [
    { role: 'user', content: '去长沙玩两天 <!--ATTACH:abc-->' },
    { role: 'assistant', content: '好的，帮你规划' },
    { role: 'user', content: '那里有什么好吃的' },
  ];
  const text = context.historyText(messages);
  assert.ok(text.includes('用户：去长沙玩两天'));
  assert.ok(!text.includes('ATTACH'));
  assert.ok(text.includes('途灵：好的'));
  assert.ok(text.includes('用户：那里有什么好吃的'));
});

test('历史对话只保留最近 N 轮', () => {
  const messages = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant', content: `第${i}条`,
  }));
  const text = context.historyText(messages, 2);
  assert.ok(text.includes('第16条'));
  assert.ok(!text.includes('第0条'));
  assert.ok(text.split('\n').length <= 4);
});

test('长对话分层压缩：早期关键约定不会丢', () => {
  const messages = [];
  for (let i = 0; i < 20; i += 1) {
    messages.push({ role: 'user', content: i === 0 ? '12月20日去西安玩2天，预算1000' : `随便聊聊第${i}个话题` });
    messages.push({ role: 'assistant', content: `好的，这是回复${i}` });
  }
  const text = context.historyText(messages);
  // 第 0 条虽早已滚出近期窗口，但作为“更早的约定摘要”被保留
  assert.ok(text.includes('更早的约定摘要'));
  assert.ok(text.includes('12月20日去西安'));
  // 近期消息仍然保留细节
  assert.ok(text.includes('随便聊聊第19个话题'));
});

test('话题焦点能识别正在讨论的第几天、景点与话题', () => {
  const draft = {
    destination: '西安', days: 3,
    itinerary: [{ day: 1, items: [{ name: '兵马俑' }] }, { day: 2, items: [{ name: '大雁塔' }] }],
  };
  const messages = [
    { role: 'user', content: '兵马俑门票多少' },
    { role: 'assistant', content: '兵马俑门票约120元' },
    { role: 'user', content: '第三天呢' },
  ];
  const focus = context.topicFocus(messages, draft);
  assert.equal(focus.day, 3);
  assert.equal(focus.place, '兵马俑');
  assert.equal(focus.topic, '门票');
});

test('上下文包含话题焦点与本次变更说明', () => {
  const draft = {
    destination: '西安', days: 4, startDate: '2026-12-20',
    itinerary: [{ day: 1, items: [{ name: '兵马俑' }] }],
    lastChange: { from: { days: 2, budget: 1000, startDate: '2026-12-20' } },
    budget: 2000,
  };
  const block = context.buildContext({ messages: [], draft });
  assert.ok(block.includes('【本次变更】'));
  assert.ok(block.includes('天数 2→4'));
  assert.ok(block.includes('预算 1000→2000'));
});

test('上下文包含用户其他行程，换会话也不失忆', () => {
  const block = context.buildContext({
    draft: { destination: '西安' },
    otherTrips: [{ destination: '成都', days: 3, budget: 1500 }, { destination: '长沙', days: 2 }],
  });
  assert.ok(block.includes('【用户的其他行程'));
  assert.ok(block.includes('成都'));
  assert.ok(block.includes('长沙'));
});

test('行程草稿摘要串联目的地、日期、偏好与已安排景点', () => {
  const draft = {
    destination: '长沙', origin: '广州', dateRange: '12-19 起 3 天', days: 3,
    transport: '高铁', ticketCode: 'G1012', budget: 800,
    preferences: ['不吃辣', '不早起'],
    itinerary: [{ day: 1, items: [{ name: '湖南博物院' }] }],
    packItems: [{ name: '身份证' }],
  };
  const summary = context.draftSummary(draft);
  for (const key of ['长沙', '广州', '3 天', '高铁', 'G1012', '800', '不吃辣', '湖南博物院', '身份证']) {
    assert.ok(summary.includes(key), `应包含 ${key}`);
  }
});

test('完整上下文块包含行程、历史、记忆与联动进度', () => {
  const block = context.buildContext({
    messages: [{ role: 'user', content: '去长沙' }, { role: 'assistant', content: '好的' }],
    draft: { destination: '长沙', days: 2 },
    memory: '偏好：不吃辣',
    workbench: { completed: 2, total: 7, next: [{ label: '生成行李清单' }] },
  });
  assert.ok(block.includes('当前行程'));
  assert.ok(block.includes('长沙'));
  assert.ok(block.includes('最近对话历史'));
  assert.ok(block.includes('用户长期偏好'));
  assert.ok(block.includes('联动进度'));
  assert.ok(block.includes('2/7'));
  assert.ok(block.includes('生成行李清单'));
});

test('无草稿时给出明确提示，避免模型误判指代', () => {
  const block = context.buildContext({ messages: [], draft: null });
  assert.ok(block.includes('尚未建立行程草稿'));
});

test('上下文注入当前时间锚点，供相对时间换算', () => {
  const anchor = context.nowAnchor(new Date(2026, 11, 11));
  assert.equal(anchor, '2026-12-11（周五）');
  const block = context.buildContext({ draft: null });
  assert.ok(block.includes('【当前时间】'));
  assert.ok(block.includes('明天/下周/下个月'));
});

test('上下文明确行程时间以用户最后确认为准', () => {
  const block = context.buildContext({
    draft: { destination: '西安', startDate: '2026-12-20', endDate: '2026-12-23', days: 4 },
  });
  assert.ok(block.includes('【行程时间'));
  assert.ok(block.includes('2026-12-20'));
  assert.ok(block.includes('2026-12-23'));
  assert.ok(block.includes('不能保留旧日期'));
});

// ---------- v3.4 新增：上下文读取能力增强 ----------

test('具体时段以“时间点”注入，不会被当成日期', () => {
  const block = context.buildContext({
    draft: {
      destination: '成都', days: 2, startDate: '2026-12-14',
      timeWindows: [{ kind: 'point', time: '15:00', dayPart: '下午', date: '2026-12-14' }],
    },
  });
  assert.ok(block.includes('【已识别的具体时段'), block);
  assert.ok(block.includes('15:00'), block);
  assert.ok(block.includes('12月14日'), block);
  // 明确告诉模型这是当天时刻，而不是月份日期
  assert.ok(block.includes('不要读成“某月某日”'), block);
});

test('时段按角色分组注入：出发、到达、当天安排分开陈述（v3.7）', () => {
  const block = context.buildContext({
    draft: {
      destination: '成都', days: 3, startDate: '2026-12-25', endDate: '2026-12-27',
      timeWindows: [
        { kind: 'point', time: '08:00', dayPart: '早上', role: 'depart', roleLabel: '出发', date: '2026-12-25' },
        { kind: 'point', time: '15:00', dayPart: '下午', role: 'arrive', roleLabel: '到达', date: '2026-12-25' },
        { kind: 'point', time: '09:00', dayPart: '上午', role: 'visit', roleLabel: '游玩', date: '2026-12-26' },
      ],
    },
  });
  assert.ok(block.includes('出发时刻'), block);
  assert.ok(block.includes('到达时刻'), block);
  assert.ok(block.includes('当天安排'), block);
  // 必须显式要求模型区分角色，不能互换
  assert.ok(block.includes('两者不能互换'), block);
  // 出发与游玩要落在各自的日期上
  assert.ok(block.includes('12月25日') && block.includes('12月26日'), block);
});

test('本轮槽位被注入，模型不会重复追问已说的信息', () => {
  const block = context.buildContext({
    draft: null,
    slots: { destination: '成都', days: 3, budget: 3000, transport: '高铁', preferences: ['偏好美食'] },
  });
  assert.ok(block.includes('【本轮用户新说到的信息'), block);
  assert.ok(block.includes('成都'), block);
  assert.ok(block.includes('3000'), block);
  assert.ok(block.includes('不要再追问'), block);
});

test('附件正文注入上下文，模型能直接引用文件内容', () => {
  const block = context.buildContext({
    attachments: [
      { name: '行程.docx', kind: 'docx', text: '12月25日 成都 3天 预算3000', encoding: 'utf-8' },
      { name: '扫描件.pdf', kind: 'pdf', text: '', note: '这个 PDF 是扫描件' },
    ],
  });
  assert.ok(block.includes('【本轮附件正文'), block);
  assert.ok(block.includes('行程.docx'), block);
  assert.ok(block.includes('12月25日 成都'), block);
  // 抽取不到正文时要说明原因，而不是静默丢弃
  assert.ok(block.includes('未能提取正文'), block);
});

test('话题焦点能识别具体时间点（下午3点）', () => {
  const focus = context.topicFocus([
    { role: 'user', content: '下午3点出发来得及吗' },
  ], null);
  assert.ok(focus.timeWindow, '应识别出时段');
  assert.equal(focus.timeWindow.time, '15:00');
});

test('长文附件会被裁剪，不会撑爆上下文', () => {
  const long = '成都'.repeat(5000);
  const block = context.buildContext({
    attachments: [{ name: 'long.txt', kind: 'text', text: long }],
  });
  assert.ok(block.length < long.length, '应被裁剪');
  assert.ok(block.includes('共'), '应告知原始长度');
});
