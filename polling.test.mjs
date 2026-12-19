import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCompanionService } from './companion-service.mjs';

const message = {
  message_id: 11, message_type: 1, from_user_id: 'owner', context_token: 'context',
  item_list: [{ type: 1, text_item: { text: '/项目' } }],
};

async function setup(t, { start, poll, generate }) {
  const dataDir = await mkdtemp(join(tmpdir(), 'wechat-poll-test-'));
  const cursors = [], sent = [];
  let service;
  t.after(async () => {
    await service?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  await writeFile(join(dataDir, 'account.json'), JSON.stringify({
    ownerId: 'owner', token: 'mock', baseUrl: 'https://ilinkai.weixin.qq.com', cursor: 'saved',
  }));
  await writeFile(join(dataDir, 'provider.json'), JSON.stringify({
    name: '测试', model: 'mock', key: 'test-key', protocol: 'responses', baseUrl: 'https://mock.invalid/v1',
  }));
  t.mock.method(globalThis, 'fetch', async (url, { body, signal }) => {
    if (typeof url === 'string') return generate(signal);
    if (url.pathname.endsWith('/notifystart') && start) return start();
    if (url.pathname.endsWith('/getupdates')) {
      cursors.push(JSON.parse(body).get_updates_buf);
      return poll(cursors.length, signal);
    }
    if (url.pathname.endsWith('/sendmessage')) sent.push(JSON.parse(body).msg);
    return Response.json({ ret: 0 });
  });
  service = await createCompanionService({ dataDir });
  return { service, cursors, sent };
}

test('启动通知失败仍尝试收消息，实际轮询决定连接状态', async (t) => {
  const { service, sent } = await setup(t, {
    start: () => Response.json({ ret: 1 }),
    poll: (n, signal) => n === 1 ? Response.json({ msgs: [message], get_updates_buf: 'new' })
      : delay(10000, undefined, { signal }),
  });
  await t.waitFor(() => assert.equal(sent.length, 1), { timeout: 1200 });
  assert.equal(service.getState().connection.status, 'online');
});

test('空游标不能抹除收件进度，同一条重复投递不会触发紧密轮询', async (t) => {
  const { cursors, sent } = await setup(t, {
    poll: (n, signal) => n > 30 ? delay(10000, undefined, { signal })
      : Response.json({ msgs: [message], get_updates_buf: '' }),
  });
  await t.waitFor(() => assert.ok(cursors.length >= 3));
  assert.deepEqual(cursors.slice(0, 2), ['saved', 'saved']);
  assert.ok(cursors.length < 10);
  assert.equal(sent.length, 1);
});

test('微信会话失效会停止正在生成的普通回复', async (t) => {
  let generation;
  const ready = Promise.withResolvers();
  const { service, sent } = await setup(t, {
    poll: async (n) => {
      if (n === 1) return Response.json({ get_updates_buf: 'next', msgs: [
        { ...message, item_list: [{ type: 1, text_item: { text: '你好' } }] },
      ] });
      await ready.promise;
      return Response.json({ ret: -14 });
    },
    generate: (signal) => {
      generation = signal;
      ready.resolve();
      return delay(10000, undefined, { signal });
    },
  });
  await t.waitFor(() => assert.equal(service.getState().connection.status, 'expired'));
  assert.equal(generation.aborted, true);
  assert.equal(sent.length, 0);
});

test('微信仅提供 64 位 seq 时保留相邻编号，重复投递只处理一次', async (t) => {
  const first = { ...message, message_id: undefined, seq: JSON.rawJSON('9007199254740992') };
  const second = { ...first, seq: JSON.rawJSON('9007199254740993') };
  const { service, sent, cursors } = await setup(t, {
    poll: (n, signal) => n === 1 ? Response.json({ msgs: [first, second, first], get_updates_buf: 'two' })
      : delay(10000, undefined, { signal }),
  });
  await t.waitFor(() => assert.equal(cursors.length, 2));
  assert.equal(service.getState().messages.length, 2);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((msg) => msg.context_token === 'context'));
});
