#!/usr/bin/env node
// B3-T3 / O5：轻量静态断言审计（零依赖，只读 tests/）。
// 用法：node scripts/audit-static-assertions.js
// 输出：JSON（stdout）：文件/用例数、读取源码的测试文件数、assert 源码匹配近似数、
//       目标模块是否已无源码读取、疑似「锁实现细节」的断言清单（供评审时逐条确认/豁免）。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'tests');

function listTests() {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.test.js')).sort();
}

function audit() {
  const files = listTests();
  const titles = [];
  const staticSourceFiles = [];
  let readFileSync = 0;
  let readFrontendSource = 0;
  let assertSourceMatchApprox = 0;
  const suspects = [];

  for (const f of files) {
    const s = fs.readFileSync(path.join(DIR, f), 'utf8');
    const re = /^test\((['"])(.*?)\1/gm;
    let m;
    while ((m = re.exec(s))) titles.push({ file: f, title: m[2] });

    if (/readFileSync|readFrontendSource/.test(s)) staticSourceFiles.push(f);
    readFileSync += (s.match(/readFileSync/g) || []).length;
    readFrontendSource += (s.match(/readFrontendSource/g) || []).length;

    const lines = s.split(/\r?\n/);
    const srcVars = new Set();
    for (const l of lines) {
      const vm = l.match(/(?:const|let|var)\s+(\w+)\s*=\s*(?:fs\.)?read(?:FileSync|FrontendSource)/);
      if (vm) srcVars.add(vm[1]);
    }
    const isSrcAssert = (l) => {
      if (!/assert\.(match|doesNotMatch)\(/.test(l)) return false;
      if ([...srcVars].some((v) => new RegExp('\\b' + v + '\\b').test(l))) return true;
      return /assert\.(match|doesNotMatch)\([^)]*\b(src|source|app|html|css|main|sidebar|chat|agentSrc|indexSrc)\w*\s*,?\s*\//i.test(l);
    };
    const CODE_SHAPE = /assert\.(?:match|doesNotMatch)\([^)]*,\s*\/[^/]*(?:function\s+\w+\s*\(|(?:const|let|var)\s+\w+\s*=|\.effectiveDraftForResponse|\.resolveWorkbenchDraft|slotsUtil\.)/;
    lines.forEach((l, i) => {
      if (isSrcAssert(l)) assertSourceMatchApprox += 1;
      if (isSrcAssert(l) && CODE_SHAPE.test(l)) {
        suspects.push({ file: f, line: i + 1, text: l.trim().slice(0, 200) });
      }
    });
  }

  const map = {};
  for (const t of titles) (map[t.title] = map[t.title] || []).push(t.file);
  const duplicateTitles = Object.entries(map).filter(([, v]) => v.length > 1).map(([title, fs2]) => ({ title, files: fs2 }));

  const readTest = (f) => fs.readFileSync(path.join(DIR, f), 'utf8');
  const workbench = readTest('workbench.test.js');
  const dateMatrix = readTest('date-matrix.test.js');
  const currentTrip = readTest('current-trip-server.test.js');
  const targetChecks = {
    workbenchNoSourceRead: !/readFileSync|readFrontendSource/.test(workbench),
    dateMatrixNoSourceRead: !/readFileSync|readFrontendSource/.test(dateMatrix),
    currentTripNoFrontendSource: !/readFrontendSource/.test(currentTrip),
    currentTripNoFunctionShapeRegex: !/assert\.(match|doesNotMatch)\([^)]*\/[^/]*(?:async\s+)?function\s+\w+/.test(currentTrip),
  };

  return {
    at: new Date().toISOString(),
    root: ROOT,
    files: files.length,
    declaredTests: titles.length,
    staticSourceFiles: staticSourceFiles.length,
    staticSourceFileList: staticSourceFiles,
    sourceReads: { readFileSync, readFrontendSource },
    assertSourceMatchApprox,
    suspects,
    targetChecks,
    duplicateTitles,
  };
}

if (require.main === module) {
  const out = audit();
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}

module.exports = { audit };
