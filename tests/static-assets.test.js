// T18 / BE-6：/favicon.ico 每次加载 404
//
// 目标：
// 1) GET /favicon.ico 返回 200/204（非 404）；
// 2) public/index.html 含 <link rel="icon" ...>（Q12 默认口径：data:, 内联，不加文件）；
// 3) 页面标题/结构不变；静态服务其它行为（/index.html、/style.css、目录穿越 403）不被破坏。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-static-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '', 'utf8');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';

const db = require('../server/db');
const { createServer } = require('../server/index');

let server;
let base;

test.before(async () => {
  db.open();
  server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((r) => server.close(r));
  try { db.close(); } catch (_) { /* ignore */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('GET /favicon.ico 非 404（200/204，Q12 默认口径：不新增文件）', async () => {
  const res = await fetch(`${base}/favicon.ico`);
  const body = await res.text();
  assert.ok([200, 204].includes(res.status), `status=${res.status} body=${body.slice(0, 80)}`);
  assert.ok(!/404 Not Found/.test(body), '不应返回 404 文案');
  // 不应真的新增 public/favicon.ico 文件（data: 内联口径）
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'public', 'favicon.ico')), false, '不应新增 favicon.ico 文件');
});

test('index.html 含 icon link（data: 内联），标题/结构不变', async () => {
  const res = await fetch(`${base}/index.html`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<link[^>]+rel=["']icon["'][^>]*href=["']data:,[^"']*["'][^>]*>/i, '应有 <link rel="icon" href="data:,">');
  assert.match(html, /<title>途灵 · 旅行规划与行李清单助手（上下文增强版）<\/title>/, '页面标题不变');
  assert.match(html, /id="app-version"/, '头部结构仍在');
  assert.match(html, /id="workbench-progress"/, '工作台结构仍在');
});

test('静态服务其它行为不变：/style.css 200、目录穿越 403', async () => {
  const css = await fetch(`${base}/style.css`);
  assert.equal(css.status, 200);
  assert.ok((await css.text()).length > 100);
  // .. 穿越：Node fetch 会规范化 URL，这里直接构造请求路径测服务端口径
  const res = await fetch(`${base}/..%2f..%2fserver%2f.env`);
  assert.ok([403, 404].includes(res.status), `目录穿越应被拒绝：status=${res.status}`);
});
