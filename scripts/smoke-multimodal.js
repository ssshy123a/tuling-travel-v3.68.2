// 多模态冒烟测试：附件上传 + OCR + 对话携带附件
const fs = require('fs');
const path = require('path');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';

async function main() {
  const imagePath = process.argv[2] || path.join(__dirname, '..', 'public', 'logo.png');
  if (!fs.existsSync(imagePath)) {
    console.error('测试图片不存在：' + imagePath);
    process.exit(1);
  }
  const base64 = fs.readFileSync(imagePath).toString('base64');
  const name = path.basename(imagePath);
  console.log('1) 上传附件:', name, `${(base64.length / 1024).toFixed(0)}KB(b64)`);
  const up = await fetch(`${BASE}/api/attachments`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, base64 }),
  }).then((r) => r.json());
  if (!up.ok) throw new Error('上传失败：' + up.error);
  console.log('   附件 ID:', up.attachment.id, '图片:', up.attachment.isImage);

  console.log('2) OCR 识别...');
  const ocr = await fetch(`${BASE}/api/ocr`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: up.attachment.id }),
  }).then((r) => r.json());
  if (!ocr.ok) throw new Error('OCR 失败：' + (ocr.error || JSON.stringify(ocr)));
  console.log('   识别文本:', JSON.stringify(ocr.text.slice(0, 200)));

  console.log('3) 对话携带附件（非流式）...');
  const chat = await fetch(`${BASE}/api/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '图片里写了什么？', attachments: [up.attachment.id], ocr: true }),
  }).then((r) => r.json());
  if (!chat.ok) throw new Error('对话失败：' + chat.error);
  console.log('   回复:', String(chat.reply).slice(0, 160).replace(/\n/g, ' '));
  console.log('   附件回执:', JSON.stringify((chat.attachments || []).map((a) => ({ name: a.name, ocrOk: a.ocrOk }))));
  console.log('SMOKE_OK');
}

main().catch((e) => { console.error('SMOKE_FAIL', e.message); process.exit(1); });
