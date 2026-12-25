// 按天修改行程：用户更新某一天后，草稿、聊天响应与当前行程表必须立即一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-day-plan-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '', 'utf8');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const agent = require('../server/agent');
const slots = require('../server/slots');

function makeRunner(userId) {
  let cid = null;
  const run = async (message) => {
    const r = await agent.handleChat(message, userId, cid, {});
    cid = r.conversationId || cid;
    return r;
  };
  return { run, getCid: () => cid };
}

test('第一天去丹霞山：写入草稿并同步到当前行程表', async () => {
  const { run, getCid } = makeRunner(98101);
  let r = await run('我想去韶关三天，预算八千');
  assert.equal(r.draft.destination, '韶关');
  assert.equal((r.draft.itinerary || []).length, 3);
  const untouched = JSON.stringify(r.draft.itinerary.slice(1));

  r = await run('第一天去丹霞山');
  assert.equal(r.intent, 'adjust_trip');
  assert.equal(r.action, 'adjust_applied');

  const day1 = r.draft.itinerary.find((day) => Number(day.day) === 1);
  assert.ok((day1.items || []).some((item) => item.name === '丹霞山'), '草稿第 1 天应包含丹霞山');
  assert.equal(JSON.stringify(r.draft.itinerary.slice(1)), untouched, '其他日期应保持原样');

  const currentDay1 = r.workbench.currentTrip.itinerary.find((day) => Number(day.day) === 1);
  assert.ok((currentDay1.items || []).some((item) => item.name === '丹霞山'), '聊天响应里的当前行程表应同步更新');
  assert.match(String(r.reply), /丹霞山/);
  assert.match(String(r.reply), /其他日期保持不变/);

  const persisted = agent.loadState(getCid()).draft.itinerary.find((day) => Number(day.day) === 1);
  assert.ok((persisted.items || []).some((item) => item.name === '丹霞山'), '草稿应已持久化，刷新后不能回退');
});

test('按天改行程解析支持常见说法，并拒绝咨询句', () => {
  assert.deepEqual(slots.extractDaySpotChange('第一天去丹霞山'), { day: 1, place: '丹霞山' });
  assert.deepEqual(slots.extractDaySpotChange('Day2 去南华寺'), { day: 2, place: '南华寺' });
  assert.deepEqual(slots.extractDaySpotChange('把第三天换成丹霞山'), { day: 3, place: '丹霞山' });
  assert.deepEqual(slots.extractDaySpotChange('第一天安排丹霞山一日游'), { day: 1, place: '丹霞山' });

  for (const inquiry of [
    '第一天去丹霞山怎么样',
    '第一天去丹霞山可以吗',
    '第一天去丹霞山要多久',
    '第一天去丹霞山多少钱',
    '第一天适合去哪',
  ]) {
    assert.equal(slots.extractDaySpotChange(inquiry), null, `${inquiry} 不应写入行程`);
  }
});

test('景点名包含当前城市时仍按天更新，不被当成重复目的地', async () => {
  const { run } = makeRunner(98102);
  await run('我想去成都三天');
  const r = await run('第一天去成都大熊猫基地');
  assert.equal(r.action, 'adjust_applied');
  const day1 = r.draft.itinerary.find((day) => Number(day.day) === 1);
  assert.ok((day1.items || []).some((item) => item.name === '成都大熊猫基地'));
  assert.equal(r.draft.destination, '成都', '目的地不应被误改成景点名');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
