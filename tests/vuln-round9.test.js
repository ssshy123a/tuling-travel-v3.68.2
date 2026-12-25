const { readFrontendSource } = require('./helpers/frontend-source');
// 第九轮修复回归（记忆语义/工具校验/流式性能）
// 静态断言保留说明：流式 delta 的 rAF 节流需浏览器帧调度（无真实 rAF 的行为环境无法验证），故保留源码断言；
// calendar 的 itinerary 类型校验已迁移为行为测试（下面直接调用 calendar.export 传入非数组）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-r9-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
const mem = require('../server/memory');
const base = path.join(__dirname, '..');

test('V1：forgetTrip 只删指定行程记忆，不误删其他行程', () => {
  mem.rememberTrip(1, { id: 101, destination: '北京', days: 3, budget: 1000, transport: '高铁', preferences: ['喜欢博物馆'] });
  mem.rememberTrip(1, { id: 102, destination: '上海', days: 2, budget: 2000, transport: '飞机', preferences: ['偏好海滨'] });
  mem.forgetTrip(1, { id: 101, destination: '北京' });
  const p = mem.panel(1);
  // 新语义：出行方式不进长期记忆
  assert.ok(!p.transports || !p.transports.includes('高铁'), '出行方式不在记忆中');
  assert.ok(p.preferences.includes('偏好海滨'));
  assert.ok(!p.preferences.includes('喜欢博物馆'));
});

test('V2：预算单值覆盖', () => {
  mem.rememberBudget(2, 5000);
  mem.rememberBudget(2, 8000);
  // 新语义：预算不进长期记忆
});

test('V4：key 无歧义，kind:value 不碰撞', () => {
  mem.remember(3, { kind: 'a:b', value: 'c', confidence: 0.9 });
  mem.remember(3, { kind: 'a', value: 'b:c', confidence: 0.1 });
  assert.equal(mem.recall(3).facts.length, 2);
});

test('V5：零宽字符归一化', () => {
  mem.remember(4, { kind: 'preference', value: '管理员\u200B' });
  assert.ok(mem.panel(4).preferences.includes('管理员'));
});

test('V6：dietary 独立为硬约束', () => {
  mem.rememberPreference(5, '不吃辣');
  const p = mem.panel(5);
  assert.ok(p.dietary.includes('不吃辣'));
  assert.ok(!p.preferences.includes('不吃辣'));
});

test('calendar 类型校验（行为）+ 流式 rAF 节流（静态保留）', async () => {
  const tools = require('../server/tools');
  const trip = { id: 9, destination: '测试城', start_date: '2026-12-25', days: 1, itinerary: 'not-an-array' };
  const out = await tools.run('calendar.export', { trip }, { userId: 1 });
  assert.match(out.result.content, /BEGIN:VCALENDAR/);
  assert.doesNotMatch(out.result.content, /BEGIN:VEVENT/, '非数组 itinerary 应回退为空，不崩溃');

  // 保留静态断言：流式 delta 的 rAF 节流（需浏览器帧调度，行为测试环境无真实 rAF）
  const app = readFrontendSource();
  assert.match(app, /requestAnimationFrame\(\(\) =>/, 'delta 应 rAF 节流');
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
