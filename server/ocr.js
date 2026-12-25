// OCR 能力封装：支持三种引擎
//   windows = Windows 系统内置 OCR（离线、零依赖、默认）
//   llm     = 大模型视觉识别（通过 OCR_LLM_MODEL 配置视觉模型）
//   hybrid  = 大模型优先，失败自动回退系统 OCR
// 任一引擎失败都会返回结构化结果；hybrid 模式下保留主引擎错误作为 warning。
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const config = require('./config');
const llm = require('./llm');
const attachments = require('./attachments');

const SCRIPT = path.join(__dirname, 'ocr-windows.ps1');
const isWin = process.platform === 'win32';
const TIMEOUT_MS = 30000;

/**
 * T10/D9：PowerShell 输出解码。
 * Windows PowerShell 5.1 的 stdout 默认走控制台代码页（中文系统=GBK），
 * 直接按 UTF-8 解码会得到「��」——这里先按 UTF-8 解码并统计 U+FFFD 比例，
 * 比例异常（>=1%）时回退 TextDecoder('gbk')；同时剥掉 UTF-8 BOM（ps1 设置 OutputEncoding=UTF8 后会带）。
 */
let gbkDecoder = null;
const utf8Decoder = new TextDecoder('utf-8');
function decodePsOutput(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf == null ? '' : buf);
  if (!data.length) return '';
  let text = utf8Decoder.decode(data);
  const bad = (text.match(/\uFFFD/g) || []).length;
  if (bad > 0 && bad / Math.max(1, text.length) >= 0.01) {
    try {
      if (!gbkDecoder) gbkDecoder = new TextDecoder('gbk');
      const gbkText = gbkDecoder.decode(data);
      const badGbk = (gbkText.match(/\uFFFD/g) || []).length;
      if (badGbk < bad) text = gbkText;
    } catch (_) { /* 运行环境缺 gbk 解码器时保留 utf8 结果 */ }
  }
  return text.replace(/^\uFEFF/, '');
}

function windowsAvailable() {
  return isWin && fs.existsSync(SCRIPT);
}

function llmAvailable() {
  const v = llm.resolveVision();
  return Boolean(v.enabled);
}

function mode() {
  const m = String(config.ocrMode || 'windows').toLowerCase();
  return ['windows', 'llm', 'hybrid'].includes(m) ? m : 'windows';
}

function available() {
  const m = mode();
  if (m === 'windows') return windowsAvailable();
  if (m === 'llm') return llmAvailable();
  return windowsAvailable() || llmAvailable();
}

function status() {
  const m = mode();
  const vision = llm.resolveVision();
  const detail = {
    ok: true,
    mode: m,
    available: available(),
    windows: windowsAvailable(),
    llm: llmAvailable(),
    engine: m === 'llm' ? '大模型视觉识别' : m === 'hybrid' ? '大模型优先 + 系统 OCR 回退' : 'Windows.Media.Ocr（系统内置，离线）',
    languages: ['zh-Hans-CN', 'en-US', 'user-profile'],
    visionProvider: vision.provider,
    visionModel: vision.model || null,
    visionModelConfigured: Boolean(vision.model),
    note: '',
  };
  if (m === 'llm' && !llmAvailable()) {
    detail.note = '大模型 OCR 未配置视觉模型：请在 AI 设置中填写视觉模型，或切换回 windows/hybrid 模式。';
  } else if (m === 'hybrid' && !llmAvailable()) {
    detail.note = '大模型 OCR 未就绪，当前自动使用 Windows 内置 OCR。';
  } else if (m === 'windows' && !windowsAvailable()) {
    detail.note = '当前系统不支持 Windows 内置 OCR（需 Windows 10+）。';
  } else {
    detail.note = '图片上传后在对话中自动识别文字，也可调用 /api/ocr 单独识别。';
  }
  return detail;
}

function runScript(imagePath, language = 'zh-Hans-CN') {
  return new Promise((resolve) => {
    if (!windowsAvailable()) {
      return resolve({ ok: false, error: 'Windows 内置 OCR 不可用（仅支持 Windows 10+，且需存在 ocr-windows.ps1）', engine: 'windows' });
    }
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
      '-ImagePath', imagePath, '-Language', language];
    execFile('powershell.exe', args, { timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'buffer' },
      (err, stdoutBuf, stderrBuf) => {
        // T10/D9：stdout 以 buffer 读入，按 UTF-8/GBK 自动解码（不再让 Node 默认按 UTF-8 解 GBK 字节）
        const stdout = decodePsOutput(stdoutBuf);
        const stderr = decodePsOutput(stderrBuf);
        if (err && !stdout) {
          return resolve({ ok: false, error: `OCR 执行失败：${err.message}${stderr ? ` · ${String(stderr).slice(0, 300)}` : ''}`, engine: 'windows' });
        }
        try {
          const data = JSON.parse(stdout.trim());
          resolve({
            ok: Boolean(data.ok),
            text: String(data.text || ''),
            language: data.language,
            lines: Array.isArray(data.lines) ? data.lines : [],
            engine: 'windows',
            error: data.error || '',
          });
        } catch (e) {
          resolve({ ok: false, error: `OCR 结果解析失败：${e.message}`, raw: String(stdout).slice(0, 500), engine: 'windows' });
        }
      });
  });
}

