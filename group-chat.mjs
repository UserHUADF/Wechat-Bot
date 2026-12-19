import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isProjectCommand } from './web/project-commands.mjs';

const defaults = {
  enabled: false, endpoint: 'http://127.0.0.1:6174', accountId: '', groups: [], friends: [], token: '',
};
const instructions = '你是微信聊天助手。只根据当前会话用中文自然、简短地回复。你没有其他会话、个人记忆或本机项目的访问权，不能执行命令。';
const checkpoint = 'social-checkpoint';
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.@-]{0,255}$/.test(id);
const memberId = (id) => validId(id) && !id.endsWith('@chatroom') && id !== 'notify@all';

function requireValid(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { status: 400 });
}

function validateConfig(value, previous = defaults) {
  requireValid(typeof value?.enabled === 'boolean', '请指定是否开启群聊和好友回复。');
  const { enabled, endpoint, accountId, groups, friends } = { ...previous, ...value };
  const port = typeof endpoint === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(endpoint);
  requireValid(port && Number(port[1]) <= 65535, 'Hub 地址只能是 http://127.0.0.1:端口。');
  requireValid(validId(accountId) || (!enabled && accountId === ''), '请填写有效的 Hub 账号 ID。');
  const same = endpoint === previous.endpoint && accountId === previous.accountId;
  const token = value.token || (same ? previous.token : '');
  requireValid((!enabled && token === '') || (typeof token === 'string' && /^[\x21-\x7e]{1,1024}$/.test(token)),
    '请填写当前 Hub 和账号对应的令牌。');
  requireValid(Array.isArray(groups) && Array.isArray(friends) && friends.every(memberId), '请检查群和好友白名单格式。');
  const rooms = new Set();
  for (const rule of groups) {
    const [id, members, extra] = typeof rule === 'string' ? rule.split('=') : [];
    requireValid(validId(id) && id.endsWith('@chatroom') && !rooms.has(id) && extra === undefined &&
      (members === undefined || members.split(',').every(memberId)), '每个群只填写一次，格式为 群ID@chatroom 或 群ID@chatroom=成员ID,成员ID。');
    rooms.add(id);
  }
  requireValid(!enabled || groups.length + friends.length, '请至少指定一个群或好友。');
  return { enabled, endpoint, accountId, groups: [...groups], friends: [...friends], token };
}

// Only this client's fixed messages may reach the settings panel.
class HubError extends Error {}

