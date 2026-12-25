#!/usr/bin/env node
// B6-T1 / O8：历史空会话只读盘点 + 可选清理工具（默认 dry-run，绝不写库）。
//
// 用法：
//   node scripts/audit-empty-conversations.js [--db <path>]
//   node scripts/audit-empty-conversations.js --apply --yes --db <path> --backup <backup-db> [--allow-formal]
//
// 安全约束：
// - 默认 dry-run：SQLite 以 { readOnly: true } 打开；不写 DB/不删会话/不删附件；
// - --apply 必须同时显式给 --yes、--db、--backup；缺任一参数退出码 2 零写入；
// - 默认拒绝清理正式 server/data/app.db；如产品确认并手工备份后需显式 --allow-formal；
// - 只删除「无消息、无附件引用，且无 conversation_state/tool_calls/chat_logs/confirmations 关联行」的空会话；
//   有消息（含仅 system 消息）、有附件引用、有关联状态/日志的会话一律保留；不处理上传文件。
'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_DB = path.join(ROOT, 'server', 'data', 'app.db');

function parseArgs(argv) {
  const out = { db: null, apply: false, yes: false, backup: null, allowFormal: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i];
    else if (a.startsWith('--db=')) out.db = a.slice('--db='.length);
    else if (a === '--backup') out.backup = argv[++i];
    else if (a.startsWith('--backup=')) out.backup = a.slice('--backup='.length);
    else if (a === '--apply') out.apply = true;
    else if (a === '--yes') out.yes = true;
    else if (a === '--allow-formal') out.allowFormal = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--json') { /* 兼容占位；始终输出 JSON */ }
    else if (!a.startsWith('-')) { /* 忽略位置参数 */ }
    else { throw new Error(`未知参数：${a}（用 --help 查看用法）`); }
  }
  return out;
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function relatedCounts(db, table) {
  if (!tableExists(db, table)) return new Map();
  const rows = db.prepare(`SELECT conversation_id, COUNT(*) AS n FROM ${table}
    WHERE conversation_id IS NOT NULL GROUP BY conversation_id`).all();
  return new Map(rows.map((r) => [Number(r.conversation_id), Number(r.n)]));
}

function summaryOf(report) {
  return {
    total: report.total,
    emptyNoMessages: report.emptyNoMessages,
    onlySystemMessages: report.onlySystemMessages,
    withNonSystemMessages: report.withNonSystemMessages,
    attachmentReferenced: report.attachmentReferenced,
    candidates: report.candidates,
    safeToDelete: report.safeToDelete,
    blockedByRelatedRows: report.blockedByRelatedRows.length,
  };
}

function collectReport(db, dbPath, mode) {
  if (!tableExists(db, 'conversations')) throw new Error('数据库缺少 conversations 表');
  if (!tableExists(db, 'messages')) throw new Error('数据库缺少 messages 表');
  const rows = db.prepare(`SELECT c.id, c.user_id, c.title, c.created_at, c.updated_at,
      (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
      (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'system') AS system_count,
      (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.role <> 'system') AS non_system_count,
      (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.content LIKE '%<!--ATTACH:%') AS attachment_ref_rows
    FROM conversations c ORDER BY c.id`).all();

  const related = {
    state: relatedCounts(db, 'conversation_state'),
    toolCalls: relatedCounts(db, 'tool_calls'),
    chatLogs: relatedCounts(db, 'chat_logs'),
    confirmations: relatedCounts(db, 'confirmations'),
  };
  const items = rows.map((r) => {
    const id = Number(r.id);
    const relatedRows = {
      state: related.state.get(id) || 0,
      toolCalls: related.toolCalls.get(id) || 0,
      chatLogs: related.chatLogs.get(id) || 0,
      confirmations: related.confirmations.get(id) || 0,
    };
    return {
      id,
      userId: Number(r.user_id),
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      messageCount: Number(r.message_count) || 0,
      systemCount: Number(r.system_count) || 0,
      nonSystemCount: Number(r.non_system_count) || 0,
      attachmentRefRows: Number(r.attachment_ref_rows) || 0,
      relatedRows,
      hasRelatedRows: Object.values(relatedRows).some((n) => n > 0),
    };
  });

  const noMessages = items.filter((x) => x.messageCount === 0);
  const onlySystem = items.filter((x) => x.messageCount > 0 && x.systemCount === x.messageCount);
  const withNonSystem = items.filter((x) => x.nonSystemCount > 0);
  const attachmentReferenced = items.filter((x) => x.attachmentRefRows > 0);
  const candidates = items.filter((x) => x.messageCount === 0 && x.attachmentRefRows === 0);
  const safe = candidates.filter((x) => !x.hasRelatedRows);
  const blocked = candidates.filter((x) => x.hasRelatedRows);

  const byUserId = {};
  for (const x of items) {
    const key = String(x.userId);
    if (!byUserId[key]) byUserId[key] = { total: 0, noMessages: 0, candidates: 0, safeToDelete: 0 };
    byUserId[key].total += 1;
    if (x.messageCount === 0) byUserId[key].noMessages += 1;
    if (x.messageCount === 0 && x.attachmentRefRows === 0) byUserId[key].candidates += 1;
    if (x.messageCount === 0 && x.attachmentRefRows === 0 && !x.hasRelatedRows) byUserId[key].safeToDelete += 1;
  }
  const byCreatedDate = {};
  for (const x of items) {
    const key = String(x.createdAt || '').slice(0, 10) || 'unknown';
    if (!byCreatedDate[key]) byCreatedDate[key] = { total: 0, candidates: 0 };
    byCreatedDate[key].total += 1;
    if (x.messageCount === 0 && x.attachmentRefRows === 0) byCreatedDate[key].candidates += 1;
  }

  return {
    ok: true,
    mode,
    dbPath,
    total: items.length,
    emptyNoMessages: noMessages.length,
    onlySystemMessages: onlySystem.length,
    withNonSystemMessages: withNonSystem.length,
    attachmentReferenced: attachmentReferenced.length,
    attachmentRefMessages: items.reduce((s, x) => s + x.attachmentRefRows, 0),
    candidates: candidates.length,
    candidateIds: candidates.map((x) => x.id),
    safeToDelete: safe.length,
    safeToDeleteIds: safe.map((x) => x.id),
    blockedByRelatedRows: blocked.map((x) => ({
      id: x.id, userId: x.userId, title: x.title, relatedRows: x.relatedRows,
    })),
    byUserId,
    byCreatedDate,
    byAttachment: { referenced: attachmentReferenced.length, notReferenced: items.length - attachmentReferenced.length },
    candidateDetails: candidates,
  };
}

