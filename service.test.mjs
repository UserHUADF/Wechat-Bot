import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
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
  const draft = { identity: '草稿角色', tone: '自然', traits: '先问我是否想听建议' };
  assert.equal(await service.testReply('试聊草稿', draft), '模型试聊成功');
  assert.ok(JSON.parse(received.at(-1).body).messages[0].content.includes(draft.traits));
  assert.notEqual(service.getState().role.traits, draft.traits);
  assert.ok(received.every(({ key: authorization }) => authorization === `Bearer ${key}`));
});

test('迁移旧角色和聊天记录，保存、切换并恢复带特质的角色预设', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wechat-companion-roles-test-'));
  let service;
  t.after(async () => {
    await service?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  const oldRole = { identity: '旧版本角色', tone: '简短' };
  const legacy = new DatabaseSync(join(dataDir, 'companion-demo.sqlite'));
  try {
    legacy.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL,
        reply TEXT, status TEXT NOT NULL, role_identity TEXT, role_tone TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        elapsed_ms INTEGER, error TEXT, outgoing_id TEXT
      ) STRICT;
    `);
    legacy.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('role', JSON.stringify(oldRole));
    legacy.prepare(`INSERT INTO messages(text,reply,status,role_identity,role_tone,created_at,updated_at)
      VALUES (?,?,'accepted',?,?,?,?)`).run('以前的消息', '以前的回复', oldRole.identity, oldRole.tone, 1, 2);
  } finally {
    legacy.close();
  }

  service = await createCompanionService({ dataDir, demo: true });
  const migrated = service.getState();
  assert.equal(migrated.rolePresets.length, 3);
  assert.equal(migrated.rolePresets.find(({ id }) => id === migrated.activeRoleId).identity, oldRole.identity);
  assert.equal(migrated.role.tone, oldRole.tone);
  const oldReply = migrated.messages.find(({ text }) => text === '以前的消息');
  assert.equal(oldReply.roleIdentity, oldRole.identity);
  assert.equal(oldReply.roleTone, oldRole.tone);
  assert.equal(oldReply.roleTraits, null);

  const preset = { name: '新预设', identity: '俏皮伙伴', tone: '松弛', traits: '会顺着我分享的事情接话' };
  const { id: presetId } = service.saveRolePreset(preset);
  assert.equal(service.getState().activeRoleId, migrated.activeRoleId);
  service.activateRolePreset(presetId);
  assert.equal(service.getState().role.traits, preset.traits);
  service.receiveDemo('切换后生成的消息');
  const reply = service.getState().messages.at(-1);
  assert.equal(reply.roleIdentity, preset.identity);
  assert.equal(reply.roleTone, preset.tone);
  assert.equal(reply.roleTraits, preset.traits);
  service.saveRolePreset({ ...preset, id: presetId, traits: '有耐心' });
  await service.stop();

  service = await createCompanionService({ dataDir, demo: true });
  const restored = service.getState();
  assert.equal(restored.activeRoleId, presetId);
  assert.equal(restored.role.traits, '有耐心');
  assert.equal(restored.messages.find(({ id }) => id === reply.id).roleTraits, preset.traits);
  service.activateRolePreset(migrated.activeRoleId);
  assert.equal(service.getState().role.identity, oldRole.identity);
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

test('本机 HTTP 联调仅转发授权群真实提及，私聊记忆和项目完全隔离', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wechat-social-integration-'));
  const model = [], sent = [], hub = [];
  let service;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    const json = (result) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    if (req.url === '/v1/chat/completions') {
      model.push({ body, key: req.headers.authorization });
      return json({ choices: [{ message: { content: '公开回复' } }] });
    }
    hub.push(req.headers.authorization);
    const path = req.url.slice('/v1/accounts/demo'.length);
    const threadId = 'x@chatroom';
    if (!path) return json({ id: 'demo', authenticated: true, connection: 'online' });
    if (path.startsWith('/events?newest')) return json({ nextCursor: '42', items: [] });
    if (path.startsWith('/events?after=42')) {
      return json({ nextCursor: '44', items: ['43', '44'].map((cursor) => ({
        kind: 'message.committed', cursor,
        data: { messageId: cursor, threadId, origin: 'live', direction: 'incoming' },
      })) });
    }
    if (path.startsWith('/messages/')) {
      const id = path.split('/').at(-1);
      return json({ accountId: 'demo', threadId, id, senderId: 'member', type: 1, direction: 'incoming',
        body: id === '43' ? '@助手 /任务 禁止 修改文件' : '@助手 下午好',
        mentions: { state: 'known', self: true, all: false } });
    }
    if (path === '/sends') {
      sent.push({ body, key: req.headers['idempotency-key'] });
      return json({ id: 'test-send', state: 'accepted' });
    }
    return json({ items: [], nextCursor: '44' });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await service?.stop();
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  service = await createCompanionService({ dataDir });
  service.addMemory({ text: '私密记忆' });
  service.setRole({ identity: '私密角色', tone: '简单' });
  await service.setApiProvider({ name: '模拟', model: 'mock', protocol: 'chat-completions', key: 'model-key', baseUrl: endpoint + '/v1' });
  await service.setSocial({ enabled: true, endpoint, accountId: 'demo', token: 'hub-key', groups: ['x@chatroom'], friends: [] });
  await t.waitFor(() => assert.equal(sent.length, 1));
  assert.deepEqual(sent[0].body, { threadId: 'x@chatroom', text: '公开回复' });
  assert.match(sent[0].key, /^[0-9a-f]{64}$/);
  assert.ok(hub.every((key) => key === 'Bearer hub-key'));
  assert.equal(model.length, 1);
  assert.equal(model[0].key, 'Bearer model-key');
  assert.match(JSON.stringify(model), /下午好/);
  assert.doesNotMatch(JSON.stringify(model), /私密|禁止|hub-key/);
  assert.doesNotMatch(JSON.stringify(service.getState()), /hub-key|model-key|下午好|公开回复/);
  assert.deepEqual(service.getState().agentTasks, []);
  await service.setSocial({ enabled: false });
  assert.equal(service.getState().social.status, 'disabled');
});
