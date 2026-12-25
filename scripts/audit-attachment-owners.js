#!/usr/bin/env node
// B3-T5 / O8：旧附件 ownerUserId 只读盘点 + 可选回填工具（默认 dry-run，绝不写库）。
//
// 用法：
//   node scripts/audit-attachment-owners.js [--data-dir <dir>] [--db <path>] [--uploads <dir>] [--json]
//   node scripts/audit-attachment-owners.js --apply --yes [--to-user <id>] [--data-dir <dir>] [--db <path>] [--uploads <dir>] ...
//
// 安全约束：
// - 默认 dry-run：以只读方式打开 SQLite（{ readOnly: true }），不写 index.json，不写 DB；
// - --apply 必须同时显式给 --yes，否则退出码 2 并拒绝写库（先打印影响行数）；
// - 只回填 ownerUserId 缺失/非法（非正整数）的条目，已有合法 owner 的条目不覆盖；不删除任何附件；
// - 不修改 server/data/app.db 除非显式指定 --apply --yes（默认路径仅用于只读盘点）。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = { apply: false, yes: false, json: true, toUser: null, dataDir: null, db: null, uploads: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--yes') out.yes = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--data-dir') out.dataDir = argv[++i];
    else if (a.startsWith('--data-dir=')) out.dataDir = a.slice('--data-dir='.length);
    else if (a === '--db') out.db = argv[++i];
    else if (a.startsWith('--db=')) out.db = a.slice('--db='.length);
    else if (a === '--uploads') out.uploads = argv[++i];
    else if (a.startsWith('--uploads=')) out.uploads = a.slice('--uploads='.length);
    else if (a === '--to-user') out.toUser = argv[++i];
    else if (a.startsWith('--to-user=')) out.toUser = a.slice('--to-user='.length);
    else if (!a.startsWith('-')) { /* 忽略位置参数 */ }
    else { throw new Error(`未知参数：${a}（用 --help 查看用法）`); }
  }
  return out;
}

function normOwner(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

function ownerState(item) {
  const raw = item && item.ownerUserId;
  if (raw === undefined || raw === null || raw === '') return 'missing';
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return 'present';
  return 'invalid';
}

function readJsonIndex(indexPath) {
  if (!fs.existsSync(indexPath)) return { items: [], exists: false, bytes: null };
  const bytes = fs.readFileSync(indexPath);
  let items = [];
  try {
    const parsed = JSON.parse(bytes.toString('utf8'));
    items = Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    throw new Error(`无法解析 ${indexPath}: ${e.message}`);
  }
  return { items, exists: true, bytes };
}

function collectReferences(db) {
  const links = [];
  const referencedByUserIdSets = new Map();
  const referencedByConversationIdSets = new Map();
  let messages = 0;
  let users = 0;
  let conversations = 0;
  try {
    users = Number(db.prepare('SELECT COUNT(*) AS n FROM users').get().n || 0);
  } catch (_) { /* 旧/最小库可能无 users 表 */ }
  try {
    conversations = Number(db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n || 0);
  } catch (_) { /* ignore */ }
  let rows = [];
  try {
    rows = db.prepare('SELECT id, conversation_id, user_id, content FROM messages').all();
  } catch (e) {
    throw new Error(`读取 messages 失败：${e.message}`);
  }
  messages = rows.length;
  for (const r of rows) {
    const content = String(r.content || '');
    const re = /<!--ATTACH:([^>]*)-->/g;
    let m;
    while ((m = re.exec(content))) {
      const ids = m[1].split(',').map((x) => x.trim()).filter(Boolean);
      for (const id of ids) {
        links.push({ id, messageId: r.id, conversationId: r.conversation_id, userId: r.user_id });
        const uid = r.user_id == null ? 'null' : String(r.user_id);
        if (!referencedByUserIdSets.has(uid)) referencedByUserIdSets.set(uid, new Set());
        referencedByUserIdSets.get(uid).add(id);
        const cid = r.conversation_id == null ? 'null' : String(r.conversation_id);
        if (!referencedByConversationIdSets.has(cid)) referencedByConversationIdSets.set(cid, new Set());
        referencedByConversationIdSets.get(cid).add(id);
      }
    }
  }
  const toCounts = (mp) => Object.fromEntries([...mp.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, set]) => [k, set.size]));
  return {
    users,
    conversations,
    messages,
    links: links.length,
    referencedDistinct: new Set(links.map((x) => x.id)).size,
    referencedByUserId: toCounts(referencedByUserIdSets),
    referencedByConversationId: toCounts(referencedByConversationIdSets),
    referencedIds: [...new Set(links.map((x) => x.id))],
  };
}

