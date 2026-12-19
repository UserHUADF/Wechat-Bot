import assert from 'node:assert/strict';
import test from 'node:test';

import { createCompanion, messageText } from './chat.mjs';
import { generateReply, listModels, normalizeProviderBaseUrl, OPENAI_MODEL } from './model.mjs';
import { createWeChat } from './wechat.mjs';

const signal = new AbortController().signal;
const privateMessage = {
  message_type: 1,
  from_user_id: 'test-owner',
  context_token: 'test-conversation',
  item_list: [{ type: 1, text_item: { text: '你好' } }],
};

test('只接收已绑定账号的私聊文字', () => {
  assert.equal(messageText(privateMessage, 'test-owner'), '你好');
  assert.equal(messageText(privateMessage, 'another-user'), '');
  assert.equal(messageText({ ...privateMessage, group_id: 'group' }, 'test-owner'), '');
  assert.equal(messageText({ ...privateMessage, context_token: '' }, 'test-owner'), '');
  assert.equal(messageText({ ...privateMessage, context_token: '   ' }, 'test-owner'), '');
  assert.equal(messageText({ ...privateMessage, item_list: [{ ...privateMessage.item_list[0], is_completed: false }] }, 'test-owner'), '');
  assert.equal(messageText({ ...privateMessage, item_list: [{ type: 2 }] }, 'test-owner'), '');
});

test('保留最近六轮并可开启新对话', async () => {
  const requests = [];
  const answers = [];
  const respond = createCompanion(async (messages) => {
    requests.push(messages);
    return '我在听。';
  });
  for (let i = 0; i < 8; i += 1) {
    await respond(`第 ${i} 次`, (text) => answers.push(text), signal);
  }
  assert.equal(requests.at(-1).length, 14);
  assert.equal(requests.at(-1)[1].content, '第 1 次');
  await respond('新对话', (text) => answers.push(text), signal);
  assert.match(answers.at(-1), /已经开启新对话/);
  assert.equal(requests.length, 8);
  await respond('重新开始', (text) => answers.push(text), signal);
  assert.deepEqual(requests.at(-1).map(({ role }) => role), ['system', 'user']);
});

test('微信回复使用原私聊凭据，其他账号无法触发发送', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return Response.json({ ret: 0 });
  });
  const wechat = createWeChat({ token: 'test-token', ownerId: 'test-owner' });
  await wechat.reply(privateMessage, '我在。', signal);
  await assert.rejects(wechat.reply({ ...privateMessage, from_user_id: 'other' }, '错误会话', signal));
  assert.equal(requests.length, 1);
  const [{ url, body: { msg } }] = requests;
  assert.equal(url.pathname, '/ilink/bot/sendmessage');
  assert.equal(msg.to_user_id, privateMessage.from_user_id);
  assert.equal(msg.context_token, privateMessage.context_token);
  assert.equal(msg.item_list[0].text_item.text, '我在。');
});

test('微信按 4000 个 UTF-16 单位顺序发送，不拆开表情，保留首段 ID', async (t) => {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent.push(JSON.parse(options.body).msg);
    return Response.json({ ret: 0, count: sent.length });
  });
  const wechat = createWeChat({ token: 'test-token', ownerId: 'test-owner' });
  const line = '中'.repeat(4000);
  assert.deepEqual(await wechat.reply(privateMessage, line, signal, 'single'), { ret: 0, count: 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent.pop().client_id, 'single');
  const text = line.slice(1) + '🙂' + line;
  await wechat.reply(privateMessage, text, signal, 'first');
  const parts = sent.map(msg => msg.item_list[0].text_item.text);
  assert.deepEqual(parts.map(part => part.length), [3999, 4000, 2]);
  assert.equal(parts.join(''), text);
  assert.equal(sent[0].client_id, 'first');
  assert.equal(new Set(sent.map(msg => msg.client_id)).size, 3);
  assert.ok(sent.every(msg => msg.context_token === privateMessage.context_token));
});

test('微信空响应视为结果未知，业务错误 -14 优先标记会话失效', async (t) => {
  const responses = [new Response(''), Response.json({ ret: -14, errcode: 1 })];
  const network = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const wechat = createWeChat({ token: 'test-token', ownerId: 'test-owner' });
  await assert.rejects(wechat.reply(privateMessage, '你好', signal), { code: 'RESPONSE', sessionExpired: false });
  await assert.rejects(wechat.reply(privateMessage, '你好', signal), { code: -14, sessionExpired: true });
  assert.equal(network.mock.callCount(), 2);
});

