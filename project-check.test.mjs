import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkProject } from './project-check.mjs';

const mac = { skip: process.platform !== 'darwin' };

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'wechat-check-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, '测试项目');
  await mkdir(root);
  return root;
}

test('仅允许固定的 Node 测试，取消后不启动', async () => {
  assert.match(await checkProject('', 'other'), /^隔离测试未执行/);
  const reason = new Error('取消');
  await assert.rejects(checkProject('', 'node_test', AbortSignal.abort(reason)), (error) => error === reason);
  if (process.platform !== 'darwin') assert.match(await checkProject('', 'node_test'), /^隔离测试未执行/);
});

test('在只读快照运行 Node 测试，排除敏感文件和链接，不继承凭据或开放子进程', mac, async (t) => {
  const root = await fixture(t);
  const outside = join(root, '..', 'outside.txt');
  await writeFile(outside, 'outside');
  await symlink(outside, join(root, 'alias'));
  await link(outside, join(root, 'hard'));
  for (const name of ['.env', 'credentials.json', 'key.pem']) await writeFile(join(root, name), 'private');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'sum.mjs'), 'export const sum = (a, b) => a + b;');
  await writeFile(join(root, 'sum.test.mjs'), `
    import { sum } from './src/sum.mjs';
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    test('合计', () => {
      assert.equal(sum(2, 3), 5);
      console.log(process.execPath, encodeURI(process.execPath));
      assert.deepEqual(readdirSync('.').sort(), ['src', 'sum.test.mjs']);
      assert.throws(() => readFileSync(${JSON.stringify(outside)}));
      assert.throws(() => writeFileSync('temp.txt', 'changed'));
      assert.throws(() => execFileSync(process.execPath, ['--version']));
      assert.equal(process.env.HOME, undefined);
    });
  `);
  const result = await checkProject(root, 'node_test');
  assert.match(result, /^测试通过/);
  assert.match(result, /合计/);
  assert.ok(!result.includes(process.execPath) && !result.includes(encodeURI(process.execPath)));
});

test('无测试和断言失败不能报通过，截短输出并隐去本机路径', mac, async (t) => {
  const root = await fixture(t);
  assert.match(await checkProject(root, 'node_test'), /^隔离测试未执行/);
  await writeFile(join(root, 'fail.test.mjs'), `
    import test from 'node:test';
    test('失败', () => { console.log('x'.repeat(6000)); throw new Error('bad result ' + process.cwd()); });
  `);
  const result = await checkProject(root, 'node_test');
  assert.match(result, /^测试失败/);
  assert.match(result, /bad result/);
  assert.doesNotMatch(result, /\/private\/|\/Users\//);
  assert.ok(result.length < 5000);
});

test('全部跳过不报通过，中文路径下的文件级断言仍可执行', mac, async (t) => {
  const root = await fixture(t);
  const path = join(root, '中文 用例.test.cjs');
  await writeFile(path, "require('node:test').skip('以后再测', () => {});");
  assert.match(await checkProject(root, 'node_test'), /^隔离测试未执行/);
  await writeFile(path, "require('node:assert/strict').equal(1 + 1, 2);");
  assert.match(await checkProject(root, 'node_test'), /^测试通过/);
});

test('测试失败后的大量成功用例不能挤掉最先失败的断言信息', mac, async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'batch.test.mjs'), [
    "import test from 'node:test';",
    "test('first', () => { throw new Error('first failure'); });",
    'for (let i = 0; i < 80; i++) test(String(i), () => {});',
  ].join('\n'));
  const result = await checkProject(root, 'node_test');
  assert.match(result, /^测试失败/);
  assert.ok(result.includes('first failure'));
  assert.ok(result.includes('# fail 1'));
  assert.ok(result.length < 5000);
});

test('任务取消时停止运行中的测试并保留取消原因', mac, async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'slow.test.mjs'), 'setTimeout(() => {}, 60000);');
  const controller = new AbortController();
  const reason = new Error('停止');
  const timer = setTimeout(() => controller.abort(reason), 300);
  t.after(() => clearTimeout(timer));
  await assert.rejects(checkProject(root, 'node_test', controller.signal), (error) => error === reason);
});
