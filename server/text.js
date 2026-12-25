// 文本读取增强：附件正文抽取 + 编码识别 + 行程线索解析
//
// 解决三类问题：
//   1. 中文文本附件乱码（GBK/GB18030/Big5/UTF-16 被当成 UTF-8 读）
//   2. Office/PDF 附件只当二进制，读不出正文
//   3. 长文本直接塞进上下文，既超长又抓不住行程线索
//
// 零依赖实现：docx/xlsx/pptx 用 zlib 解 ZIP 中央目录；PDF 抽取文本流；
// 编码靠 BOM + 统计判定，最后用 ICU 的 TextDecoder 解码（Node 内置）。
'use strict';

const zlib = require('zlib');

const MAX_TEXT_BYTES = 20 * 1024 * 1024;

// ---------------- 编码识别 ----------------

function bomOf(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { encoding: 'utf-8', skip: 3 };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { encoding: 'utf-16le', skip: 2 };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { encoding: 'utf-16be', skip: 2 };
  return null;
}

/** UTF-8 合法性校验：遇到非法序列立即返回 false，避免把 GBK 误当 UTF-8 */
function isValidUtf8(buf) {
  let i = 0;
  while (i < buf.length) {
    const b = buf[i];
    if (b < 0x80) { i += 1; continue; }
    let need;
    if (b >= 0xc2 && b <= 0xdf) need = 1;
    else if (b >= 0xe0 && b <= 0xef) need = 2;
    else if (b >= 0xf0 && b <= 0xf4) need = 3;
    else return false;
    if (i + need >= buf.length) return false;
    for (let k = 1; k <= need; k += 1) {
      if (buf[i + k] < 0x80 || buf[i + k] > 0xbf) return false;
    }
    i += need + 1;
  }
  return true;
}

/** 统计缓冲区里“零字节”分布，用来识别无 BOM 的 UTF-16 */
function guessUtf16(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  let oddZero = 0;
  let evenZero = 0;
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) {
      if (i % 2 === 0) evenZero += 1;
      else oddZero += 1;
    }
  }
  const half = sample.length / 2;
  if (oddZero > half * 0.6 && evenZero < half * 0.1) return 'utf-16le';
  if (evenZero > half * 0.6 && oddZero < half * 0.1) return 'utf-16be';
  return null;
}

/** 用 ICU 解码，失败返回 null（不抛错，交由上层回退） */
function tryDecode(buf, encoding) {
  try {
    const text = new TextDecoder(encoding, { fatal: false }).decode(buf);
    // 解码后仍大量出现替换字符，说明编码猜错了
    const bad = (text.match(/\uFFFD/g) || []).length;
    if (text.length && bad / text.length > 0.05) return null;
    return text;
  } catch (_) {
    return null;
  }
}

/**
 * 把一段字节解码成文本：
 * BOM > UTF-8 校验 > UTF-16 猜测 > GB18030 > Big5 兜底。
 * 返回 { text, encoding } 便于在界面上告知用户实际用的编码。
 */
function decodeBuffer(buf) {
  if (!buf || !buf.length) return { text: '', encoding: 'utf-8' };
  const bom = bomOf(buf);
  if (bom) {
    const body = buf.subarray(bom.skip);
    const text = tryDecode(body, bom.encoding);
    if (text != null) return { text, encoding: bom.encoding };
  }
  const utf16 = guessUtf16(buf);
  if (utf16) {
    const text = tryDecode(buf, utf16);
    if (text != null) return { text, encoding: utf16 };
  }
  if (isValidUtf8(buf)) {
    const text = tryDecode(buf, 'utf-8');
    if (text != null) return { text, encoding: 'utf-8' };
  }
  // GB18030 是 GBK/GB2312 的超集，覆盖绝大多数中文 Windows 文本
  for (const encoding of ['gb18030', 'big5']) {
    const text = tryDecode(buf, encoding);
    if (text != null && !/[\u0000-\u0008\u000E-\u001F]/.test(text.slice(0, 200))) {
      return { text, encoding };
    }
  }
  return { text: buf.toString('utf8'), encoding: 'utf-8' };
}