function audit(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(ROOT, 'server', 'data'));
  const dbPath = path.resolve(options.db || process.env.DB_PATH || path.join(dataDir, 'app.db'));
  const uploadDir = path.resolve(options.uploads || path.join(dataDir, 'uploads'));
  const indexPath = path.join(uploadDir, 'index.json');

  const idx = readJsonIndex(indexPath);
  const items = idx.items;
  const ownerMissing = [];
  const ownerInvalid = [];
  const ownerPresent = [];
  const effectiveByOwnerUserId = {};
  for (const item of items) {
    const st = ownerState(item);
    if (st === 'missing') ownerMissing.push(item.id);
    else if (st === 'invalid') ownerInvalid.push(item.id);
    else ownerPresent.push(item.id);
    const eff = String(normOwner(item.ownerUserId));
    effectiveByOwnerUserId[eff] = (effectiveByOwnerUserId[eff] || 0) + 1;
  }

  const diskFiles = fs.existsSync(uploadDir)
    ? fs.readdirSync(uploadDir).filter((f) => f !== 'index.json')
    : [];
  const storedInIndex = new Set(items.map((x) => x.stored).filter(Boolean));
  const missingFiles = [...storedInIndex].filter((f) => !diskFiles.includes(f)).sort();
  const orphanFiles = diskFiles.filter((f) => !storedInIndex.has(f)).sort();

  let dbStats = null;
  let dbError = null;
  let dbOpenedReadOnly = false;
  let db = null;
  try {
    if (!fs.existsSync(dbPath)) throw new Error(`数据库不存在：${dbPath}`);
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    dbOpenedReadOnly = true;
    dbStats = collectReferences(db);
  } catch (e) {
    dbError = e.message || String(e);
  } finally {
    try { if (db) db.close(); } catch (_) { /* ignore */ }
  }

  const indexIds = new Set(items.map((x) => x.id));
  const refIds = new Set(dbStats ? dbStats.referencedIds : []);
  const dbReferencedMissingInIndex = [...refIds].filter((id) => !indexIds.has(id)).sort();
  const indexNotReferencedInDb = [...indexIds].filter((id) => !refIds.has(id)).sort();

  return {
    ok: !dbError,
    mode: options.apply ? 'apply' : 'dry-run',
    dataDir,
    dbPath,
    uploadsDir: uploadDir,
    indexPath,
    index: {
      exists: idx.exists,
      total: items.length,
      ownerPresent: ownerPresent.length,
      ownerMissing: ownerMissing.length,
      ownerInvalid: ownerInvalid.length,
      effectiveByOwnerUserId,
      ownerMissingIds: ownerMissing.slice(0, 200),
      ownerInvalidIds: ownerInvalid.slice(0, 200),
    },
    db: {
      openedReadOnly: dbOpenedReadOnly,
      error: dbError,
      users: dbStats ? dbStats.users : null,
      conversations: dbStats ? dbStats.conversations : null,
      messages: dbStats ? dbStats.messages : null,
      attachmentLinks: dbStats ? dbStats.links : null,
      referencedDistinct: dbStats ? dbStats.referencedDistinct : null,
      referencedByUserId: dbStats ? dbStats.referencedByUserId : null,
      referencedByConversationId: dbStats ? dbStats.referencedByConversationId : null,
    },
    diff: {
      dbReferencedMissingInIndex,
      indexNotReferencedInDb,
      missingFiles,
      orphanFiles,
    },
    wouldUpdate: ownerMissing.length + ownerInvalid.length,
    updatedIds: [],
  };
}

function applyBackfill(options, report) {
  // 调用方必须先确定 options.yes === true；这里再做一次硬校验，避免误调。
  if (!options.yes) throw new Error('拒绝写库：需要显式 --yes');
  const target = Number(options.toUser == null ? 1 : options.toUser);
  if (!Number.isInteger(target) || target <= 0) throw new Error('--to-user 必须是正整数');
  const idx = readJsonIndex(report.indexPath);
  if (!idx.exists) throw new Error(`index.json 不存在：${report.indexPath}`);
  const updatedIds = [];
  for (const item of idx.items) {
    const st = ownerState(item);
    if (st === 'missing' || st === 'invalid') {
      item.ownerUserId = target;
      updatedIds.push(item.id);
    }
  }
  if (updatedIds.length) {
    fs.writeFileSync(report.indexPath, JSON.stringify(idx.items, null, 2), 'utf8');
  }
  report.mode = 'apply';
  report.toUser = target;
  report.wouldUpdate = updatedIds.length;
  report.updatedIds = updatedIds.slice(0, 200);
  report.applied = updatedIds.length > 0;
  report.backupHint = '写库前请自行备份 uploads/index.json（本工具不自动创建备份）';
  return report;
}

function main(argv) {
  let args;
  try { args = parseArgs(argv); } catch (e) {
    process.stderr.write(JSON.stringify({ ok: false, error: e.message }) + '\n');
    return 2;
  }
  if (args.help) {
    process.stdout.write('用法：node scripts/audit-attachment-owners.js [--data-dir <dir>] [--db <path>] [--uploads <dir>]\n'
      + '  默认 dry-run（只读 DB + 只读 index.json）；--db/--uploads 可分别指向隔离的 DB 与 uploads 目录；\n'
      + '  --apply --yes [--to-user <id>] 显式回填 ownerUserId 缺失/非法条目（--to-user 缺省 1）。\n');
    return 0;
  }
  if (args.apply && !args.yes) {
    process.stderr.write(JSON.stringify({
      ok: false,
      error: '拒绝写库：--apply 必须同时显式传 --yes（建议先跑 dry-run 并备份 uploads/index.json）',
    }) + '\n');
    return 2;
  }
  if (args.apply) {
    const target = Number(args.toUser == null ? 1 : args.toUser);
    if (!Number.isInteger(target) || target <= 0) {
      process.stderr.write(JSON.stringify({ ok: false, error: '--to-user 必须是正整数' }) + '\n');
      return 2;
    }
  }
  let report;
  try {
    report = audit(args);
  } catch (e) {
    process.stderr.write(JSON.stringify({ ok: false, error: e.message }) + '\n');
    return 1;
  }
  if (!report.ok) {
    process.stderr.write(JSON.stringify(report, null, 2) + '\n');
    return 1;
  }
  if (args.apply) {
    // 开启前输出影响行数（stdout 先打印 dry-run 影响；随后写 index.json）
    process.stdout.write(JSON.stringify({ beforeApply: { wouldUpdate: report.wouldUpdate, ownerMissing: report.index.ownerMissing, ownerInvalid: report.index.ownerInvalid } }) + '\n');
    try {
      report = applyBackfill(args, report);
    } catch (e) {
      process.stderr.write(JSON.stringify({ ok: false, error: e.message }) + '\n');
      return 2;
    }
  }
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { audit, applyBackfill, ownerState, normOwner };
