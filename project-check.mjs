import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, opendir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { allowedName, directoryId, openProjectFiles } from './project-files.mjs';

const run = promisify(execFile);

// The OS sandbox enforces isolation. Node's permission flags are an additional guard.
const profile = [
  '(version 1)',
  '(deny default)',
  '(allow process-exec (literal (param "NODE")))',
  '(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.osrelease" "kern.ostype" "kern.version" "kern.hostname"))',
  '(allow file-read-metadata (path-ancestors (param "ROOT")) (subpath "/opt/homebrew/opt") (subpath "/usr/local/opt"))',
  '(allow file-read* file-map-executable (literal (param "NODE")) (subpath "/System/Library") (subpath "/usr/lib")',
  '  (regex #"^/(opt/homebrew|usr/local)/(Cellar|opt)/.*/lib/[^/]+[.]dylib$"))',
  '(allow file-read* (subpath (param "ROOT")) (literal "/") (literal "/dev/urandom") (literal "/dev/null") (literal "/dev/random"))',
].join('\n');

async function snapshot(root, destination, signal, draft = false) {
  let entries = 1500;
  let bytes = 16 * 1024 * 1024;
  let hasTests = false;
  async function visit(source, target) {
    if (await realpath(source) !== source) throw new Error();
    for await (const item of await opendir(source)) {
      signal?.throwIfAborted();
      if (--entries < 0) throw new Error();
      if (!allowedName(item.name)) continue;
      const from = join(source, item.name);
      const to = join(target, item.name);
      if (item.isDirectory()) {
        await mkdir(to);
        await visit(from, to);
      } else if (item.isFile()) {
        const file = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024) continue;
          if ((bytes -= info.size) < 0 || await realpath(from) !== from) throw new Error();
          const data = Buffer.alloc(info.size);
          if ((await file.read(data)).bytesRead !== info.size) throw new Error();
          if (!data.includes(0) && Buffer.from(data.toString()).equals(data)) {
            if (/(?:^|\/)(?:test\/.*|test(?:-.+)?|.+[.\-_]test)\.[cm]?js$/.test(relative(root, from))) hasTests = true;
            await writeFile(to, data, { flag: 'wx', mode: draft ? 0o600 : 0o400 });
          }
        } finally {
          await file.close();
        }
      }
    }
  }
  await visit(root, destination);
  return hasTests;
}

export async function withDraft(project, signal, execute) {
  const files = openProjectFiles(project);
  files.verifyRoot();
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'wechat-draft-'));
  try {
    await snapshot(project.path, dir, signal, true);
    files.verifyRoot();
    signal.throwIfAborted();
    return await execute({ ...project, path: dir, rootId: directoryId(dir) });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function checkProject(root, kind, signal) {
  signal?.throwIfAborted();
  if (kind === 'auto' && process.platform !== 'darwin') return '';
  if (!['node_test', 'auto'].includes(kind) || process.platform !== 'darwin') {
    return '隔离测试未执行。仅支持 macOS 上的 Node 内置测试。';
  }
  let dir;
  try {
    dir = await mkdtemp('/private/tmp/wechat-test-');
    const hasTests = await snapshot(root, dir, signal);
    if (kind === 'auto' && !hasTests) return '';
    signal?.throwIfAborted();
    const result = await run('/usr/bin/sandbox-exec', [
      '-D', 'NODE=' + process.execPath, '-D', 'ROOT=' + dir, '-p', profile,
      process.execPath, '--permission', '--allow-fs-read=.', '--max-old-space-size=192',
      '--test', '--test-isolation=none', '--test-reporter=tap',
    ], {
      cwd: dir, env: { OPENSSL_CONF: '/dev/null' }, signal,
      timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
    }).catch((error) => error);
    signal?.throwIfAborted();
    if (result.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return '测试失败。输出超过上限，已停止。';
    if (result.killed) return '测试失败。运行超时，已停止。';
    if (!result.stdout?.includes('TAP version 13')) return '隔离测试未执行。沙箱或 Node 测试器未能正常启动。';
    const output = result.stdout.replaceAll(dir, '.')
      .replaceAll(process.execPath, 'node').replaceAll(encodeURI(process.execPath), 'node');
    const summary = output.slice(output.lastIndexOf('\n# tests '));
    if (result instanceof Error || !/^# fail 0$/m.test(summary)) {
      const firstFailure = output.search(/^ *not ok \d+/m);
      const detail = firstFailure >= 0 && firstFailure < output.length - 4000
        ? output.slice(firstFailure, firstFailure + 3600) + '\n…\n' + summary.slice(-300)
        : output.slice(-4000);
      return '测试失败。\n' + detail;
    }
    const passed = summary.match(/^# pass ([1-9]\d*)$/m)?.[1];
    if (!passed) return '隔离测试未执行。没有实际通过的测试，请添加 Node 内置测试。';
    return `测试通过（只读快照，${passed} 项通过）。\n` + output.slice(-4000);
  } catch {
    signal?.throwIfAborted();
    return '隔离测试未执行。请检查目录及快照上限（1500 项、16 MiB）。';
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