function auditReadOnly(dbPath) {
  if (!fs.existsSync(dbPath)) throw new Error(`数据库不存在：${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return collectReport(db, dbPath, 'dry-run');
  } finally {
    try { db.close(); } catch (_) { /* ignore */ }
  }
}

function validateBackup(args, dbPath) {
  if (!args.backup) throw new Error('拒绝清理：必须指定 --backup <备份DB路径>');
  const backupPath = path.resolve(args.backup);
  if (backupPath === dbPath) throw new Error('拒绝清理：--backup 不能与 --db 是同一个文件');
  if (!fs.existsSync(backupPath)) throw new Error(`拒绝清理：备份文件不存在：${backupPath}`);
  const st = fs.statSync(backupPath);
  if (!st.isFile() || st.size === 0) throw new Error(`拒绝清理：备份不是非空文件：${backupPath}`);
  return backupPath;
}

function applyCleanup(args, dbPath) {
  const backupPath = validateBackup(args, dbPath);
  const db = new DatabaseSync(dbPath);
  let committed = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    const fresh = collectReport(db, dbPath, 'apply');
    const ids = fresh.safeToDeleteIds;
    if (ids.length) {
      const del = db.prepare('DELETE FROM conversations WHERE id = ?');
      for (const id of ids) del.run(id);
    }
    db.exec('COMMIT');
    committed = true;
    const after = collectReport(db, dbPath, 'apply');
    return {
      ok: true,
      mode: 'apply',
      dbPath,
      backupPath,
      backupBytes: fs.statSync(backupPath).size,
      before: summaryOf(fresh),
      after: summaryOf(after),
      deletedCount: ids.length,
      deletedIds: ids,
      blockedByRelatedRows: fresh.blockedByRelatedRows,
    };
  } catch (e) {
    if (!committed) {
      try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    }
    throw e;
  } finally {
    try { db.close(); } catch (_) { /* ignore */ }
  }
}

function main(argv) {
  let args;
  try { args = parseArgs(argv); } catch (e) {
    process.stderr.write(JSON.stringify({ ok: false, error: e.message }) + '\n');
    return 2;
  }
  if (args.help) {
    process.stdout.write('用法：node scripts/audit-empty-conversations.js [--db <path>]\n'
      + '  默认 dry-run（只读打开 DB，不写入）；\n'
      + '  --apply --yes --db <path> --backup <backup-db> [--allow-formal] 清理无消息/无附件/无关联行的空会话；\n'
      + '  默认拒绝清理正式 server/data/app.db（需 --allow-formal 显式确认，且先手动备份）；不删除上传文件。\n');
    return 0;
  }
  const dbPath = path.resolve(args.db || process.env.DB_PATH || DEFAULT_DB);
  if (args.apply) {
    if (!args.yes) {
      process.stderr.write(JSON.stringify({ ok: false, error: '拒绝清理：--apply 必须同时显式 --yes' }) + '\n');
      return 2;
    }
    if (!args.db) {
      process.stderr.write(JSON.stringify({ ok: false, error: '拒绝清理：--apply 必须显式指定 --db <临时/隔离 DB 路径>' }) + '\n');
      return 2;
    }
    if (!args.backup) {
      process.stderr.write(JSON.stringify({ ok: false, error: '拒绝清理：--apply 必须指定 --backup <已备份 DB 路径>' }) + '\n');
      return 2;
    }
    try {
      validateBackup(args, dbPath);
    } catch (e) {
      process.stderr.write(JSON.stringify({ ok: false, error: e.message }) + '\n');
      return 2;
    }
    if (dbPath === path.resolve(DEFAULT_DB) && !args.allowFormal) {
      process.stderr.write(JSON.stringify({
        ok: false,
        error: '拒绝清理：默认禁止清理正式 server/data/app.db；如产品已确认并手动备份，显式追加 --allow-formal',
      }) + '\n');
      return 2;
    }
  }

  let report;
  try {
    report = auditReadOnly(dbPath);
  } catch (e) {
    process.stderr.write(JSON.stringify({ ok: false, error: e.message }) + '\n');
    return 1;
  }
  if (args.apply) {
    process.stdout.write(JSON.stringify({
      beforeApply: {
        candidates: report.candidates,
        safeToDelete: report.safeToDelete,
        candidateIds: report.candidateIds,
        dbPath,
        backupPath: path.resolve(args.backup),
      },
    }) + '\n');
    try {
      report = applyCleanup(args, dbPath);
    } catch (e) {
      process.stderr.write(JSON.stringify({ ok: false, error: e.message }) + '\n');
      return 2;
    }
  }
  process.stdout.write(JSON.stringify(report) + '\n');
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { main, parseArgs, collectReport, auditReadOnly, applyCleanup, summaryOf };
