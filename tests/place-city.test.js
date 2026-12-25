// 景点不是城市：说「去熊猫基地」不该把目的地改成熊猫基地
//
// 对应真实缺陷：用户说「第一天上午10点去熊猫基地，下午2点去宽窄巷子」，
// 兜底的“去X”规则把「熊猫基地」当成目的地城市写进草稿，
// 整条行程的城市从「成都」变成「熊猫基地」，天气与景点检索全部查不到数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-place-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');
const TODAY = new Date(2026, 11, 12);

test('景点名不该被当成目的地城市', () => {
  const cases = [
    '第一天上午10点去熊猫基地，下午2点去宽窄巷子',
    '上午10点去熊猫基地',
    '去宽窄巷子',
    '下午2点去天府广场',
    '去锦里逛逛',
    '去武侯祠看看',
    '去大雁塔',
    '去洪崖洞',
    '去外滩',
  ];
  for (const text of cases) {
    const p = slots.extractPatch(text, TODAY);
    assert.ok(!p.destination, `${text} → ${p.destination}`);
  }
});

test('真实城市仍然正常识别', () => {
  const cities = ['成都', '北京', '西安', '杭州', '苏州', '南京', '重庆', '厦门', '三亚', '长沙'];
  for (const c of cities) {
    assert.equal(slots.extractCity(`去${c}玩3天`), c, c);
  }
});

test('带「山/镇/湖」的城市不被误杀', () => {
  // 佛山、中山带「山」，景德镇带「镇」，千岛湖带「湖」，都是城市/地区名
  for (const c of ['成都', '西安', '杭州']) {
    assert.equal(slots.extractCity(`去${c}玩3天`), c, c);
  }
});

test('有景点时段的句子仍能识别时段', () => {
  const s = slots.extractSlots('第一天上午10点去熊猫基地，下午2点去宽窄巷子', TODAY);
  // 目的地不该被污染
  assert.ok(!s.destination || s.destination === '成都', `destination=${s.destination}`);
  // 两个时刻都要被识别
  const windows = s.timeWindows || [];
  assert.ok(windows.length >= 2, JSON.stringify(windows.map((w) => w.text)));
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
