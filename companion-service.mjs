import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import QRCode from 'qrcode';
import { isResetMessage, messageText, SYSTEM_PROMPT } from './chat.mjs';
import { openHistoryStore } from './history-store.mjs';
import { DEFAULT_PROVIDER, generateReply, listModels, normalizeProviderBaseUrl } from './model.mjs';
import { createProjectService } from './project-service.mjs';
import { bindWeChat, createWeChat } from './wechat.mjs';

const DEFAULT_ROLE = { identity: '中文陪聊伙伴', tone: '温和、自然、简短。先听我说，再按需要给建议。' };
const MAX_INPUT = 1200;
const HISTORY_CHARACTERS = 3600;
const MEMORY_CHARACTERS = 4000;

function userError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function requireText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw userError(`${label}需要填写，最多 ${max} 字符。`);
  }
  return value.trim();
}

function requireId(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw userError('记录编号无效。');
  return value;
}

function validateRole(role) {
  return { identity: requireText(role?.identity, '角色身份', 80), tone: requireText(role?.tone, '说话语气', 500) };
}

function validateProvider({ name, baseUrl, model, protocol }) {
  if (!['responses', 'chat-completions'].includes(protocol)) throw userError('请选择有效的接口协议。');
  return {
    name: requireText(name, '服务商名称', 80),
    baseUrl: normalizeProviderBaseUrl(requireText(baseUrl, 'API 地址', 512)),
    model: requireText(model, '模型 ID', 260),
    protocol,
  };
}

function validateApiKey(value) {
  const key = requireText(value, 'API 密钥', 512);
  if (!/^[\x21-\x7e]+$/.test(key)) throw userError('API 密钥不能包含空格或非 ASCII 字符。');
  return key;
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function readOptional(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }
}

async function savePrivateFile(path, contents) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function providerError(error, modelQuery = false) {
  if (error.httpStatus === 401 || error.httpStatus === 403) return 'API 密钥无效或权限不足。';
  if (error.httpStatus === 429) return '服务商 API 达到用量或速率限制。';
  if (modelQuery && [404, 405, 501].includes(error.httpStatus)) {
    return '模型列表接口不可用。请检查 API 地址，也可以直接填写模型 ID。';
  }
  if (error.httpStatus) return `服务商 API 返回 HTTP ${error.httpStatus}。`;
  return modelQuery ? '查询模型失败。请检查 API 地址和网络，或直接填写模型 ID。'
    : '服务商 API 请求失败、超时或没有返回完整回复。';
}

function weChatError(error) {
  if (error.sessionExpired) return '微信绑定可能已失效，请重新连接。';
  if (error.code === 'NETWORK') return '暂时无法连接微信接口。';
  if (error.code === 'TIMEOUT') return '微信接口响应超时。';
  if (typeof error.code === 'number') return `微信接口返回错误 ${error.code}。`;
  return '微信接口未返回可确认的结果。';
}

function sendResultUnknown(error) {
  return ['NETWORK', 'TIMEOUT', 'RESPONSE'].includes(error.code) || error.name === 'AbortError' || error.code >= 500;
}

function messageTimestamp(message) {
  const timestamp = Number(message.create_time_ms);
  return Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= 8_640_000_000_000_000
    ? timestamp : Date.now();
}

function stableMessageKey(message) {
  for (const field of ['message_id', 'client_id', 'seq']) {
    const value = message[field];
    if ((typeof value === 'string' && value.trim() && value !== '0') ||
        (Number.isSafeInteger(value) && value !== 0)) {
      return digest(JSON.stringify([message.from_user_id, field, String(value)]));
    }
  }
}

