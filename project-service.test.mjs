import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCompanionService } from './companion-service.mjs';
import { openHistoryStore } from './history-store.mjs';

async function setup(t, replies, { failResult = false, holdReceipt = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wechat-agent-test-')));
  const dataDir = join(root, 'data');
  const project = join(root, 'project');
  const inbox = [], sent = [], model = [];
  let service;
  t.after(async () => {
    await service?.stop();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(dataDir);
  await mkdir(project);
  await writeFile(join(dataDir, 'account.json'), JSON.stringify({
    token: 'wechat-token', ownerId: 'owner', botId: 'bot', baseUrl: 'https://ilinkai.weixin.qq.com',
  }));
  await writeFile(join(dataDir, 'provider.json'), JSON.stringify({
    name: '测试', model: 'mock', key: 'model-key', protocol: 'responses', baseUrl: 'https://mock.invalid/v1',
  }));
  t.mock.method(globalThis, 'fetch', async (url, { body, headers, signal }) => {
    if (String(url) === 'https://mock.invalid/v1/responses') {
      model.push({ body, headers, signal });
      const action = replies.shift();
      if (!action) await delay(10_000, undefined, { signal });
      const text = typeof action === 'string' ? action : JSON.stringify(action);
      return Response.json({ status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
      ] });
    }
    if (url.pathname.endsWith('/getupdates')) {
      while (!inbox.length) await delay(5, undefined, { signal });
      return Response.json({ msgs: inbox.splice(0) });
    }
    if (url.pathname.endsWith('/sendmessage')) {
      sent.push(JSON.parse(body).msg);
      if (holdReceipt && sent.length === 1) await delay(10_000, undefined, { signal });
      if (failResult && sent.length === 2) throw new Error('lost response');
    }
    return Response.json({ ret: 0 });
  });
  service = await createCompanionService({ dataDir });
  await service.addProject({ name: '示例', path: project });
  function receive(id, text, extra) {
    inbox.push({
      message_id: id, message_type: 1, from_user_id: 'owner', create_time_ms: Date.now(),
      context_token: 'context-' + id, item_list: [{ type: 1, text_item: { text } }], ...extra,
    });
  }
  async function restart() {
    await service.stop();
    service = await createCompanionService({ dataDir });
    return service;
  }
  return { service, project, receive, sent, model, restart, dataDir };
}

test('只处理本人私聊，项目指令去重、写入并回传，任务与聊天上下文隔离', async (t) => {
  const { service, project, receive, sent, model } = await setup(t, [
    { action: 'create', path: 'hello.txt', content: 'hello' },
    { action: 'finish', done: true, summary: '文件创建成功' },
    '普通聊天回复',
  ]);
  service.addMemory({ text: '聊天私有记忆' });
  receive(1, '/任务 示例 不执行', { from_user_id: 'stranger' });
  receive(2, '/任务 示例 不执行', { group_id: 'group' });
  receive(3, '/任务 示例 写入问候文件');
  receive(3, '/任务 示例 写入问候文件');
  await t.waitFor(() => assert.equal(sent.length, 2));
  assert.equal(service.getState().agentTask.status, 'finished');
  assert.equal(await readFile(join(project, 'hello.txt'), 'utf8'), 'hello');
  assert.ok(sent.every(msg => msg.to_user_id === 'owner' && msg.context_token === 'context-3'));
  assert.match(sent[1].item_list[0].text_item.text, /文件创建成功/);
  assert.equal(model.length, 2);
  for (const { body, headers } of model) {
    assert.equal(headers.Authorization, 'Bearer model-key');
    assert.doesNotMatch(body, /wechat-token|context-3|model-key|聊天私有记忆/);
  }
  receive(4, '你好');
  await t.waitFor(() => assert.equal(sent.length, 3));
  assert.match(model[2].body, /聊天私有记忆/);
  assert.doesNotMatch(model[2].body, /写入问候文件|文件创建成功/);
  assert.doesNotMatch(JSON.stringify(sent), /model-key|wechat-token/);
});

test('模型处理中仍可查询状态并通过微信取消，不会并行启动第二个任务', async (t) => {
  const { service, receive, sent, model } = await setup(t, []);
  receive(1, '/任务 示例 等待处理');
  await t.waitFor(() => assert.equal(model.length, 1));
  const { id } = service.getState().agentTask;
  receive(2, '/任务 示例 另一个任务');
  receive(3, '/状态');
  await t.waitFor(() => assert.ok(sent.some(msg => msg.context_token === 'context-3')));
  assert.equal(service.getState().agentTask.id, id);
  receive(4, '/取消 ' + id);
  await t.waitFor(() => assert.equal(service.getState().agentTask.status, 'cancelled'));
  assert.equal(model.length, 1);
  assert.equal(model[0].signal.aborted, true);
});

test('项目列表只显示授权名称，撤销后不能再从微信发起任务', async (t) => {
  const { service, project, receive, sent, model } = await setup(t, []);
  const second = join(project, '..', 'second');
  await mkdir(second);
  await service.addProject({ name: '第二个', path: second });
  receive(1, '/项目');
  await t.waitFor(() => assert.equal(sent.length, 1));
  const list = sent[0].item_list[0].text_item.text;
  assert.ok(list.includes('示例') && list.includes('第二个') && !list.includes(project));
  await service.removeProject('示例');
  receive(2, '/任务 示例 不能执行');
  await t.waitFor(() => assert.equal(sent.length, 2));
  assert.equal(model.length, 0);
  assert.equal(service.getState().agentTask, null);
});

test('发送结果未知可查找，重启不重复执行，微信重新绑定后不沿用授权或结果', async (t) => {
  const { service, receive, sent, model, restart, dataDir } = await setup(t, [
    { action: 'finish', done: true, summary: '检查完成' },
  ], { failResult: true });
  receive(1, '/任务 示例 检查目录');
  await t.waitFor(() => assert.equal(service.getState().messages.at(-1)?.status, 'unknown'));
  const restarted = await restart();
  receive(1, '/任务 示例 检查目录');
  receive(2, '/状态');
  await t.waitFor(() => assert.equal(sent.length, 3));
  assert.equal(model.length, 1);
  assert.match(sent[2].item_list[0].text_item.text, /检查完成/);
  assert.equal(restarted.getState().projects.length, 1);
  await writeFile(join(dataDir, 'account.json'), JSON.stringify({
    token: 'new-token', ownerId: 'new-owner', baseUrl: 'https://ilinkai.weixin.qq.com',
  }));
  const changed = await restart();
  assert.deepEqual(changed.getState().projects, []);
  assert.equal(changed.getState().agentTask, null);
});

test('过期或无编号任务不执行，暂停中止模型，模拟异常退出后标为中断', async (t) => {
  const { service, receive, sent, model, restart, dataDir } = await setup(t, []);
  receive(1, '/任务 示例 旧任务', { create_time_ms: Date.now() - 3600_000 });
  receive(0, '/任务 示例 没有编号');
  await t.waitFor(() => assert.equal(sent.length, 2));
  assert.equal(model.length, 0);
  receive(3, '/任务 示例 新任务');
  await t.waitFor(() => assert.equal(model.length, 1));
  assert.throws(() => service.removeProject('示例'), /取消/);
  assert.throws(() => service.deleteHistory(), /取消/);
  service.setPaused(true);
  await t.waitFor(() => assert.equal(service.getState().agentTask.status, 'cancelled'));
  assert.equal(model[0].signal.aborted, true);
  const task = service.getState().agentTask;
  await service.stop();
  const store = openHistoryStore(join(dataDir, 'companion.sqlite'));
  store.set('agent-task', JSON.stringify({ ...task, status: 'running' }));
  store.close();
  const restored = await restart();
  assert.equal(restored.getState().agentTask.status, 'interrupted');
  restored.setPaused(false);
  receive(4, '/任务 示例 暂停期间积压的任务', { create_time_ms: task.startedAt });
  await t.waitFor(() => assert.equal(sent.length, 4));
  assert.equal(model.length, 1);
  restored.deleteHistory();
  assert.equal(restored.getState().agentTask, null);
});

test('项目名确定操作目录，电脑取消任务不会影响另一项目', async (t) => {
  const { service, project, receive, model } = await setup(t, [
    { action: 'create', path: 'hello.txt', content: 'second' },
  ]);
  const second = join(project, '..', 'second');
  await mkdir(second);
  await writeFile(join(project, 'hello.txt'), 'first');
  service.addProject({ name: '乙', path: second });
  receive(1, '/任务 乙 新建文件');
  await t.waitFor(() => assert.equal(model.length, 2));
  const { id } = service.getState().agentTask;
  assert.throws(() => service.cancelAgentTask(id + 1));
  service.cancelAgentTask(id);
  await t.waitFor(() => assert.equal(service.getState().agentTask.status, 'cancelled'));
  assert.equal(await readFile(join(project, 'hello.txt'), 'utf8'), 'first');
  assert.equal(await readFile(join(second, 'hello.txt'), 'utf8'), 'second');
  assert.match(service.getState().agentTask.result, /hello.txt/);
});

test('首条微信回执阻塞时，取消能立即停止任务并释放下一个任务', async (t) => {
  const { service, receive, sent, model } = await setup(t, [
    { action: 'finish', done: true, summary: '后续任务正常' },
  ], { holdReceipt: true });
  receive(1, '/任务 示例 测试回执超时');
  await t.waitFor(() => assert.equal(sent.length, 1));
  receive(2, '/取消');
  await t.waitFor(() => assert.equal(service.getState().agentTask.status, 'cancelled'), { timeout: 1000 });
  assert.equal(model.length, 0);
  receive(3, '/任务 示例 检查目录');
  await t.waitFor(() => assert.equal(service.getState().agentTask.status, 'finished'));
  assert.equal(model.length, 1);
});

test('同一消息先收到未完成文本，仅执行最终任务一次', async (t) => {
  const { service, receive, sent, model } = await setup(t, [
    { action: 'finish', done: true, summary: '处理完整需求' },
  ]);
  receive(1, '/任务 示例 修改页面', { message_state: 1 });
  receive(1, '/任务 示例 修改页面前先给方案，暂不改动文件', { message_state: 2 });
  await t.waitFor(() => assert.equal(sent.length, 2));
  assert.equal(service.getState().agentTask.request, '修改页面前先给方案，暂不改动文件');
  assert.equal(model.length, 1);
});

test('微信延迟投递的同一批任务与取消，按消息时间生效', async (t) => {
  const { service, receive, model, sent } = await setup(t, []);
  const sentAt = Date.now();
  const now = t.mock.method(Date, 'now', () => sentAt + 12_000);
  receive(1, '/任务 示例 修改', { create_time_ms: sentAt });
  receive(2, '/取消', { create_time_ms: sentAt + 1000 });
  await t.waitFor(() => assert.ok(sent.length >= 2));
  now.mock.restore();
  assert.equal(service.getState().agentTask.status, 'cancelled');
  assert.equal(model.length, 0);
});
