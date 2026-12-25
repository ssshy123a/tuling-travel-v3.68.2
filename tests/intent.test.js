const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const intent = require('../server/intent');

const dataset = JSON.parse(fs.readFileSync(path.join(__dirname, 'datasets/intent-test.json'), 'utf8'));

test('规则层覆盖高频表达', () => {
  assert.equal(intent.ruleClassify('就按这个保存').intent, 'save_trip');
  assert.equal(intent.ruleClassify('长沙周末下雨吗').intent, 'query_weather');
  assert.equal(intent.ruleClassify('下午下雨，岳麓山还去吗').intent, 'adjust_trip');
  assert.equal(intent.ruleClassify('帮我列一下带什么').intent, 'generate_packing_list');
  assert.equal(intent.ruleClassify('这次行程太赶了，下次轻松点').intent, 'feedback');
  assert.equal(intent.ruleClassify('我们聊聊旅行吧').intent, 'chitchat');
});

test('规则不会把“你好 + 规划”误判成闲聊', async () => {
  const r = await intent.recognize('你好，帮我规划下周末去长沙');
  assert.equal(r.intent, 'plan_trip');
});

test('票务类请求不判成规划，而是明确的超出范围', async () => {
  // 「帮我订一张明天去长沙的票」不是规划，也不是「没听懂」——
  // 系统听懂了，只是代订票这件事不在能力范围内。
  const r = await intent.recognize('帮我订一张明天去长沙的票');
  assert.equal(r.intent, 'out_of_scope');
});

test('低置信度时保留模型首选，由对话层决定是否追问', async () => {
  const r = await intent.recognize('北京今天几度');
  assert.equal(r.intent, 'query_weather');
});

test('测试集线上链路准确率不低于 95%', async () => {
  let correct = 0;
  const failures = [];
  for (const item of dataset) {
    const r = await intent.recognize(item.text);
    if (r.intent === item.intent) correct += 1;
    else failures.push(`${item.text}: 期望 ${item.intent}，实际 ${r.intent}`);
  }
  const accuracy = correct / dataset.length;
  assert.ok(accuracy >= 0.95, `准确率 ${accuracy}，失败：${failures.join('；')}`);
});

test('模型信息可追溯', () => {
  const info = intent.modelInfo();
  assert.equal(info.samples, 96);
  assert.ok(info.vocabSize > 500);
  assert.equal(info.classes.plan_trip, 12);
});

// ---------- v3.4 新增：已有草稿时的意图纠偏 ----------

test('已有行程时，“第一天去哪”是查询而不是改成1天', async () => {
  for (const text of ['第一天去哪', '第2天下午干什么', '第三天安排室内']) {
    const r = await intent.recognize(text, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, 'adjust_trip', `${text} 应走 adjust_trip，实际 ${r.intent}`);
  }
});

test('已有行程时，“今晚8点出发可以吗”不会被判成重新规划', async () => {
  const r = await intent.recognize('今晚8点出发可以吗', { hasDraft: true, useLlm: false });
  assert.equal(r.intent, 'adjust_trip', `实际 ${r.intent}（来源 ${r.source}）`);
});

test('“改成4天 / 预算改成3000”仍走 adjust_trip', async () => {
  assert.equal((await intent.recognize('改成4天', { hasDraft: true, useLlm: false })).intent, 'adjust_trip');
  assert.equal((await intent.recognize('预算改成3000', { hasDraft: true, useLlm: false })).intent, 'adjust_trip');
  assert.equal((await intent.recognize('第二天换成博物馆', { hasDraft: true, useLlm: false })).intent, 'adjust_trip');
});

test('没有草稿时，同样的表达仍然是规划新行程', async () => {
  // “想去杭州玩三天”命中规划规则
  assert.equal((await intent.recognize('想去杭州玩三天', { hasDraft: false, useLlm: false })).intent, 'plan_trip');
  // “第一天去哪”在没有草稿时没有行程可查，走 unknown 让上层追问，而不是静默改成 1 天
  assert.equal((await intent.recognize('第一天去哪', { hasDraft: false, useLlm: false })).intent, 'unknown');
});

// ---------- v3.5 新增：单字段补充归到微调，不再重排整条行程 ----------

test('已有行程时，单字段补充走 adjust_trip', async () => {
  const cases = [
    '我坐飞机去', '坐高铁', '我们是2个人', '2个人', '一共3位',
    '从北京出发', '出发地：深圳', '预算4000', '预算改成5000',
    '喜欢拍照和美食', '我不吃辣', '不想太早起',
    '改去西安', '换成成都吧', '算了，还是去西安吧',
  ];
  for (const text of cases) {
    const r = await intent.recognize(text, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, 'adjust_trip', `${text} 应走 adjust_trip，实际 ${r.intent}`);
  }
});

test('单字段补充的判定不会误伤明确的其它意图', async () => {
  const expect = {
    '帮我规划去成都4天': 'plan_trip',
    '成都下雨吗': 'query_weather',
    '帮我列行李清单': 'generate_packing_list',
    '就按这个保存': 'save_trip',
    '你好': 'chitchat',
  };
  for (const [text, wanted] of Object.entries(expect)) {
    const r = await intent.recognize(text, { hasDraft: true, useLlm: false });
    assert.equal(r.intent, wanted, `${text} 应为 ${wanted}，实际 ${r.intent}`);
  }
});

test('没有草稿时，单字段表达不强行归到微调', async () => {
  for (const text of ['我坐飞机去', '预算4000']) {
    const r = await intent.recognize(text, { hasDraft: false, useLlm: false });
    assert.notEqual(r.intent, 'adjust_trip', `${text} 无草稿时不应是 adjust_trip`);
  }
});

test('TRIP_DISRUPT 命中「提前N天回」，不误伤咨询句（D7）', () => {
  for (const t of ['提前一天回', '提前两天回', '提前两天返回', '提前一天返程']) {
    assert.ok(intent.TRIP_DISRUPT_PATTERN.test(t), `应命中「${t}」`);
  }
  for (const t of ['提前回去有什么建议', '提前回有什么建议', '提前返程有什么攻略']) {
    assert.ok(!intent.TRIP_DISRUPT_PATTERN.test(t), `咨询句不应命中「${t}」`);
  }
});

test('咨询句不走 disrupt-rule（D7）', async () => {
  const r = await intent.recognize('提前回去有什么建议', { hasDraft: true, useLlm: false });
  assert.notEqual(r.source, 'disrupt-rule', `source=${r.source}`);
});
