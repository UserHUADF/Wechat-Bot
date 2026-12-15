import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createDecipheriv } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCompanionService } from './companion-service.mjs';
import { openHistoryStore } from './history-store.mjs';
import { createProjectService } from './project-service.mjs';

async function setup(t, replies, { failResult = false, holdReceipt = false, failMedia = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wechat-agent-test-')));
  const dataDir = join(root, 'data');
  const project = join(root, 'project');
  const inbox = [], sent = [], model = [];
  const uploads = [], downloads = [];
  let mediaKey;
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
    if (url.pathname === '/c2c/download') {
      downloads.push(url.searchParams.get('encrypted_query_param'));
      return new Response(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+r2UQAAAAASUVORK5CYII=', 'base64'));
    }
    if (url.pathname?.endsWith('/getuploadurl')) {
      mediaKey = Buffer.from(JSON.parse(body).aeskey, 'hex');
      return Response.json({ ret: 0, upload_param: 'upload-test' });
    }
    if (url.pathname === '/c2c/upload') {
      const decipher = createDecipheriv('aes-128-ecb', mediaKey, null);
      uploads.push(Buffer.concat([decipher.update(body), decipher.final()]));
      return new Response(null, { headers: { 'x-encrypted-param': 'uploaded' } });
    }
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
      if (failMedia && sent.at(-1).item_list[0].type !== 1) throw new Error('lost response');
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
  return { service, project, receive, sent, model, restart, dataDir, uploads, downloads };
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

test('跨项目重启后能按编号查结果、续做，撤权和同名重建不会恢复结果', async (t) => {
  const { service, project, receive, sent, model, restart } = await setup(t, [
    { action: 'create', path: 'first.txt', content: 'hello' },
    { action: 'finish', done: true, summary: '首个结果' },
    { action: 'finish', done: true, summary: '乙的私有内容' },
    { action: 'finish', done: true, summary: '续做完成' },
  ]);
  const second = join(project, '..', 'second');
  await mkdir(second);
  service.addProject({ name: '乙', path: second });
  receive(1, '/任务 示例 第一次要求');
  await t.waitFor(() => assert.equal(sent.length, 2));
  receive(2, '/任务 乙 另一个项目');
  await t.waitFor(() => assert.equal(sent.length, 4));
  const live = await restart();
  assert.deepEqual(live.getState().agentTasks.map((task) => task.id), [2, 1]);
  receive(3, '/结果 1');
  receive(4, '/历史 示例');
  await t.waitFor(() => assert.equal(sent.length, 6));
  assert.match(sent[4].item_list[0].text_item.text, /首个结果.*[\s\S]*取件/);
  assert.doesNotMatch(sent[5].item_list[0].text_item.text, /另一个项目/);
  assert.equal(model.length, 3);
  receive(5, '/继续 #1 增加问候');
  await t.waitFor(() => assert.equal(sent.length, 8));
  assert.equal(live.getState().agentTask.project, '示例');
  assert.match(model[3].body, /第一次要求.*首个结果/);
  assert.doesNotMatch(model[3].body, /乙的私有内容/);
  live.removeProject('示例');
  live.addProject({ name: '示例', path: project });
  assert.deepEqual(live.getState().agentTasks.map((task) => task.id), [2]);
  receive(6, '/结果 1');
  receive(7, '/继续 1 重试');
  await t.waitFor(() => assert.equal(sent.length, 10));
  assert.equal(model.length, 4);
  assert.doesNotMatch(JSON.stringify(sent.slice(-2)), /首个结果/);
});

test('语音转写只登记为附件，明确选用后才能入模，诊断时不能写文件', async (t) => {
  const { service, receive, sent, model, project } = await setup(t, [
    { action: 'create', path: 'unsafe.txt', content: 'blocked' },
    { action: 'finish', done: true, summary: '建议修改' },
    { action: 'finish', done: true, summary: '已执行' },
  ]);
  const voice = { item_list: [{ type: 3, voice_item: { text: '修复启动页面' } }] };
  receive(1, '', { ...voice, group_id: 'group' });
  receive(2, '', { ...voice, from_user_id: 'other' });
  receive(3, '', voice);
  await t.waitFor(() => assert.equal(sent.length, 1));
  assert.match(sent[0].item_list[0].text_item.text, /#1/);
  assert.equal(model.length, 0);
  receive(4, '/诊断 示例 #1');
  await t.waitFor(() => assert.equal(sent.length, 3));
  assert.match(model[0].body, /修复启动页面/);
  assert.match(model[1].body, /只读/);
  await assert.rejects(readFile(join(project, 'unsafe.txt')), { code: 'ENOENT' });
  receive(5, '/继续 2');
  await t.waitFor(() => assert.equal(sent.length, 4));
  assert.equal(model.length, 2);
  receive(6, '/继续 2 按建议修复启动页面');
  await t.waitFor(() => assert.equal(sent.length, 6));
  assert.equal(service.getState().agentTask.status, 'finished');
  assert.equal(model.length, 3);
});

test('取件只发送已登记且未变化的内容，拒绝任意路径、重复事件、过期和已撤权任务', async (t) => {
  const { receive, service, sent, uploads, model, project } = await setup(t, [
    { action: 'create', path: 'src/a.txt', content: 'first' },
    { action: 'finish', done: true, summary: '文件完成' },
  ]);
  receive(1, '/任务 示例 写入');
  await t.waitFor(() => assert.equal(sent.length, 2));
  receive(2, '/取件 1 1');
  receive(2, '/取件 1 1');
  await t.waitFor(() => assert.equal(sent.length, 3));
  assert.equal(sent[2].item_list[0].file_item.file_name, 'task-1.txt');
  assert.match(String(uploads[0]), /文件完成[\s\S]*src\/a.txt[\s\S]*未运行/);
  receive(3, '/取件 1 2');
  await t.waitFor(() => assert.equal(sent.length, 4));
  assert.equal(String(uploads[1]), 'first');
  assert.equal(sent[3].item_list[0].file_item.file_name, 'a.txt');
  await writeFile(join(project, 'src/a.txt'), 'other');
  receive(4, '/取件 1 2');
  await t.waitFor(() => assert.equal(sent.length, 5));
  assert.match(sent[4].item_list[0].text_item.text, /不符/);
  receive(5, '/取件 1 ../secret.key');
  receive(6, '/取件 1 1', { create_time_ms: Date.now() - 700_000 });
  receive(7, '/取件 1 0');
  await t.waitFor(() => assert.equal(sent.length, 8));
  service.removeProject('示例');
  receive(8, '/取件 1 1');
  await t.waitFor(() => assert.equal(sent.length, 9));
  assert.equal(uploads.length, 2);
  assert.equal(model.length, 2);
});

test('附件发送结果不明时不自动重发，重启后能按编号查原报告', async (t) => {
  const { receive, service, sent, uploads, restart } = await setup(t, [
    { action: 'finish', done: true, summary: '原报告' },
  ], { failMedia: true });
  receive(1, '/任务 示例 检查');
  await t.waitFor(() => assert.equal(sent.length, 2));
  receive(2, '/取件 1 1');
  await t.waitFor(() => assert.equal(service.getState().messages.at(-1).status, 'unknown'));
  await restart();
  receive(2, '/取件 1 1');
  receive(3, '/结果 1');
  await t.waitFor(() => assert.equal(sent.length, 4));
  assert.match(sent[3].item_list[0].text_item.text, /原报告/);
  assert.equal(uploads.length, 1);
});

test('交错截图不自动下载或触发项目，只送入明确指定的项目，暂停后失效', async (t) => {
  const { receive, service, sent, downloads, model, project } = await setup(t, [
    { action: 'finish', done: true, summary: '已分析第二张' },
    { action: 'finish', done: true, summary: '已分析第一张' },
  ]);
  const second = join(project, '..', 'second');
  await mkdir(second);
  service.addProject({ name: '乙', path: second });
  function screenshot(id) {
    receive(id, '', { item_list: [
      { type: 2, image_item: { media: { encrypt_query_param: 'private-' + id } } },
      { type: 1, text_item: { text: '/任务 乙 不应执行' } },
    ] });
  }
  screenshot(1);
  screenshot(2);
  await t.waitFor(() => assert.equal(sent.length, 2));
  assert.deepEqual(downloads, []);
  assert.equal(model.length, 0);
  receive(3, '/诊断 乙 #2 看截图');
  await t.waitFor(() => assert.equal(sent.length, 4));
  receive(4, '/诊断 示例 #2 误选');
  await t.waitFor(() => assert.equal(sent.length, 5));
  assert.match(sent[4].item_list[0].text_item.text, /其他项目/);
  receive(5, '/诊断 示例 #1');
  await t.waitFor(() => assert.equal(sent.length, 7));
  assert.deepEqual(downloads, ['private-2', 'private-1']);
  assert.equal(model.length, 2);
  const [text, image] = JSON.parse(model[0].body).input[0].content;
  assert.match(text.text, /乙/);
  assert.equal(image.type, 'input_image');
  assert.match(image.image_url, /^data:image\/png;base64,/);
  assert.doesNotMatch(model[0].body, /private-2|不应执行/);
  assert.doesNotMatch(JSON.stringify(service.getState()), /private-2|base64|不应执行/);
  service.setPaused(true);
  service.setPaused(false);
  receive(6, '/诊断 示例 #1');
  await t.waitFor(() => assert.equal(sent.length, 8));
  assert.equal(downloads.length, 2);
});

test('预览通过微信图片回传静态 HTML，丢失页面不会发送', { skip: process.platform !== 'darwin', timeout: 60000 }, async (t) => {
  const { receive, sent, uploads, project } = await setup(t, [
    { action: 'create', path: 'index.html', content: '<h1>静态预览</h1>' },
    { action: 'finish', done: true, summary: '已生成页面' },
  ]);
  receive(1, '/任务 示例 创建网页');
  await t.waitFor(() => assert.equal(sent.length, 2));
  receive(2, '/预览 1');
  await t.waitFor(() => assert.equal(sent.length, 3), { timeout: 50000 });
  assert.equal(sent[2].item_list[0].type, 2);
  assert.equal(uploads[0].subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  await writeFile(join(project, 'index.html'), '<h1>后续任务改动</h1>');
  receive(3, '/预览 1');
  await t.waitFor(() => assert.equal(sent.length, 4));
  assert.match(sent[3].item_list[0].text_item.text, /已变化/);
  await rm(join(project, 'index.html'));
  receive(4, '/预览 1');
  await t.waitFor(() => assert.equal(sent.length, 5));
  assert.match(sent[4].item_list[0].text_item.text, /无法生成/);
  assert.equal(uploads.length, 1);
});

test('取消必须是有效的新消息，不能由缺少时间或稳定编号的消息停止任务', async (t) => {
  const { receive, service, model, sent } = await setup(t, []);
  receive(1, '/任务 示例 保持运行');
  await t.waitFor(() => assert.equal(model.length, 1));
  receive(2, '/取消', { create_time_ms: undefined });
  receive(0, '/取消 1');
  await t.waitFor(() => assert.ok(sent.length >= 3));
  assert.equal(service.getState().agentTask.status, 'running');
  service.cancelAgentTask(1);
});

test('从外部更换绑定后，新号聊天不会引用旧账号私聊内容', async (t) => {
  const { service, receive, sent, model, restart, dataDir } = await setup(t, ['原账号回复', '新账号回复']);
  service.addMemory({ text: '原账号手动记忆' });
  receive(1, '原账号私聊');
  await t.waitFor(() => assert.equal(sent.length, 1));
  assert.match(model[0].body, /原账号手动记忆/);
  await writeFile(join(dataDir, 'account.json'), JSON.stringify({
    token: 'new-token', ownerId: 'another', baseUrl: 'https://ilinkai.weixin.qq.com',
  }));
  await restart();
  receive(2, '新账号私聊', { from_user_id: 'another' });
  await t.waitFor(() => assert.equal(sent.length, 2));
  assert.doesNotMatch(model[1].body, /原账号/);
  assert.match(model[1].body, /新账号私聊/);
});

test('只保留最近 50 个任务，清空和重启后不能再按旧编号查询', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-agent-history-'));
  const data = join(dir, 'data');
  const path = join(dir, 'project');
  await mkdir(data);
  await mkdir(path);
  const store = openHistoryStore(join(data, 'test.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  function start() {
    const instance = createProjectService(store, data);
    instance.bind({ ownerId: 'owner', token: 'binding' });
    return instance;
  }
  const agent = start();
  agent.addProject({ name: '示例', path });
  const item = (id, text) => ({ id, entry: { text, stableId: 'id-' + id, message: { create_time_ms: Date.now() } } });
  for (let id = 1; id <= 51; id++) {
    await agent.command(item(id, '/任务 示例 查看目录'), async () => {},
      async () => JSON.stringify({ action: 'finish', done: true, summary: '完成' }));
  }
  const second = start();
  assert.equal(second.state().agentTasks.length, 50);
  assert.equal(second.state().agentTasks.at(-1).id, 2);
  assert.match(await second.command(item(52, '/结果 1')), /没有找到/);
  second.clearHistory();
  assert.deepEqual(start().state().agentTasks, []);
});

test('任务改动的其他 UTF-8 源码能以纯文本取回', async (t) => {
  const { receive, sent, uploads } = await setup(t, [
    { action: 'create', path: 'demo.py', content: 'print(42)' },
    { action: 'finish', done: true, summary: '已生成' },
  ]);
  receive(1, '/任务 示例 打印数字');
  await t.waitFor(() => assert.equal(sent.length, 2));
  receive(2, '/取件 1 2');
  await t.waitFor(() => assert.equal(sent.length, 3));
  assert.equal(String(uploads[0]), 'print(42)');
  assert.equal(sent[2].item_list[0].file_item.file_name, 'demo.py.txt');
});

test('同一批消息倒序到达时，先发任务后发取消仍能在模型调用前停止', async (t) => {
  const { service, receive, sent, model } = await setup(t, [
    { action: 'finish', done: true, summary: '不应执行' },
  ]);
  const now = Date.now();
  receive(2, '/取消', { create_time_ms: now + 1 });
  receive(1, '/任务 示例 立即取消', { create_time_ms: now });
  await t.waitFor(() => assert.ok(sent.length >= 3));
  assert.equal(service.getState().agentTask.status, 'cancelled');
  assert.equal(model.length, 0);
});
