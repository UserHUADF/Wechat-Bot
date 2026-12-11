import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createCompanionService } from './companion-service.mjs';
import { openHistoryStore } from './history-store.mjs';
import { DEFAULT_PROVIDER } from './model.mjs';

test('可用未保存的服务商查询模型，切换地址不沿用旧密钥，重启沿用已保存的配置', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wechat-companion-provider-test-'));
  const received = [];
  const providerServer = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ path: request.url, key: request.headers.authorization, body: Buffer.concat(chunks).toString() });
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/v1/models') return response.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
    if (request.url === '/v1/chat/completions') return response.end(JSON.stringify({ choices: [{ message: { content: '模型试聊成功' } }] }));
    response.writeHead(404).end('{}');
  });
  providerServer.listen(0, '127.0.0.1');
  await once(providerServer, 'listening');
  const address = `http://127.0.0.1:${providerServer.address().port}/v1`;
  let service;
  t.after(async () => {
    await service?.stop();
    await new Promise((resolve) => providerServer.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });

  await writeFile(join(dataDir, 'openai-api-key'), 'legacy-test-key\n', { mode: 0o600 });
  service = await createCompanionService({ dataDir });
  assert.deepEqual(service.getState().provider, DEFAULT_PROVIDER);
  assert.equal(service.getState().apiConfigured, true);
  await assert.rejects(service.queryModels({ baseUrl: address, key: '' }), /对应的密钥/);
  assert.equal(received.length, 0);
  const settings = { name: '测试服务商', baseUrl: `${address}/`, model: 'mock-model', protocol: 'chat-completions', key: 'test-provider-key' };
  assert.deepEqual(await service.queryModels(settings), ['mock-model']);
  assert.equal(received[0].body, '');
  assert.deepEqual(service.getState().provider, DEFAULT_PROVIDER);
  await assert.rejects(service.queryModels({ ...settings, baseUrl: `${address}/missing` }), /直接填写模型 ID/);
  await service.setApiProvider(settings);
  const { key, ...publicSettings } = settings;
  assert.deepEqual(service.getState().provider, { ...publicSettings, baseUrl: address });
  assert.ok(!JSON.stringify(service.getState()).includes(key));
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(dataDir, 'provider.json'))).mode & 0o777, 0o600);
  }

  await service.stop();
  service = await createCompanionService({ dataDir });
  assert.deepEqual(await service.queryModels({ baseUrl: address }), ['mock-model']);
  assert.equal(await service.testReply('你好'), '模型试聊成功');
  assert.equal(JSON.parse(received.at(-1).body).model, 'mock-model');
  assert.ok(received.every(({ key: authorization }) => authorization === `Bearer ${key}`));
});

test('暂停中断生成，重启恢复本机状态，恢复后只回复新消息', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wechat-companion-test-'));
  let service;
  t.after(async () => {
    await service?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  await writeFile(join(dataDir, 'account.json'), 'invalid live binding');
  service = await createCompanionService({ dataDir, demo: true });
  service.setRole({ identity: '新角色', tone: '温和' });
  service.addMemory({ text: '这是一条长期记忆' });
  service.receiveDemo('暂停前还在生成的消息');
  assert.equal(service.getState().messages.at(-1).status, 'generating');
  service.setPaused(true);
  service.receiveDemo('暂停后收到的消息');
  await service.stop();

  service = await createCompanionService({ dataDir, demo: true });
  const restored = service.getState();
  assert.equal(restored.connection.status, 'online');
  assert.equal(restored.paused, true);
  assert.equal(restored.role.identity, '新角色');
  assert.equal(restored.memories.at(0).text, '这是一条长期记忆');
  for (const item of restored.messages.slice(-2)) {
    assert.equal(item.status, 'paused');
    assert.equal(item.reply, null);
  }

  service.setPaused(false);
  service.receiveDemo('恢复后收到的消息');
  const deadline = Date.now() + 4000;
  while (service.getState().messages.at(-1).status !== 'accepted' && Date.now() < deadline) {
    await delay(25);
  }
  const messages = service.getState().messages;
  assert.deepEqual(messages.slice(-3).map(({ status }) => status), ['paused', 'paused', 'accepted']);
  assert.equal(messages.at(-1).roleIdentity, '新角色');
});

test('持久化微信游标和去重记录，未确认发送的回复不自动重发', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wechat-companion-db-test-'));
  const file = join(directory, 'history.sqlite');
  let store = openHistoryStore(file);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const entry = { eventKey: 'same-event', text: '相同事件', status: 'received', timestamp: Date.now() };
  const [saved] = store.ingest([entry], { key: 'cursor', value: 'batch-1' });
  assert.equal(store.get('cursor'), 'batch-1');
  store.beginReply(saved.id, { identity: '角色', tone: '自然' }, Date.now());
  store.beginSend(saved.id, '回复', 'outgoing-1', Date.now());
  store.close();

  store = openHistoryStore(file);
  assert.equal(store.messages()[0].status, 'unknown');
  assert.deepEqual(store.ingest([entry], { key: 'cursor', value: 'batch-2' }), []);
  assert.equal(store.messages().length, 1);
  assert.equal(store.get('cursor'), 'batch-2');
});
