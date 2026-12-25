// 极限漏洞回归：交通/偏好/时间词不能被误判为目的地
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-destbug-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;

const slots = require('../server/slots');
const agent = require('../server/agent');

test('交通方式变更不误判为目的地', () => {
  for (const w of ['飞机', '高铁', '火车', '动车', '地铁', '公交', '大巴', '出租车', '自驾', '轮渡', '船', '机票', '二等座']) {
    assert.equal(slots.extractDestinationChange(`改成${w}`), null, `改成${w} 不应是目的地`);
    assert.equal(slots.extractCity(`改成${w}`), null, `改成${w} 不应提取出城市`);
  }
});

test('偏好/时间/数量词不误判为目的地', () => {
  for (const w of ['美食', '轻松点', '不早起', '博物馆', '周一', '明天', '2个人', '5000', '预算']) {
    assert.equal(slots.extractDestinationChange(`改成${w}`), null, `改成${w} 不应是目的地`);
  }
});

test('正常目的地变更仍能识别', () => {
  for (const t of ['改去西安', '算了还是去重庆吧', '改成成都', '改到上海', '换成长沙', '还是去北京吧']) {
    assert.ok(slots.extractDestinationChange(t), `${t} 应识别出目的地`);
  }
});

test('端到端：说"改成飞机"只改交通，目的地不变', async () => {
  const st = { cid: null };
  const run = async (m) => { const r = await agent.handleChat(m, 1, st.cid, {}); if (r.conversationId) st.cid = r.conversationId; return r; };
  await run('我想去南京玩3天，12月25日出发');
  let r = await run('改成飞机');
  assert.equal(r.workbench.destination, '南京', '目的地不能被改成飞机');
  assert.equal(agent.loadState(st.cid).draft.transport, '飞机', '交通方式应更新');
  assert.equal(agent.loadState(st.cid).draft.destination, '南京');
  r = await run('改成美食');
  assert.equal(r.workbench.destination, '南京', '偏好变更不能改目的地');
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
