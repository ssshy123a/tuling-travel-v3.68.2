// 本机游客照：验证图片重新编码、元数据剥离流程与按景点增删隔离。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MODULE_URL = pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'visitor-photos.js')).href;

test('本机游客照：重新编码后保存，不保留原文件身份或 EXIF；按景点读取和删除', async () => {
  const saved = {
    createImageBitmap: global.createImageBitmap,
    document: global.document,
  };
  let closed = false;
  let canvas = null;
  let drawArgs = null;
  global.createImageBitmap = async () => ({ width: 3200, height: 2000, close() { closed = true; } });
  global.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      canvas = {
        width: 0,
        height: 0,
        getContext(kind) {
          assert.equal(kind, '2d');
          return {
            fillStyle: '',
            fillRect() {},
            drawImage(...args) { drawArgs = args; },
          };
        },
        toBlob(callback, type, quality) {
          assert.equal(type, 'image/jpeg');
          assert.equal(quality, 0.86);
          callback(new Blob(['re-encoded'], { type }));
        },
      };
      return canvas;
    },
  };
  try {
    const photos = await import(MODULE_URL);
    const record = await photos.addVisitorPhoto('长沙|橘子洲', {
      type: 'image/jpeg', size: 4096, name: 'IMG_原图.jpg', exif: 'sensitive-location',
    });
    assert.equal(canvas.width, 1600);
    assert.equal(canvas.height, 1000);
    assert.equal(drawArgs[0].width, 3200);
    assert.equal(closed, true, '解码后的位图应释放');
    assert.equal(record.blob.type, 'image/jpeg');
    assert.equal(record.source, 'visitor');
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'name'), false, '不保存原文件名');
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'exif'), false, '不保存 EXIF');
    assert.equal((await photos.listVisitorPhotos('长沙|橘子洲')).length, 1);
    assert.equal((await photos.listVisitorPhotos('北京|故宫博物院')).length, 0, '相册按景点隔离');
    await photos.deleteVisitorPhoto(record.id);
    assert.equal((await photos.listVisitorPhotos('长沙|橘子洲')).length, 0);
  } finally {
    if (saved.createImageBitmap === undefined) delete global.createImageBitmap;
    else global.createImageBitmap = saved.createImageBitmap;
    if (saved.document === undefined) delete global.document;
    else global.document = saved.document;
  }
});
