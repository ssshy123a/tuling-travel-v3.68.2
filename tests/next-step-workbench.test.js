// 点击「下一步：出发提醒」后工作台不前进
//
// 截图问题：工作台 4/7、下一步是"出发提醒"，用户点击后工作台没变化。
//
// 根因：用户那条确认消息
//   「请确认已带好身份证、车票信息…12月25日出发去成都玩3天，偏好美食」
// 里含"车票信息"和日期"12月25日"，hasTicketContent 把纯日期当票据证据，
// 于是判成 ticket，走票据解析分支——工作台的 reminderReady 没被设置，
// 阶段停在 4/7。
//
// 修复：hasTicketContent 里的日期判断增加"不是行程描述"前提。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-nextstep-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');
const guard = require('../server/intent-guard');
const intent = require('../server/intent');
const workbench = require('../server/workbench');
const llm = require('../server/llm');

const CONFIRM_MSG = '请确认已带好身份证、车票信息、手机充电器、充电宝及换洗衣服，12月25日出发去成都玩3天，偏好美食';

test('行程描述里的日期不算票据证据', () => {
  assert.equal(guard.hasTicketContent(CONFIRM_MSG), false, '确认清单不该算票据');
  assert.equal(guard.hasTicketContent('12月25日出发去成都玩3天，偏好美食'), false);
  // 纯票据片段仍要认（原用例保持）
  assert.equal(guard.hasTicketContent('11月30日 出发'), true);
  assert.equal(guard.hasTicketContent('2026-12-25'), true);
  assert.equal(guard.hasTicketContent('G1012'), true);
  assert.equal(guard.hasTicketContent('08:30 开'), true);
});

test('确认清单消息不被判成票据', async () => {
  const r = await intent.recognize(CONFIRM_MSG, { hasDraft: true, useLlm: false });
  assert.notEqual(r.intent, 'ticket', '不该判成票据');
});

test('模型把清单确认句当成出发提醒建议会被拒，回退规则版', () => {
  const fallback = [{ key: 'reminder', label: '生成出发提醒', message: '为成都（2026-12-26 至 2026-12-30）的行程做出发提醒' }];
  const bad = workbench.validateSmartAction('reminder', {
    label: '出发提醒',
    message: '请确认已带好身份证、车票信息、手机充电器及保暖衣物，12月26日出发前往成都（5天行程）',
  }, fallback);
  assert.equal(bad, null, '只含“出发”日期的清单确认句不能作为出发提醒建议');

  const good = workbench.validateSmartAction('reminder', {
    label: '出发提醒',
    message: '帮我为成都5天行程做出发提醒',
  }, fallback);
  assert.ok(good, '包含“出发提醒”动作词的动态建议应保留');
  assert.equal(good.key, 'reminder');

  const badSaved = workbench.validateSmartAction('saved', {
    label: '保存行程',
    message: '请确认已带好身份证、车票信息，12月26日出发前往成都（5天行程）',
  }, [{ key: 'saved', label: '保存行程', message: '就按这个行程保存' }]);
  assert.equal(badSaved, null, '“请确认已带好”不是保存动作');
});

test('smartActions 遇到模型给出清单确认句时回退规则版出发提醒', async () => {
  const origEnabled = llm.isEnabled;
  const origChatJSON = llm.chatJSON;
  llm.isEnabled = () => true;
  llm.chatJSON = async () => ({
    data: { label: '出发提醒', message: CONFIRM_MSG },
  });
  try {
    const draft = {
      destination: '成都', days: 5, startDate: '2026-12-26', endDate: '2026-12-30',
      itinerary: [{ day: 1, items: [{ name: '宽窄巷子' }] }],
      packItems: [{ name: '身份证' }],
    };
    const res = await workbench.smartActions(draft, {}, []);
    assert.equal(res.engine, 'rule', '模型建议跑偏时必须回退规则版');
    assert.equal(res.actions[0].key, 'reminder');
    assert.match(res.actions[0].message, /出发提醒/, '回退消息应真正触发出发提醒');
    assert.equal(guard.hasTicketContent(res.actions[0].message), false);
  } finally {
    llm.isEnabled = origEnabled;
    llm.chatJSON = origChatJSON;
  }
});

test('点击下一步：出发提醒后工作台真正前进', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  await run('我想去成都玩3天，12月25日出发，预算5000，喜欢美食，2个人');
  let r = await run('帮我列个行李清单');
  assert.equal(r.workbench.completed, 4);
  assert.equal(r.workbench.next[0].key, 'reminder');

  const msg = r.workbench.next[0].message;
  r = await run(msg);
  assert.equal(r.workbench.completed, 5, '工作台应前进到 5/7');
  assert.ok((r.workbench.stages || []).find((s) => s.key === 'reminder')?.done, '提醒阶段应完成');
  assert.equal(r.workbench.next[0].key, 'calendar', '下一步应变成日历');
});

test('发确认清单后工作台不倒退', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  await run('我想去成都玩3天，12月25日出发，预算5000');
  await run('帮我列个行李清单');
  await run('为成都的行程做出发提醒');
  const before = (await run('查看最新行程')).workbench.completed;
  const r = await run(CONFIRM_MSG);
  assert.equal(r.workbench.completed, before, '工作台进度不该倒退');
});

test('带行程修饰的导出日历长句可识别并推进到保存行程', async () => {
  const fallback = [{ key: 'calendar', label: '导出日历', message: '把成都的行程导出到日历' }];
  const action = workbench.validateSmartAction('calendar', {
    label: '导出日历',
    message: '请导出成都5天行程（12月27日-31日）的ICS日历文件',
  }, fallback);
  assert.ok(action, '带“导出…ICS 日历文件”的长句应通过校验');

  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  await run('我想去成都玩5天，12月27日出发，预算5000');
  await run('帮我列个行李清单');
  let r = await run('为成都（2026-12-27 至 2026-12-31）的行程做出发提醒');
  assert.equal(r.workbench.completed, 5, '提醒完成后应到 5/7');
  assert.equal(r.workbench.next[0].key, 'calendar');

  r = await run('请导出成都5天行程（12月27日-31日）的ICS日历文件');
  assert.equal(r.intent, 'calendar_export', '长句应识别为日历导出，而不是 plan_trip');
  assert.equal(r.action, 'calendar_exported');
  assert.equal(r.workbench.completed, 6, '工作台应前进到 6/7');
  assert.ok((r.workbench.stages || []).find((s) => s.key === 'calendar')?.done, '日历阶段应完成');
  assert.equal(r.workbench.next[0].key, 'saved', '下一步应变成保存行程');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
