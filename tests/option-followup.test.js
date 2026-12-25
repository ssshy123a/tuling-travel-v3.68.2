// 选项接续：助手列出编号选项后，用户回「第二个 / 2 / 方案二 / B」要能选中。
//
// 之前用户回「第二个」只是被 LLM 当成"第二天"偶然理解对，没有真正的机制：
// 助手列选项时没记账，系统不知道在等一个选择。
//
// 实现：detectOptions 从回复里提取编号选项存 pendingOptions；
// 用户回序号时取对应项记为偏好并确认（action=option_selected）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-option-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const agent = require('../server/agent');

const OPTS = [
  { index: 1, text: '住春熙路附近' },
  { index: 2, text: '住宽窄巷子附近' },
  { index: 3, text: '住天府广场附近' },
];

test('detectOptions：识别数字编号、方案一、带 emoji/markdown 的格式', () => {
  assert.deepEqual(
    agent.detectOptions('给你三个方案：\n1. 住春熙路\n2. 住宽窄巷子\n3. 住天府广场')?.map((o) => o.text),
    ['住春熙路', '住宽窄巷子', '住天府广场'],
  );
  assert.deepEqual(
    agent.detectOptions('📍 **方案一：宽窄巷子附近**\n📍 **方案二：春熙路附近**')?.map((o) => o.index),
    [1, 2],
  );
  // 真实 LLM 格式：emoji + markdown + ｜ 分隔 + 乱序 + 长描述截断
  const messy = agent.detectOptions(
    '**方案二｜老城文化·宽窄巷子附近**——优势：步行可达\n'
    + '**方案一｜住春熙路附近**——优势：交通便利',
  );
  assert.deepEqual(messy.map((o) => o.index), [1, 2], '乱序选项应按序号排序');
  assert.equal(messy[1].text, '老城文化·宽窄巷子附近', '选项文本应截掉长描述');
  // Day1/Day2 是行程，不是选项
  assert.equal(agent.detectOptions('Day1 熊猫基地\nDay2 宽窄巷子'), null);
});

test('resolveOptionIndex：多种说法都解析成序号', () => {
  for (const [msg, idx] of [['第二个', 2], ['2', 2], ['方案二', 2], ['B', 2], ['第一个', 1], ['三', 3]]) {
    assert.equal(agent.resolveOptionIndex(msg), idx, `${msg} → ${idx}`);
  }
  for (const msg of ['Day2', '随便', '明天']) {
    assert.equal(agent.resolveOptionIndex(msg), null, `${msg} 不该解析成选项`);
  }
});

test('选项接续：回「第二个」选中第 2 项并记入偏好', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  await run('我想去成都玩3天');
  agent.saveState(cid, { pendingOptions: OPTS });

  const r = await run('第二个');
  assert.equal(r.action, 'option_selected');
  assert.match(String(r.reply), /住宽窄巷子附近/);
  assert.ok((r.workbench.preferences || []).some((p) => p.includes('宽窄巷子')), '选择应记入偏好');
  assert.equal(agent.loadState(cid).pendingOptions, null, '选项状态应清空');
});

test('「方案二」「B」也能选中同一项', async () => {
  for (const msg of ['方案二', 'B']) {
    let cid = null;
    const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
    await run('我想去成都玩3天');
    agent.saveState(cid, { pendingOptions: OPTS });
    const r = await run(msg);
    assert.equal(r.action, 'option_selected', `${msg} 应选中`);
    assert.ok((r.workbench.preferences || []).some((p) => p.includes('宽窄巷子')));
  }
});

test('防误伤：没有待选选项时回「第二个」不该乱选', async () => {
  let cid = null;
  const run = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  await run('我想去成都玩3天');
  const r = await run('第二个');
  assert.notEqual(r.action, 'option_selected', '没列过选项时不该触发');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
