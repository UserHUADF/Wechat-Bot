import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createGroupChat } from './group-chat.mjs';

const group = 'room@chatroom';
const config = {
  enabled: true, endpoint: 'http://127.0.0.1:6174', accountId: 'one', token: 'mock-hub-token',
  groups: [group + '=alice,bob', 'open@chatroom'], friends: ['friend'],
};
const head = 9007199254740993n;

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'wechat-social-'));
  const store = new Map();
  const requests = [], prompts = [], sent = [], events = [];
  const messages = new Map();
  const hub = {
    requests, prompts, sent, store, dataDir,
    account: () => Response.json({ id: 'one', authenticated: true, connection: 'online' }),
    reply: async () => '公开回复',
    send: () => Response.json({ id: 'send-1', state: 'queued' }, { status: 202 }),
    add(id, message = {}, event = {}) {
      const threadId = message.threadId ?? group;
      messages.set(id, {
        id, threadId, accountId: 'one', type: 1, direction: 'incoming', senderId: 'alice',
        mentions: { state: 'known', self: true, all: false }, body: '@小助手 你好', ...message,
      });
      events.push({
        cursor: String(head + BigInt(events.length + 1)), kind: 'message.committed',
        data: { messageId: id, threadId, origin: 'live', direction: 'incoming', ...event },
      });
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    requests.push({ url: String(url), options });
    const path = pathname.replace('/v1/accounts/one', '');
    if (!path) return hub.account();
    if (path === '/events') {
      if (searchParams.has('newest')) {
        const nextCursor = hub.newest ?? String(head);
        return Response.json({ items: [{ ...events[0], cursor: nextCursor }], nextCursor });
      }
      const after = searchParams.get('after');
      if (hub.expired) {
        hub.expired = false;
        hub.newest = String(head + 1n);
        return Response.json({ code: 'event_cursor_expired' }, { status: 410 });
      }
      const items = events.filter((item) => BigInt(item.cursor) > BigInt(after)).slice(0, Number(searchParams.get('limit')));
      if (!items.length) await delay(5000, undefined, { signal: options.signal });
      return Response.json({ items, nextCursor: items.at(-1)?.cursor ?? after });
    }
    if (path.startsWith('/messages/')) return Response.json(messages.get(decodeURIComponent(path.slice(10))));
    if (path === '/sends') {
      sent.push({ ...JSON.parse(options.body), key: options.headers['Idempotency-Key'] });
      return hub.send();
    }
    if (path === '/sends/send-1') return Response.json({ id: 'send-1', state: 'accepted' });
    return Response.json({}, { status: 404 });
  });
  hub.create = () => createGroupChat({ dataDir, store, reply(messages, signal) {
    prompts.push(messages);
    return hub.reply(messages, signal);
  } });
  hub.bridge = hub.create();
  hub.bridge.start();
  t.after(async () => {
    await hub.bridge.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  return hub;
}

test('默认禁用，要求本机地址、精确白名单，换端点或账号不复用令牌', async (t) => {
  const { bridge, requests, dataDir } = await fixture(t);
  assert.equal(bridge.state().enabled, false);
  for (const update of [
    { endpoint: 'http://localhost:6174' }, { endpoint: 'http://127.0.0.1:6174@bad.invalid' },
    { endpoint: 'http://127.0.0.1:0' }, { groups: [], friends: [] },
    { groups: [group + '='] }, { groups: [group, group + '=alice'] }, { friends: [group] },
  ]) await assert.rejects(bridge.setConfig({ ...config, ...update }), { status: 400 });
  assert.equal(requests.length, 0);
  await bridge.setConfig(config);
  if (process.platform !== 'win32') assert.equal((await stat(join(dataDir, 'group-chat.json'))).mode & 0o777, 0o600);
  for (const update of [{ endpoint: 'http://127.0.0.1:6175' }, { accountId: 'two' }]) {
    await assert.rejects(bridge.setConfig({ ...config, token: '', ...update }), { status: 400 });
  }
  await bridge.setConfig({ enabled: false });
  assert.equal(bridge.state().status, 'disabled');
  assert.ok(bridge.state().tokenConfigured);
  assert.ok(!JSON.stringify(bridge.state()).includes(config.token));
  assert.ok(requests.every(({ url }) => url.startsWith(config.endpoint + '/v1/accounts/one')));
});

test('只回复指定好友或白名单群真实单独提及，隔离上下文，过滤历史、项目命令和重复事件', async (t) => {
  const { bridge, add, prompts, requests, sent, store } = await fixture(t);
  add('import', {}, { origin: 'catchup' });
  add('outgoing', { direction: 'outgoing' });
  add('bogus', { mentions: { state: 'unknown', self: true } });
  add('all', { mentions: { state: 'known', self: true, all: true } });
  add('text-only', { mentions: { state: 'known', self: false, all: false } });
  add('other-room', { threadId: 'other@chatroom' });
  add('stranger', { senderId: 'carol' });
  add('wrong-account', { accountId: 'two' });
  add('wrong-thread', { threadId: 'open@chatroom' }, { threadId: group });
  add('recalled', { recall: {} });
  add('image', { type: 3 });
  add('blocked', { body: '@助手\u2005／任务 项目 需求' });
  for (const command of ['诊断', '历史', '结果', '继续', '取件', '预览', '帮助', '计划', '排队', '队列', '进度', '草稿', '变更', '应用', '放弃', '测试']) {
    add(command, { body: '@助手 /' + command + ' 1' });
  }
  add('friend-review', { threadId: 'friend', senderId: 'friend', body: '请／应用 12' });
  add('not-friend', { threadId: 'friend', senderId: 'other' });
  add('friend-command', { threadId: 'friend', senderId: 'friend', body: '/状态' });
  add('a', { body: '只在群里出现' });
  add('a', { body: '只在群里出现' });
  add('b', { threadId: 'friend', senderId: 'friend', body: '好友消息', mentions: null });
  add('c', { threadId: 'open@chatroom', senderId: 'carol', body: '第二个群' });
  add('d', { body: '再问一次' });
  await bridge.setConfig(config);
  await t.waitFor(() => assert.equal(sent.length, 4), { timeout: 5000 });
  assert.deepEqual(sent.map((s) => s.threadId), [group, 'friend', 'open@chatroom', group]);
  assert.ok(sent.every((s) => s.text === '公开回复' && s.key));
  assert.equal(new Set(sent.map((s) => s.key)).size, 4);
  assert.equal(prompts.length, 4);
  assert.ok(prompts.every((messages) => messages[0].role === 'system'));
  assert.deepEqual(prompts.map((messages) => messages.length), [2, 2, 2, 4]);
  assert.equal(prompts[3][1].content, '只在群里出现');
  assert.doesNotMatch(JSON.stringify(prompts), /mock-hub-token|room@chatroom/);
  assert.doesNotMatch(JSON.stringify([...store]), /mock-hub-token|好友消息|只在群里出现/);
  assert.ok(requests.every(({ options }) => options.headers.Authorization === 'Bearer ' + config.token && options.redirect === 'error'));
  assert.ok(!requests.some(({ url }) => url.endsWith('/messages/other-room') || url.endsWith('/messages/import')));
});

test('发送结果未知时不重发，重启从大整数游标继续，错误不泄露凭据', async (t) => {
  const hub = await fixture(t);
  hub.add('m1');
  hub.send = () => { throw new Error(config.token); };
  await hub.bridge.setConfig(config);
  await t.waitFor(() => assert.ok(hub.bridge.state().error));
  assert.equal(hub.sent.length, 1);
  assert.ok(!JSON.stringify(hub.bridge.state()).includes(config.token));
  await hub.bridge.stop();
  hub.add('m1');
  hub.add('m2');
  hub.send = () => Response.json({ state: 'accepted' }, { status: 202 });
  hub.bridge = hub.create();
  hub.bridge.start();
  await t.waitFor(() => assert.equal(hub.sent.length, 2));
  assert.notEqual(hub.sent[0].key, hub.sent[1].key);
  assert.equal(hub.prompts.length, 2);
  assert.ok(hub.requests.some(({ url }) => url.includes('after=' + (head + 1n))));
});

test('暂停取消生成，恢复时从最新事件开始，停止后不发消息', async (t) => {
  const hub = await fixture(t);
  hub.add('slow');
  hub.reply = async (_, signal) => delay(5000, '不应发送', { signal });
  await hub.bridge.setConfig(config);
  await t.waitFor(() => assert.equal(hub.prompts.length, 1));
  hub.bridge.setPaused(true);
  assert.equal(hub.bridge.state().status, 'paused');
  hub.add('paused');
  hub.newest = String(head + 2n);
  hub.bridge.setPaused(false);
  await t.waitFor(() => assert.equal(hub.requests.filter(({ url }) => url.includes('newest=true')).length, 2));
  await hub.bridge.stop();
  assert.equal(hub.sent.length, 0);
  assert.equal(hub.prompts.length, 1);
});

test('游标失效后跳到最新位置，跨完整分页只处理新事件', async (t) => {
  const hub = await fixture(t);
  hub.expired = true;
  hub.add('old');
  for (let i = 0; i < 100; i++) hub.add('out-' + i, {}, { direction: 'outgoing' });
  hub.add('new', { body: '新问题' });
  await hub.bridge.setConfig(config);
  await t.waitFor(() => assert.equal(hub.sent.length, 1));
  assert.ok(hub.requests.some(({ url }) => url.endsWith('/events?after=' + (head + 101n) + '&limit=100')));
  assert.ok(!hub.requests.some(({ url }) => url.endsWith('/messages/old')));
  assert.equal(hub.prompts[0].at(-1).content, '新问题');
});

test('拒绝账号别名、权限错误和超出 Hub 有符号整数范围的游标', async (t) => {
  const hub = await fixture(t);
  const valid = hub.account;
  for (const account of [
    () => Response.json({ id: 'other', authenticated: true, connection: 'online' }),
    () => Response.json({ error: config.token }, { status: 403 }),
    valid,
  ]) {
    hub.account = account;
    hub.newest = '9223372036854775808';
    await hub.bridge.setConfig(config);
    await t.waitFor(() => assert.equal(hub.bridge.state().status, 'error'));
    assert.ok(!hub.bridge.state().error.includes(config.token));
  }
  assert.equal(hub.requests.filter(({ url }) => url.includes('/events')).length, 1);
});
