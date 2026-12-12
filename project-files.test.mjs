import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openProjectFiles, registerProject } from './project-files.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, '项目');
  mkdirSync(root);
  mkdirSync(join(dir, 'data'));
  const project = registerProject({ name: '小站', path: root }, [], join(dir, 'data'));
  return { dir, root, project, files: openProjectFiles(project) };
}

test('目录授权不能重叠或指向本机数据，根目录被替换后停止访问', (t) => {
  const { dir, root, files, project } = fixture(t);
  const data = join(dir, 'data');
  const nested = join(root, 'nested');
  mkdirSync(nested);
  for (const path of [dir, root, nested, data, './relative']) {
    assert.throws(() => registerProject({ name: '别名', path }, [project], data));
  }
  assert.throws(() => registerProject({ name: '../越界', path: root }, [], data));
  renameSync(root, join(dir, 'old'));
  mkdirSync(root);
  assert.throws(() => files.list('.'));
});

test('项目读写拒绝绝对路径、跳出目录、隐藏和敏感文件、软硬链接', (t) => {
  const { dir, root, files } = fixture(t);
  const other = join(dir, 'outside');
  writeFileSync(other, 'untouched');
  symlinkSync(dir, join(root, 'alias'));
  linkSync(other, join(root, 'hard'));
  writeFileSync(join(root, '.env'), 'hidden');
  for (const path of [other, '../outside', 'a/../../outside', 'alias/outside', 'hard', 'C:\\tmp', '.env', '.git/config', 'credentials.json', 'server.key', 'a/.ssh/id_rsa']) {
    assert.throws(() => files.read(path));
    assert.throws(() => files.create(path, 'new'));
    assert.throws(() => files.edit(path, 'untouched', 'overwrite'));
  }
  assert.throws(() => files.create('alias/new/file', 'new'));
  assert.doesNotMatch(files.list('.'), /alias|hard|\.env/);
  assert.equal(readFileSync(other, 'utf8'), 'untouched');
});

test('新建不覆盖，精确修改要求已读、唯一匹配且没有并发修改', (t) => {
  const { root, files } = fixture(t);
  const path = 'src/app.txt';
  files.create(path, 'hello hello');
  assert.throws(() => files.create(path, 'overwritten'));
  assert.throws(() => files.edit(path, 'hello', 'hi'));
  writeFileSync(join(root, path), 'new version');
  chmodSync(join(root, path), 0o755);
  assert.throws(() => files.edit(path, 'new', 'bad'));
  assert.match(files.read(path), /new version/);
  const mask = process.umask(0o077);
  try {
    files.edit(path, 'new', '$& latest');
  } finally {
    process.umask(mask);
  }
  if (process.platform !== 'win32') assert.equal(statSync(join(root, path)).mode & 0o777, 0o755);
  assert.equal(readFileSync(join(root, path), 'utf8'), '$& latest version');
});

test('原文件被设为只读后不能用临时文件替换', (t) => {
  const { root, files } = fixture(t);
  const path = '说明.txt';
  files.create(path, '保留原文');
  chmodSync(join(root, path), 0o444);
  assert.throws(() => files.edit(path, '原文', '改动'), /只读/);
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    chmodSync(join(root, path), 0o466);
    assert.throws(() => files.edit(path, '原文', '改动'), { code: 'EACCES' });
  }
  assert.equal(readFileSync(join(root, path), 'utf8'), '保留原文');
});

test('中文项目分页不拆分表情，按提示续读可无损拼回原文', (t) => {
  const { files } = fixture(t);
  const path = '资料 目录/周报🎵.txt';
  const text = '中'.repeat(11999) + '😀结束';
  files.create(path, text);
  const page = files.read(path);
  assert.ok(page.isWellFormed());
  const [, first, offset] = page.match(/^([\s\S]+)\n（继续读取请用 offset=(\d+)）$/u);
  assert.equal(first + files.read(path, Number(offset)), text);
  assert.throws(() => files.read(path, 12000), /offset/);
});

test('创建和编辑拒绝无法无损写为 UTF-8 的内容', (t) => {
  const { files } = fixture(t);
  assert.throws(() => files.create('损坏\ud800.txt', '正常'), /路径/);
  assert.throws(() => files.create('损坏.txt', '\ud800'), /UTF-8/);
  files.create('原文.txt', '正常');
  assert.throws(() => files.edit('原文.txt', '正常', '\udc00'), /UTF-8/);
  assert.equal(files.read('原文.txt'), '正常');
});
