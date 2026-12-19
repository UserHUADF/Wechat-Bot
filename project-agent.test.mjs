import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runProjectTask } from './project-agent.mjs';
import { registerProject } from './project-files.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-loop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'app');
  const data = join(dir, 'data');
  mkdirSync(root);
  mkdirSync(data);
  const project = registerProject({ name: 'demo', path: root }, [], data);
  return { project, request: '修好加法函数并验证', signal: new AbortController().signal, progress() {} };
}

test('模型读取、修改、收到真实语法错误后修复，最终列出变更和检查', async (t) => {
  const input = setup(t);
  const file = join(input.project.path, 'add.mjs');
  writeFileSync(file, 'export const add = (a,b) => a-b;');
  const actions = [
    { action: 'read', path: 'add.mjs' },
    { action: 'edit', path: 'add.mjs', before: 'a-b', after: 'a+' },
    { action: 'edit', path: 'add.mjs', before: 'a+;', after: 'a+b;' },
    { action: 'finish', done: true, summary: '已修好加法' },
  ];
  const feedback = [];
  const task = await runProjectTask({ ...input, ask: async (messages) => {
    feedback.push(messages.at(-1).content);
    return JSON.stringify(actions.shift());
  } });
  assert.match(feedback[1], /a-b/);
  assert.match(feedback[2], /SyntaxError/);
  assert.ok(!feedback[2].includes(input.project.path));
  assert.match(feedback[3], /语法通过/);
  assert.equal(task.status, 'finished');
  assert.match(task.result, /add.mjs/);
  assert.equal(readFileSync(file, 'utf8'), 'export const add = (a,b) => a+b;');
});

test('模型不能执行命令，反复无效动作有上限，不传递主机路径和内部错误', async (t) => {
  const input = setup(t);
  let calls = 0;
  const task = await runProjectTask({ ...input, ask: async (messages) => {
    assert.ok(!JSON.stringify(messages).includes(input.project.path));
    return ++calls === 1 ? '坏格式' : '{"action":"shell","command":"echo test"}';
  } });
  assert.equal(task.status, 'failed');
  assert.ok(calls > 1 && calls < 10);
});

test('写入后模型失败或误报成功，仍如实记录部分修改与语法错误', async (t) => {
  for (const fail of [true, false]) {
    const input = setup(t);
    let first = true;
    const task = await runProjectTask({ ...input, ask: async () => {
      if (!first) {
        if (fail) throw new Error('secret-value');
        return JSON.stringify({ action: 'finish', done: true, summary: '全部成功' });
      }
      first = false;
      return JSON.stringify({ action: 'create', path: 'demo.json', content: '{' });
    } });
    assert.equal(task.status, 'failed');
    assert.match(task.result, /demo.json/);
    assert.doesNotMatch(task.result, /secret-value|全部成功/);
  }
});

test('隔离测试失败反馈给模型，修改后重新运行才报告通过', { skip: process.platform !== 'darwin' }, async (t) => {
  const input = setup(t);
  writeFileSync(join(input.project.path, 'add.mjs'), 'export const add = (a,b) => a-b;');
  writeFileSync(join(input.project.path, 'add.test.mjs'), `
    import { add } from './add.mjs';
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test('加法', () => assert.equal(add(2, 3), 5));
  `);
  const actions = [
    { action: 'test' },
    { action: 'read', path: 'add.mjs' },
    { action: 'edit', path: 'add.mjs', before: 'a-b', after: 'a+b' },
    { action: 'test' },
    { action: 'finish', done: true, summary: '已修复' },
  ];
  const feedback = [];
  const task = await runProjectTask({ ...input, ask: async (messages) => {
    feedback.push(messages.at(-1).content);
    return JSON.stringify(actions.shift());
  } });
  assert.match(feedback[1], /测试失败/);
  assert.match(feedback[4], /测试通过/);
  assert.equal(task.status, 'finished');
  assert.match(task.result, /测试通过/);
});

test('写入被拒绝时不采信模型的成功声明', async (t) => {
  const input = setup(t);
  const actions = [
    { action: 'create', path: '../outside.txt', content: 'blocked' },
    { action: 'finish', done: true, summary: '文件成功创建' },
  ];
  const task = await runProjectTask({ ...input, ask: async () => JSON.stringify(actions.shift()) });
  assert.equal(task.status, 'failed');
  assert.doesNotMatch(task.result, /文件成功创建/);
});

test('JS 语法检查按扩展名与项目的包类型区分 CommonJS 和 ES 模块', async (t) => {
  for (const [path, type, expected] of [
    ['main.js', null, 'finished'], ['main.js', 'module', 'failed'],
    ['main.mjs', 'commonjs', 'failed'], ['main.cjs', 'module', 'finished'],
  ]) {
    const input = setup(t);
    if (type) writeFileSync(join(input.project.path, 'package.json'), JSON.stringify({ type }));
    const actions = [
      { action: 'create', path, content: 'if (require.main !== module) return;\n' },
      { action: 'finish', done: true, summary: '已写入' },
    ];
    const task = await runProjectTask({ ...input, ask: async () => JSON.stringify(actions.shift()) });
    assert.equal(task.status, expected);
  }
});