test('微信回传遇到异常状态码不误报成功，不自动重发，保留失效判断', async (t) => {
  const responses = [{ ret: 'busy' }, { ret: 0, errcode: false }, { ret: null }, { ret: 'bad', errcode: '-14' }, { ret: '0' }];
  const network = t.mock.method(globalThis, 'fetch', async () => Response.json(responses.shift()));
  const wechat = createWeChat({ token: 'test-token', ownerId: 'test-owner' });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(wechat.reply(privateMessage, '结果', signal), { code: 'RESPONSE', sessionExpired: false });
  }
  await assert.rejects(wechat.reply(privateMessage, '结果', signal), { code: -14, sessionExpired: true });
  assert.deepEqual(await wechat.reply(privateMessage, '结果', signal), { ret: '0' });
  assert.equal(network.mock.callCount(), 5);
});

test('微信长消息中途失败停止发送，标记结果未知并保留会话失效状态', async (t) => {
  const responses = [Response.json({ ret: 0 }), Response.json({ ret: 0, errcode: -14 })];
  const network = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const wechat = createWeChat({ token: 'test-token', ownerId: 'test-owner' });
  await assert.rejects(wechat.reply(privateMessage, '中'.repeat(8001), signal), { code: 'RESPONSE', sessionExpired: true });
  assert.equal(network.mock.callCount(), 2);
});

test('通过 OpenAI Responses API 取最终文字，不发送微信凭据', async (t) => {
  const input = [{ role: 'user', content: '你好' }];
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.headers.Authorization, 'Bearer test-openai-key');
    assert.deepEqual(JSON.parse(options.body), {
      model: OPENAI_MODEL,
      instructions: '用中文回一句',
      input,
      reasoning: { effort: 'low' },
      max_output_tokens: 768,
      store: false,
    });
    return Response.json({
      status: 'completed',
      output: [
        { type: 'reasoning', summary: [{ text: '只用于模型处理' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '你好，我在。' }] },
      ],
    });
  });
  const reply = await generateReply('test-openai-key', [{ role: 'system', content: '用中文回一句' }, ...input], signal);
  assert.equal(reply, '你好，我在。');
  assert.equal(mock.mock.callCount(), 1);
});

test('自定义服务商使用所选模型和聊天接口', async (t) => {
  const messages = [{ role: 'system', content: '用中文回答' }, { role: 'user', content: '你好' }];
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://provider.example/api/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer provider-key');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(JSON.parse(options.body), { model: 'provider/chat', messages });
    return Response.json({ choices: [{ message: { content: ' 你好，我在。 ' } }] });
  });
  const reply = await generateReply('provider-key', messages, signal, {
    baseUrl: 'https://provider.example/api/v1/',
    model: 'provider/chat',
    protocol: 'chat-completions',
  });
  assert.equal(reply, '你好，我在。');
  assert.equal(mock.mock.callCount(), 1);
});

test('查询服务商模型列表只发送其密钥并整理模型 ID', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://provider.example/api/v1/models');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer provider-key');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body, undefined);
    return Response.json({ data: [{ id: 'model-b' }, null, { id: '' }, { id: 'model-a' }, { id: 'model-b' }] });
  });
  assert.deepEqual(await listModels('provider-key', 'https://provider.example/api/v1/', signal), ['model-a', 'model-b']);
  assert.equal(mock.mock.callCount(), 1);
});

test('基础地址保留服务商路径并只允许 HTTPS 和本机 HTTP', () => {
  assert.equal(normalizeProviderBaseUrl(' https://provider.example/custom/ '), 'https://provider.example/custom');
  assert.equal(normalizeProviderBaseUrl('http://127.0.0.1:12345/v1'), 'http://127.0.0.1:12345/v1');
  for (const url of [
    'http://provider.example/v1', 'https://user:password@provider.example',
    'https://provider.example/v1?key=key', 'https://provider.example/v1/chat/completions/',
  ]) {
    assert.throws(() => normalizeProviderBaseUrl(url), { status: 400 });
  }
});

test('Chat Completions 图片用 image_url 格式发送，普通聊天不会携带项目图片', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    requests.push(JSON.parse(body).messages);
    return Response.json({ choices: [{ message: { content: '测试' } }] });
  });
  const settings = { model: 'test', baseUrl: 'https://mock.invalid/v1', protocol: 'chat-completions' };
  const image = 'data:image/png;base64,abcd';
  const messages = [{ role: 'system', content: '指令' }, { role: 'user', content: '分析', image }];
  await generateReply('fake-key', messages, signal, settings, true);
  await generateReply('fake-key', messages, signal, settings);
  assert.deepEqual(requests[0][1].content, [{ type: 'text', text: '分析' }, { type: 'image_url', image_url: { url: image } }]);
  assert.deepEqual(requests[1][1], { role: 'user', content: '分析' });
});
