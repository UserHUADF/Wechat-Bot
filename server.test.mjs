import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHistoryStore } from './history-store.mjs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

test('旧命令行不能与桌面版共用同一微信账号轮询，退出后允许接管', {
  skip: process.platform !== 'darwin' || !existsSync(new URL('./main.mjs', import.meta.url)),
}, (t) => {
  const home = mkdtempSync(join(tmpdir(), 'wechat-cli-lock-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const data = join(home, 'Library', 'Application Support', '微信陪聊');
  mkdirSync(data, { recursive: true });
  const store = openHistoryStore(join(data, 'companion.sqlite'));
  const start = () => spawnSync(process.execPath, ['main.mjs'], {
    cwd: import.meta.dirname, env: { HOME: home }, timeout: 3000, encoding: 'utf8',
  });
  const blocked = start();
  store.close();
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /已有微信助手在运行/);
  assert.doesNotMatch(start().stderr, /已有微信助手在运行/);
});

test('本机面板可以处理自动回复、暂停和记忆，拒绝跨站写入', async (t) => {
  const server = spawn(process.execPath, ['server.mjs', '--demo', '--port', '0', '--no-open'], {
    cwd: new URL('.', import.meta.url),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(server, 'exit');
  let output = '';
  let errors = '';
  server.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  server.stderr.setEncoding('utf8').on('data', (chunk) => { errors += chunk; });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await exited;
  });

  const deadline = Date.now() + 8000;
  let origin;
  while (Date.now() < deadline && server.exitCode === null) {
    origin = output.match(/READY (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (origin) break;
    await delay(30);
  }
  assert.ok(origin, errors || '演示面板未就绪');

  const call = (path, data, from = origin) => fetch(`${origin}${path}`, data === undefined ? {} : {
    method: 'POST',
    headers: { Origin: from, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const state = async () => (await call('/api/state')).json();
  assert.equal((await call('/')).status, 200);
  for (const file of ['/app.mjs', '/project-commands.mjs', '/line-diff.mjs']) {
    assert.match((await call(file)).headers.get('content-type'), /javascript/);
  }
  for (const path of ['/api/agent/start', '/api/agent/diff', '/api/agent/review', '/api/projects/rules']) {
    assert.equal((await call(path, { id: 1 }, 'https://example.invalid')).status, 403);
    assert.equal((await call(path, { id: 1 })).status, 409);
  }
  assert.equal((await state()).mode, 'demo');
  assert.equal((await call('/api/pause', { paused: true }, 'https://example.invalid')).status, 403);
  assert.equal((await call('/api/models', {}, 'https://example.invalid')).status, 403);
  assert.equal((await call('/api/models', {})).status, 409);
  assert.equal((await call('/api/roles/activate', {}, 'https://example.invalid')).status, 403);
  assert.equal((await call('/api/projects/add', {}, 'https://example.invalid')).status, 403);
  assert.equal((await call('/api/projects/add', { name: '演示', path: process.cwd() })).status, 409);
  assert.equal((await call('/api/demo/message', { text: '/任务 演示 新建文件' })).status, 200);
  assert.equal((await state()).agentTask, null);
  assert.deepEqual((await state()).projects, []);
  assert.deepEqual((await state()).agentTasks, []);
  assert.equal((await state()).social.enabled, false);
  assert.equal((await call('/api/social', {}, 'https://example.invalid')).status, 403);
  assert.equal((await call('/api/social', { enabled: true })).status, 409);

  assert.equal((await call('/api/pause', { paused: true })).status, 200);
  assert.equal((await call('/api/demo/message', { text: '暂停时收到的模拟消息' })).status, 200);
  assert.equal((await state()).messages.at(-1).status, 'paused');
  assert.equal((await call('/api/pause', { paused: false })).status, 200);

  const identity = '测试陪聊角色';
  assert.equal((await call('/api/role', { identity, tone: '自然，简短' })).status, 200);
  assert.equal((await state()).role.identity, identity);
  const traits = '愿意听完再接话';
  const newRole = { name: '测试预设', identity: '测试预设角色', tone: '自然，简短', traits };
  const savedRole = await call('/api/roles/save', newRole);
  assert.equal(savedRole.status, 200);
  const { id } = await savedRole.json();
  assert.equal((await state()).role.identity, identity);
  assert.equal((await call('/api/roles/activate', { id })).status, 200);
  assert.equal((await call('/api/memory/add', { text: '测试用记忆条目' })).status, 200);
  assert.equal((await call('/api/demo/message', { text: '恢复后收到的模拟消息' })).status, 200);
  let snapshot;
  const replyDeadline = Date.now() + 5000;
  do {
    snapshot = await state();
    if (snapshot.messages.at(-1).status === 'accepted') break;
    await delay(40);
  } while (Date.now() < replyDeadline);
  assert.ok(snapshot.memories.some(({ text }) => text === '测试用记忆条目'));
  const [paused, answered] = snapshot.messages.slice(-2);
  assert.equal(paused.status, 'paused');
  assert.equal(answered.status, 'accepted');
  assert.equal(answered.roleIdentity, newRole.identity);
  assert.equal(answered.roleTraits, traits);
  assert.ok(answered.reply);

  assert.equal((await call('/api/stop', {})).status, 200);
  assert.deepEqual(await exited, [0, null]);
});
