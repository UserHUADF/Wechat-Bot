import { isUtf8 } from 'node:buffer';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { extname } from 'node:path';
import { allowedName } from './project-files.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
const CDN = 'https://novac2c.cdn.weixin.qq.com/c2c/';
const MIME = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.log': 'text/plain', '.json': 'application/json',
  '.css': 'text/css', '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.csv': 'text/csv',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
};

function invalid(message) {
  return Object.assign(new Error(message), { code: 'MEDIA' });
}

function fileType(name) {
  if (typeof name !== 'string' || !allowedName(name) || /[\u202a-\u202e\u2066-\u2069]/.test(name) || Buffer.byteLength(name) > 255) {
    throw invalid('附件文件名无效或包含敏感文件名。');
  }
  const mime = MIME[extname(name).toLowerCase()];
  if (!mime) throw invalid('仅支持 PNG、JPEG 图片和指定格式的文本附件。');
  return mime;
}

function imageType(bytes) {
  if (bytes.length >= 45 && bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452' &&
      bytes.subarray(-8).toString('hex') === '49454e44ae426082') return 'image/png';
  if (bytes.length > 10 && bytes.subarray(0, 3).toString('hex') === 'ffd8ff' &&
      bytes.subarray(-2).toString('hex') === 'ffd9') return 'image/jpeg';
  throw invalid('图片格式无效，仅支持 PNG 或 JPEG。');
}

export function validateAttachment({ bytes, name, mime } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_BYTES) throw invalid('附件无效或超过 4 MiB。');
  const type = fileType(name);
  if (type.startsWith('image/')) {
    if (type !== imageType(bytes) || (mime && mime !== type)) throw invalid('图片格式与文件名不符。');
  } else if (!isUtf8(bytes) || bytes.includes(0) || mime?.startsWith('image/')) {
    throw invalid('文本附件需要使用 UTF-8 编码。');
  }
  return { bytes, name, mime: type };
}

function cdnUrl(action, full, param, filekey) {
  if (typeof full === 'string') full = full.trim();
  if (full) {
    const url = typeof full === 'string' && full.length <= 16384 && URL.parse(full);
    if (!url || url.protocol !== 'https:' || !url.hostname.endsWith('.cdn.weixin.qq.com') ||
        url.port || url.username || url.password || url.hash) throw invalid('微信附件地址不受信任。');
    return url;
  }
  if (typeof param !== 'string' || !param.trim() || param.length > 8192) throw invalid('缺少有效的微信附件参数。');
  const url = new URL(action, CDN);
  url.searchParams.set('encrypted_query_param', param);
  if (filekey) url.searchParams.set('filekey', filekey);
  return url;
}

async function transfer(url, signal, body) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(30000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET', signal: requestSignal, redirect: 'error',
      ...(body && { body, headers: { 'Content-Type': 'application/octet-stream' } }),
    });
    if (body || response.status !== 200 || Number(response.headers.get('content-length')) > MAX_BYTES + 16) {
      await response.body?.cancel();
      if (response.status !== 200) throw invalid('微信附件传输失败。');
      if (!body) throw invalid('附件超过 4 MiB。');
      const param = response.headers.get('x-encrypted-param')?.trim();
      if (!param) throw invalid('微信未确认附件上传。');
      return param;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_BYTES + 16) throw invalid('附件超过 4 MiB。');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'MEDIA') throw error;
    throw invalid(timeout.aborted ? '微信附件传输超时。' : '微信附件传输失败。');
  }
}

function mediaKey(image, encoded) {
  if (!image?.aeskey && !encoded && image) return null;
  if (typeof image?.aeskey === 'string' && /^[a-f0-9]{32}$/i.test(image.aeskey)) return Buffer.from(image.aeskey, 'hex');
  if (!image?.aeskey && typeof encoded === 'string' && /^[A-Za-z0-9+/]{22,43}={0,2}$/.test(encoded)) {
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length === 16) return bytes;
    if (/^[a-f0-9]{32}$/i.test(bytes.toString())) return Buffer.from(bytes.toString(), 'hex');
  }
  throw invalid('微信附件的解密参数无效。');
}

export async function downloadAttachment(item, signal) {
  signal?.throwIfAborted();
  const image = item?.type === 2 && item.image_item;
  const file = item?.type === 4 && item.file_item;
  const media = (image || file)?.media;
  if (!media) throw invalid('附件类型不支持或缺少下载信息。');
  if (file) fileType(file.file_name);
  if (file && file.md5 && (typeof file.md5 !== 'string' || !/^[a-f0-9]{32}$/i.test(file.md5))) {
    throw invalid('微信附件摘要无效。');
  }
  const declared = image ? image.mid_size : file.len;
  if (declared != null && (!['number', 'string'].includes(typeof declared) ||
      !/^\d+$/.test(declared) || Number(declared) > (image ? MAX_BYTES + 16 : MAX_BYTES))) {
    throw invalid('附件大小无效或超过 4 MiB。');
  }
  const key = mediaKey(image, media.aes_key);
  const raw = await transfer(cdnUrl('download', media.full_url, media.encrypt_query_param), signal);
  signal?.throwIfAborted();
  let bytes = raw;
  if (key) {
    try {
      const cipher = createDecipheriv('aes-128-ecb', key, null);
      bytes = Buffer.concat([cipher.update(raw), cipher.final()]);
    } catch {
      throw invalid('微信附件解密失败。');
    }
  }
  if ((declared != null && Number(declared) !== (image ? raw.length : bytes.length)) ||
      (file?.md5 && file.md5.toLowerCase() !== createHash('md5').update(bytes).digest('hex'))) {
    throw invalid('微信附件长度或摘要校验失败。');
  }
  const name = image ? (imageType(bytes) === 'image/png' ? 'image.png' : 'image.jpg') : file.file_name;
  return validateAttachment({ bytes, name });
}

export async function uploadAttachment(attachment, ownerId, post, signal) {
  signal?.throwIfAborted();
  const { bytes, name, mime } = validateAttachment(attachment);
  const image = mime.startsWith('image/');
  const filekey = randomBytes(16).toString('hex');
  const key = randomBytes(16);
  const cipher = createCipheriv('aes-128-ecb', key, null);
  const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const aeskey = key.toString('hex');
  const { upload_full_url, upload_param } = await post('getuploadurl', {
    filekey, media_type: image ? 1 : 3, to_user_id: ownerId, rawsize: bytes.length,
    rawfilemd5: createHash('md5').update(bytes).digest('hex'), filesize: encrypted.length,
    no_need_thumb: true, aeskey,
  }, signal);
  const param = await transfer(cdnUrl('upload', upload_full_url, upload_param, filekey), signal, encrypted);
  const media = { encrypt_query_param: param, aes_key: Buffer.from(aeskey).toString('base64'), encrypt_type: 1 };
  return image ? { type: 2, image_item: { media, mid_size: encrypted.length } }
    : { type: 4, file_item: { media, file_name: name, len: String(bytes.length) } };
}