async function request(config, path, signal, send) {
  const url = config.endpoint + '/v1/accounts/' + encodeURIComponent(config.accountId) + path;
  const headers = { Authorization: 'Bearer ' + config.token };
  if (send) {
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = send.key;
  }
  const response = await fetch(url, {
    method: send ? 'POST' : 'GET', headers, redirect: 'error',
    body: send && JSON.stringify({ threadId: send.threadId, text: send.text }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (response.status === 410 && path.startsWith('/events?after=')) return null;
  if (response.status === 404 && path.startsWith('/messages/')) return null;
  if ([401, 403].includes(response.status)) throw new HubError('请检查 Hub 令牌、账号和 read、send 权限。');
  if (!response.ok) throw new HubError('本机 Hub 请求失败（HTTP ' + response.status + '）。');
  return response.json();
}

function allowedText(message, config, data, rules) {
  if (!message || message.accountId !== config.accountId || message.threadId !== data.threadId ||
      message.id !== data.messageId || message.direction !== 'incoming' || message.type !== 1 || message.recall ||
      !memberId(message.senderId) || typeof message.body !== 'string') return '';
  const text = message.body.trim();
  if (!text || text.length > 1200 || isProjectCommand(text, true)) return '';
  if (rules.has(data.threadId)) {
    const members = rules.get(data.threadId);
    const at = message.mentions;
    if (at?.state !== 'known' || at.self !== true || at.all !== false ||
        (members && !members.includes(message.senderId))) return '';
  } else if (message.senderId !== data.threadId || !config.friends.includes(data.threadId)) return '';
  return text;
}

async function sendText(config, send, signal) {
  let result;
  try {
    result = await request(config, '/sends', signal, send);
    for (let i = 0; i < 12 && ['queued', 'submitting'].includes(result.state); i++) {
      await delay(300, undefined, { signal });
      result = await request(config, '/sends/' + encodeURIComponent(result.id), signal);
    }
  } catch (error) {
    if (error instanceof HubError) throw error;
  }
  if (result?.state !== 'accepted') throw new HubError('Hub 未确认发送成功，请查看微信。不会自动重发。');
}

export function createGroupChat({ dataDir, store, reply }) {
  const file = join(dataDir, 'group-chat.json');
  let config = defaults;
  let status = 'disabled';
  let error = null;
  let started = false;
  let paused = false;
  let controller;
  let running = Promise.resolve();

  if (existsSync(file)) {
    try {
      config = validateConfig(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      error = '无法读取本机群聊配置，请重新设置。';
    }
  }

  async function listen(settings, signal) {
    const get = (path) => request(settings, path, signal);
    const rules = new Map(settings.groups.map((rule) => {
      const [room, members] = rule.split('=');
      return [room, members?.split(',')];
    }));
    const histories = new Map();
    const saved = JSON.parse(store.get(checkpoint) || '{}');
    let cursor = validCursor(saved.cursor) ? saved.cursor : undefined;
    let seen = saved.seen || [];
    let nextCheck = 0;

    function advance(position, key) {
      signal.throwIfAborted();
      const recent = key ? [...seen.slice(-99), key] : seen;
      store.set(checkpoint, JSON.stringify({ cursor: position, seen: recent }));
      cursor = position;
      seen = recent;
    }

    async function processEvent({ kind, data, cursor: position }) {
      if (kind !== 'message.committed' || data?.origin !== 'live' || data.direction !== 'incoming' ||
          (!rules.has(data.threadId) && !settings.friends.includes(data.threadId)) ||
          typeof data.messageId !== 'string' || !data.messageId || /^\.{1,2}$/.test(data.messageId)) return;
      const { threadId, messageId } = data;
      const key = digest([settings.accountId, threadId, messageId]);
      if (seen.includes(key)) return;
      const message = await get('/messages/' + encodeURIComponent(messageId));
      const text = allowedText(message, settings, data, rules);
      if (!text) return;
      // Commit before model generation. Neither an interrupted reply nor an ambiguous send is replayed.
      advance(position, key);
      const turn = { role: 'user', content: text };
      const history = histories.get(threadId) || [];
      let answer;
      try {
        answer = (await reply([{ role: 'system', content: instructions }, ...history, turn], signal)).trim();
        if (!answer) throw new Error();
      } catch {
        throw new HubError('群聊或好友回复生成失败，请检查模型配置。');
      }
      signal.throwIfAborted();
      await sendText(settings, { threadId, text: answer, key }, signal);
      histories.set(threadId, [...history, turn, { role: 'assistant', content: answer }].slice(-6));
    }

    while (!signal.aborted) {
      try {
        if (Date.now() >= nextCheck) {
          const account = await get('');
          if (account.id !== settings.accountId) throw new HubError('请填写 Hub 实际账号 ID，不能使用别名。');
          if (account.authenticated !== true || account.connection !== 'online') throw new HubError('请先在本机 Hub 登录并连接微信账号。');
          nextCheck = Date.now() + 30000;
        }
        if (!cursor) {
          const first = await get('/events?newest=true&limit=1');
          if (!validCursor(first.nextCursor)) throw new HubError('Hub 返回的游标无效。');
          advance(first.nextCursor);
        }
        signal.throwIfAborted();
        status = 'online';
        error = null;
        const page = await get('/events?after=' + cursor + '&limit=100');
        signal.throwIfAborted();
        if (page === null) {
          histories.clear();
          cursor = undefined;
          continue;
        }
        let last = cursor;
        for (const event of page.items) {
          if (!validCursor(event.cursor)) throw new HubError('Hub 返回的游标无效。');
          if (BigInt(event.cursor) <= BigInt(last)) continue;
          await processEvent(event);
          last = event.cursor;
        }
        if (cursor !== last) advance(last);
        if (page.items.length < 100) await delay(1500, undefined, { signal });
      } catch (failure) {
        if (signal.aborted) break;
        status = failure instanceof HubError ? 'error' : 'disconnected';
        error = failure instanceof HubError ? failure.message : '无法连接本机 Hub 或保存进度，请检查服务和本机存储。';
        nextCheck = 0;
        await delay(5000, undefined, { signal }).catch(() => {});
      }
    }
  }

  function restart() {
    controller?.abort();
    status = !started || !config.enabled ? 'disabled' : paused ? 'paused' : 'connecting';
    if (status !== 'connecting') return;
    const settings = config;
    controller = new AbortController();
    const { signal } = controller;
    running = running.then(() => listen(settings, signal)).catch(() => {
      if (!signal.aborted) {
        status = 'error';
        error = '读取本机群聊进度失败，请重新保存设置。';
      }
    });
  }

  return {
    start() {
      if (started) return;
      started = true;
      restart();
    },
    async setConfig(value) {
      const next = validateConfig(value, config);
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
        store.set(checkpoint, '');
        renameSync(temporary, file);
      } finally {
        rmSync(temporary, { force: true });
      }
      config = next;
      error = null;
      restart();
    },
    state() {
      const { token, ...settings } = config;
      return { ...settings, tokenConfigured: Boolean(token), status, error };
    },
    setPaused(value) {
      if (paused === value) return;
      paused = value;
      if (!paused && config.enabled) store.set(checkpoint, '');
      restart();
    },
    clearContext: restart,
    async stop() {
      started = false;
      restart();
      await running;
    },
  };
}

function validCursor(value) {
  return typeof value === 'string' && /^\d{1,19}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}
