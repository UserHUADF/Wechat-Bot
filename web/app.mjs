const $ = (id) => document.getElementById(id);
const pageTitles = { chat: 'ClawBot 私聊', projects: '项目助手', role: '陪聊角色', memory: '长期记忆', settings: '接入设置' };
const agentLabels = {
  running: '执行中', cancelling: '正在取消', finished: '已结束',
  failed: '失败', cancelled: '已取消', interrupted: '已中断',
};
const connectionLabels = {
  unbound: '微信未绑定', connecting: '正在连接微信', online: '微信已连接',
  disconnected: '微信连接中断', expired: '微信绑定已失效',
};
const statusLabels = {
  received: '已收到', queued: '等待生成', generating: '正在生成', sending: '正在发送',
  accepted: '微信接口已接收', failed: '失败', unknown: '发送结果未知',
  paused: '暂停期间收到', interrupted: '回复中断',
};
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const calendar = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
const svgNS = 'http://www.w3.org/2000/svg';
const narrowLayout = matchMedia('(max-width: 820px)');
const detailDialog = $('detail-dialog');
const providerFields = {
  name: $('provider-name'),
  baseUrl: $('provider-base-url'),
  protocol: $('provider-protocol'),
  model: $('provider-model'),
};

let state;
let activeView = 'chat';
let selectedId;
let detailTrigger;
let followLatest = true;
let stopped = false;
let refreshRequest;
let online = true;
let roleDirty = false;
let providerDirty = false;
let providerRevision = 0;
let providerQueryRevision = 0;
let editingMemoryId;
let editingMemoryText = '';
let messageSignature;
let detailSignature;
let memorySignature;
let projectSignature;
let agentSignature;
let noEarlierThan;
let toastTimer;
const olderMessages = new Map();

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined && text !== null) element.textContent = text;
  return element;
}

function icon(name) {
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svgNS, 'use');
  use.setAttribute('href', `#icon-${name}`);
  svg.append(use);
  return svg;
}

function button(text, classes = 'button-secondary') {
  const element = node('button', `button ${classes}`, text);
  element.type = 'button';
  return element;
}

function setStatus(element, label, status) {
  element.textContent = label;
  element.dataset.state = status;
}

function dateValue(value) {
  const date = new Date(Number(value));
  return value && Number.isFinite(date.getTime()) ? date : null;
}

function timeLabel(value) {
  const date = dateValue(value);
  return date ? clock.format(date) : '—';
}

function dateLabel(value) {
  const date = dateValue(value);
  if (!date) return '';
  if (date.toDateString() === new Date().toDateString()) return '今天';
  return calendar.format(date);
}

