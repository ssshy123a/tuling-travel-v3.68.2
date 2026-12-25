// 最终审计修复回归
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-final-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
const i = require('../server/intent');
const intentSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'intent.js'), 'utf8');
const toolsSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'tools.js'), 'utf8');

test('混合意图不被天气守卫吞掉，纯天气问句仍短路', async () => {
  let r = await i.recognize('成都天气怎么样，把行程改成5天，保存行程', { hasDraft: true, useLlm: false });
  assert.notEqual(r.intent, 'query_weather', '混合意图不应被天气短路');
  r = await i.recognize('明天成都天气改成后天呢', { hasDraft: true, useLlm: false });
  assert.equal(r.intent, 'query_weather', '纯天气问句仍应 query_weather');
});

test('ICS 导出：转义 \\r/逗号/分号，并按 RFC 5545 折行（75 字节）', async () => {
  const tools = require('../server/tools');
  const baseTrip = { id: 5, destination: '测试城', start_date: '2026-12-25', end_date: '2026-12-25', days: 1 };

  // 短内容：验证转义（不触发折行）
  const escTrip = { ...baseTrip, itinerary: [{ day: 1, date: '2026-12-25', items: [{ time: '08:00', name: 'A\r\nB,C;D' }] }] };
  const escOut = await tools.run('calendar.export', { trip: escTrip }, { userId: 1 });
  const escContent = escOut.result.content;
  assert.match(escContent, /^BEGIN:VCALENDAR/, '应输出 VCALENDAR 头');
  assert.match(escContent, /DESCRIPTION:08:00 A\\r\\nB\\,C\\;D/, '应转义回车、逗号、分号');

  // 长内容：验证 75 字节折行（CRLF + 空格续行）
  const foldTrip = { ...baseTrip, itinerary: [{ day: 1, date: '2026-12-25', items: [{ time: '09:00', name: '长'.repeat(60) }] }] };
  const foldOut = await tools.run('calendar.export', { trip: foldTrip }, { userId: 1 });
  const foldContent = foldOut.result.content;
  for (const line of foldContent.split('\r\n').filter(Boolean)) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, '每行不应超过 75 字节：' + line.slice(0, 20));
  }
  assert.ok(foldContent.includes('\r\n '), '超长行应按 RFC 5545 折行（CRLF + 空格）');
  assert.ok(foldContent.endsWith('\r\n'), '输出应以 CRLF 结束');
});

test('非法日期守卫：2月30日被拦下并给出当月最后一天建议（不依赖硬编码年份）', async () => {
  const agent = require('../server/agent');
  const r = await agent.handleChat('2月30日去成都玩2天', 1, null, {});
  assert.equal(r.action, 'invalid_date');
  assert.equal(r.intent, 'unknown');
  assert.match(r.reply, /不存在/);
  assert.match(r.reply, /2月28日/, '应按当月天数给出建议');
  assert.equal(r.draft, null, '非法日期不应写入草稿');
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
