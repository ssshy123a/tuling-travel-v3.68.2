// 本机游客照存储：图片先在浏览器内缩放并重新编码，移除 EXIF 等原始元数据，
// 再保存到 IndexedDB。不上传服务器，不读取或保存上传者身份信息。

const DB_NAME = 'tuling-visitor-photos';
const DB_VERSION = 1;
const STORE_NAME = 'photos';
const memoryRecords = new Map();

function openDatabase() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('placeKey', 'placeKey', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('无法打开本机照片库'));
  });
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('本机照片库操作失败'));
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('本机照片库写入失败'));
    tx.onabort = () => reject(tx.error || new Error('本机照片库写入已取消'));
  });
}

function makeId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `visitor-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(file);
  if (typeof Image === 'undefined') throw new Error('当前浏览器不支持图片处理');
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片无法解码')); };
    image.src = url;
  });
}

async function cleanImage(file) {
  if (!file || !/^image\/(jpeg|png|webp|gif|bmp)$/i.test(String(file.type || ''))) {
    throw new Error('请选择 JPG、PNG、WebP、GIF 或 BMP 图片');
  }
  if (Number(file.size || 0) > 15 * 1024 * 1024) throw new Error('单张图片不能超过 15MB');
  const image = await decodeImage(file);
  const width = Number(image.width || 0);
  const height = Number(image.height || 0);
  if (!width || !height) throw new Error('图片尺寸不合法');
  const scale = Math.min(1, 1600 / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('浏览器无法处理这张图片');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  if (typeof image.close === 'function') image.close();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.86));
  if (!blob) throw new Error('图片压缩失败');
  return blob;
}

async function listVisitorPhotos(placeKey) {
  const key = String(placeKey || '');
  if (!key) return [];
  const db = await openDatabase().catch(() => null);
  if (!db) {
    return [...memoryRecords.values()]
      .filter((item) => item.placeKey === key)
      .sort((a, b) => b.createdAt - a.createdAt);
  }
  try {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const index = tx.objectStore(STORE_NAME).index('placeKey');
    const rows = await requestResult(index.getAll(key));
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  } finally {
    db.close();
  }
}

async function addVisitorPhoto(placeKey, file) {
  const key = String(placeKey || '');
  if (!key) throw new Error('缺少景点标识');
  const blob = await cleanImage(file);
  const record = {
    id: makeId(),
    placeKey: key,
    blob,
    mime: 'image/jpeg',
    width: blob.size,
    createdAt: Date.now(),
    source: 'visitor',
    sourceLabel: '本机游客照',
    title: '游客照',
    artist: '本机游客',
    license: '本人拍摄或已获授权',
  };
  const db = await openDatabase().catch(() => null);
  if (!db) {
    memoryRecords.set(record.id, record);
    return record;
  }
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).add(record);
    await transactionDone(tx);
    return record;
  } finally {
    db.close();
  }
}

async function deleteVisitorPhoto(id) {
  const key = String(id || '');
  if (!key) return false;
  const db = await openDatabase().catch(() => null);
  if (!db) return memoryRecords.delete(key);
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(key);
    await transactionDone(tx);
    return true;
  } finally {
    db.close();
  }
}

export { listVisitorPhotos, addVisitorPhoto, deleteVisitorPhoto };