function displayLatency(ms) {
  if (!Number.isFinite(ms)) return '—';
  return ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`;
}

function notify(text, kind = 'success') {
  window.clearTimeout(toastTimer);
  $('toast').hidden = false;
  $('toast').dataset.kind = kind;
  $('toast-text').textContent = text;
  toastTimer = window.setTimeout(() => { $('toast').hidden = true; }, kind === 'error' ? 6500 : 3500);
}

async function api(path, body) {
  const options = { headers: { Accept: 'application/json' }, cache: 'no-store' };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error('无法连接本机陪聊程序。');
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    throw new Error(typeof result === 'string' ? result : result?.error || '本机程序未完成该操作。');
  }
  return result;
}

async function task(control, action, successText) {
  if (control?.dataset.busy === 'true') return false;
  if (control) {
    control.dataset.busy = 'true';
    control.disabled = true;
  }
  try {
    await action();
    if (successText) notify(successText);
    return true;
  } catch (error) {
    notify(error.message, 'error');
    return false;
  } finally {
    if (control) {
      delete control.dataset.busy;
      control.disabled = false;
    }
    renderControls();
  }
}

async function mutate(control, path, payload, successText) {
  return task(control, async () => {
    await api(path, payload);
    await refresh(true);
  }, successText);
}

function confirmAction({ title, text, label, danger = false }) {
  const dialog = $('confirm-dialog');
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-action').textContent = label;
  $('confirm-action').classList.toggle('button-danger', danger);
  dialog.returnValue = 'cancel';
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.showModal();
  });
}

function setView(view, writeHash = true) {
  if (!Object.hasOwn(pageTitles, view)) view = 'chat';
  activeView = view;
  if (view !== 'chat' && detailDialog.open) detailDialog.close();
  $('page-title').textContent = pageTitles[view];
  for (const name of Object.keys(pageTitles)) $('view-' + name).hidden = name !== view;
  for (const control of document.querySelectorAll('.nav-button')) {
    if (control.dataset.view === view) control.setAttribute('aria-current', 'page');
    else control.removeAttribute('aria-current');
  }
  if (writeHash && location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
  renderConversation();
}

function renderControls() {
  const connectionState = state?.connection?.status || 'connecting';
  $('connection-dot').dataset.state = stopped || !online ? 'disconnected' : connectionState;
  $('connection-label').textContent = stopped ? '程序已停止' : !online ? '无法连接本机' : state ? connectionLabels[connectionState] || '微信状态未知' : '正在启动';
  $('connection-meta').textContent = state?.mode === 'demo' ? '模拟连接' : '微信 ClawBot';
  const paused = state?.paused === true;
  const active = state && (state.mode === 'demo' || (connectionState === 'online' && state.apiConfigured));
  let mode = '等待就绪';
  let modeState = 'waiting';
  if (stopped) {
    mode = '已停止';
    modeState = 'stopped';
  } else if (paused) {
    mode = '已暂停回复';
    modeState = 'paused';
  } else if (active && online) {
    mode = state.agentTask?.status === 'running' ? '任务执行中' : '自动回复中';
    modeState = 'active';
  }
  if ($('mode-label').textContent !== mode) $('mode-label').textContent = mode;
  $('mode-dot').dataset.state = modeState;
  $('mode-status').dataset.state = modeState;
  $('pause-button').dataset.state = modeState;
  $('pause-icon').setAttribute('href', paused ? '#icon-play' : '#icon-pause');
  $('pause-label').textContent = paused ? '恢复回复' : '暂停回复';
  $('pause-button').disabled = !state || !online || stopped || $('pause-button').dataset.busy === 'true';
  $('clear-context').disabled = !state || !online || stopped || $('clear-context').dataset.busy === 'true';
  $('demo-label').hidden = state?.mode !== 'demo';
  $('demo-composer').hidden = state?.mode !== 'demo';
  $('live-footer').hidden = state?.mode === 'demo';
  const bannerText = stopped ? '陪聊已停止。重新启动程序后继续。' : !online ? '无法连接本机程序，正在尝试重连。' : '';
  $('service-banner').textContent = bannerText;
  $('service-banner').hidden = !bannerText;
  const trialReady = state && (state.mode === 'demo' || state.apiConfigured);
  $('test-submit').disabled = !trialReady || !online || stopped || $('test-submit').dataset.busy === 'true';
  $('test-hint').textContent = state && !trialReady ? '请先在接入设置配置模型服务商。' : '';
  for (const id of ['query-models', 'save-provider', 'project-add', 'agent-cancel']) {
    $(id).disabled = !state || !online || stopped || $(id).dataset.busy === 'true';
  }
}

function chatMessages() {
  const messages = new Map(olderMessages);
  for (const message of state?.messages || []) messages.set(message.id, message);
  return [...messages.values()].sort((a, b) => a.id - b.id);
}

function selectMessage(id, trigger) {
  followLatest = false;
  if (id !== selectedId) {
    selectedId = id;
    for (const turn of $('message-list').querySelectorAll('.turn')) {
      const selected = turn.dataset.id === String(id);
      turn.dataset.selected = selected;
      for (const bubble of turn.querySelectorAll('.bubble')) bubble.setAttribute('aria-pressed', selected);
    }
    renderMessageDetail(chatMessages().find((message) => message.id === id));
  }
  if (narrowLayout.matches && !detailDialog.open) {
    detailTrigger = trigger;
    detailDialog.append($('reply-detail'));
    detailDialog.showModal();
    $('detail-close').focus();
  }
}

function isProjectCommand(message) {
  return /^[/／](项目|任务|状态|取消)/u.test(message.text);
}

function messageRow(message, outgoing) {
  const isProject = isProjectCommand(message);
  const row = node('div', outgoing ? 'message-row outgoing' : 'message-row');
  const avatar = node('span', outgoing ? 'avatar agent-avatar' : 'avatar', outgoing ? undefined : '我');
  avatar.setAttribute('aria-hidden', 'true');
  if (outgoing) avatar.append(icon(isProject ? 'folder' : 'chat'));

  const content = node('div', 'message-content');
  const meta = node('div', 'message-meta');
  meta.append(node('strong', '', outgoing ? (isProject ? '项目助手' : '陪聊') : '我'), node('span', '', timeLabel(outgoing ? message.updatedAt : message.createdAt)));
  const messageText = outgoing ? message.reply || statusLabels[message.status] || '等待回复' : message.text;
  const bubble = node('button', outgoing && !message.reply ? 'bubble placeholder-bubble' : 'bubble', messageText);
  bubble.type = 'button';
  bubble.dataset.id = message.id;
  bubble.setAttribute('aria-controls', 'reply-detail');
  bubble.setAttribute('aria-pressed', message.id === selectedId);
  bubble.addEventListener('click', () => selectMessage(message.id, bubble));
  content.append(meta, bubble);

  if (outgoing && message.reply) {
    const status = node('span', 'message-status', statusLabels[message.status]);
    status.dataset.state = message.status;
    if (message.status === 'accepted') status.prepend(icon('check'));
    content.append(status);
  }
  row.append(avatar, content);
  return row;
}

function renderMessageDetail(message) {
  const signature = JSON.stringify(message || null);
  if (signature === detailSignature) return;
  detailSignature = signature;
  $('detail-empty').hidden = Boolean(message);
  $('detail-content').hidden = !message;
  if (!message) return;
  $('detail-excerpt').textContent = message.text;
  const day = dateLabel(message.createdAt);
  $('detail-time').textContent = day ? `${day} ${timeLabel(message.createdAt)}` : '';
  setStatus($('detail-status'), statusLabels[message.status] || '等待回复', message.status);
  $('detail-latency').textContent = displayLatency(message.elapsedMs);
  $('detail-role').textContent = message.roleIdentity || '—';
  $('remember-message').hidden = isProjectCommand(message);
  $('detail-tone-row').hidden = !message.roleTone;
  $('detail-tone').textContent = message.roleTone || '';
  $('detail-error-row').hidden = !message.error;
  $('detail-error').textContent = message.error || '';
}

function renderConversation(prependOlder = false) {
  if (activeView !== 'chat') return;
  const messages = chatMessages();
  const noMessages = messages.length === 0;
  $('chat-empty').hidden = !noMessages;
  if (noMessages) {
    const canSetUp = state && state.mode !== 'demo' && (state.connection?.status !== 'online' || !state.apiConfigured);
    $('chat-empty-title').textContent = state ? '还没有对话' : '正在加载对话';
    $('chat-empty-text').textContent = !state ? '请稍候。' : state.mode === 'demo' ? '输入一条模拟消息，查看自动回复的过程。' : canSetUp ? '完成微信绑定和 API 设置后，再从手机发一条消息。' : '打开手机微信的 ClawBot 会话，发一句话开始。';
    $('chat-empty-action').hidden = !canSetUp;
  }

  if (followLatest || !messages.some((message) => message.id === selectedId)) selectedId = messages.at(-1)?.id;
  const oldestId = messages[0]?.id;
  $('older-control').hidden = !(oldestId > 1 && oldestId !== noEarlierThan);
  renderMessageDetail(messages.find((message) => message.id === selectedId));
  const signature = JSON.stringify(messages);
  if (signature === messageSignature) return;
  const firstRender = messageSignature === undefined;
  messageSignature = signature;

  const thread = $('thread');
  const previousHeight = thread.scrollHeight;
  const previousTop = thread.scrollTop;
  const nearBottom = previousHeight - previousTop - thread.clientHeight < 50;
  const focusedId = document.activeElement?.classList.contains('bubble') ? document.activeElement.dataset.id : null;
  const focusedOutgoing = document.activeElement?.closest('.outgoing') !== null;
  let lastDay;
  const fragment = document.createDocumentFragment();
  for (const message of messages) {
    const day = dateLabel(message.createdAt);
    if (day && day !== lastDay) fragment.append(node('p', 'date-marker', day));
    lastDay = day;
    const turn = node('article', 'turn');
    turn.dataset.id = message.id;
    turn.dataset.selected = message.id === selectedId;
    turn.append(messageRow(message, false));
    if (message.reply || !['received', 'queued', 'paused'].includes(message.status)) turn.append(messageRow(message, true));
    fragment.append(turn);
  }
  $('message-list').replaceChildren(fragment);
  if (prependOlder) thread.scrollTop = previousTop + thread.scrollHeight - previousHeight;
  else if (nearBottom || firstRender) thread.scrollTop = thread.scrollHeight;
  else thread.scrollTop = previousTop;

  if (focusedId !== null) {
    const focused = [...$('message-list').querySelectorAll('.bubble')].find((element) =>
      element.dataset.id === focusedId && Boolean(element.closest('.outgoing')) === focusedOutgoing);
    focused?.focus({ preventScroll: true });
  }
}

function renderRole() {
  if (!state || roleDirty) return;
  const identity = state.role?.identity || '';
  const tone = state.role?.tone || '';
  if ($('role-identity').value !== identity) $('role-identity').value = identity;
  if ($('role-tone').value !== tone) $('role-tone').value = tone;
}

function editMemory(memory, row) {
  const form = node('form', 'memory-edit memory-item-main');
  const input = node('textarea');
  input.rows = 2;
  input.maxLength = 600;
  input.required = true;
  input.setAttribute('aria-label', '编辑记忆内容');
  input.value = editingMemoryText;
  input.addEventListener('input', () => { editingMemoryText = input.value; });
  const actions = node('div', 'form-footer align-end');
  const cancel = button('取消', 'button-undecorated');
  const save = button('保存', 'button-primary');
  save.type = 'submit';
  actions.append(cancel, save);
  form.append(input, actions);
  row.append(form);

  cancel.addEventListener('click', () => {
    editingMemoryId = undefined;
    renderMemories();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) { input.focus(); return; }
    if (await mutate(save, '/api/memory/update', { id: memory.id, text, enabled: memory.enabled }, '记忆已更新')) {
      editingMemoryId = undefined;
      renderMemories();
    }
  });
  return input;
}

function renderMemories(focusEdit = false) {
  if (!state) return;
  const memories = state.memories || [];
  const signature = JSON.stringify([memories, editingMemoryId]);
  if (signature === memorySignature) return;
  memorySignature = signature;
  $('memory-empty').hidden = memories.length !== 0;
  $('memory-count').textContent = memories.length ? `${memories.length} 条` : '';
  const fragment = document.createDocumentFragment();
  let editInput;
  for (const memory of memories) {
    const row = node('article', 'memory-item');
    if (memory.id === editingMemoryId) {
      editInput = editMemory(memory, row);
      fragment.append(row);
      continue;
    }
    const main = node('div', 'memory-item-main');
    const used = memory.enabled ? '用于回复' : '已停用';
    main.append(node('p', '', memory.text), node('div', 'memory-item-meta', dateLabel(memory.createdAt) ? `${used} · ${dateLabel(memory.createdAt)}` : used));
    const actions = node('div', 'memory-item-actions');
    const toggle = button(memory.enabled ? '停用' : '启用', 'button-undecorated');
    const edit = button('编辑', 'button-undecorated');
    const remove = button('删除', 'button-undecorated button-danger');
    toggle.addEventListener('click', () => mutate(toggle, '/api/memory/update', { id: memory.id, text: memory.text, enabled: !memory.enabled }, memory.enabled ? '记忆已停用' : '记忆已启用'));
    edit.addEventListener('click', () => {
      editingMemoryId = memory.id;
      editingMemoryText = memory.text;
      renderMemories(true);
    });
    remove.addEventListener('click', async () => {
      if (await confirmAction({ title: '删除这条记忆？', text: '后续回复将不再参考这条内容。', label: '删除记忆', danger: true })) {
        await mutate(remove, '/api/memory/delete', { id: memory.id }, '记忆已删除');
      }
    });
    actions.append(toggle, edit, remove);
    row.append(main, actions);
    fragment.append(row);
  }
  $('memory-list').replaceChildren(fragment);
  if (focusEdit && editInput) editInput.focus();
}

function renderProjects() {
  const demo = state.mode === 'demo';
  const projects = state.projects || [];
  $('project-setup').hidden = demo || (state.connection.status === 'online' && state.apiConfigured);
  const signature = JSON.stringify([projects, demo]);
  if (signature === projectSignature) return;
  projectSignature = signature;
  $('project-form').hidden = demo;
  $('project-demo').hidden = !demo;
  $('project-count').textContent = projects.length ? `${projects.length} 个` : '';
  $('project-empty').hidden = Boolean(projects.length);
  $('project-example').textContent = `/任务 ${projects[0]?.name || '官网'} 新建一个带倒计时的活动页面`;
  const list = document.createDocumentFragment();
  for (const { name, path } of projects) {
    const row = node('article', 'memory-item');
    const main = node('div', 'memory-item-main');
    main.append(node('strong', '', name), node('div', 'memory-item-meta', path));
    const remove = button('解除授权', 'button-undecorated button-danger');
    remove.setAttribute('aria-label', `解除「${name}」的授权`);
    remove.addEventListener('click', async () => {
      if (await confirmAction({ title: '解除项目授权？', text: `微信将无法再对「${name}」发起任务。目录和文件会保留。`, label: '解除授权', danger: true })) {
        await mutate(remove, '/api/projects/remove', { name }, '项目授权已解除。');
      }
    });
    row.append(main, remove);
    list.append(row);
  }
  $('project-list').replaceChildren(list);
}

function renderAgentTask() {
  const current = state.agentTask;
  const signature = JSON.stringify([current, state.mode]);
  if (signature === agentSignature) return;
  agentSignature = signature;
  $('agent-empty').hidden = Boolean(current);
  $('agent-task').hidden = !current;
  setStatus($('agent-status'), agentLabels[current?.status] || '暂无任务', current?.status || 'idle');
  if (!current) return;
  $('agent-project').textContent = `${current.project} · #${current.id}`;
  $('agent-cancel').hidden = current.status !== 'running' || state.mode === 'demo';
  $('agent-request').textContent = current.request;
  $('agent-progress').textContent = `${dateLabel(current.updatedAt)} ${timeLabel(current.updatedAt)}　${current.progress || ''}`;
  $('agent-result').hidden = !current.result;
  $('agent-result').textContent = current.result || '';
}

