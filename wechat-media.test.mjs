import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import test from 'node:test';
import { createWeChat } from './wechat.mjs';
import { validateAttachment } from './wechat-media.mjs';

const wechat = createWeChat({ token: 'bot-token', ownerId: 'owner' });
const message = { message_type: 1, from_user_id: 'owner', context_token: 'conversation' };
const key = Buffer.alloc(16, 9);
const media = { encrypt_query_param: 'private+/&=', aes_key: key.toString('base64') };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+r2UQAAAAASUVORK5CYII=', 'base64');
const file = { bytes: Buffer.from('测试文件'), name: '测试.md', mime: 'text/markdown' };
const cdn = 'https://novac2c.cdn.weixin.qq.com/c2c';
const limit = 4 * 1024 * 1024;

function encrypt(bytes, aes = key) {
  const cipher = createCipheriv('aes-128-ecb', aes, null);
  return Buffer.concat([cipher.update(bytes), cipher.final()]);
}

function fileItem(fields = {}) {
  return { type: 4, file_item: { media, file_name: file.name, ...fields } };
}

test('附件仅接受限定的 UTF-8 文本、JPEG 和 PNG，拒绝危险文件名和伪装内容', () => {
  for (const extension of ['txt', 'md', 'log', 'json', 'css', 'html', 'js', 'mjs', 'csv']) {
    const name = '示例.' + extension;
    assert.equal(validateAttachment({ bytes: file.bytes, name }).name, name);
  }
  for (const name of ['../文件.txt', 'a\\b.md', '.env.txt', 'secret.json', 'a.exe', 'a.txt:log.txt', 'a\u202e.txt']) {
    assert.throws(() => validateAttachment({ ...file, name }), { code: 'MEDIA' });
  }
  for (const bytes of [Buffer.from([0xff]), Buffer.of(0), Buffer.alloc(limit + 1)]) {
    assert.throws(() => validateAttachment({ ...file, bytes }), { code: 'MEDIA' });
  }
  assert.throws(() => validateAttachment({ bytes: file.bytes, name: 'a.png' }), { code: 'MEDIA' });
  assert.throws(() => validateAttachment({ bytes: png, name: 'a.jpg' }), { code: 'MEDIA' });
});

test('下载优先使用完整 CDN 地址和图片十六进制密钥，兼容原始密钥和无密钥图片', async (t) => {
  const full = cdn + '/download?signed=1';
  const data = [encrypt(png), png, encrypt(file.bytes)];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push({ url: new URL(url), opts });
    return new Response(data.shift());
  });
  const image = { type: 2, image_item: { media: { full_url: full, aes_key: 'ignored' }, aeskey: key.toString('hex') } };
  const expected = { name: 'image.png', bytes: png, mime: 'image/png' };
  assert.deepEqual(await wechat.downloadAttachment(image), expected);
  assert.deepEqual(await wechat.downloadAttachment({ type: 2, image_item: { media: { full_url: full } } }), expected);
  const item = fileItem({
    media: { ...media, full_url: '   ' },
    len: String(file.bytes.length), md5: createHash('md5').update(file.bytes).digest('hex'),
  });
  assert.deepEqual(await wechat.downloadAttachment(item), file);
  assert.equal(requests[0].url.href, full);
  assert.equal(requests.at(-1).url.searchParams.get('encrypted_query_param'), media.encrypt_query_param);
  for (const { opts } of requests) {
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.method, 'GET');
    assert.ok(opts.signal);
    assert.ok(!new Headers(opts.headers).has('Authorization'));
  }
});

test('仅向已绑定私聊回传，文件和图片加密上传后按原会话和给定 ID 发送，可解密回读', async (t) => {
  const requests = [];
  let uploaded;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    url = new URL(url);
    const cdnRequest = url.origin + '/c2c' === cdn;
    requests.push({ url, opts, data: cdnRequest ? null : JSON.parse(opts.body) });
    if (url.pathname.endsWith('/getuploadurl')) return Response.json({ upload_full_url: '  ', upload_param: 'up+/?&' });
    if (url.pathname === '/c2c/upload') {
      uploaded = opts.body;
      return new Response(null, { headers: { 'x-encrypted-param': 'after-upload' } });
    }
    if (url.pathname === '/c2c/download') return new Response(uploaded);
    return Response.json({ ret: 0 });
  });
  for (const bad of [{ group_id: 'group' }, { from_user_id: 'other' }, { context_token: '' }, { message_type: 2 }]) {
    await assert.rejects(wechat.replyAttachment({ ...message, ...bad }, file));
  }
  assert.equal(requests.length, 0);
  for (const attachment of [file, { name: 'image.png', bytes: png, mime: 'image/png' }]) {
    requests.length = 0;
    const image = attachment.mime === 'image/png';
    await wechat.replyAttachment(message, attachment, undefined, 'stable-id');
    assert.equal(requests.length, 3);
    const [start, upload, send] = requests;
    assert.equal(start.data.to_user_id, 'owner');
    assert.equal(start.data.media_type, image ? 1 : 3);
    assert.equal(start.data.rawsize, attachment.bytes.length);
    assert.equal(start.data.rawfilemd5, createHash('md5').update(attachment.bytes).digest('hex'));
    assert.equal(start.data.filesize, uploaded.length);
    assert.equal(start.data.no_need_thumb, true);
    assert.deepEqual(uploaded, encrypt(attachment.bytes, Buffer.from(start.data.aeskey, 'hex')));
    assert.equal(upload.url.searchParams.get('encrypted_query_param'), 'up+/?&');
    assert.equal(upload.url.searchParams.get('filekey'), start.data.filekey);
    assert.equal(upload.opts.method, 'POST');
    assert.equal(upload.opts.redirect, 'error');
    assert.equal(new Headers(upload.opts.headers).get('content-type'), 'application/octet-stream');
    assert.ok(!new Headers(upload.opts.headers).has('Authorization'));
    const { msg } = send.data;
    assert.equal(send.url.pathname, '/ilink/bot/sendmessage');
    assert.equal(msg.client_id, 'stable-id');
    assert.equal(msg.context_token, 'conversation');
    assert.equal(msg.to_user_id, 'owner');
    const [item] = msg.item_list;
    assert.equal(item.type, image ? 2 : 4);
    const payload = image ? item.image_item : item.file_item;
    assert.equal(payload.media.encrypt_query_param, 'after-upload');
    assert.equal(payload.media.aes_key, Buffer.from(start.data.aeskey).toString('base64'));
    assert.equal(payload.media.encrypt_type, 1);
    if (image) assert.equal(payload.mid_size, uploaded.length);
    else assert.equal(payload.len, String(attachment.bytes.length));
    assert.deepEqual(await wechat.downloadAttachment(item), attachment);
  }
});

