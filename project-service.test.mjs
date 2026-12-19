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

test('首条回执迟迟不返回时仍能执行任务，只回传一次最终结果', async (t) => {
  const { service, receive, sent, model } = await setup(t, [
    { action: 'finish', done: true, summary: '任务正常完成' },
  ], { holdReceipt: true });
  receive(1, '/任务 示例 检查项目');
  await t.waitFor(() => assert.equal(service.getState().messages.at(-1)?.status, 'accepted'), { timeout: 5000 });
  assert.equal(model.length, 1);
  assert.equal(sent.length, 2);
  assert.match(sent[1].item_list[0].text_item.text, /任务正常完成/);
});

test('隔离测试结束后等待模型回复时，微信进度已包含测试结果', { skip: process.platform !== 'darwin' }, async (t) => {
  const { service, project, receive, sent, model } = await setup(t, [{ action: 'test' }]);
  await writeFile(join(project, 'ok.test.mjs'), "import test from 'node:test'; test('ok', () => {});");
  receive(1, '/任务 示例 检查现有测试');
  await t.waitFor(() => assert.equal(model.length, 2));
  receive(2, '/进度 1');
  await t.waitFor(() => assert.equal(sent.length, 2));
  assert.equal(service.getState().agentTask.status, 'running');
  assert.match(sent[1].item_list[0].text_item.text, /测试通过.*1 项通过/);
  assert.match(service.getState().agentTask.testResult, /1 项通过/);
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

test('同一数据目录不允许第二个服务接管，失败时不改动原任务，原服务退出后可重启', async (t) => {
  const { service, dataDir, receive, model, restart } = await setup(t, []);
  receive(1, '/任务 示例 保持运行');
  await t.waitFor(() => assert.equal(model.length, 1));
  const second = await createCompanionService({ dataDir }).catch((error) => error);
  if (second.stop) await second.stop();
  assert.equal(second.code, 'ALREADY_RUNNING');
  assert.equal(service.getState().messages.at(-1).status, 'generating');
  assert.equal(service.getState().agentTask.status, 'running');
  assert.equal((await restart()).getState().agentTask.status, 'cancelled');
});

test('明确排队按先后交接，支持取消指定排队项，不占用查询和普通聊天', async (t) => {
  const { service, receive, model, sent, project } = await setup(t, [
    null, '聊天继续', { action: 'create', path: 'second.txt', content: 'second' },
    { action: 'finish', done: true, summary: '已完成排队项' },
  ]);
  receive(1, '/任务 示例 保持运行');
  await t.waitFor(() => assert.equal(model.length, 1));
  receive(2, '/排队 示例 第二条');
  receive(3, '／排队 示例 第三条');
  receive(4, '/队列');
  receive(5, '普通聊天');
  await t.waitFor(() => assert.ok(sent.some((m) => m.context_token === 'context-5')));
  assert.equal(model.length, 2);
  assert.match(sent.find((m) => m.context_token === 'context-4').item_list[0].text_item.text, /#2[\s\S]*#3/);
  assert.deepEqual(service.getState().agentTasks.map((item) => item.status), ['running', 'queued', 'queued']);
  receive(6, '/取消 3');
  await t.waitFor(() => assert.equal(service.getState().agentTasks.find((item) => item.id === 3).status, 'cancelled'));
  receive(7, '/取消 1');
  await t.waitFor(() => assert.equal(service.getState().agentTask.status, 'finished'));
  assert.equal(service.getState().agentTask.id, 2);
  assert.equal(await readFile(join(project, 'second.txt'), 'utf8'), 'second');
  assert.equal(model.length, 4);
  assert.doesNotMatch(model[1].body, /第二条|保持运行|第三条/);
  assert.doesNotMatch(model[2].body, /第三条|普通聊天/);
});

test('暂停取消所有排队项，重启不自动执行，旧指令不能越过重新授权', async (t) => {
  const { service, receive, model, restart, project } = await setup(t, []);
  receive(1, '/任务 示例 保持运行');
  receive(2, '/排队 示例 不应执行');
  await t.waitFor(() => assert.equal(model.length, 1));
  assert.equal(service.getState().agentTasks[1]?.status, 'queued');
  service.setPaused(true);
  await t.waitFor(() => assert.ok(service.getState().agentTasks.every((v) => v.status === 'cancelled')));
  const live = await restart();
  live.setPaused(false);
  assert.equal(model.length, 1);
  assert.equal(live.getState().agentTasks.length, 2);
  live.removeProject('示例');
  live.addProject({ name: '示例', path: project });
  assert.deepEqual(live.getState().agentTasks, []);
});

test('草稿隔离、按需查看差异、应用前冲突验证、应用后防重复与恢复保护', async (t) => {
  const { service, receive, project, sent, uploads } = await setup(t, [
    { action: 'read', path: 'a.txt' },
    { action: 'edit', path: 'a.txt', before: 'old', after: 'new' },
    { action: 'create', path: 'nested/b.txt', content: 'added' },
    { action: 'finish', done: true, summary: '草稿已完成' },
  ]);
  const file = join(project, 'a.txt');
  const added = join(project, 'nested/b.txt');
  await writeFile(file, 'old-private-doc');
  receive(1, '/草稿 示例 草拟修改');
  await t.waitFor(() => assert.equal(sent.length, 2));
  assert.equal(service.getState().agentTask.status, 'review');
  assert.equal(await readFile(file, 'utf8'), 'old-private-doc');
  await assert.rejects(readFile(added), { code: 'ENOENT' });
  assert.doesNotMatch(JSON.stringify(service.getState()), /private-doc/);
  assert.equal(service.projectDiff(1).files[0].after, 'new-private-doc');
  receive(2, '/变更 1');
  receive(3, '/取件 1 2');
  await t.waitFor(() => assert.equal(sent.length, 4));
  assert.equal(uploads.length, 0);
  assert.doesNotMatch(JSON.stringify(sent), /private-doc/);
  await writeFile(file, 'manual');
  receive(4, '/应用 1');
  await t.waitFor(() => assert.equal(sent.length, 5));
  assert.match(sent[4].item_list[0].text_item.text, /冲突/);
  await assert.rejects(readFile(added), { code: 'ENOENT' });
  await writeFile(file, 'old-private-doc');
  receive(5, '/应用 1');
  await t.waitFor(() => assert.equal(sent.length, 6));
  assert.equal(service.getState().agentTask.status, 'finished');
  assert.equal(await readFile(file, 'utf8'), 'new-private-doc');
  assert.equal(await readFile(added, 'utf8'), 'added');
  assert.throws(() => service.reviewProject(1, 'apply'), /待确认/);
  receive(6, '/取件 1 2');
  await t.waitFor(() => assert.equal(uploads.length, 1));
  assert.equal(String(uploads[0]), 'new-private-doc');
  await writeFile(file, 'changed-after-approval');
  assert.throws(() => service.reviewProject(1, 'restore'), /冲突/);
  await writeFile(file, 'new-private-doc');
  service.reviewProject(1, 'restore');
  assert.equal(await readFile(file, 'utf8'), 'old-private-doc');
  assert.equal(await readFile(added, 'utf8'), 'added');
  assert.equal(service.getState().agentTask.status, 'restored');
  service.removeProject('示例');
  assert.throws(() => service.projectDiff(1));
});

test('指令帮助、只读计划与无模型调用的单独测试都经过项目路由', async (t) => {
  const { service, receive, sent, model, project } = await setup(t, [
    { action: 'plan', steps: ['定位问题', '补测试'], completed: 0 },
    { action: 'finish', done: true, summary: '方案已整理' },
  ]);
  await writeFile(join(project, 'demo.test.mjs'), "import test from 'node:test';test('ok', () => {});");
  receive(1, '/帮助');
  receive(2, '/计划 示例 设计修改');
  await t.waitFor(() => assert.equal(sent.length, 3));
  assert.match(sent.find((m) => m.context_token === 'context-1').item_list[0].text_item.text, /草稿/);
  assert.equal(service.getState().agentTask.readOnly, true);
  assert.ok(sent.some((m) => m.context_token === 'context-2' && /补测试/.test(m.item_list[0].text_item.text)));
  receive(3, '/测试 示例');
  await t.waitFor(() => assert.equal(sent.length, 5));
  assert.equal(model.length, 2);
  assert.equal(service.getState().agentTask.requests, 0);
  assert.match(service.getState().agentTask.testResult, process.platform === 'darwin' ? /测试通过/ : /仅支持/);
});

test('本机面板可提交草稿并编辑项目约定，沿用同一队列且不发送微信，拒绝跨项目指令拼接', async (t) => {
  const { service, sent, model, project } = await setup(t, [
    { action: 'create', path: 'draft.txt', content: 'safe' },
    { action: 'finish', done: true, summary: '草稿完成' },
  ]);
  const start = (props) => service.startProjectTask({ name: '示例', mode: '草稿', request: '简短说明', ...props });
  await assert.rejects(start({ name: '示例 其他' }), /授权/);
  await assert.rejects(start({ mode: '应用' }), /模式/);
  await assert.rejects(start({ request: '#1 误选附件' }), /附件/);
  assert.throws(() => service.setProjectRules('示例', 'x'.repeat(2001)));
  service.setProjectRules('示例', '本项目只用简体中文');
  const { id } = await start();
  assert.ok(Number.isSafeInteger(id));
  await t.waitFor(() => assert.equal(service.getState().agentTask.status, 'review'));
  assert.match(model[0].body, /本项目只用简体中文/);
  assert.equal(service.getState().messages.length, 0);
  assert.equal(sent.length, 0);
  await assert.rejects(readFile(join(project, 'draft.txt')), { code: 'ENOENT' });
  service.reviewProject(id, 'discard');
  assert.throws(() => service.projectDiff(id));
  assert.equal(service.getState().agentTask.status, 'discarded');
  service.setPaused(true);
  await assert.rejects(start(), /恢复/);
});

test('同批多项目排队有上限，运行期间不可撤权或改约定，交接时不并行、不串上下文', async (t) => {
  const actions = [null];
  for (let i = 2; i <= 6; i++) {
    actions.push({ action: 'create', path: i + '.txt', content: 'job ' + i });
    actions.push({ action: 'finish', done: true, summary: '完成 ' + i });
  }
  const { service, receive, sent, model, project } = await setup(t, actions);
  const other = join(project, '..', 'other');
  await mkdir(other);
  service.addProject({ name: '乙', path: other, rules: '仅属项目乙的约定' });
  receive(1, '/任务 示例 挂起');
  for (let i = 2; i < 8; i++) receive(i, '/排队 ' + (i % 2 ? '示例' : '乙') + ' 指定任务' + i);
  await t.waitFor(() => assert.equal(model.length, 1));
  assert.equal(service.getState().agentTasks.filter((v) => v.status === 'queued').length, 5);
  assert.throws(() => service.removeProject('乙'), /取消/);
  assert.throws(() => service.setProjectRules('乙', '修改规则'), /任务/);
  assert.match(sent.find((m) => m.context_token === 'context-7').item_list[0].text_item.text, /5 项/);
  receive(8, '/取消 1');
  await t.waitFor(() => assert.equal(service.getState().agentTasks.filter((v) => v.status === 'finished').length, 5), { timeout: 3000 });
  assert.deepEqual(service.getState().agentTasks.map((v) => v.id), [6, 5, 4, 3, 2, 1]);
  assert.equal(model.length, 11);
  for (let i = 2; i <= 6; i++) {
    assert.equal(await readFile(join(i % 2 ? project : other, i + '.txt'), 'utf8'), 'job ' + i);
    const first = JSON.parse(model[(i - 2) * 2 + 1].body);
    const input = JSON.parse(first.input[0].content);
    assert.equal(input.request, '指定任务' + i);
    assert.equal(input.rules, i % 2 ? undefined : '仅属项目乙的约定');
    assert.equal(input.previous, undefined);
  }
});

test('计划续做要显式指令并带上原计划，未完成草稿重启不允许应用', async (t) => {
  const { service, receive, model, sent, project, restart } = await setup(t, [
    { action: 'plan', steps: ['检查假设', '根据步骤修复'] },
    { action: 'finish', done: true, summary: '计划已列出' },
    { action: 'finish', done: true, summary: '确认执行' },
    { action: 'create', path: 'draft.txt', content: '草稿专用内容' },
    { action: 'finish', done: true, summary: '已生成文件' },
  ]);
  receive(1, '/计划 示例 先做计划');
  await t.waitFor(() => assert.equal(sent.length, 2));
  receive(2, '/继续 1');
  await t.waitFor(() => assert.equal(sent.length, 3));
  assert.equal(model.length, 2);
  receive(3, '/继续 1 按照计划实现');
  await t.waitFor(() => assert.equal(sent.length, 5));
  assert.match(model[2].body, /根据步骤修复/);
  receive(4, '/草稿 示例 新增文件');
  await t.waitFor(() => assert.equal(sent.length, 7));
  assert.ok(service.getState().agentTask.hasDiff);
  const resumed = await restart();
  assert.equal(resumed.getState().agentTask.status, 'interrupted');
  assert.throws(() => resumed.projectDiff(4));
  receive(5, '/应用 4');
  await t.waitFor(() => assert.equal(sent.length, 8));
  assert.doesNotMatch(JSON.stringify(resumed.getState()), /草稿专用内容/);
  await assert.rejects(readFile(join(project, 'draft.txt')), { code: 'ENOENT' });
});

test('历史草稿在后续任务完成后可审批，拒绝过期、下发早于草稿完成和非本人消息', async (t) => {
  const { service, receive, model, sent, project } = await setup(t, [
    { action: 'create', path: 'draft.txt', content: '内容' },
    { action: 'finish', done: true, summary: '草稿已完成' },
    { action: 'finish', done: true, summary: '诊断完成' },
  ]);
  receive(1, '/草稿 示例 新增文件');
  await t.waitFor(() => assert.equal(sent.length, 2));
  const { updatedAt } = service.getState().agentTask;
  receive(2, '/应用 1', { create_time_ms: updatedAt - 1 });
  receive(3, '/应用 1', { from_user_id: 'guest' });
  receive(4, '/应用 1', { group_id: 'group' });
  receive(5, '/应用 1', { create_time_ms: updatedAt - 700000 });
  receive(6, '/诊断 示例 看看');
  await t.waitFor(() => assert.equal(sent.length, 6));
  assert.equal(model.length, 3);
  await assert.rejects(readFile(join(project, 'draft.txt')), { code: 'ENOENT' });
  receive(7, '/应用 1');
  await t.waitFor(() => assert.equal(sent.length, 7));
  assert.equal(await readFile(join(project, 'draft.txt'), 'utf8'), '内容');
  assert.equal(service.getState().agentTask.readOnly, true);
  assert.equal(service.getState().agentTasks[1].status, 'finished');
  service.deleteHistory();
  assert.throws(() => service.projectDiff(1));
});

test('运行中外部改动已写文件时不可误报完成，恢复不覆盖外部改动', async (t) => {
  const actions = [
    { action: 'read', path: 'existing.txt' },
    { action: 'edit', path: 'existing.txt', before: 'first', after: 'second' },
    { action: 'finish', done: true, summary: '所有修改完成' },
  ];
  const { project, dataDir } = await setup(t, []);
  const filename = join(project, 'existing.txt');
  await writeFile(filename, 'first');
  const store = openHistoryStore(':memory:');
  t.after(() => store.close());
  const agent = createProjectService(store, dataDir);
  agent.bind({ ownerId: 'test', token: 'test' });
  agent.addProject({ name: '示例', path: project });
  const job = agent.startLocal({ name: '示例', mode: '任务', request: '修改文件' }, async () => {
    if (actions.length === 1) await writeFile(filename, '手工修改');
    return JSON.stringify(actions.shift());
  });
  await job.pending;
  assert.equal(agent.state().agentTask.status, 'failed');
  assert.match(agent.state().agentTask.result, /变化|冲突/);
  assert.throws(() => agent.reviewProject(job.id, 'restore'), /冲突/);
  assert.equal(await readFile(filename, 'utf8'), '手工修改');
});

test('排队超过十分钟后跳过，不向模型发送过期指令，不阻塞后续任务', async (t) => {
  const { service, receive, sent, model } = await setup(t, [null, { action: 'finish', done: true, summary: '正常' }]);
  receive(1, '/任务 示例 等待');
  receive(2, '/排队 示例 不执行');
  await t.waitFor(() => assert.equal(model.length, 1));
  const future = Date.now() + 601000;
  t.mock.method(Date, 'now', () => future);
  receive(3, '/取消 1');
  await t.waitFor(() => assert.equal(service.getState().agentTasks.find((v) => v.id === 2).status, 'cancelled'));
  assert.ok(sent.some((m) => /等待超过 10 分钟/.test(m.item_list[0].text_item.text)));
  receive(4, '/任务 示例 继续');
  await t.waitFor(() => assert.equal(service.getState().agentTask.status, 'finished'));
  assert.equal(model.length, 2);
  assert.equal(JSON.parse(JSON.parse(model[1].body).input[0].content).request, '继续');
});

test('草稿应用后保留原报告，继续同一草稿时仍先等待确认', async (t) => {
  const { service, receive, sent, project } = await setup(t, [
    { action: 'create', path: 'memo.txt', content: 'alpha' },
    { action: 'finish', done: true, summary: '已建立版本记录' },
    { action: 'read', path: 'memo.txt' },
    { action: 'edit', path: 'memo.txt', before: 'alpha', after: 'beta' },
    { action: 'finish', done: true, summary: '已更新版本' },
  ]);
  receive(1, '/草稿 示例 新建版本记录');
  await t.waitFor(() => assert.equal(sent.length, 2));
  service.reviewProject(1, 'apply');
  assert.match(service.getState().agentTask.result, /已建立版本记录/);
  receive(2, '/继续 1 升级为 beta');
  await t.waitFor(() => assert.equal(sent.length, 4));
  assert.equal(service.getState().agentTask.status, 'review');
  assert.equal(await readFile(join(project, 'memo.txt'), 'utf8'), 'alpha');
  receive(3, '/放弃 2');
  await t.waitFor(() => assert.equal(service.getState().agentTask.status, 'discarded'));
  assert.equal(await readFile(join(project, 'memo.txt'), 'utf8'), 'alpha');
});

test('大序号微信任务可完成读写、隔离测试和原会话回传，重复投递不会再调用模型', { skip: process.platform !== 'darwin' }, async (t) => {
  const { service, project, receive, model, sent } = await setup(t, [
    { action: 'read', path: 'add.mjs' },
    { action: 'edit', path: 'add.mjs', before: 'a - b', after: 'a + b' },
    { action: 'test' },
    { action: 'finish', done: true, summary: '修复加法' },
  ]);
  const original = 'export function add(a, b) { return a - b; }\n';
  const tests = "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './add.mjs';\n" +
    "test('positive', () => assert.equal(add(7, 4), 11)); test('negative', () => assert.equal(add(8, -5), 3));";
  await writeFile(join(project, 'add.mjs'), original);
  await writeFile(join(project, 'add.test.mjs'), tests);
  const event = { message_id: undefined, seq: JSON.rawJSON('9007199254740993'), context_token: 'case-chat' };
  receive(1, '/任务 示例 修好 add.mjs 的加法，运行测试并回报结果', event);
  await t.waitFor(() => assert.ok(sent.length));
  assert.match(sent[0].item_list[0].text_item.text, /已接收任务 #1/);
  await t.waitFor(() => assert.equal(service.getState().messages.at(-1).status, 'accepted'), { timeout: 5000 });
  receive(2, '/任务 示例 修好 add.mjs 的加法，运行测试并回报结果', event);
  receive(3, '/结果 1');
  await t.waitFor(() => assert.ok(sent.some((m) => m.context_token === 'context-3')));
  assert.equal(service.getState().agentTasks.length, 1);
  assert.equal(service.getState().agentTask.status, 'finished');
  assert.equal(model.length, 4);
  assert.equal(await readFile(join(project, 'add.mjs'), 'utf8'), original.replace('a - b', 'a + b'));
  assert.equal(await readFile(join(project, 'add.test.mjs'), 'utf8'), tests);
  assert.deepEqual(sent.map((m) => m.context_token), ['case-chat', 'case-chat', 'context-3']);
  assert.match(sent[1].item_list[0].text_item.text, /写入文件：add\.mjs[\s\S]*2 项通过/);
  assert.equal(sent[2].item_list[0].text_item.text, sent[1].item_list[0].text_item.text);
});