// ---------------- ZIP（docx/xlsx/pptx）----------------

/**
 * 解析 ZIP 中央目录，返回 [{ name, method, data }]。
 * 只做“读取”所需的最小实现：兼容 stored(0) 与 deflate(8) 两种压缩方式。
 */
function readZip(buf) {
  const entries = [];
  // 从尾部找 EOCD (0x06054b50)，最多回退 66KB（含注释）
  const tailStart = Math.max(0, buf.length - 66560);
  let eocd = -1;
  for (let i = buf.length - 22; i >= tailStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return entries;
  const count = buf.readUInt16LE(eocd + 10);
  // 条目数上限：防止上万小文件构造的解压/CPU DoS
  const MAX_ENTRIES = 200;
  let offset = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < Math.min(count, MAX_ENTRIES); i += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    // 定位本地文件头，跳过它自己的变长字段拿到数据起点
    if (localOffset + 30 <= buf.length && buf.readUInt32LE(localOffset) === 0x04034b50) {
      const lNameLen = buf.readUInt16LE(localOffset + 26);
      const lExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const raw = buf.subarray(dataStart, dataStart + compressedSize);
      entries.push({ name, method, raw });
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

let _extractBudget = 0;
function entryText(entry) {
  if (!entry) return null;
  try {
    // 解压炸弹防护：单个条目解压后不超过 MAX_TEXT_BYTES，否则抛错
  const data = entry.method === 8
    ? zlib.inflateRawSync(entry.raw, { maxOutputLength: MAX_TEXT_BYTES })
    : entry.raw;
    _extractBudget += data.length;
  if (_extractBudget > MAX_TEXT_BYTES) throw new Error('文档解压内容总量超限');
  return data.toString('utf8');
  } catch (_) {
    return null;
  }
}

function xmlToText(xml) {
  // 纵深防御：即使解压出来也截断到上限，避免超大字符串上跑多次正则
  if (typeof xml === 'string' && xml.length > MAX_TEXT_BYTES) xml = xml.slice(0, MAX_TEXT_BYTES);
  if (!xml) return '';
  return xml
    .replace(/<w:p[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/a:p>/g, '\n')
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractDocx(buf) {
  const entries = readZip(buf);
  // 正文 + 脚注/尾注；批注与页眉页脚通常不是行程信息，跳过
  const targets = ['word/document.xml', 'word/footnotes.xml', 'word/endnotes.xml'];
  const parts = [];
  for (const name of targets) {
    const text = xmlToText(entryText(entries.find((e) => e.name === name)));
    if (text) parts.push(text);
  }
  return parts.join('\n\n');
}

function extractPptx(buf) {
  const entries = readZip(buf)
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.name))
    .sort((a, b) => {
      const na = Number((a.name.match(/slide(\d+)/) || [])[1] || 0);
      const nb = Number((b.name.match(/slide(\d+)/) || [])[1] || 0);
      return na - nb;
    });
  return entries
    .map((e, i) => {
      const text = xmlToText(entryText(e));
      return text ? `【第 ${i + 1} 页】\n${text}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function extractXlsx(buf) {
  const entries = readZip(buf);
  const sharedXml = entryText(entries.find((e) => e.name === 'xl/sharedStrings.xml'));
  const shared = [];
  if (sharedXml) {
    const siRe = /<si>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = siRe.exec(sharedXml))) {
      const t = [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join('');
      shared.push(t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    }
  }
  const sheetNames = entries
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
    .sort((a, b) => Number(a.name.match(/sheet(\d+)/)[1]) - Number(b.name.match(/sheet(\d+)/)[1]));
  const out = [];
  for (const sheet of sheetNames.slice(0, 8)) {
    const xml = entryText(sheet);
    if (!xml) continue;
    const rows = [];
    const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(xml))) {
      const cells = [];
      // 先整段取 <c ...>value</c>，再单独读 t 属性：
      // 用一条正则同时抓属性和内容是行不通的（惰性量词会把属性跳过）
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cm;
      while ((cm = cellRe.exec(rm[1]))) {
        const attrs = cm[1];
        const type = (/\bt="([^"]*)"/.exec(attrs) || [])[1];
        const v = (cm[2].match(/<v[^>]*>([\s\S]*?)<\/v>/) || [])[1];
        const inline = [...cm[2].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join('');
        let value = inline || '';
        if (!value && v != null) value = type === 's' ? (shared[Number(v)] || '') : v;
        cells.push(String(value).replace(/\s+/g, ' ').trim());
      }
      if (cells.some(Boolean)) rows.push(cells.join('\t'));
    }
    if (rows.length) out.push(`【工作表 ${sheet.name}】\n${rows.slice(0, 300).join('\n')}`);
  }
  return out.join('\n\n');
}

// ---------------- PDF ----------------

/** PDF 文本流抽取：解压 FlateDecode 流，抽 Tj/TJ 里的字符串，按字面量还原 */
function extractPdf(buf) {
  const raw = buf.toString('latin1');
  const chunks = [];
  const streamRe = /stream\r?\n/g;
  let m;
  while ((m = streamRe.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    const slice = buf.subarray(start, end);
    let body = null;
    try {
      body = zlib.inflateSync(slice, { maxOutputLength: MAX_TEXT_BYTES }).toString('latin1');
    } catch (_) {
      try { body = zlib.inflateRawSync(slice, { maxOutputLength: MAX_TEXT_BYTES }).toString('latin1'); } catch (_) { body = null; }
    }
    if (!body) continue;
    if (!/\bT[jJ]\b/.test(body)) continue;
    chunks.push(body);
  }
  const texts = [];
  for (const body of chunks) {
    // (文字) Tj  与  [(文字) -100 (文字)] TJ
    const literal = /\((?:\\.|[^\\()])*\)/g;
    let lm;
    const lineParts = [];
    const opRe = /(\[(?:[^\][]|\\.)*\]\s*TJ)|(\((?:\\.|[^\\()])*\)\s*Tj)|(T\*)|(\bTd\b|\bTD\b)/g;
    let om;
    while ((om = opRe.exec(body))) {
      if (om[2]) {
        const lit = om[2].match(literal);
        if (lit) lineParts.push(lit.map(unescapePdfString).join(''));
      } else if (om[1]) {
        const lits = om[1].match(literal) || [];
        lineParts.push(lits.map(unescapePdfString).join(''));
      } else if (lineParts.length) {
        texts.push(lineParts.join(''));
        lineParts.length = 0;
      }
    }
    if (lineParts.length) texts.push(lineParts.join(''));
  }
  const text = texts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return readableRatio(text) > 0.6 ? text : '';
}

function unescapePdfString(literal) {
  const body = literal.slice(1, -1);
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== '\\') { out += ch; continue; }
    const nx = body[i + 1];
    if (nx === 'n') { out += '\n'; i += 1; } else if (nx === 'r') { out += '\r'; i += 1; } else if (nx === 't') { out += '\t'; i += 1; }
    else if (nx === 'b' || nx === 'f') { i += 1; } else if (nx >= '0' && nx <= '7') {
      const oct = body.slice(i + 1, i + 4).match(/^[0-7]{1,3}/);
      if (oct) { out += String.fromCharCode(parseInt(oct[0], 8)); i += oct[0].length; }
    } else if (nx === '\\' || nx === '(' || nx === ')') { out += nx; i += 1; } else { i += 1; }
  }
  return out;
}

/** 可读字符占比：用来判断抽出来的到底是正文还是字形编码（CID） */
function readableRatio(text) {
  if (!text) return 0;
  const sample = text.slice(0, 3000);
  const good = (sample.match(/[\u4e00-\u9fa5\u3000-\u303F\w\s，。！？、：；（）《》\-—…·,.!?:;()]/g) || []).length;
  return good / sample.length;
}

// ---------------- 统一入口 ----------------

const OFFICE_EXT = new Set(['.docx', '.xlsx', '.pptx']);
const BINARY_EXT = new Set(['.doc', '.xls', '.ppt', '.zip']);

/**
 * 从附件字节里抽取可读正文。
 * @returns {{ text: string, encoding: string, kind: string, note: string }}
 *   kind: text | docx | xlsx | pptx | pdf | binary
 */
function extract(buf, ext) {
  _extractBudget = 0;
  const e = String(ext || '').toLowerCase();
  if (!buf || !buf.length) return { text: '', encoding: '', kind: 'empty', note: '文件为空' };

  if (OFFICE_EXT.has(e)) {
    try {
      const text = e === '.docx' ? extractDocx(buf)
        : e === '.xlsx' ? extractXlsx(buf)
          : extractPptx(buf);
      if (text && text.trim()) {
        return { text: text.trim(), encoding: 'utf-8', kind: e.slice(1), note: '' };
      }
      return { text: '', encoding: '', kind: e.slice(1), note: '文档里没有可提取的文字（可能是纯图片/图表）' };
    } catch (err) {
      return { text: '', encoding: '', kind: e.slice(1), note: `文档解析失败：${err.message}` };
    }
  }

  if (e === '.pdf') {
    try {
      const text = extractPdf(buf);
      if (text) return { text, encoding: 'latin1(cid)', kind: 'pdf', note: '' };
      return {
        text: '',
        encoding: '',
        kind: 'pdf',
        note: '这个 PDF 是扫描件或使用了嵌入字体子集，取不到文字；请截图后按图片上传（会自动 OCR）',
      };
    } catch (err) {
      return { text: '', encoding: '', kind: 'pdf', note: `PDF 解析失败：${err.message}` };
    }
  }

  if (BINARY_EXT.has(e)) {
    return {
      text: '',
      encoding: '',
      kind: 'binary',
      note: `旧版 Office/压缩包（${e}）不支持直接读取正文；另存为 .docx/.xlsx/.pptx 或直接粘贴文字`,
    };
  }

  const cut = buf.length > MAX_TEXT_BYTES ? buf.subarray(0, MAX_TEXT_BYTES) : buf;
  const { text, encoding } = decodeBuffer(cut);
  return { text: text.replace(/\u0000/g, '').trim(), encoding, kind: 'text', note: '' };
}

// ---------------- 行程线索解析 ----------------

/**
 * 从自由文本里抽出行程线索（目的地/日期/天数/预算/交通/时段）。
 * 用轻量规则，不依赖大模型，保证离线也能用；结果供上下文注入。
 */
function tripClues(text, slots) {
  const raw = String(text || '');
  if (!raw.trim() || !slots) return null;
  const clues = [];
  if (slots.destination) clues.push(`目的地 ${slots.destination}`);
  if (slots.startDate) clues.push(`日期 ${slots.startDate}${slots.endDate && slots.endDate !== slots.startDate ? `~${slots.endDate}` : ''}`);
  if (slots.days) clues.push(`${slots.days} 天`);
  if (slots.budget) clues.push(`预算 ${slots.budget} 元`);
  if (slots.transport) clues.push(`交通 ${slots.transport}`);
  if (Array.isArray(slots.preferences) && slots.preferences.length) clues.push(`偏好 ${slots.preferences.join('、')}`);
  if (Array.isArray(slots.timeWindows) && slots.timeWindows.length) {
    clues.push(`时段 ${slots.timeWindows.map((w) => `${w.date || ''}${w.label}${w.time ? ` ${w.time}` : ''}`.trim()).join('、')}`);
  }
  return clues.length ? clues : null;
}

module.exports = {
  decodeBuffer, isValidUtf8, bomOf, guessUtf16,
  readZip, extract, extractDocx, extractXlsx, extractPptx, extractPdf, xmlToText,
  tripClues, readableRatio,
};