test('附件在下载前校验来源、文件类型、密钥和声明大小，不回显 URL', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected'); });
  for (const full_url of ['https://example.com/private', 'http://novac2c.cdn.weixin.qq.com/private',
    'https://novac2c.cdn.weixin.qq.com.example.com/private', 'https://user@novac2c.cdn.weixin.qq.com/private', 'bad:private']) {
    await assert.rejects(wechat.downloadAttachment(fileItem({ media: { ...media, full_url } })),
      (error) => error.code === 'MEDIA' && !error.message.includes('private'));
  }
  for (const item of [fileItem({ file_name: 'ignored.pdf' }), fileItem({ len: String(limit + 1) }),
    fileItem({ md5: 'invalid' }), { type: 2, image_item: { media, mid_size: -1 } },
    fileItem({ media: { ...media, aes_key: 'bad' } }), fileItem({ media: { encrypt_query_param: 'q' } })]) {
    await assert.rejects(wechat.downloadAttachment(item), { code: 'MEDIA' });
  }
  const reason = new Error('停止');
  await assert.rejects(wechat.downloadAttachment(fileItem(), AbortSignal.abort(reason)), (error) => error === reason);
  assert.equal(network.mock.callCount(), 0);
});

test('下载流大小、解密、文件长度和摘要逐项核验，满 4 MiB 文件允许额外填充', async (t) => {
  const max = Buffer.alloc(limit, 97);
  const responses = [
    new Response(encrypt(max)), new Response(encrypt(file.bytes)), new Response(encrypt(file.bytes)),
    new Response(Buffer.of(0)), new Response(encrypt(png)),
    new Response(new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.alloc(limit));
      controller.enqueue(Buffer.alloc(17));
      controller.close();
    } })),
    new Response(null, { headers: { 'content-length': String(limit + 17) } }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  assert.equal((await wechat.downloadAttachment(fileItem({ len: String(limit) }))).bytes.length, limit);
  for (const item of [fileItem({ len: '1' }), fileItem({ md5: '0'.repeat(32) }), fileItem(),
    { type: 2, image_item: { media, mid_size: 1 } }, fileItem(), fileItem()]) {
    await assert.rejects(wechat.downloadAttachment(item), { code: 'MEDIA' });
  }
  assert.equal(responses.length, 0);
});

test('传输异常不回显 URL，操作中止不再发起下一步传输', async (t) => {
  const controller = new AbortController();
  const reason = new Error('停止');
  const calls = t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.pathname === '/c2c/download') throw new Error(url.href);
    controller.abort(reason);
    return Response.json({ upload_param: 'q' });
  });
  await assert.rejects(wechat.downloadAttachment(fileItem()), (error) => error.code === 'MEDIA' && !error.message.includes('private'));
  await assert.rejects(wechat.replyAttachment(message, file, controller.signal), (error) => error === reason);
  assert.equal(calls.mock.callCount(), 2);
});

test('上传时拒绝外部完整地址，上传或发送结果异常均不自动重发', async (t) => {
  const full = cdn + '/upload?signed=1';
  const responses = [
    Response.json({ upload_full_url: 'https://example.com/private' }),
    Response.json({ upload_full_url: full }), new Response(null),
    Response.json({ upload_full_url: full }), new Response(null, { headers: { 'x-encrypted-param': 'ok' } }),
  ];
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    if (!responses.length) throw new Error('private');
    return responses.shift();
  });
  await assert.rejects(wechat.replyAttachment(message, file), { code: 'MEDIA' });
  assert.equal(urls.length, 1);
  await assert.rejects(wechat.replyAttachment(message, file), { code: 'MEDIA' });
  assert.equal(urls.length, 3);
  await assert.rejects(wechat.replyAttachment(message, file), { code: 'NETWORK' });
  assert.equal(urls.length, 6);
  assert.equal(urls[2], full);
});