function renderProviderKeyHint() {
  const address = providerFields.baseUrl.value.trim().replace(/\/+$/, '');
  const savedAddress = state?.provider?.baseUrl.replace(/\/+$/, '');
  const useSavedKey = address === savedAddress && state.apiConfigured;
  $('api-key').placeholder = useSavedKey ? '已保存，留空沿用现有密钥' : '输入此服务商的 API 密钥';
  $('api-key').required = !useSavedKey;
}

function showModelQueryFeedback(text, kind = '') {
  const feedback = $('model-query-feedback');
  feedback.textContent = text;
  feedback.dataset.kind = kind;
  feedback.hidden = !text;
}

function renderSettings() {
  if (!state) return;
  const connection = state.connection || { status: 'unbound' };
  const binding = state.binding || { status: 'idle' };
  const demo = state.mode === 'demo';
  const bindingInProgress = ['waiting', 'pin'].includes(binding.status);
  setStatus($('binding-connection'), demo ? '模拟连接' : connectionLabels[connection.status] || '未知状态', connection.status);
  setStatus($('model-status'), demo ? '模拟模型' : state.apiConfigured ? '已配置' : '待配置', demo || state.apiConfigured ? 'online' : 'connecting');
  const provider = state.provider;
  $('model-name').textContent = demo ? '演示使用模拟回复。' : provider ? `当前配置 ${provider.name} · ${provider.model}` : state.apiModel || '—';
  $('provider-form').hidden = demo || !provider;
  if (provider && !demo) {
    if (!providerDirty) {
      for (const [key, field] of Object.entries(providerFields)) {
        if (field.value !== provider[key]) field.value = provider[key];
      }
    }
    renderProviderKeyHint();
  }
  $('binding-description').textContent = demo ? '模拟模式只使用测试消息。' : '在手机微信里启用 ClawBot，扫码绑定后即可收发私聊文字。';
  $('binding-error').textContent = binding.error || connection.error || '';
  $('binding-error').hidden = !$('binding-error').textContent;
  $('bind-start').hidden = demo;
  $('bind-start').disabled = stopped || bindingInProgress || $('bind-start').dataset.busy === 'true';
  $('bind-start').textContent = ['online', 'expired', 'disconnected'].includes(connection.status) ? '重新绑定微信' : '绑定微信';
  $('bind-cancel').hidden = !bindingInProgress;
  $('binding-area').hidden = !bindingInProgress;
  const validQR = typeof binding.qr === 'string' && /^data:image\/png;base64,[a-zA-Z0-9+/=]+$/.test(binding.qr);
  $('binding-qr').hidden = !validQR || binding.status !== 'waiting';
  if (validQR && $('binding-qr').getAttribute('src') !== binding.qr) $('binding-qr').src = binding.qr;
  if (!validQR) $('binding-qr').removeAttribute('src');
  $('binding-progress').textContent = binding.status === 'pin' ? '在手机上查看配对码，然后输入下方表单。' : validQR ? '用手机微信扫上方二维码。' : '正在获取二维码…';
  $('pin-form').hidden = binding.status !== 'pin';
  if (binding.status !== 'pin') $('binding-pin').value = '';
}

