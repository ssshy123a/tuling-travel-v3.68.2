// T10 / D9：Windows OCR 中文乱码（PowerShell stdout 用 GBK 输出，Node 按 UTF-8 解码）
//
// 覆盖：
// 1) decodePsOutput 的 UTF-8 / GBK 字节单测（跨平台都跑）；
// 2) Windows-only 集成：直接跑 ocr-windows.ps1、POST /api/ocr（mode=windows）、
//    聊天「识别这张图片」（附件 OCR 上下文）——中文正确、无 U+FFFD；
//    非 Windows 环境自动 skip。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuling-ocrwin-'));
process.env.ENV_PATH = path.join(tmp, '.env');
fs.writeFileSync(process.env.ENV_PATH, '', 'utf8');
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.USE_MOCK = '1';
process.env.LLM_PROVIDER = 'local';
process.env.WEATHER_BASE_URL = 'http://127.0.0.1:1/v1';

const ocr = require('../server/ocr');
const db = require('../server/db');
const attachments = require('../server/attachments');
const { createServer } = require('../server/index');

const isWin = process.platform === 'win32';

test('decodePsOutput：UTF-8 字节正常解码', () => {
  const text = '{"ok":true,"text":"成都三日游 TULING 2026"}';
  const out = ocr.decodePsOutput(Buffer.from(text, 'utf8'));
  assert.equal(out, text);
  assert.equal(JSON.parse(out).text, '成都三日游 TULING 2026');
});

test('decodePsOutput：GBK 字节自动回退（PowerShell 默认输出）', () => {
  // 「成都三日游」= GBK b3c9 b6bc c8fd c8d5 d3ce
  const gbk = Buffer.concat([
    Buffer.from('{"ok":true,"text":"', 'ascii'),
    Buffer.from('b3c9b6bcc8fdc8d5d3ce', 'hex'),
    Buffer.from(' TULING 2026"}', 'ascii'),
  ]);
  const out = ocr.decodePsOutput(gbk);
  assert.ok(!out.includes('\uFFFD'), `不应有替换字符：${JSON.stringify(out.slice(0, 60))}`);
  const data = JSON.parse(out);
  assert.equal(data.text, '成都三日游 TULING 2026');
});

test('decodePsOutput：带 BOM 的 UTF-8 也能解析（ps1 设 OutputEncoding=UTF8 后）', () => {
  const text = '{"ok":true,"text":"成都三日游"}';
  const bom = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text, 'utf8')]);
  const out = ocr.decodePsOutput(bom);
  assert.equal(JSON.parse(out).text, '成都三日游');
});

function makeTestPng() {
  const png = path.join(tmp, 'ocr-test.png');
  // 用 Windows PowerShell + System.Drawing 绘制中文测试图；
  // ps1 必须带 UTF-8 BOM，否则 Windows PowerShell 5.1 会按 ANSI 读脚本、中文变乱码。
  const script = `Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 1000, 220
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::White)
$font = New-Object System.Drawing.Font('Microsoft YaHei', 56)
$g.DrawString('成都三日游 TULING 2026', $font, [System.Drawing.Brushes]::Black, 20, 60)
$g.Dispose()
$bmp.Save('${png.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
`;
  const mk = path.join(tmp, 'mk-ocr-image.ps1');
  fs.writeFileSync(mk, `\uFEFF${script}`, 'utf8');
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', mk], {
    windowsHide: true, timeout: 60000,
  });
  return png;
}

test('Windows 集成：ocr-windows.ps1 输出中文正确、JSON 可解析', { skip: !isWin || !ocr.windowsAvailable() }, () => {
  const png = makeTestPng();
  const ps1 = path.join(__dirname, '..', 'server', 'ocr-windows.ps1');
  const raw = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1,
    '-ImagePath', png, '-Language', 'zh-Hans-CN',
  ], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 30000, windowsHide: true });
  const text = ocr.decodePsOutput(raw);
  const data = JSON.parse(text);
  assert.equal(data.ok, true, `ps1 应成功：${text.slice(0, 200)}`);
  // Windows OCR 会在汉字之间插空格（"成 都 三 日 游"），比对时去掉空白
  assert.ok(data.text.replace(/\s+/g, '').includes('成都三日游'), `识别文本应含中文：${JSON.stringify(data.text)}`);
  assert.ok(!data.text.includes('\uFFFD'), `不应有 U+FFFD：${JSON.stringify(data.text)}`);
});

test('Windows 集成：POST /api/ocr（mode=windows）与聊天附件 OCR 无乱码', { skip: !isWin || !ocr.windowsAvailable() }, async () => {
  const png = makeTestPng();
  const base64 = fs.readFileSync(png).toString('base64');
  db.open();
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body) => {
    const res = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    // 1) POST /api/ocr {id, mode:'windows'} —— 先上传附件
    const up = await post('/api/attachments', { name: 'ocr-test.png', base64, kind: 'image', userId: 9201 });
    assert.equal(up.status, 200, JSON.stringify(up.body).slice(0, 150));
    const id = up.body.attachment.id;
    const r = await post('/api/ocr', { id, mode: 'windows', language: 'zh-Hans-CN', userId: 9201 });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    assert.equal(r.body.ok, true);
    assert.ok(String(r.body.text || '').replace(/\s+/g, '').includes('成都三日游'), `OCR text：${JSON.stringify(r.body.text)}`);
    assert.ok(!String(r.body.text || '').includes('\uFFFD'), 'OCR text 不应有 U+FFFD');

    // 2) 聊天「识别这张图片」：附件 OCR 上下文注入，回复/附件详情无乱码
    const chat = await post('/api/chat', { message: '识别这张图片', userId: 9201, attachments: [id] });
    assert.equal(chat.status, 200, JSON.stringify(chat.body).slice(0, 200));
    assert.ok(!String(chat.body.reply || '').includes('\uFFFD'), `reply 不应有 U+FFFD：${JSON.stringify(String(chat.body.reply || '').slice(0, 120))}`);
    const item = (chat.body.attachments || [])[0];
    assert.ok(item, '响应应带附件详情');
    assert.equal(item.ocrOk, true);
    assert.ok(String(item.ocrText || '').replace(/\s+/g, '').includes('成都三日游'), `附件 ocrText：${JSON.stringify(item.ocrText)}`);
  } finally {
    await new Promise((r) => server.close(r));
    try { attachments.remove; } catch (_) { /* ignore */ }
  }
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
