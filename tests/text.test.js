const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const text = require('../server/text');

// 构造一个最小可用 docx：ZIP + word/document.xml
function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(content, 'utf8');
    const deflated = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(deflated.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(deflated.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    locals.push(local, deflated);
    centrals.push(central);
    offset += local.length + deflated.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

test('GBK 文本按正确编码解码，不再乱码', () => {
  // “行程: 杭州” 的 GBK 字节
  const gbk = Buffer.from([0xd0, 0xd0, 0xb3, 0xcc, 0x3a, 0x20, 0xba, 0xbc, 0xd6, 0xdd]);
  const r = text.extract(gbk, '.txt');
  assert.equal(r.kind, 'text');
  assert.equal(r.encoding, 'gb18030');
  assert.ok(r.text.includes('行程'), `解出：${r.text}`);
  assert.ok(r.text.includes('杭州'), `解出：${r.text}`);
});

test('UTF-8 / UTF-8 BOM / UTF-16LE 都能正确解码', () => {
  const utf8 = Buffer.from('去成都玩三天', 'utf8');
  assert.equal(text.extract(utf8, '.txt').text, '去成都玩三天');

  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8]);
  assert.equal(text.extract(bom, '.txt').text, '去成都玩三天');

  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('去成都玩三天', 'utf16le')]);
  const r16 = text.extract(utf16, '.txt');
  assert.equal(r16.text, '去成都玩三天');
  assert.equal(r16.encoding, 'utf-16le');
});

test('docx 能抽出正文段落', () => {
  const documentXml = `<?xml version="1.0"?>
<w:document xmlns:w="x"><w:body>
<w:p><w:r><w:t>行程：12月25日去成都</w:t></w:r></w:p>
<w:p><w:r><w:t>第一天 宽窄巷子</w:t></w:r></w:p>
<w:p><w:r><w:t>第二天 大熊猫基地</w:t></w:r></w:p>
</w:body></w:document>`;
  const zip = buildZip({ 'word/document.xml': documentXml });
  const r = text.extract(zip, '.docx');
  assert.equal(r.kind, 'docx');
  assert.ok(r.text.includes('12月25日去成都'), r.text);
  assert.ok(r.text.includes('宽窄巷子'), r.text);
  assert.ok(r.text.includes('大熊猫基地'), r.text);
  // 段落要分行，不能粘成一行
  assert.ok(r.text.split('\n').length >= 3, r.text);
});

test('xlsx 能抽出共享字符串单元格', () => {
  const shared = '<?xml version="1.0"?><sst><si><t>目的地</t></si><si><t>成都</t></si><si><t>预算</t></si><si><t>3000</t></si></sst>';
  const sheet = `<?xml version="1.0"?><worksheet><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row>
</sheetData></worksheet>`;
  const zip = buildZip({ 'xl/sharedStrings.xml': shared, 'xl/worksheets/sheet1.xml': sheet });
  const r = text.extract(zip, '.xlsx');
  assert.equal(r.kind, 'xlsx');
  assert.ok(r.text.includes('目的地'), r.text);
  assert.ok(r.text.includes('成都'), r.text);
  assert.ok(r.text.includes('3000'), r.text);
});

test('pptx 按页码顺序抽出文本', () => {
  const s1 = '<?xml version="1.0"?><p:sld><p:cSld><a:p><a:r><a:t>封面：成都三日游</a:t></a:r></a:p></p:cSld></p:sld>';
  const s2 = '<?xml version="1.0"?><p:sld><p:cSld><a:p><a:r><a:t>第二天：大熊猫基地</a:t></a:r></a:p></p:cSld></p:sld>';
  const zip = buildZip({ 'ppt/slides/slide2.xml': s2, 'ppt/slides/slide1.xml': s1 });
  const r = text.extract(zip, '.pptx');
  assert.equal(r.kind, 'pptx');
  assert.ok(r.text.indexOf('封面') < r.text.indexOf('大熊猫'), '应按页码排序');
});

test('扫描版 PDF 给出可执行的提示，而不是空字符串', () => {
  const fake = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nstream\nnot-a-flate-stream\nendstream\nendobj\n');
  const r = text.extract(fake, '.pdf');
  assert.equal(r.kind, 'pdf');
  assert.equal(r.text, '');
  assert.ok(r.note.includes('截图'), r.note);
});

test('旧版 .doc 给出明确的不支持说明', () => {
  const r = text.extract(Buffer.from('anything'), '.doc');
  assert.equal(r.kind, 'binary');
  assert.ok(r.note.includes('.docx'), r.note);
});

test('空文件不会抛错', () => {
  const r = text.extract(Buffer.alloc(0), '.txt');
  assert.equal(r.text, '');
  assert.equal(r.kind, 'empty');
});

test('tripClues 从槽位里整理出行程线索', () => {
  const slots = require('../server/slots');
  const s = slots.extractSlots('12月25日去成都3天，预算3000，高铁，下午3点出发', new Date(2026, 11, 12));
  const clues = text.tripClues('原始文本', s);
  assert.ok(Array.isArray(clues));
  const joined = clues.join('；');
  assert.ok(joined.includes('成都'), joined);
  assert.ok(joined.includes('3000'), joined);
  assert.ok(joined.includes('高铁'), joined);
  assert.ok(joined.includes('15:00'), joined);
});
