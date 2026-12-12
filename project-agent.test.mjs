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