test('计划、搜索和阶段进度可见，项目约定只发往对应项目，计划模式禁止修改', async (t) => {
  const input = setup(t);
  input.project.rules = '使用简体中文注释';
  const path = 'add.mjs';
  writeFileSync(join(input.project.path, path), 'const answer = 42;');
  const actions = [
    { action: 'search', query: 'answer' },
    { action: 'plan', steps: ['检查入口', '补充测试'], completed: 1 },
    { action: 'create', path: 'test.mjs', content: 'blocked' },
    { action: 'finish', done: true, summary: '计划就绪' },
  ];
  const feedback = [], trace = [];
  const task = await runProjectTask({ ...input, readOnly: true, planOnly: true,
    progress: (label, details) => trace.push({ label, ...details }),
    ask: async (messages) => {
      feedback.push(messages.at(-1).content);
      return JSON.stringify(actions.shift());
    } });
  assert.match(feedback[0], /使用简体中文注释/);
  assert.match(feedback[1], /add.mjs:1/);
  assert.match(feedback[3], /只读/);
  assert.deepEqual(task.plan, { steps: ['检查入口', '补充测试'], completed: 1 });
  assert.ok(trace.some((item) => item.plan?.completed === 1));
  assert.equal(task.requests, 4);
  assert.equal(task.status, 'finished');
  assert.deepEqual(task.changes, []);
  assert.throws(() => readFileSync(join(input.project.path, 'test.mjs')));
});

test('连续读取无进展、上游限流及无响应请求都有停止条件', async (t) => {
  const input = setup(t);
  let calls = 0;
  const task = await runProjectTask({ ...input, ask: async () => {
    calls++;
    return '{"action":"list","path":"."}';
  } });
  assert.equal(task.status, 'failed');
  assert.match(task.result, /重复/);
  assert.ok(calls <= 4);
  calls = 0;
  const recovered = await runProjectTask({ ...input, ask: async () => {
    if (++calls === 1) throw Object.assign(new Error(), { httpStatus: 429 });
    return '{"action":"finish","done":true,"summary":"恢复"}';
  } });
  assert.equal(recovered.status, 'finished');
  assert.equal(recovered.requests, 2);
  const abort = new AbortController();
  const request = Promise.withResolvers();
  const hung = runProjectTask({ ...input, signal: abort.signal, ask: () => request.promise });
  abort.abort();
  assert.equal((await hung).status, 'cancelled');
  request.resolve('{"action":"create","path":"late.txt","content":"late"}');
  await new Promise((resolve) => setImmediate(resolve));
  assert.throws(() => readFileSync(join(input.project.path, 'late.txt')));
});

test('另一文件写入成功不能掩盖早先拒绝的写入，结果不应谎报成功', async (t) => {
  const input = setup(t);
  const actions = [
    { action: 'create', path: '../outside.txt', content: 'bad' },
    { action: 'create', path: 'ok.txt', content: 'ok' },
    { action: 'finish', done: true, summary: '全部完成' },
  ];
  const task = await runProjectTask({ ...input, ask: async () => JSON.stringify(actions.shift()) });
  assert.equal(task.status, 'failed');
  assert.doesNotMatch(task.result, /全部完成/);
  assert.deepEqual(task.changes, ['ok.txt']);
});

test('JS 修改即使模型忘记测试也要自动验证，失败后能修复并再次自动验证', { skip: process.platform !== 'darwin' }, async (t) => {
  const input = setup(t);
  writeFileSync(join(input.project.path, 'add.test.mjs'), "import test from 'node:test';import assert from 'node:assert';import { add } from './add.mjs';test('add', () => assert.equal(add(1,1), 2));");
  const actions = [
    { action: 'create', path: 'add.mjs', content: 'export const add=(a,b)=>a-b;' },
    { action: 'finish', done: true, summary: '已完成' },
    { action: 'edit', path: 'add.mjs', before: 'a-b', after: 'a+b' },
    { action: 'finish', done: true, summary: '已修复' },
  ];
  const log = [];
  const task = await runProjectTask({ ...input, ask: async (messages) => {
    log.push(messages.at(-1).content);
    return JSON.stringify(actions.shift());
  } });
  assert.match(log[2], /测试失败/);
  assert.equal(task.status, 'finished');
  assert.match(task.result, /测试通过/);
});

test('长任务裁剪旧工具输出后仍保留计划、已改文件与剩余请求数，不携带过期文件正文', async (t) => {
  const input = setup(t);
  const actions = [
    { action: 'plan', steps: ['先建立索引', '核对长文件'] },
    { action: 'create', path: 'changed.txt', content: '很早的原始内容' },
  ];
  for (let i = 0; i < 8; i++) {
    writeFileSync(join(input.project.path, i + '.txt'), String(i).repeat(12000));
    actions.push({ action: 'read', path: i + '.txt' });
  }
  let last;
  const result = await runProjectTask({ ...input, ask: async (messages) => {
    last = JSON.stringify(messages);
    return JSON.stringify(actions.shift() || { action: 'finish', done: true, summary: '完成' });
  } });
  assert.equal(result.status, 'finished');
  assert.match(last, /先建立索引/);
  assert.match(last, /changed\.txt/);
  assert.match(last, /remainingRequests/);
  assert.doesNotMatch(last, /很早的原始内容/);
  assert.ok(last.length < 70000);
});

test('模型重复输出同一处无效替换不能反复写文件或消耗 40 步', async (t) => {
  const input = setup(t);
  writeFileSync(join(input.project.path, 'demo.txt'), 'same');
  let calls = 0, writes = 0;
  const result = await runProjectTask({ ...input, onWrite: () => writes++, ask: async () =>
    JSON.stringify(++calls === 1 ? { action: 'read', path: 'demo.txt' } :
      { action: 'edit', path: 'demo.txt', before: 'same', after: 'same' }) });
  assert.equal(result.status, 'failed');
  assert.equal(writes, 0);
  assert.ok(calls <= 4);
});
