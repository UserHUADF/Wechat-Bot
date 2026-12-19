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

test('搜索限定范围、给出行号与可读偏移，跳过隐藏项、二进制、敏感名与链接，搜索不能代替读取授权', async (t) => {
  const { files, dir, root } = fixture(t);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', '入口.mjs'), '示例😀\nconst value = "a+b";\n');
  files.create('src/other.mjs', 'a-b');
  files.create('other.mjs', 'a+b');
  writeFileSync(join(root, 'src', 'tokens.json'), 'a+b');
  writeFileSync(join(root, 'src', '.secret'), 'a+b');
  writeFileSync(join(root, 'src', 'binary'), 'a+b\0');
  writeFileSync(join(dir, 'outside'), 'a+b');
  symlinkSync(dir, join(root, 'src', 'alias'));
  linkSync(join(dir, 'outside'), join(root, 'src', 'link'));
  const result = await files.search({ path: 'src', query: 'a+b' });
  assert.match(result, /src\/入口\.mjs:2.*offset=5.*a\+b/);
  assert.doesNotMatch(result, /tokens|secret|binary|alias|link|other/);
  assert.throws(() => files.edit('src/入口.mjs', 'a+b', 'a-b'), /先重新读取/);
  assert.match(await files.search({ query: '入口', names: true }), /src\/入口\.mjs/);
  await assert.rejects(files.search({ path: '../', query: 'a+b' }), /相对路径/);
  await assert.rejects(files.search({ query: '' }), /query/);
});

test('大范围搜索会主动让出事件循环，能中途取消并限制结果大小', async (t) => {
  const { files } = fixture(t);
  for (let i = 0; i < 80; i++) files.create('dir/' + i + '.txt', 'long '.repeat(500));
  const abort = new AbortController();
  setImmediate(() => abort.abort());
  await assert.rejects(files.search({ query: '未出现的词' }, abort.signal), { name: 'AbortError' });
  const limited = await files.search({ query: 'long' });
  assert.ok(limited.length <= 12000);
  assert.match(limited, /上限/);
});

test('草稿批量应用先核对全部文件，旧内容冲突、新文件被占用、父目录链接、只读均不触碰其他文件', (t) => {
  const { dir, root, files } = fixture(t);
  files.create('a.txt', 'A');
  files.create('b.txt', 'B');
  const changes = [
    { path: 'a.txt', before: 'A', after: 'A2' },
    { path: 'b.txt', before: 'B', after: 'B2' },
    { path: 'src/new.txt', before: null, after: 'new' },
  ];
  writeFileSync(join(root, 'b.txt'), '手工编辑');
  assert.throws(() => files.applyChanges(changes), /冲突/);
  assert.equal(files.readText('a.txt'), 'A');
  writeFileSync(join(root, 'b.txt'), 'B');
  chmodSync(join(root, 'b.txt'), 0o444);
  assert.throws(() => files.applyChanges(changes), /只读/);
  assert.equal(files.readText('a.txt'), 'A');
  chmodSync(join(root, 'b.txt'), 0o644);
  symlinkSync(dir, join(root, 'alias'));
  assert.throws(() => files.applyChanges([...changes, { path: 'alias/new.txt', before: null, after: '' }]));
  assert.equal(files.readText('a.txt'), 'A');
  files.create('other.txt', '用户文件');
  assert.throws(() => files.applyChanges([...changes, { path: 'other.txt', before: null, after: 'bad' }]), /冲突/);
  assert.equal(files.readText('a.txt'), 'A');
  files.applyChanges(changes);
  assert.equal(files.readText('a.txt'), 'A2');
  assert.equal(files.readText('b.txt'), 'B2');
  assert.equal(files.readText('src/new.txt'), 'new');
});

test('批量写入前验证新文件上级目录的可写权限，避免首个文件已经落盘', { skip: process.platform === 'win32' }, (t) => {
  const { files, root } = fixture(t);
  files.create('a.txt', 'A');
  mkdirSync(join(root, 'locked'), { mode: 0o555 });
  try {
    assert.throws(() => files.applyChanges([
      { path: 'a.txt', before: 'A', after: 'changed' },
      { path: 'locked/sub/notes.txt', before: null, after: 'new' },
    ]));
    assert.equal(files.readText('a.txt'), 'A');
  } finally {
    chmodSync(join(root, 'locked'), 0o700);
  }
});