function refresh(afterMutation = false) {
  if (stopped) return Promise.resolve();
  if (!refreshRequest || afterMutation) {
    const pending = api('/api/state').then((newState) => {
      if (refreshRequest !== pending || stopped) return;
      state = newState;
      online = true;
      renderControls();
      renderConversation();
      renderProjects();
      renderAgentTask();
      renderRole();
      renderMemories();
      renderSettings();
    }).catch(() => {
      if (refreshRequest !== pending || stopped) return;
      online = false;
      renderControls();
    }).finally(() => {
      if (refreshRequest === pending) refreshRequest = null;
    });
    refreshRequest = pending;
  }
  return refreshRequest;
}

for (const control of document.querySelectorAll('[data-view]')) {
  control.addEventListener('click', () => setView(control.dataset.view));
}
window.addEventListener('hashchange', () => setView(location.hash.slice(1), false));
$('message-list').addEventListener('keydown', (event) => {
  if (!['ArrowUp', 'ArrowDown'].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const bubbles = [...$('message-list').querySelectorAll('.bubble')];
  const index = bubbles.indexOf(event.target);
  if (index < 0) return;
  const next = bubbles[index + (event.key === 'ArrowUp' ? -1 : 1)];
  if (next) {
    event.preventDefault();
    next.focus();
  }
});
$('detail-close').addEventListener('click', () => detailDialog.close());
detailDialog.addEventListener('close', () => {
  if (detailDialog.open) return;
  $('view-chat').append($('reply-detail'));
  const trigger = detailTrigger;
  detailTrigger = undefined;
  if (activeView !== 'chat' || !trigger) return;
  const outgoing = Boolean(trigger.closest('.outgoing'));
  const selector = `${outgoing ? '.outgoing' : '.message-row:not(.outgoing)'} .bubble[data-id="${trigger.dataset.id}"]`;
  $('message-list').querySelector(selector)?.focus({ preventScroll: true });
});
narrowLayout.addEventListener('change', () => {
  if (!narrowLayout.matches && detailDialog.open) detailDialog.close();
});
$('toast-dismiss').addEventListener('click', () => { $('toast').hidden = true; });
$('pause-button').addEventListener('click', async () => {
  if (!state) return;
  const paused = !state.paused;
  if (paused && state.agentTask?.status === 'running' && !await confirmAction({
    title: '暂停回复并停止当前任务？', text: '已写入的文件会保留。恢复回复后，任务不会自动继续。', label: '暂停并停止任务',
  })) return;
  mutate($('pause-button'), '/api/pause', { paused }, paused ? '已暂停，仍会记录收到的消息。' : '已恢复，将自动回复新收到的消息。');
});
$('clear-context').addEventListener('click', async () => {
  if (await confirmAction({ title: '开启新对话？', text: '这会清空模型使用的近期上下文。聊天记录和手动记忆仍可查看。', label: '开启新对话' })) {
    await mutate($('clear-context'), '/api/context/clear', {}, '已开启新对话。');
  }
});
$('load-older').addEventListener('click', () => {
  const before = chatMessages()[0]?.id;
  if (!before) return;
  task($('load-older'), async () => {
    const result = await api(`/api/history?before=${encodeURIComponent(before)}`);
    if (!result.messages.length) noEarlierThan = before;
    for (const message of result.messages) olderMessages.set(message.id, message);
    renderConversation(true);
  });
});
$('remember-message').addEventListener('click', () => {
  const message = chatMessages().find((item) => item.id === selectedId);
  if (!message || isProjectCommand(message)) return;
  setView('memory');
  const input = $('memory-text');
  input.value = message.text.slice(0, input.maxLength);
  input.focus();
  if (message.text.length > input.maxLength) notify('已填入前 600 字，可以编辑后保存。');
});

for (const id of ['role-identity', 'role-tone']) {
  $(id).addEventListener('input', () => {
    roleDirty = true;
    $('role-save-state').textContent = '修改待保存。';
  });
}

function readRole() {
  return { identity: $('role-identity').value.trim(), tone: $('role-tone').value.trim() };
}

$('role-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const role = readRole();
  if (!role.identity || !role.tone) { notify('请填写角色身份和语气。', 'error'); return; }
  if (await mutate(event.submitter, '/api/role', role, '角色已保存')) {
    roleDirty = JSON.stringify(readRole()) !== JSON.stringify(role);
    if (!roleDirty) $('role-save-state').textContent = '已保存，下一条生成的回复会采用此设定。';
  }
});
$('test-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const role = readRole();
  const text = $('test-message').value.trim();
  if (!text || !role.identity || !role.tone) { notify('请先填写角色和示例消息。', 'error'); return; }
  task(event.submitter, async () => {
    $('test-answer').hidden = false;
    $('test-answer').textContent = '正在生成试聊回复…';
    try {
      const result = await api('/api/test', { text, role });
      $('test-answer').textContent = result.reply;
    } catch (error) {
      $('test-answer').textContent = error.message;
      throw error;
    }
  });
});
$('memory-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = $('memory-text').value.trim();
  if (text && await mutate(event.submitter, '/api/memory/add', { text }, '记忆已保存')) $('memory-text').value = '';
});
$('demo-composer').addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = $('demo-message').value.trim();
  if (state?.mode === 'demo' && text && await mutate(event.submitter, '/api/demo/message', { text })) $('demo-message').value = '';
});
for (const field of [...Object.values(providerFields), $('api-key')]) {
  field.addEventListener('input', () => {
    providerDirty = true;
    providerRevision += 1;
    if (field === providerFields.baseUrl) $('api-key').value = '';
    if (field === providerFields.baseUrl || field === $('api-key')) {
      providerQueryRevision += 1;
      $('provider-model-options').hidden = true;
      $('provider-model-options').replaceChildren();
      showModelQueryFeedback('');
      renderProviderKeyHint();
    }
  });
}

