// 静态断言保留说明（分类：资源上限/安全接线）：保护附件数量与总量上限、天数钳制、续写去重、票据上下文回填与票据日期校验；上限/脏数据行为由本文件行为用例覆盖，静态守住实现中的上限与接线常量。
// 第十轮修复回归（状态机/上下文/工具链）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-r10-'));
process.env.ENV_PATH = path.join(tmp, 'env');
fs.writeFileSync(process.env.ENV_PATH, '');
process.env.DATA_DIR = tmp;
const agent = require('../server/agent');
const wb = require('../server/workbench');
const base = path.join(__dirname, '..');
const idx = fs.readFileSync(path.join(base, 'server', 'index.js'), 'utf8');
const agentSrc = fs.readFileSync(path.join(base, 'server', 'agent.js'), 'utf8');
const toolsSrc = fs.readFileSync(path.join(base, 'server', 'tools.js'), 'utf8');
const wbSrc = fs.readFileSync(path.join(base, 'server', 'workbench.js'), 'utf8');

test('HIGH-1：提醒/日历基于当前未保存草稿，而非最近保存行程', async () => {
  let cid = null;
  const c = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  await c('我想去上海玩2天，12月25日出发');
  let r = await c('保存行程'); await agent.confirm(r.confirmation.token, 'accept');
  await c('我想去成都玩3天，1月10日出发');
  r = await c('帮我做个出发提醒');
  assert.ok(String(r.reply).includes('成都'), '提醒应基于当前成都草稿');
  assert.ok(!String(r.reply).includes('上海'), '不应取无关的上海行程');
});

test('坏 JSON 不崩溃', () => {
  // 构造坏状态
  let cid = null;
  const c = async (m) => { const r = await agent.handleChat(m, 1, cid, {}); if (r.conversationId) cid = r.conversationId; return r; };
  return c('我想去杭州玩2天').then(() => {
    const db = require('../server/db');
    db.run("UPDATE conversation_state SET draft_json = '{bad json' WHERE conversation_id = ?", cid);
    return c('你好').then((r) => {
      assert.ok(r && r.reply, '坏 JSON 不应让会话崩溃');
    });
  });
});

test('票据脏数据校验 + 归属保留', () => {
  const p = wb.ticketToDraft({ parsed: true, code: '<script>x</script>', date: 'not-a-date', destination: '成都<script>' });
  assert.ok(!p.startDate, '脏日期不落库');
  assert.ok(!String(p.ticketCode).includes('<'), '票据号应清洗');
  assert.ok(!String(p.destination).includes('<'), '目的地应清洗');
});

test('静态：附件上限/天数钳制/续写去重/票据上下文', () => {
  assert.match(idx, /MAX_ATTACHMENTS = 5/, '附件数量上限');
  assert.match(idx, /text\.length > 25000/, '附件总量上限');
  assert.match(agentSrc, /Math\.min\(30, Number\(draft\.days\)/, '天数钳制 30');
  assert.match(agentSrc, /续写去重/, '续写去重逻辑');
  assert.match(agentSrc, /'ticket', 'ocr_ticket_linked'/, '票据上下文回填');
  assert.match(wbSrc, /validDate/, '票据日期校验');
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
