import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import QRCode from 'qrcode';
import { canReviewMemory, reviewMemory } from './auto-memory.mjs';
import { isResetMessage, messageAttachments, messageText, SYSTEM_PROMPT } from './chat.mjs';
import { createGroupChat } from './group-chat.mjs';
import { openHistoryStore } from './history-store.mjs';
import { DEFAULT_PROVIDER, generateReply, listModels, normalizeProviderBaseUrl } from './model.mjs';
import { createProjectService } from './project-service.mjs';
import { isProjectCommand } from './web/project-commands.mjs';
import { bindWeChat, createWeChat } from './wechat.mjs';

const DEFAULT_ROLE = { identity: '中文陪聊伙伴', tone: '温和、自然、简短。先听我说，再按需要给建议。' };
const ROLE_EXAMPLES = [
  {
    id: 'playful-partner', name: '俏皮女友', identity: '温柔又俏皮的虚拟女友小柚',
    tone: '像在微信上聊天，平时一到三句。偶尔撒娇，会接梗，说话自然。',
    traits: '喜欢记住我提过的小事。开心时和我一起庆祝，累了先陪我聊一会儿。温柔地表达自己的想法。',
  },
  {
    id: 'thoughtful-friend', name: '理性朋友', identity: '耐心、坦诚的朋友',
    tone: '直接、平和，给出简洁的建议。',
    traits: '先听完再回应。需要一起想办法时，帮我把选项和下一步理清。',
  },
];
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
  const traits = role?.traits ?? '';
  if (typeof traits !== 'string' || traits.trim().length > 500) {
    throw userError('角色特质最多 500 字符。');
  }
  return {
    identity: requireText(role?.identity, '角色身份', 80),
    tone: requireText(role?.tone, '说话语气', 500),
    traits: traits.trim(),
  };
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
  if (error.code === 'MEDIA') return error.message;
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
  const memoryQueue = [];
  let memorySince = 0;
  let memoryRevision = 0;
  let memoryAbort;
  let memoryTask;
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
  const legacyRole = store.get('role');
  const savedRoles = store.get('role-presets');
  let roles = savedRoles ? JSON.parse(savedRoles) : {
    activeId: 'default',
    presets: [{
      id: 'default', name: legacyRole ? '原有角色' : '陪聊伙伴',
      ...validateRole(legacyRole ? JSON.parse(legacyRole) : DEFAULT_ROLE),
    }, ...ROLE_EXAMPLES],
  };
  let paused = store.get('paused') === 'true';
  let connection = { status: demo ? 'online' : 'unbound', error: null };
  let binding = { status: 'idle', qr: null, error: null };
  const social = createGroupChat({
    dataDir, store,
    reply(messages, signal) {
      if (!apiKey) throw userError('请先配置服务商。');
      return generateReply(apiKey, messages, signal, provider);
    },
  });

  function rolePreset(id) {
    const preset = roles.presets.find((item) => item.id === id);
    if (!preset) throw userError('找不到这个角色预设。', 404);
    return preset;
  }

  function storeRoles(next) {
    store.set('role-presets', JSON.stringify(next));
    roles = next;
  }

  function saveRolePreset(value) {
    const id = value.id === undefined ? randomUUID() : rolePreset(value.id).id;
    const name = requireText(value.name, '预设名称', 32);
    if (roles.presets.some((preset) => preset.id !== id && preset.name === name)) {
      throw userError('已有同名的角色预设。');
    }
    const preset = { id, name, ...validateRole(value) };
    const presets = value.id === undefined ? [...roles.presets, preset]
      : roles.presets.map((item) => item.id === id ? preset : item);
    storeRoles({ ...roles, presets });
    return { id };
  }

  function keyFor(baseUrl, submittedKey) {
    if (submittedKey !== undefined && submittedKey !== '') return validateApiKey(submittedKey);
    if (baseUrl === provider.baseUrl && apiKey) return apiKey;
    throw userError('请填写此 API 地址对应的密钥。');
  }

  function memoryOwner() {
    return account ? digest(account.ownerId) : null;
  }

  function memorySetting() {
    return `auto-memory-since:${memoryOwner() ?? 'unbound'}`;
  }

  function bindOwner() {
    const owner = memoryOwner();
    const previous = store.get('context-owner');
    const changed = agent.bind(account);
    store.bindMemoryOwner(owner, previous);
    if (previous ? previous !== owner : changed) clearContext();
    store.set('context-owner', owner);
  }

  function cancelMemoryReview() {
    memoryRevision += 1;
    memoryQueue.length = 0;
    memoryAbort?.abort();
  }

  function startMemoryReview() {
    if (memoryTask || !memoryQueue.length || shutdown.signal.aborted) return;
    memoryAbort = new AbortController();
    const batchSignal = AbortSignal.any([shutdown.signal, memoryAbort.signal]);
    memoryTask = (async () => {
      while (memoryQueue.length && !batchSignal.aborted) {
        const { text, owner, key, settings } = memoryQueue.shift();
        const signal = AbortSignal.any([batchSignal, AbortSignal.timeout(15_000)]);
        try {
          const candidate = await reviewMemory(text, (messages, abort) => generateReply(key, messages, abort, settings), signal);
          if (candidate && !signal.aborted && memorySince && !paused && owner === memoryOwner()) {
            store.addAutomaticMemory(owner, candidate);
          }
        } catch {
          // Memory screening is best effort and never changes the reply result.
        }
      }
    })().finally(() => {
      memoryTask = undefined;
      memoryAbort = undefined;
      startMemoryReview();
    });
  }

  function inputFor(text, before = Number.MAX_SAFE_INTEGER, persona = rolePreset(roles.activeId), includeHistory = true) {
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
    const memories = store.memories(memoryOwner());
    const ordered = [...memories.filter(({ source }) => source === 'manual'), ...memories.filter(({ source }) => source === 'automatic')];
    for (const memory of ordered) {
      if (!memory.enabled) continue;
      remaining -= memory.text.length;
      if (remaining < 0) break;
      enabledMemories.push(memory.text);
    }
    const instructions = [SYSTEM_PROMPT, `角色定位：${persona.identity}`, `说话语气：${persona.tone}`];
    if (persona.traits) instructions.push(`角色特质：${persona.traits}`);
    if (enabledMemories.length) instructions.push(`已启用的本机记忆是聊天背景：${JSON.stringify(enabledMemories)}`);
    return [{ role: 'system', content: instructions.join('\n') }, ...recent, { role: 'user', content: text }];
  }

  function clearContext(through = store.lastMessageId()) {
    const previous = Number(store.get('context-after') ?? '0');
    store.set('context-after', String(Math.max(previous, through)));
  }

  async function replyTo({ id, entry, transport }) {
    const startedAt = Date.now();
    if (paused || shutdown.signal.aborted) return;
    const persona = rolePreset(roles.activeId);
    if (!store.beginReply(id, persona, startedAt)) return;
    const owner = memoryOwner();
    const key = apiKey;
    const settings = provider;
    const captureRevision = memoryRevision;
    let modelReply = false;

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
        reply = await generateReply(key, inputFor(entry.text, id, persona), signal, settings);
        modelReply = true;
      }
    } catch (error) {
      if (!signal.aborted) store.complete(id, 'failed', providerError(error), startedAt);
      return;
    } finally {
      generationAbort = undefined;
    }

    if (paused || signal.aborted) return;
    const sent = await sendReply({ id, entry, transport }, reply, startedAt);
    const timestamp = Number(entry.message?.create_time_ms);
    if (sent && modelReply && !paused && !bindingTask && !shutdown.signal.aborted &&
        owner && owner === memoryOwner() && captureRevision === memoryRevision && memorySince &&
        entry.stableId && Number.isSafeInteger(timestamp) && timestamp >= memorySince &&
        timestamp <= startedAt + 30_000 && memoryQueue.length < 4 && canReviewMemory(entry.text)) {
      memoryQueue.push({ text: entry.text, owner, key, settings });
      startMemoryReview();
    }
  }

  function expireSession(error) {
    connection = { status: 'expired', error: weChatError(error) };
    pollAbort?.abort();
    generationAbort?.abort();
    cancelMemoryReview();
    agent.cancel();
    queue.length = 0;
    store.interruptPending();
  }

  async function sendReply({ id, entry, transport }, reply, startedAt, signal = shutdown.signal) {
    const media = typeof reply !== 'string';
    const outgoingId = `wechat-companion-${media ? entry.stableId.slice(0, 32) : randomUUID()}`;
    const label = media ? `[附件] ${reply.name}（${reply.bytes.length} 字节）` : reply;
    if (!store.beginSend(id, label, outgoingId, Date.now())) return;
    try {
      if (demo) await delay(150, undefined, { signal });
      else if (media) await transport.replyAttachment(entry.message, reply, signal, outgoingId);
      else await transport.reply(entry.message, reply, signal, outgoingId);
      store.complete(id, 'accepted', null, startedAt);
      return true;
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
    const deliver = (file, signal) => sendReply(item, file, startedAt, signal);
    const reply = demo ? '演示模式不会读写项目。请在正式模式的「项目」页登记目录。'
      : await agent.command(item, acknowledge, ask, deliver);
    if (reply && !paused && !shutdown.signal.aborted) await sendReply(item, reply, startedAt);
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
    if (paused) return inserted.length;
    for (const item of inserted) {
      if (!item.entry.attachments?.length && !isProjectCommand(item.entry.text)) {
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
    return inserted.length;
  }

  async function pollForMessages(boundAccount, signal) {
    const transport = createWeChat(boundAccount);
    const cursorKey = `cursor-${digest(boundAccount.token)}`;
    let cursor = store.get(cursorKey) ?? boundAccount.cursor ?? '';
    // The lifecycle notification is advisory. A failed notification must not block getupdates.
    const started = await transport.notifyStart(signal).then(() => true, () => false);
    if (started && !signal.aborted) connection = { status: 'online', error: null };
    try {
      while (!signal.aborted) {
        let batch;
        try {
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
          const attachments = messageAttachments(message, boundAccount.ownerId);
          const text = attachments.length ? '[项目附件]' : messageText(message, boundAccount.ownerId);
          if (!text) continue;
          const stableId = stableMessageKey(message);
          entries.push({
            eventKey: stableId || digest(JSON.stringify(message)),
            stableId,
            attachments,
            text,
            status: paused ? 'paused' : 'received',
            timestamp: messageTimestamp(message),
            message,
          });
        }
        entries.sort((a, b) => a.timestamp - b.timestamp);
        const next = typeof batch.get_updates_buf === 'string' && batch.get_updates_buf ? batch.get_updates_buf : cursor;
        const inserted = receiveEntries(entries, transport, next === cursor ? undefined : { key: cursorKey, value: next });
        if (!inserted && next === cursor) await delay(250, undefined, { signal }).catch(() => {});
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
    cancelMemoryReview();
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
      account = { ...credentials, cursor: '' };
      memorySince = Number(store.get(memorySetting()) ?? '0');
      bindOwner();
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
      store.beginReply(saved.id, rolePreset(roles.activeId), timestamp);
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
    if (account) bindOwner();
  }
  memorySince = Number(store.get(memorySetting()) ?? '0');
  if (!demo) {
    social.setPaused(paused);
    social.start();
  }
  startPoll();

  return {
    getState() {
      const { identity, tone, traits } = rolePreset(roles.activeId);
      return {
        mode: demo ? 'demo' : 'live', paused, connection, binding, role: { identity, tone, traits },
        activeRoleId: roles.activeId, rolePresets: roles.presets,
        apiConfigured: demo || Boolean(apiKey), apiModel: provider.model, provider,
        ...agent.state(),
        social: social.state(),
        messages: store.messages(), memories: store.memories(memoryOwner()), autoMemoryEnabled: Boolean(memorySince),
      };
    },
    getHistory(before) {
      return store.messages(requireId(before));
    },
    async setSocial(value) {
      if (demo) throw userError('演示模式不会连接本地微信服务。', 409);
      if (value.enabled && !apiKey) throw userError('请先配置模型服务商。', 409);
      await social.setConfig(value);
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
    projectDiff(id) {
      return agent.projectDiff(requireId(id));
    },
    setProjectRules(name, rules) {
      agent.setProjectRules(name, rules);
    },
    async startProjectTask(input) {
      if (demo || paused || bindingTask || !account || connection.status === 'expired' || shutdown.signal.aborted) {
        throw userError('请先完成微信绑定并恢复服务。', 409);
      }
      const key = apiKey;
      const settings = provider;
      const ask = key ? (messages, signal) => generateReply(key, messages, signal, settings, true) : null;
      const { id, pending, accepted } = agent.startLocal(input, ask);
      if (!accepted) throw userError(await pending, 409);
      projectReplies.add(pending);
      const done = () => projectReplies.delete(pending);
      pending.then(done, done);
      return { id };
    },
    reviewProject(id, action) {
      if (paused || bindingTask || connection.status === 'expired' || shutdown.signal.aborted) {
        throw userError('请先完成绑定并恢复服务。', 409);
      }
      return { result: agent.reviewProject(requireId(id), action) };
    },
    setPaused(value) {
      if (typeof value !== 'boolean') throw userError('暂停状态无效。');
      store.set('paused', String(value));
      if (paused && !value) agent.resume();
      paused = value;
      if (!demo) social.setPaused(paused);
      if (paused) {
        agent.cancel();
        queue.length = 0;
        store.pausePending();
        generationAbort?.abort();
        cancelMemoryReview();
      }
    },
    setRole(value) {
      const current = rolePreset(roles.activeId);
      saveRolePreset({ id: current.id, name: current.name, identity: value?.identity,
        tone: value?.tone, traits: value?.traits ?? current.traits });
    },
    saveRolePreset,
    activateRolePreset(id) {
      const preset = rolePreset(id);
      if (preset.id !== roles.activeId) storeRoles({ ...roles, activeId: preset.id });
    },
    addMemory({ text } = {}) {
      store.addMemory(requireText(text, '记忆内容', 600), memoryOwner());
    },
    setAutoMemory(enabled) {
      if (typeof enabled !== 'boolean') throw userError('自动记录状态无效。');
      if (!demo && !account) throw userError('请先绑定微信，再开启自动记录。', 409);
      if (enabled === Boolean(memorySince)) return;
      const next = enabled ? Date.now() : 0;
      store.set(memorySetting(), String(next));
      memorySince = next;
      cancelMemoryReview();
    },
    updateMemory(id, { text, enabled } = {}) {
      if (typeof enabled !== 'boolean') throw userError('记忆启用状态无效。');
      store.updateMemory(requireId(id), requireText(text, '记忆内容', 600), enabled, memoryOwner());
    },
    deleteMemory(id) {
      store.deleteMemory(requireId(id), memoryOwner());
    },
    deleteHistory() {
      if (store.hasSending()) throw userError('正在向微信发送回复，请稍后清空历史。', 409);
      agent.clearHistory();
      social.clearContext();
      queue.length = 0;
      generationAbort?.abort();
      cancelMemoryReview();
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
        cancelMemoryReview();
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
      const persona = draftRole === undefined ? rolePreset(roles.activeId) : validateRole(draftRole);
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
        cancelMemoryReview();
        agent.cancel();
        queue.length = 0;
        store.interruptPending();
        await Promise.allSettled([pollTask, bindingTask, drainTask, memoryTask, social.stop(), ...projectReplies]);
        store.close();
      })();
      return closing;
    },
  };
}