$('project-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('project-name').value.trim();
  const path = $('project-path').value;
  if (await mutate($('project-add'), '/api/projects/add', { name, path }, '项目已授权。')) {
    if (name === $('project-name').value.trim() && path === $('project-path').value) $('project-form').reset();
  }
});
$('agent-cancel').addEventListener('click', () => {
  const current = state?.agentTask;
  if (current?.status === 'running') mutate($('agent-cancel'), '/api/agent/cancel', { id: current.id }, '已请求取消。已写入的文件会保留。');
});

$('query-models').addEventListener('click', () => {
  const address = providerFields.baseUrl;
  const key = $('api-key');
  if (!address.reportValidity() || !key.reportValidity()) return;
  const revision = providerQueryRevision;
  const options = $('provider-model-options');
  task($('query-models'), async () => {
    options.hidden = true;
    showModelQueryFeedback('正在查询模型…');
    try {
      const { models } = await api('/api/models', { baseUrl: address.value.trim(), key: key.value.trim() });
      if (revision !== providerQueryRevision) return;
      options.replaceChildren(new Option('选择查询到的模型', ''), ...models.map((model) => new Option(model, model)));
      options.value = models.includes(providerFields.model.value) ? providerFields.model.value : '';
      options.hidden = !models.length;
      showModelQueryFeedback(models.length ? `服务商返回 ${models.length} 个模型。保存后可到「角色」试聊，确认模型能否生成回复。` : '服务商返回空列表。可以直接填写模型 ID。');
    } catch (error) {
      if (revision === providerQueryRevision) showModelQueryFeedback(error.message, 'error');
    }
  });
});

