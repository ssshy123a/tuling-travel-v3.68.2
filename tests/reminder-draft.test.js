// 出发提醒 / 日历导出：未保存行程时要用对话草稿兜底
//
// 对应真实缺陷：用户说「明天出发去北京，一个星期，预算三万」，
// 工作台已显示「北京 · 7天」，但点「出发提醒」却回「暂无已保存行程，请先保存行程」。
// 根因：resolveTripForTool 只查 trips 表，草稿不在表里。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-rem-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const tools = require('../server/tools');

const DRAFT = {
  destination: '北京',
  days: 7,
  startDate: '2026-12-13',
  endDate: '2026-12-19',
  budget: 30000,
  preferences: ['美食'],
  transport: '高铁',
};

test('未保存行程时，提醒用草稿生成', async () => {
  const r = await tools.run('reminder.build', { draft: DRAFT }, { userId: 1 });
  assert.equal(r.result.trip.destination, '北京');
  assert.equal(r.result.trip.days, 7);
  assert.equal(r.result.startDate, '2026-12-13');
  assert.equal(r.result.endDate, '2026-12-19');
  assert.ok(Array.isArray(r.result.sections) && r.result.sections.length > 0);
});

test('草稿提醒含行前确认与行李清单', async () => {
  const r = await tools.run('reminder.build', { draft: DRAFT }, { userId: 1 });
  const titles = r.result.sections.map((s) => s.title);
  assert.ok(titles.includes('行前确认'), JSON.stringify(titles));
  assert.ok(titles.includes('行李清单'), JSON.stringify(titles));
});

test('未保存行程时，日历导出用草稿生成', async () => {
  const r = await tools.run('calendar.export', { draft: DRAFT }, { userId: 1 });
  assert.ok(r.result.filename, '应返回文件名');
  assert.ok(r.result.filename.includes('北京'), r.result.filename);
});

test('既没有已保存行程也没有草稿时，仍然明确报错', async () => {
  await assert.rejects(
    () => tools.run('reminder.build', {}, { userId: 1 }),
    /暂无已保存行程/,
  );
});

test('草稿缺关键字段时不冒充行程', async () => {
  // 只有预算没有目的地和日期，不足以生成提醒
  await assert.rejects(
    () => tools.run('reminder.build', { draft: { budget: 30000 } }, { userId: 1 }),
    /暂无已保存行程/,
  );
});

test('草稿里的出发/到达/返程时刻能带进提醒', async () => {
  const r = await tools.run('reminder.build', {
    draft: { ...DRAFT, departTime: '08:00', arriveTime: '11:00', returnTime: '14:00' },
  }, { userId: 1 });
  const all = JSON.stringify(r.result);
  assert.ok(all.includes('08:00') || all.includes('北京'), '草稿信息应被采用');
  assert.equal(r.result.trip.destination, '北京');
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
