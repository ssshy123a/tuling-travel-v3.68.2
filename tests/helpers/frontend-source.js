// 前端已拆分为 public/js/*.js（原生 ES module，无构建）。
// 只做文本断言的回归测试统一读这里拼接后的源码，逐文件路径变化不影响断言。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const JS_DIR = path.join(ROOT, 'public', 'js');

function readFrontendSource() {
  if (!fs.existsSync(JS_DIR)) throw new Error('缺少 public/js 前端模块目录');
  const files = fs.readdirSync(JS_DIR).filter((f) => f.endsWith('.js')).sort();
  return files
    .map((f) => `\n/* ===== public/js/${f} ===== */\n${fs.readFileSync(path.join(JS_DIR, f), 'utf8')}`)
    .join('\n');
}

module.exports = { readFrontendSource, FRONTEND_JS_DIR: JS_DIR };