async function runLlm(buffer, mime, language = 'zh-Hans-CN', options = {}) {
  try {
    const r = await llm.ocrImage({
      base64: buffer.toString('base64'),
      mime: mime || 'image/png',
      language,
    }, options);
    return {
      ok: true,
      text: r.text,
      language: r.language || language,
      lines: [],
      engine: 'llm',
      provider: r.provider,
      model: r.model,
      usage: r.usage || null,
      error: '',
    };
  } catch (e) {
    return { ok: false, error: e.message, code: e.code, engine: 'llm' };
  }
}

// 统一识别入口：根据 OCR_MODE 选择引擎，hybrid 失败时回退。
async function recognizeBuffer(buffer, mime, language = 'zh-Hans-CN', options = {}) {
  const m = mode();
  if (m === 'windows') {
    // 系统 OCR 需要文件路径，写入临时文件
    const tmpDir = path.join(attachments.UPLOAD_DIR, '.tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    // mime 扩展名白名单：防止 image/../../x 这类路径穿越
  const rawExt = mime && mime.startsWith('image/') ? String(mime.split('/')[1] || '').replace('jpeg', 'jpg') : 'png';
  const ext = /^[a-z0-9]{1,8}$/i.test(rawExt) ? `.${rawExt}` : '.png';
    const tmpFile = path.join(tmpDir, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
    try {
      fs.writeFileSync(tmpFile, buffer);
      return await runScript(tmpFile, language);
    } finally {
      try { fs.unlinkSync(tmpFile); } catch (_) { /* ignore */ }
    }
  }
  if (m === 'llm') {
    return runLlm(buffer, mime, language, options);
  }
  // hybrid：大模型优先，失败回退系统 OCR
  const primary = await runLlm(buffer, mime, language, options);
  if (primary.ok) return primary;
  const tmpDir = path.join(attachments.UPLOAD_DIR, '.tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  // mime 扩展名白名单：防止 image/../../x 这类路径穿越
  const rawExt = mime && mime.startsWith('image/') ? String(mime.split('/')[1] || '').replace('jpeg', 'jpg') : 'png';
  const ext = /^[a-z0-9]{1,8}$/i.test(rawExt) ? `.${rawExt}` : '.png';
  const tmpFile = path.join(tmpDir, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
  try {
    fs.writeFileSync(tmpFile, buffer);
    const fallback = await runScript(tmpFile, language);
    if (fallback.ok) fallback.warning = `大模型 OCR 失败，已回退系统 OCR：${primary.error}`;
    else fallback.error = `大模型 OCR：${primary.error}；系统 OCR：${fallback.error}`;
    return fallback;
  } finally {
    try { fs.unlinkSync(tmpFile); } catch (_) { /* ignore */ }
  }
}

// 识别已上传的附件（图片）；非图片返回友好错误。
async function recognizeAttachment(id, language = 'zh-Hans-CN', options = {}) {
  // D10/Q7=A：按 userId 校验附件归属（未传 userId 的内部调用不限制；路由一律传数字，缺省 1）
  const { userId, ...rest } = options || {};
  const found = attachments.getRaw(id, userId);
  if (!found) return { ok: false, error: '附件不存在', code: 'NOT_FOUND' };
  if (!found.item.isImage) {
    return { ok: false, error: 'OCR 仅支持图片（PNG/JPG/GIF/WebP/BMP）', code: 'NOT_IMAGE' };
  }
  const result = await recognizeBuffer(found.buf, found.item.mime, language, rest);
  return { ...result, attachment: attachments.publicInfo(found.item), code: result.ok ? 'OK' : 'OCR_FAILED' };
}

// 识别任意本地图片路径（内部使用）。
async function recognizeFile(imagePath, language = 'zh-Hans-CN') {
  const buf = fs.readFileSync(imagePath);
  const ext = path.extname(imagePath).slice(1).toLowerCase();
  const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext || 'png'}`;
  return recognizeBuffer(buf, mime, language);
}

// 从图片生成可注入对话的上下文文本。
function contextText(result) {
  if (!result || !result.ok || !result.text) return '';
  const text = result.text.trim();
  const engine = result.engine === 'llm' ? `大模型 ${result.model || ''}` : '系统 OCR';
  const lang = result.language && result.language !== 'zh-Hans-CN' && result.language !== 'zh' ? `（${result.language}）` : '';
  return `图片文字识别（${engine}${lang}）：\n${text}`;
}

module.exports = {
  available, status, mode, windowsAvailable, llmAvailable,
  recognizeAttachment, recognizeFile, recognizeBuffer, contextText, decodePsOutput, TIMEOUT_MS,
};