$('provider-model-options').addEventListener('change', (event) => {
  if (!event.target.value) return;
  providerFields.model.value = event.target.value;
  providerDirty = true;
  providerRevision += 1;
});

$('provider-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const provider = Object.fromEntries(Object.entries(providerFields).map(([key, field]) => [key, field.value.trim()]));
  provider.key = $('api-key').value.trim();
  const revision = providerRevision;
  task($('save-provider'), async () => {
    await api('/api/provider', provider);
    if (revision === providerRevision) {
      providerDirty = false;
      $('api-key').value = '';
    }
    await refresh(true);
  }, '服务商已保存');
});
$('bind-start').addEventListener('click', () => mutate($('bind-start'), '/api/bind/start', {}));
$('bind-cancel').addEventListener('click', () => mutate($('bind-cancel'), '/api/bind/cancel', {}));
$('pin-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const pin = $('binding-pin').value.trim();
  if (pin && await mutate(event.submitter, '/api/bind/pin', { pin })) $('binding-pin').value = '';
});
$('clear-history').addEventListener('click', async () => {
  if (await confirmAction({ title: '清空本机聊天历史？', text: '这会删除面板保存的对话和近期上下文。微信内的聊天和手动记忆仍可在各自的入口管理。', label: '清空历史', danger: true })) {
    await task($('clear-history'), async () => {
      await api('/api/history/clear', {});
      olderMessages.clear();
      noEarlierThan = undefined;
      await refresh(true);
      renderConversation();
    }, '本机聊天历史已清空。');
  }
});
$('stop-service').addEventListener('click', async () => {
  if (await confirmAction({ title: '停止陪聊？', text: '程序会停止接收和回复微信消息。', label: '停止运行' })) {
    await task($('stop-service'), async () => {
      await api('/api/stop', {});
      stopped = true;
      clearInterval(refreshTimer);
      renderControls();
    });
  }
});

setView(location.hash.slice(1), false);
const refreshTimer = window.setInterval(refresh, 1050);
refresh();
