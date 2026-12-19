import { execFile } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createCompanionService } from './companion-service.mjs';

const loopback = '127.0.0.1';
const maxBodyBytes = 32 * 1024;
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/project-commands.mjs', ['project-commands.mjs', 'text/javascript; charset=utf-8']],
  ['/line-diff.mjs', ['line-diff.mjs', 'text/javascript; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);

const { values } = parseArgs({ options: {
  port: { type: 'string', default: '43721' },
  demo: { type: 'boolean', default: false },
  'no-open': { type: 'boolean', default: false },
} });
const port = Number(values.port);
if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port > 65535) {
  throw new Error('启动端口无效。');
}
if (process.platform !== 'win32') process.umask(0o077);

function stateDirectory() {
  switch (process.platform) {
    case 'darwin': return join(homedir(), 'Library', 'Application Support', '微信陪聊');
    case 'win32': return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), '微信陪聊');
    default: return join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'wechat-companion');
  }
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function jsonBody(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw httpError(415, '请求需要使用 JSON。');
  }
  if (Number(request.headers['content-length']) > maxBodyBytes) {
    throw httpError(413, '这次提交的内容太长。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      request.resume();
      throw httpError(413, '这次提交的内容太长。');
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // Invalid input is reported without echoing submitted text or credentials.
  }
  throw httpError(400, '请求内容无效。');
}

let origin;
let service;
let stopping = false;
let demoDirectory;
let parentWatch;
const actions = new Map([
  ['/api/pause', ({ paused }) => service.setPaused(paused)],
  ['/api/role', (role) => service.setRole(role)],
  ['/api/roles/save', (preset) => service.saveRolePreset(preset)],
  ['/api/roles/activate', ({ id }) => service.activateRolePreset(id)],
  ['/api/projects/add', (project) => service.addProject(project)],
  ['/api/projects/remove', ({ name }) => service.removeProject(name)],
  ['/api/projects/rules', ({ name, rules }) => service.setProjectRules(name, rules)],
  ['/api/agent/start', (input) => service.startProjectTask(input)],
  ['/api/agent/cancel', ({ id }) => service.cancelAgentTask(id)],
  ['/api/agent/diff', ({ id }) => service.projectDiff(id)],
  ['/api/agent/review', ({ id, action }) => service.reviewProject(id, action)],
  ['/api/social', (config) => service.setSocial(config)],
  ['/api/memory/add', (memory) => service.addMemory(memory)],
  ['/api/memory/auto', ({ enabled }) => service.setAutoMemory(enabled)],
  ['/api/memory/update', ({ id, text, enabled }) => service.updateMemory(id, { text, enabled })],
  ['/api/memory/delete', ({ id }) => service.deleteMemory(id)],
  ['/api/provider', (provider) => service.setApiProvider(provider)],
  ['/api/models', async (settings) => ({ models: await service.queryModels(settings) })],
  ['/api/bind/start', () => service.startBinding()],
  ['/api/bind/pin', ({ pin }) => service.submitPin(pin)],
  ['/api/bind/cancel', () => service.cancelBinding()],
  ['/api/history/clear', () => service.deleteHistory()],
  ['/api/context/clear', () => service.clearContext()],
  ['/api/test', async ({ text, role }) => ({ reply: await service.testReply(text, role) })],
  ['/api/demo/message', ({ text }) => {
    if (!values.demo) throw httpError(404, '该功能只在演示模式可用。');
    return service.receiveDemo(text);
  }],
  ['/api/stop', () => {}],
]);

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");

  try {
    if (!origin || request.headers.host !== new URL(origin).host) {
      throw httpError(403, '此面板仅在这台电脑上使用。');
    }
    if (!service || stopping) throw httpError(503, '陪聊面板正在启动或退出。');
    const url = new URL(request.url, origin);
    if (url.origin !== origin) throw httpError(403, '本机面板地址无效。');

    if (request.method === 'GET') {
      if (url.pathname === '/api/state') return json(response, 200, service.getState());
      if (url.pathname === '/api/history') {
        const before = Number(url.searchParams.get('before'));
        if (!Number.isSafeInteger(before) || before < 1) throw httpError(400, '历史记录位置无效。');
        return json(response, 200, { messages: service.getHistory(before) });
      }
      const asset = staticFiles.get(url.pathname);
      if (asset) {
        const [file, mime] = asset;
        const content = await readFile(new URL(`./web/${file}`, import.meta.url)).catch((error) => {
          if (error.code === 'ENOENT') throw httpError(404, '页面资源未找到。');
          throw error;
        });
        response.writeHead(200, { 'Content-Type': mime });
        return response.end(content);
      }
    }

    const action = request.method === 'POST' && actions.get(url.pathname);
    if (!action) throw httpError(404, '页面或操作未找到。');
    if (request.headers.origin !== origin) throw httpError(403, '请从本机陪聊面板发起操作。');
    const result = await action(await jsonBody(request));
    if (url.pathname === '/api/stop') response.once('finish', stop);
    return json(response, 200, result ?? { ok: true });
  } catch (error) {
    if (response.destroyed) return;
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599
      ? error.status : 500;
    if (status >= 500) console.warn('面板操作遇到错误。', status);
    return json(response, status, status === 500 ? '操作暂时失败，请重试。' : error.message);
  }
});

async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(parentWatch);
  server.close();
  server.closeIdleConnections();
  try {
    await service?.stop();
  } catch {
    console.warn('陪聊退出时遇到错误。');
    process.exitCode = 1;
  } finally {
    if (demoDirectory) {
      await rm(demoDirectory, { recursive: true, force: true }).catch(() => {
        console.warn('演示数据暂时无法清理。');
      });
    }
  }
}

function openPanel() {
  const commands = {
    darwin: ['/usr/bin/open', [origin]],
    win32: [join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', origin]],
    linux: ['xdg-open', [origin]],
  };
  const target = commands[process.platform];
  if (!target) return;
  execFile(...target, (error) => {
    if (error) console.log(`请在浏览器打开 ${origin}`);
  });
}

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: loopback, exclusive: true }, resolve);
  });
  origin = `http://${loopback}:${server.address().port}`;
  if (values.demo) demoDirectory = await mkdtemp(join(tmpdir(), 'wechat-companion-demo-'));
  service = await createCompanionService({
    dataDir: demoDirectory || stateDirectory(),
    demo: values.demo,
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const wrapperPid = Number(process.env.WECHAT_COMPANION_PARENT_PID);
  if (Number.isSafeInteger(wrapperPid) && wrapperPid > 1) {
    parentWatch = setInterval(() => {
      if (process.ppid !== wrapperPid) void stop();
    }, 1000);
    parentWatch.unref();
  }
  console.log(`READY ${origin}`);
  if (!values['no-open']) openPanel();
} catch (error) {
  console.error(error.code === 'EADDRINUSE'
    ? '陪聊面板端口已占用，请先退出这台电脑上正在运行的陪聊程序。'
    : error.code === 'ALREADY_RUNNING' ? error.message : '陪聊面板启动失败。请检查应用数据目录和运行环境。');
  process.exitCode = 1;
  await stop();
}
