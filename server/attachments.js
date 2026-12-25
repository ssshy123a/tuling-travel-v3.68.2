// 附件存储：本地文件系统 + JSON 索引，独立于业务数据库，不参与云同步。
// 提供上传（base64）、列表、读取、删除；限制大小与类型，路径严格校验防穿越。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

const UPLOAD_DIR = path.join(config.dataDir, 'uploads');
const INDEX_FILE = path.join(UPLOAD_DIR, 'index.json');
const MAX_SIZE = 20 * 1024 * 1024; // 单文件 20MB

// 允许的图片与常见文档扩展名
const ALLOWED_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp',
  '.txt', '.md', '.json', '.csv', '.log', '.pdf',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.zip',
]);

let index = null;

function loadIndex() {
  if (index) return index;
  try {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    if (fs.existsSync(INDEX_FILE)) {
      index = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
      if (!Array.isArray(index)) index = [];
    } else {
      index = [];
    }
  } catch (_) {
    index = [];
  }
  return index;
}

function saveIndex() {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(INDEX_FILE, JSON.stringify(loadIndex(), null, 2), 'utf8');
}

function sanitizeName(name) {
  const base = path.basename(String(name || 'file')).replace(/[\r\n\t"<>|\\/]/g, '_').slice(0, 120) || 'file';
  return base;
}

function mimeFromExt(ext) {
  const map = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
    '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
    '.log': 'text/plain; charset=utf-8', '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.zip': 'application/zip',
  };
  return map[ext] || 'application/octet-stream';
}

// 附件归属（D10/Q7=A）：ownerUserId 归一化；旧数据没有该字段时按默认用户 1 处理（不迁移历史附件）。
function normOwner(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

function ownerOf(item) {
  return normOwner(item && item.ownerUserId);
}

// 校验归属：未传 userId（内部调用）不做限制；传了就必须一致。对外路由一律传数字（缺省 1）。
function owns(item, userId) {
  if (userId === undefined || userId === null || userId === '') return true;
  return ownerOf(item) === normOwner(userId);
}

// 保存一个 base64 附件（或纯文本）。返回可公开使用的附件元数据。
function save({ name, mime, base64, text, kind, userId }) {
  const items = loadIndex();
  const original = sanitizeName(name);
  const ext = path.extname(original).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    throw new Error(`不支持的文件类型：${ext || '(无扩展名)'}；支持图片与常见文档/文本`);
  }
  let buf;
  if (base64 != null) {
    const clean = String(base64).replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
    // 严格 base64 校验：非法字符（如 %%%%）直接拒绝，避免静默存垃圾字节
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
      throw new Error('base64 内容非法');
    }
    buf = Buffer.from(clean, 'base64');
  } else if (text != null) {
    buf = Buffer.from(String(text), 'utf8');
  } else {
    throw new Error('附件内容为空');
  }
  if (!buf.length) throw new Error('附件内容为空');
  if (buf.length > MAX_SIZE) throw new Error(`文件过大（${(buf.length / 1048576).toFixed(1)}MB），上限 20MB`);

  const id = crypto.randomBytes(8).toString('hex');
  const stored = `${id}${ext}`;
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_DIR, stored), buf);

  const isImage = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext);
  const item = {
    id,
    name: original,
    stored,
    ext,
    // 忽略客户端传入的 mime：按扩展名白名单强制生成，防止 text/html 欺骗导致存储型 XSS
    mime: mimeFromExt(ext),
    size: buf.length,
    kind: kind || (isImage ? 'image' : 'file'),
    isImage,
    ownerUserId: normOwner(userId),
    createdAt: new Date().toISOString(),
  };
  items.push(item);
  saveIndex();
  return publicInfo(item);
}

function publicInfo(item) {
  return {
    id: item.id,
    name: item.name,
    mime: item.mime,
    size: item.size,
    kind: item.kind,
    isImage: Boolean(item.isImage),
    url: `/api/attachments/${encodeURIComponent(item.id)}/file`,
    createdAt: item.createdAt,
  };
}

function getRaw(id, userId) {
  const item = loadIndex().find((x) => x.id === id);
  if (!item || !owns(item, userId)) return null;
  const file = path.join(UPLOAD_DIR, item.stored);
  if (!fs.existsSync(file)) return null;
  return { item, buf: fs.readFileSync(file) };
}

function list(userId) {
  const items = loadIndex();
  const filtered = (userId === undefined || userId === null || userId === '')
    ? items
    : items.filter((x) => owns(x, userId));
  return filtered.map(publicInfo).reverse();
}

function remove(id, userId) {
  const items = loadIndex();
  const i = items.findIndex((x) => x.id === id);
  if (i < 0) return false;
  if (!owns(items[i], userId)) return false;
  const file = path.join(UPLOAD_DIR, items[i].stored);
  if (fs.existsSync(file)) {
    try { fs.unlinkSync(file); } catch (_) { /* ignore */ }
  }
  items.splice(i, 1);
  saveIndex();
  return true;
}

function resolveIds(ids, userId) {
  if (!Array.isArray(ids)) return [];
  const known = loadIndex();
  return ids.map((id) => known.find((x) => x.id === id))
    .filter((x) => Boolean(x) && owns(x, userId))
    .map(publicInfo);
}

module.exports = { save, getRaw, list, remove, resolveIds, publicInfo, UPLOAD_DIR, MAX_SIZE };