export async function createCompanionService({ dataDir, demo = false }) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const accountFile = join(dataDir, 'account.json');
  const apiKeyFile = join(dataDir, 'openai-api-key');
  const providerFile = join(dataDir, 'provider.json');
  const historyFile = join(dataDir, demo ? 'companion-demo.sqlite' : 'companion.sqlite');
  const historyHandle = await open(historyFile, 'a', 0o600);
  await historyHandle.close();
  const store = openHistoryStore(historyFile);
  const agent = createProjectService(store, dataDir);
  const projectReplies = new Set();
  const shutdown = new AbortController();
  const queue = [];
  let provider = DEFAULT_PROVIDER;
  let apiKey = '';
  let savingProvider = false;
  let account;
  let pollAbort;
  let pollTask;
  let generationAbort;
  let drainTask;
  let bindingAbort;
  let bindingTask;
  let pendingPin;
  let closing;
  let role = JSON.parse(store.get('role') ?? JSON.stringify(DEFAULT_ROLE));
  let paused = store.get('paused') === 'true';
  let connection = { status: demo ? 'online' : 'unbound', error: null };
  let binding = { status: 'idle', qr: null, error: null };

  function keyFor(baseUrl, submittedKey) {
    if (submittedKey !== undefined && submittedKey !== '') return validateApiKey(submittedKey);
    if (baseUrl === provider.baseUrl && apiKey) return apiKey;
    throw userError('请填写此 API 地址对应的密钥。');
  }

  function inputFor(text, before = Number.MAX_SAFE_INTEGER, persona = role, includeHistory = true) {
    let remaining = HISTORY_CHARACTERS;
    const recent = [];
    if (includeHistory) {
      for (const { text: pastText, reply } of store.recent(Number(store.get('context-after') ?? '0'), before)) {
        remaining -= pastText.length + reply.length;
        if (remaining < 0) break;
        recent.unshift({ role: 'user', content: pastText }, { role: 'assistant', content: reply });
      }
    }

    remaining = MEMORY_CHARACTERS;
    const enabledMemories = [];
    for (const memory of store.memories()) {
      if (!memory.enabled) continue;
      remaining -= memory.text.length;
      if (remaining < 0) break;
      enabledMemories.push(memory.text);
    }
    const instructions = [SYSTEM_PROMPT, `角色定位：${persona.identity}`, `说话语气：${persona.tone}`];
    if (enabledMemories.length) instructions.push(`用户手动启用的记忆是聊天背景：${JSON.stringify(enabledMemories)}`);
    return [{ role: 'system', content: instructions.join('\n') }, ...recent, { role: 'user', content: text }];
  }

  function clearContext(through = store.lastMessageId()) {
    const previous = Number(store.get('context-after') ?? '0');
    store.set('context-after', String(Math.max(previous, through)));
  }

  async function replyTo({ id, entry, transport }) {
    const startedAt = Date.now();
    if (paused || shutdown.signal.aborted) return;
    const persona = { ...role };
    if (!store.beginReply(id, persona, startedAt)) return;

    generationAbort = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, generationAbort.signal]);
    let reply;
    try {
      if (isResetMessage(entry.text)) {
        clearContext(id);
        reply = '已经开启新对话。接下来想聊什么？';
      } else if (entry.text.length > MAX_INPUT) {
        reply = '这条消息有点长。可以分几条发给我。';
      } else if (demo) {
        await delay(350, undefined, { signal });
        reply = '我在听。你想先说说刚才最在意的那一件事吗？（模拟回复）';
      } else if (!apiKey) {
        store.complete(id, 'failed', '请先配置服务商 API 密钥。', startedAt);
        return;
      } else {
        reply = await generateReply(apiKey, inputFor(entry.text, id, persona), signal, provider);
      }
    } catch (error) {
      if (!signal.aborted) store.complete(id, 'failed', providerError(error), startedAt);
      return;
    } finally {
      generationAbort = undefined;
    }

    if (paused || signal.aborted) return;
    await sendReply({ id, entry, transport }, reply, startedAt);
  }

  function expireSession(error) {
    connection = { status: 'expired', error: weChatError(error) };
    pollAbort?.abort();
    agent.cancel();
    queue.length = 0;
    store.interruptPending();
  }

  async function sendReply({ id, entry, transport }, reply, startedAt) {
    const outgoingId = `wechat-companion-${randomUUID()}`;
    if (!store.beginSend(id, reply, outgoingId, Date.now())) return;
    try {
      if (demo) await delay(150, undefined, { signal: shutdown.signal });
      else await transport.reply(entry.message, reply, shutdown.signal, outgoingId);
      store.complete(id, 'accepted', null, startedAt);
    } catch (error) {
      store.complete(id, sendResultUnknown(error) ? 'unknown' : 'failed', weChatError(error), startedAt);
      if (error.sessionExpired) expireSession(error);
    }
  }

  async function projectReply(item) {
    const startedAt = Date.now();
    if (!store.beginReply(item.id, { identity: '项目助手', tone: null }, startedAt)) return;
    const key = apiKey;
    const settings = provider;
    const ask = key ? (messages, signal) => generateReply(key, messages, signal, settings, true) : null;
    const acknowledge = async (text, signal) => {
      try {
        await item.transport.reply(item.entry.message, text, signal);
      } catch (error) {
        // The task result is persisted even if the initial receipt cannot be delivered.
        if (error.sessionExpired) expireSession(error);
      }
    };
    const reply = demo ? '演示模式不会读写项目。请在正式模式的「项目」页登记目录。'
      : await agent.command(item, acknowledge, ask);
    if (!paused && !shutdown.signal.aborted) await sendReply(item, reply, startedAt);
  }

  function startDrain() {
    if (drainTask || paused || shutdown.signal.aborted || !queue.length) return;
    drainTask = (async () => {
      while (queue.length && !paused && !shutdown.signal.aborted) await replyTo(queue.shift());
    })().catch(() => {
      queue.length = 0;
      store.interruptPending();
      connection = { status: 'disconnected', error: '本机回复处理失败。请检查存储后重新启动。' };
    }).finally(() => {
      drainTask = undefined;
      startDrain();
    });
  }

  function receiveEntries(entries, transport, checkpoint) {
    const inserted = store.ingest(entries, checkpoint);
    if (paused) return;
    for (const item of inserted) {
      if (!/^[/／](项目|任务|状态|取消)/u.test(item.entry.text)) {
        queue.push({ ...item, transport });
        continue;
      }
      // Status and cancellation must remain available while a project is running.
      const pending = projectReply({ ...item, transport }).catch(() => {
        store.complete(item.id, 'failed', '本机项目任务处理失败。', Date.now());
      }).finally(() => projectReplies.delete(pending));
      projectReplies.add(pending);
    }
    startDrain();
  }

  async function pollForMessages(boundAccount, signal) {
    const transport = createWeChat(boundAccount);
    const cursorKey = `cursor-${digest(boundAccount.token)}`;
    let cursor = store.get(cursorKey) ?? boundAccount.cursor ?? '';
    let started = false;
    try {
      while (!signal.aborted) {
        let batch;
        try {
          if (!started) {
            await transport.notifyStart(signal);
            started = true;
            connection = { status: 'online', error: null };
          }
          batch = await transport.poll(cursor, signal);
          if (!signal.aborted) connection = { status: 'online', error: null };
        } catch (error) {
          if (signal.aborted) break;
          if (error.sessionExpired) {
            expireSession(error);
            break;
          }
          connection = { status: 'disconnected', error: weChatError(error) };
          await delay(5000, undefined, { signal }).catch(() => {});
          continue;
        }

        if (signal.aborted) break;
        const entries = [];
        for (const message of Array.isArray(batch.msgs) ? batch.msgs : []) {
          if (typeof message !== 'object' || !message) continue;
          const text = messageText(message, boundAccount.ownerId);
          if (!text) continue;
          const stableId = stableMessageKey(message);
          entries.push({
            eventKey: stableId || digest(JSON.stringify(message)),
            stableId,
            text,
            status: paused ? 'paused' : 'received',
            timestamp: messageTimestamp(message),
            message,
          });
        }
        const next = typeof batch.get_updates_buf === 'string' ? batch.get_updates_buf : cursor;
        receiveEntries(entries, transport, next === cursor ? undefined : { key: cursorKey, value: next });
        if (!entries.length && next === cursor) await delay(250, undefined, { signal }).catch(() => {});
        cursor = next;
      }
    } finally {
      if (started) await transport.notifyStop(AbortSignal.timeout(3000)).catch(() => {});
    }
  }

  function startPoll() {
    if (demo || !account || pollTask || shutdown.signal.aborted) return;
    pollAbort = new AbortController();
    connection = { status: 'connecting', error: null };
    pollTask = pollForMessages(account, pollAbort.signal).catch(() => {
      if (!pollAbort.signal.aborted) {
        connection = { status: 'disconnected', error: '无法保存微信消息。请检查本机存储后重新启动。' };
      }
    }).finally(() => { pollTask = undefined; });
  }

  function askPin(signal) {
    signal.throwIfAborted();
    binding = { ...binding, status: 'pin' };
    return new Promise((resolve, reject) => {
      function aborted() {
        pendingPin = undefined;
        reject(signal.reason);
      }
      pendingPin = (pin) => {
        signal.removeEventListener('abort', aborted);
        pendingPin = undefined;
        binding = { ...binding, status: 'waiting' };
        resolve(pin);
      };
      signal.addEventListener('abort', aborted, { once: true });
    });
  }

  async function runBinding(signal) {
    const restartOld = connection.status !== 'expired';
    let didBind = false;
    binding = { status: 'waiting', qr: null, error: null };
    pollAbort?.abort();
    generationAbort?.abort();
    agent.cancel();
    queue.length = 0;
    store.interruptPending();
    try {
      await pollTask;
      await drainTask;
      await Promise.allSettled(projectReplies);
      signal.throwIfAborted();
      const credentials = await bindWeChat(async (code) => {
        const qr = await QRCode.toDataURL(code, { width: 400, margin: 3 });
        if (!signal.aborted) binding = { status: 'waiting', qr, error: null };
      }, signal, askPin);
      signal.throwIfAborted();
      await savePrivateFile(accountFile, JSON.stringify({ ...credentials, cursor: '' }));
      if (account && account.ownerId !== credentials.ownerId) clearContext();
      account = { ...credentials, cursor: '' };
      agent.bind(account);
      didBind = true;
      binding = { status: 'success', qr: null, error: null };
    } catch (error) {
      binding = signal.aborted ? { status: 'idle', qr: null, error: null } : {
        status: 'error', qr: null,
        error: /^(微信|无法连接微信)/.test(error.message) ? error.message : '绑定微信失败，请重新扫码。',
      };
    } finally {
      pendingPin = undefined;
      if (didBind || restartOld) startPoll();
    }
  }

  function seedDemo() {
    if (store.get('demo-seeded')) return;
    const rows = [
      ['我终于把昨晚卡住的东西理顺了。', '那种终于想通的感觉挺好。是哪一步让你突然有了头绪？'],
      ['先把几件事写下来，就知道该从哪开始了。', '把事情写出来，确实更容易找到第一步。你愿意的话，可以留一条记忆，下次需要时再想起这个办法。'],
    ];
    for (const [index, [text, reply]] of rows.entries()) {
      const timestamp = Date.now() - (rows.length - index) * 45000;
      const [saved] = store.ingest([{ eventKey: `demo-seed-${index}`, text, status: 'received', timestamp }]);
      if (!saved) continue;
      store.beginReply(saved.id, role, timestamp);
      store.beginSend(saved.id, reply, `demo-send-${index}`, timestamp);
      store.complete(saved.id, 'accepted', null, Date.now() - 780);
    }
    store.set('demo-seeded', 'true');
  }

  if (demo) {
    seedDemo();
  } else {
    try {
      const saved = await readOptional(providerFile);
      if (saved) {
        const loaded = JSON.parse(saved);
        const nextProvider = validateProvider(loaded);
        apiKey = validateApiKey(loaded.key);
        provider = nextProvider;
      } else {
        apiKey = process.env.OPENAI_API_KEY?.trim() || (await readOptional(apiKeyFile)).trim();
      }
    } catch {
      console.warn('无法读取本机模型服务配置，请在接入设置重新填写。');
    }
    try {
      const content = await readOptional(accountFile);
      if (content) {
        const loaded = JSON.parse(content);
        if (!loaded.token || !loaded.ownerId || !loaded.baseUrl) throw new Error();
        account = loaded;
      }
    } catch {
      connection = { status: 'expired', error: '本机微信绑定无法读取。请检查后重新连接。' };
    }
    if (account) agent.bind(account);
    startPoll();
  }

  return {
    getState() {
      return {
        mode: demo ? 'demo' : 'live', paused, connection, binding, role,
        apiConfigured: demo || Boolean(apiKey), apiModel: provider.model, provider,
        ...agent.state(),
        messages: store.messages(), memories: store.memories(),
      };
    },
    getHistory(before) {
      return store.messages(requireId(before));
    },
    addProject(value) {
      if (bindingTask || connection.status === 'expired') throw userError('请先完成微信绑定。', 409);
      agent.addProject(value);
    },
    removeProject(name) {
      agent.removeProject(name);
    },
    cancelAgentTask(id) {
      agent.cancelAgentTask(requireId(id));
    },
    setPaused(value) {
      if (typeof value !== 'boolean') throw userError('暂停状态无效。');
      store.set('paused', String(value));
      if (paused && !value) agent.resume();
      paused = value;
      if (paused) {
        agent.cancel();
        queue.length = 0;
        store.pausePending();
        generationAbort?.abort();
      }
    },
    setRole(value) {
      const nextRole = validateRole(value);
      store.set('role', JSON.stringify(nextRole));
      role = nextRole;
    },
    addMemory({ text } = {}) {
      store.addMemory(requireText(text, '记忆内容', 600));
    },
    updateMemory(id, { text, enabled } = {}) {
      if (typeof enabled !== 'boolean') throw userError('记忆启用状态无效。');
      store.updateMemory(requireId(id), requireText(text, '记忆内容', 600), enabled);
    },
    deleteMemory(id) {
      store.deleteMemory(requireId(id));
    },
    deleteHistory() {
      if (store.hasSending()) throw userError('正在向微信发送回复，请稍后清空历史。', 409);
      agent.clearHistory();
      queue.length = 0;
      generationAbort?.abort();
      store.deleteHistory();
    },
    clearContext() {
      clearContext();
    },
    async setApiProvider(value) {
      if (demo) throw userError('演示模式只使用模拟回复。', 409);
      if (savingProvider) throw userError('正在保存服务商，请稍后再试。', 409);
      const nextProvider = validateProvider(value);
      const key = keyFor(nextProvider.baseUrl, value.key);
      savingProvider = true;
      try {
        await savePrivateFile(providerFile, `${JSON.stringify({ ...nextProvider, key })}\n`);
        provider = nextProvider;
        apiKey = key;
      } finally {
        savingProvider = false;
      }
    },
    async queryModels({ baseUrl, key }) {
      if (demo) throw userError('演示模式不连接服务商。', 409);
      const address = normalizeProviderBaseUrl(requireText(baseUrl, 'API 地址', 512));
      const credential = keyFor(address, key);
      try {
        return await listModels(credential, address, shutdown.signal);
      } catch (error) {
        throw userError(providerError(error, true), 502);
      }
    },
    startBinding() {
      if (demo) throw userError('演示模式使用模拟的微信连接。', 409);
      if (bindingTask) throw userError('正在绑定微信。', 409);
      bindingAbort = new AbortController();
      bindingTask = runBinding(AbortSignal.any([shutdown.signal, bindingAbort.signal]))
        .finally(() => { bindingTask = undefined; });
    },
    submitPin(value) {
      const pin = requireText(value, '手机配对码', 12);
      if (!/^\d+$/.test(pin)) throw userError('请输入手机上显示的数字配对码。');
      if (!pendingPin) throw userError('当前未要求输入配对码。', 409);
      pendingPin(pin);
    },
    cancelBinding() {
      bindingAbort?.abort();
    },
    async testReply(value, draftRole) {
      const text = requireText(value, '试聊内容', MAX_INPUT);
      const persona = draftRole === undefined ? role : validateRole(draftRole);
      if (demo) return `角色「${persona.identity}」：我在听。你想从哪里说起？（模拟试聊）`;
      if (!apiKey) throw userError('请先配置服务商 API 密钥。', 409);
      try {
        return await generateReply(apiKey, inputFor(text, Number.MAX_SAFE_INTEGER, persona, false), shutdown.signal, provider);
      } catch (error) {
        throw userError(providerError(error), 502);
      }
    },
    receiveDemo(value) {
      if (!demo) throw userError('模拟消息仅在演示模式可用。', 409);
      const text = requireText(value, '模拟消息', MAX_INPUT);
      receiveEntries([{ eventKey: `demo-${randomUUID()}`, text, status: paused ? 'paused' : 'received', timestamp: Date.now() }]);
    },
    stop() {
      if (closing) return closing;
      closing = (async () => {
        shutdown.abort();
        pollAbort?.abort();
        bindingAbort?.abort();
        generationAbort?.abort();
        agent.cancel();
        queue.length = 0;
        store.interruptPending();
        await Promise.allSettled([pollTask, bindingTask, drainTask, ...projectReplies]);
        store.close();
      })();
      return closing;
    },
  };
}
