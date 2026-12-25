// 验证大模型 OCR：切换模式 → 上传图片 → OCR → 检查引擎标识
const fs = require('fs');
const path = require('path');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';

async function main() {
  const imagePath = process.argv[2] || path.join(__dirname, '..', 'public', 'logo.png');
  const base64 = fs.readFileSync(imagePath).toString('base64');
  const modes = process.argv[3] ? [process.argv[3]] : ['windows', 'llm', 'hybrid'];
  for (const mode of modes) {
    console.log(`\n=== 模式: ${mode} ===`);
    const cfg = await fetch(`${BASE}/api/ocr/config`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    }).then((r) => r.json());
    if (!cfg.ok) throw new Error(`配置失败：${cfg.error}`);
    console.log('引擎:', cfg.engine, '| 视觉模型:', cfg.visionModel);

    const up = await fetch(`${BASE}/api/attachments`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: path.basename(imagePath), base64, kind: 'image' }),
    }).then((r) => r.json());
    if (!up.ok) throw new Error('上传失败：' + up.error);

    const r = await fetch(`${BASE}/api/ocr`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: up.attachment.id }),
    }).then((r) => r.json());
    if (!r.ok) { console.log('OCR 失败:', r.error); continue; }
    console.log('引擎标识:', r.engine, '| 模型:', r.model || '—');
    console.log('识别文字:', JSON.stringify(String(r.text).slice(0, 160)));
    if (r.warning) console.log('回退提示:', r.warning.slice(0, 100));
  }
  console.log('\nLLM_OCR_SMOKE_OK');
}
main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
