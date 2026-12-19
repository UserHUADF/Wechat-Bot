import { isProjectCommand as isProjectText } from './project-commands.mjs';
import { lineDiff } from './line-diff.mjs';

const $ = (id) => document.getElementById(id);
const pageTitles = { chat: 'ClawBot 私聊', projects: '项目助手', role: '陪聊角色', memory: '长期记忆', settings: '接入设置' };
const agentLabels = {
  running: '执行中', cancelling: '正在取消', finished: '已结束',
  failed: '失败', cancelled: '已取消', interrupted: '已中断',
  queued: '排队中', review: '等待确认', discarded: '已放弃', restored: '已恢复',
};
const agentModes = {
  草稿: ['生成草稿', '在临时副本试改。确认应用后才会写入项目。'],
  计划: ['制定计划', '只读查看项目，列出实现和验证步骤。'],
  诊断: ['开始诊断', '只读分析项目，不写文件、不运行测试。'],
  测试: ['运行测试', '仅在 Mac 的只读副本运行 Node 内置测试，不调用模型。'],
  任务: ['直接执行', '立即修改原项目，取消时保留已写入的文件。'],
  排队: ['排队执行', '轮到时直接修改原项目。最多等待 10 分钟。'],
};
const socialLabels = {
  disabled: '已关闭', connecting: '连接中', online: '已连接', paused: '已暂停',
  disconnected: '已断开', error: '连接失败',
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
const memoryCategoryLabels = { address: '称呼', preference: '偏好', boundary: '沟通边界', habit: '长期习惯', goal: '长期目标' };
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const calendar = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
const svgNS = 'http://www.w3.org/2000/svg';
const narrowLayout = matchMedia('(max-width: 820px)');
const detailDialog = $('detail-dialog');
const roleFields = {
  name: $('role-name'),
  identity: $('role-identity'),
  tone: $('role-tone'),
  traits: $('role-traits'),
};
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
let editingRoleId;
let roleDirty = false;
let roleBusy = false;
let rolePresetSignature;
let providerDirty = false;
let providerRevision = 0;
let providerQueryRevision = 0;
let socialDirty = false;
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
  const signal = AbortSignal.timeout(body === undefined ? 10000 : 75000);
  const options = { headers: { Accept: 'application/json' }, cache: 'no-store', signal };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let response, result;
  try {
    response = await fetch(path, options);
    result = await response.json();
  } catch {
    if (signal.aborted) throw new Error('本机请求超时，请先核对状态再重试。');
    throw new Error('无法连接本机陪聊程序。');
  }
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
  const hubOnly = connectionState !== 'online' && state?.social?.status === 'online';
  const active = state && (state.mode === 'demo' || ((connectionState === 'online' || hubOnly) && state.apiConfigured));
  let mode = '等待就绪';
  let modeState = 'waiting';
  if (stopped) {
    mode = '已停止';
    modeState = 'stopped';
  } else if (paused) {
    mode = '已暂停回复';
    modeState = 'paused';
  } else if (active && online) {
    mode = state.agentTask?.status === 'running' ? '任务执行中' : hubOnly ? 'Hub 回复中' : '自动回复中';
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
  renderRoleControls();
  renderAutoMemoryControl();
  for (const id of ['query-models', 'save-provider', 'project-add', 'detail-cancel']) {
    $(id).disabled = !state || !online || stopped || $(id).dataset.busy === 'true';
  }
  const socialBusy = $('social-save').dataset.busy || $('social-disable').dataset.busy;
  $('social-save').disabled = $('social-disable').disabled = !online || stopped || Boolean(socialBusy);
  const cancel = $('agent-cancel');
  if (cancel) cancel.disabled = !online || stopped || cancel.dataset.busy === 'true';
  updateComposer();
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
  return message.text === '[项目附件]' || isProjectText(message.text);
}

function agentTasks() {
  return state?.agentTasks ?? (state?.agentTask ? [state.agentTask] : []);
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
  const current = state.agentTask;
  const live = current?.id === message.id && ['running', 'cancelling'].includes(current.status);
  const pending = live ? `#${current.id} · ${current.progress || agentLabels[current.status]}` : statusLabels[message.status];
  const messageText = outgoing ? message.reply || pending || '等待回复' : message.text;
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
  const linked = message && agentTasks().find((item) => item.id === message.id);
  const signature = JSON.stringify([message, linked]);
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
  $('detail-task').hidden = !linked;
  if (linked) {
    $('detail-progress').textContent = `#${linked.id} · ${linked.project} · ${agentLabels[linked.status]}\n${linked.progress || ''}`;
    $('detail-cancel').hidden = !['running', 'queued'].includes(linked.status) || state.mode === 'demo';
  }
  $('detail-tone-row').hidden = !message.roleTone;
  $('detail-tone').textContent = message.roleTone || '';
  $('detail-traits-row').hidden = !message.roleTraits;
  $('detail-traits').textContent = message.roleTraits || '';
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
  const signature = JSON.stringify([messages, state?.agentTask?.id, state?.agentTask?.status, state?.agentTask?.progress]);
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

function renderRoleControls() {
  const writable = Boolean(state?.rolePresets) && online && !stopped && !roleBusy;
  $('role-add').disabled = !writable;
  $('role-save').disabled = !writable;
  for (const control of $('role-preset-list').querySelectorAll('button')) {
    control.disabled = roleBusy || (!writable && control.hasAttribute('data-role-use'));
  }
}

async function updateRoles(control, action, successText) {
  if (roleBusy) return false;
  roleBusy = true;
  renderRoleControls();
  try {
    return await task(control, async () => {
      await action();
      await refresh(true);
    }, successText);
  } finally {
    roleBusy = false;
    renderRoleControls();
  }
}

async function editRole(id) {
  if (id !== editingRoleId) {
    if (roleDirty && !await confirmAction({
      title: '放弃当前修改？', text: '打开另一个角色会清空尚未保存的内容。', label: '放弃修改',
    })) return;
    editingRoleId = id;
    roleDirty = false;
    $('test-answer').hidden = true;
    renderRole();
  }
  roleFields.name.focus();
}

function renderRole() {
  if (!state?.rolePresets) return;
  const { rolePresets, activeRoleId } = state;
  if (editingRoleId === undefined) editingRoleId = activeRoleId;
  const preset = rolePresets.find((item) => item.id === editingRoleId);
  if (!roleDirty) {
    for (const [key, field] of Object.entries(roleFields)) {
      const value = preset?.[key] ?? '';
      if (field.value !== value) field.value = value;
    }
  }
  const hint = roleDirty ? '修改待保存。' : editingRoleId === activeRoleId
    ? '此角色用于接下来的微信回复。' : '保存后，可在预设中点「使用」。';
  if ($('role-save-state').textContent !== hint) $('role-save-state').textContent = hint;

  const signature = JSON.stringify([activeRoleId, editingRoleId, rolePresets.map(({ id, name, identity }) => [id, name, identity])]);
  if (signature === rolePresetSignature) return;
  rolePresetSignature = signature;
  const cards = rolePresets.map(({ id, name, identity }) => {
    const card = node('li', 'role-preset');
    const active = id === activeRoleId;
    card.dataset.active = active;
    const top = node('div', 'role-preset-top');
    top.append(node('strong', '', name));
    if (active) {
      const tag = node('span', 'status-pill');
      setStatus(tag, '当前使用', 'online');
      top.append(tag);
    }
    const actions = node('div', 'role-preset-actions');
    const edit = button('编辑', 'button-undecorated');
    edit.setAttribute('aria-label', `编辑 ${name}`);
    edit.setAttribute('aria-pressed', String(id === editingRoleId));
    edit.dataset.roleEdit = id;
    edit.addEventListener('click', () => editRole(id));
    actions.append(edit);
    if (!active) {
      const use = button('使用');
      use.setAttribute('aria-label', `使用 ${name}`);
      use.dataset.roleUse = '';
      use.addEventListener('click', async () => {
        const focused = document.activeElement === use;
        const changed = await updateRoles(use, async () => {
          await api('/api/roles/activate', { id });
          if (!roleDirty && editingRoleId !== null && editingRoleId !== id) {
            editingRoleId = id;
            $('test-answer').hidden = true;
          }
        }, '已切换角色');
        if (changed && focused && activeView === 'role' && document.activeElement === document.body) {
          [...$('role-preset-list').querySelectorAll('[data-role-edit]')]
            .find((control) => control.dataset.roleEdit === id)?.focus({ preventScroll: true });
        }
      });
      actions.append(use);
    }
    const info = node('div');
    info.append(top, node('p', '', identity));
    card.append(info, actions);
    return card;
  });
  $('role-preset-list').replaceChildren(...cards);
  renderRoleControls();
}

function renderAutoMemoryControl() {
  const available = typeof state?.autoMemoryEnabled === 'boolean';
  const enabled = state?.autoMemoryEnabled === true;
  const control = $('auto-memory-switch');
  const label = enabled ? '已开启' : '已关闭';
  $('auto-memory-panel').hidden = !available;
  control.disabled = !available || !online || stopped || control.dataset.busy === 'true';
  control.setAttribute('aria-checked', String(enabled));
  if ($('auto-memory-status').textContent !== label) $('auto-memory-status').textContent = label;
}

function memoryMeta(memory) {
  const automatic = memory.source === 'automatic';
  const source = node('span', 'status-pill', automatic ? '自动记录' : '手动添加');
  if (automatic) source.dataset.state = 'online';
  const category = automatic && Object.hasOwn(memoryCategoryLabels, memory.category) ? memoryCategoryLabels[memory.category] : '';
  const used = memory.enabled ? '用于回复' : '已停用';
  const meta = node('div', 'memory-item-meta memory-meta');
  meta.append(source, node('span', '', [category, used, dateLabel(memory.createdAt)].filter(Boolean).join(' · ')));
  return meta;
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
  form.append(memoryMeta(memory), input, actions);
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
  const list = $('memory-list');
  const focusedEditor = list.querySelector('.memory-edit textarea:focus');
  let editInput;
  for (const memory of memories) {
    const row = node('article', 'memory-item');
    if (memory.id === editingMemoryId) {
      editInput = editMemory(memory, row);
      fragment.append(row);
      continue;
    }
    const main = node('div', 'memory-item-main');
    main.append(node('p', '', memory.text), memoryMeta(memory));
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
  list.replaceChildren(fragment);
  if (editInput && focusedEditor) {
    editInput.focus({ preventScroll: true });
    editInput.setSelectionRange(focusedEditor.selectionStart, focusedEditor.selectionEnd, focusedEditor.selectionDirection);
  } else if (focusEdit) {
    editInput?.focus();
  }
}

function updateComposer() {
  const mode = $('agent-mode').value;
  const submit = $('agent-start');
  const testing = mode === '测试';
  const busy = ['running', 'cancelling'].includes(state?.agentTask?.status);
  const queued = agentTasks().filter((item) => item.status === 'queued').length;
  const blocked = state?.paused ? '请先恢复回复。' : !testing && !state?.apiConfigured ? '请先配置模型。' :
    busy && mode !== '排队' ? '已有任务执行中，可选排队执行或等待结束。' :
    queued >= 5 ? '队列已满，请稍候。' : '';
  setStatus($('agent-capacity'), state?.paused ? '已暂停' : busy ? `执行中 · 排队 ${queued}/5` : '空闲', state?.paused ? 'paused' : busy ? 'running' : 'idle');
  $('agent-prompt-field').hidden = testing;
  $('agent-prompt').disabled = testing;
  $('agent-mode-hint').textContent = blocked || agentModes[mode][1];
  submit.textContent = agentModes[mode][0];
  submit.disabled = !online || stopped || Boolean(blocked) || submit.dataset.busy === 'true';
}

function renderProjects() {
  const demo = state.mode === 'demo';
  const projects = state.projects || [];
  $('project-setup').hidden = demo || (state.connection.status === 'online' && state.apiConfigured);
  const signature = JSON.stringify([projects, demo]);
  if (signature === projectSignature) return;
  projectSignature = signature;
  $('project-form').hidden = demo;
  $('agent-compose').hidden = demo || !projects.length;
  const selector = $('agent-project');
  const selected = selector.value;
  selector.replaceChildren(...projects.map(({ name }) => new Option(name, name)));
  if (projects.some((item) => item.name === selected)) selector.value = selected;
  const rulesDialog = $('rules-dialog');
  if (rulesDialog.open && !projects.some((item) => item.name === rulesDialog.dataset.name)) rulesDialog.close();
  $('project-demo').hidden = !demo;
  $('project-count').textContent = projects.length ? `${projects.length} 个` : '';
  $('project-empty').hidden = Boolean(projects.length);
  $('project-example').textContent = `/草稿 ${projects[0]?.name || '官网'} 新建一个带倒计时的活动页面`;
  const list = document.createDocumentFragment();
  for (const { name, path, rules } of projects) {
    const row = node('article', 'memory-item');
    const main = node('div', 'memory-item-main');
    main.append(node('strong', '', name), node('div', 'memory-item-meta', path));
    if (rules) main.append(node('p', 'agent-note', rules));
    const edit = button('项目约定', 'button-undecorated');
    edit.addEventListener('click', () => {
      rulesDialog.dataset.name = name;
      $('rules-title').textContent = '项目约定 · ' + name;
      $('rules-content').value = rules || '';
      rulesDialog.showModal();
    });
    const remove = button('解除授权', 'button-undecorated button-danger');
    remove.setAttribute('aria-label', `解除「${name}」的授权`);
    remove.addEventListener('click', async () => {
      if (await confirmAction({ title: '解除项目授权？', text: `微信将无法再对「${name}」发起任务。此项目的任务记录将清除，目录和文件会保留。`, label: '解除授权', danger: true })) {
        await mutate(remove, '/api/projects/remove', { name }, '项目授权已解除。');
      }
    });
    const actions = node('div', 'memory-item-actions');
    actions.append(edit, remove);
    row.append(main, actions);
    list.append(row);
  }
  $('project-list').replaceChildren(list);
}

function cancelAgentTask(control, id) {
  const current = agentTasks().find((item) => item.id === id);
  if (['running', 'queued'].includes(current?.status) && state.mode !== 'demo') {
    mutate(control, '/api/agent/cancel', { id }, current.status === 'queued' ? '已退出队列。' : '已请求取消。已写入的文件会保留。');
  }
}

function filterAgentTasks() {
  const query = $('agent-search').value.trim().toLowerCase();
  const filter = $('agent-filter').value;
  const rows = $('agent-list').children;
  let count = 0;
  for (const row of rows) {
    const visible = !filter || (filter === 'active' ? ['queued', 'running', 'cancelling'].includes(row.dataset.status) :
      filter === 'failed' ? ['failed', 'interrupted', 'cancelled'].includes(row.dataset.status) : row.dataset.status === filter);
    row.hidden = !visible || (/^#\d+$/.test(query) ? query !== '#' + row.dataset.id : !row.textContent.toLowerCase().includes(query));
    if (!row.hidden) count++;
  }
  $('agent-count').textContent = query || filter ? `${count} / ${rows.length}` : `${count} 条`;
  $('agent-no-match').hidden = count > 0;
}

function reviewButtons(item, container) {
  const decisions = item.status === 'review' ?
    [['apply', '应用草稿', '将全部草稿文件写入原项目。发现文件冲突时会停止。'],
      ['discard', '放弃草稿', '将清除此草稿，原项目保持不变。']] :
    item.canRestore ? [['restore', '恢复修改', '恢复被编辑文件的原内容。新增文件将保留。发现后续修改时会停止。']] : [];
  for (const [action, label, text] of decisions) {
    const control = button(label, action === 'apply' ? 'button-primary' : 'button-secondary');
    control.addEventListener('click', async () => {
      if (!await confirmAction({ title: `${label} · ${item.project}？`, text, label, danger: action !== 'apply' })) return;
      if ($('diff-dialog').open) $('diff-dialog').close();
      await task(control, async () => {
        const { result } = await api('/api/agent/review', { id: item.id, action });
        await refresh(true);
        notify(result.split('\n')[0]);
      });
    });
    container.append(control);
  }
}

function showDiff(control, item) {
  task(control, async () => {
    const { files } = await api('/api/agent/diff', { id: item.id });
    if (!agentTasks().some((v) => v.id === item.id && v.hasDiff && v.status === item.status)) return;
    const dialog = $('diff-dialog');
    const select = $('diff-file');
    dialog.dataset.task = String(item.id);
    dialog.dataset.status = item.status;
    $('diff-title').textContent = `文件差异 · ${item.project} · #${item.id}`;
    select.replaceChildren(...files.map((file, i) =>
      new Option(`${i + 1}/${files.length} · ${file.before === null ? '新增' : '修改'} · ${file.path}`, String(i))));
    const display = () => {
      const file = files[select.selectedIndex];
      const diff = lineDiff(file.before, file.after);
      $('diff-info').textContent = (file.before === null ? '新增文件' : '红色标记原文，绿色标记新内容') +
        (diff.coarse ? ' · 差异较大，按区段标记' : '') + ' · 显示任务时的版本';
      for (const side of ['before', 'after']) {
        const pre = $('diff-' + side);
        pre.replaceChildren(...diff[side].map(({ text, changed }) => node(changed ? 'mark' : 'span', '', text)));
        if (!pre.childNodes.length) pre.textContent = file[side] === null ? '（原文件不存在）' : '（空文件）';
        pre.scrollTop = Math.max(0, (pre.querySelector('mark')?.offsetTop || 0) - 64);
        pre.scrollLeft = 0;
      }
    };
    $('diff-actions').replaceChildren();
    reviewButtons(item, $('diff-actions'));
    select.onchange = display;
    dialog.showModal();
    display();
  });
}

function renderAgentTask() {
  const records = agentTasks();
  const dialog = $('diff-dialog');
  if (dialog.open && !records.some((v) => v.id === Number(dialog.dataset.task) && v.hasDiff &&
      v.status === dialog.dataset.status)) dialog.close();
  const signature = JSON.stringify([records, state.mode]);
  if (signature === agentSignature) return;
  agentSignature = signature;
  $('agent-empty').hidden = records.length > 0;
  $('agent-task').hidden = !records.length;
  if (!records.length) $('agent-search').value = '';
  const list = $('agent-list');
  const focused = list.contains(document.activeElement) ? document.activeElement.closest('details')?.id : null;
  const cancelFocused = document.activeElement?.id === 'agent-cancel';
  const rows = records.map((item, index) => {
    const row = node('details', 'agent-row');
    row.id = 'task-' + item.id;
    row.dataset.id = item.id;
    row.dataset.status = item.status;
    row.open = $(row.id)?.open ?? index === 0;
    const summary = node('summary');
    const status = node('span', 'status-pill');
    setStatus(status, agentLabels[item.status], item.status);
    const mode = item.planOnly ? '只读计划' : item.testOnly ? '隔离测试' : item.readOnly ? '只读诊断' : item.draft ? '草稿' : '';
    const title = [`#${item.id}`, item.project, item.local && '本机', mode, item.previousId && '续自 #' + item.previousId].filter(Boolean).join(' · ');
    summary.append(status, node('strong', '', title), node('span', 'agent-excerpt', item.request));
    const request = node('p', 'agent-request', item.request);
    const time = item.updatedAt || item.requestedAt;
    const progress = node('p', 'hint', [dateLabel(time) + ' ' + timeLabel(time), item.progress,
      item.requests && `模型请求 ${item.requests} 次`, item.result && item.startedAt && displayLatency((item.endedAt || time) - item.startedAt)].filter(Boolean).join(' · '));
    const result = node('div', 'trial-reply', item.result);
    result.hidden = !item.result;
    row.append(summary, request, progress);
    if (item.plan?.steps?.length) {
      const plan = node('ol', 'agent-plan');
      item.plan.steps.forEach((step, i) => plan.append(node('li', i < item.plan.completed ? 'done' : '', (i < item.plan.completed ? '✓ ' : '') + step)));
      row.append(plan);
    }
    if (item.trace?.length) {
      const trace = node('details', 'agent-trace');
      trace.open = $(row.id)?.querySelector('.agent-trace')?.open || false;
      trace.append(node('summary', '', `执行记录 · ${item.trace.length}`));
      for (const event of item.trace) trace.append(node('p', 'hint', timeLabel(event.at) + '　' + event.label));
      row.append(trace);
    }
    if (!index) {
      status.id = 'agent-status';
      request.id = 'agent-request';
      progress.id = 'agent-progress';
      result.id = 'agent-result';
      const cancel = button('取消任务', 'button-secondary button-danger');
      cancel.id = 'agent-cancel';
      cancel.hidden = item.status !== 'running' || state.mode === 'demo';
      cancel.addEventListener('click', () => cancelAgentTask(cancel, item.id));
      row.append(cancel);
    }
    if (item.status === 'queued') {
      const remove = button('退出队列', 'button-secondary button-danger');
      remove.addEventListener('click', () => cancelAgentTask(remove, item.id));
      row.append(remove);
    }
    if (item.changes?.length) row.append(node('p', 'agent-note', '涉及文件 · ' + item.changes.join('、')));
    if (item.testResult) row.append(node('p', 'agent-note', '检查 · ' + item.testResult));
    row.append(result);
    if (item.hasDiff && state.mode !== 'demo') {
      const actions = node('div', 'settings-actions');
      const diff = button('查看差异');
      diff.addEventListener('click', () => showDiff(diff, item));
      actions.append(diff);
      reviewButtons(item, actions);
      row.append(actions);
    }
    if (item.artifacts?.length) {
      row.append(node('strong', 'agent-note', '可在微信取回的文件'));
      item.artifacts.forEach(({ name, size }, i) => {
        row.append(node('p', 'agent-note', `/取件 ${item.id} ${i + 1}　${name}（${size.toLocaleString()} 字节）`));
      });
    }
    return row;
  });
  list.replaceChildren(...rows);
  filterAgentTasks();
  if (focused) {
    const cancel = cancelFocused && $(focused)?.querySelector('button:not([hidden])');
    (cancel || $(focused)?.querySelector('summary'))?.focus({ preventScroll: true });
  }
}

function renderSocial() {
  const { social } = state;
  $('social-panel').hidden = state.mode === 'demo' || !social;
  if ($('social-panel').hidden) return;
  setStatus($('social-status'), socialLabels[social.status] || '已关闭', social.status === 'error' ? 'failed' : social.status);
  $('social-error').hidden = !social.error;
  $('social-error').textContent = social.error || '';
  $('social-disable').hidden = !social.enabled;
  $('social-save').textContent = social.enabled ? '保存配置' : '保存并启用';
  if (!socialDirty) {
    $('social-endpoint').value = social.endpoint;
    $('social-account').value = social.accountId;
    $('social-groups').value = social.groups.join('\n');
    $('social-friends').value = social.friends.join('\n');
  }
  const reuse = social.tokenConfigured && $('social-endpoint').value.trim() === social.endpoint &&
    $('social-account').value.trim() === social.accountId;
  $('social-token').required = !reuse;
  $('social-token').placeholder = reuse ? '已保存，留空沿用现有口令' : '请输入本机 Hub 口令';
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
      renderSocial();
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
    title: '暂停回复并停止当前任务？', text: '排队任务也会取消。已写入的文件会保留，恢复回复后任务不会自动继续。', label: '暂停并停止任务',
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

$('role-add').addEventListener('click', () => editRole(null));
for (const field of Object.values(roleFields)) {
  field.addEventListener('input', () => {
    if (roleDirty) return;
    roleDirty = true;
    $('role-save-state').textContent = '修改待保存。';
  });
}

function readRole() {
  return Object.fromEntries(Object.entries(roleFields).map(([key, field]) => [key, field.value.trim()]));
}

$('role-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const role = readRole();
  if (!role.name || !role.identity || !role.tone) { notify('请填写预设名称、角色身份和语气。', 'error'); return; }
  updateRoles(event.submitter, async () => {
    const result = await api('/api/roles/save', { ...role, id: editingRoleId ?? undefined });
    editingRoleId = result.id;
    roleDirty = JSON.stringify(readRole()) !== JSON.stringify(role);
  }, '角色已保存');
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
$('auto-memory-switch').addEventListener('click', async (event) => {
  const control = event.currentTarget;
  const focused = document.activeElement === control;
  const enabled = !state.autoMemoryEnabled;
  await mutate(control, '/api/memory/auto', { enabled }, enabled ? '自动记忆已开启' : '自动记忆已关闭');
  if (focused && activeView === 'memory' && !control.disabled && document.activeElement === document.body) {
    control.focus({ preventScroll: true });
  }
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
  const rules = $('project-rules').value;
  if (await mutate($('project-add'), '/api/projects/add', { name, path, ...(rules && { rules }) }, '项目已授权。')) {
    if (name === $('project-name').value.trim() && path === $('project-path').value && rules === $('project-rules').value) $('project-form').reset();
    $('agent-project').value = name;
  }
});
$('agent-mode').addEventListener('change', updateComposer);
$('agent-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if ($('agent-start').disabled) return;
  const mode = $('agent-mode').value;
  const name = $('agent-project').value;
  const request = mode === '测试' ? '' : $('agent-prompt').value;
  if (['任务', '排队'].includes(mode) && !await confirmAction({
    title: '直接修改「' + name + '」？', text: agentModes[mode][1], label: agentModes[mode][0],
  })) return;
  await task($('agent-start'), async () => {
    const { id } = await api('/api/agent/start', { mode, name, request });
    if (request === $('agent-prompt').value) $('agent-prompt').value = '';
    $('agent-search').value = '';
    $('agent-filter').value = '';
    await refresh(true);
    filterAgentTasks();
    const row = $('task-' + id);
    if (row) {
      row.open = true;
      row.scrollIntoView({ block: 'nearest' });
    }
    notify('已在本机提交任务 #' + id);
  });
});
$('rules-cancel').addEventListener('click', () => $('rules-dialog').close());
$('rules-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('rules-dialog').dataset.name;
  const rules = $('rules-content').value;
  $('rules-dialog').close();
  if (!await mutate($('rules-save'), '/api/projects/rules', { name, rules }, '项目约定已保存。')) {
    if (state.projects.some((item) => item.name === name)) $('rules-dialog').showModal();
  }
});
$('diff-close').addEventListener('click', () => $('diff-dialog').close());
$('diff-dialog').addEventListener('close', () => {
  $('diff-file').onchange = null;
  for (const id of ['diff-file', 'diff-before', 'diff-after', 'diff-actions']) $(id).replaceChildren();
});
$('agent-search').addEventListener('input', filterAgentTasks);
$('agent-filter').addEventListener('change', filterAgentTasks);
$('detail-cancel').addEventListener('click', () => cancelAgentTask($('detail-cancel'), selectedId));
$('detail-project').addEventListener('click', () => {
  const row = $('task-' + selectedId);
  if (!row) return;
  setView('projects');
  $('agent-search').value = '';
  $('agent-filter').value = '';
  filterAgentTasks();
  row.open = true;
  row.querySelector('summary').focus();
  row.scrollIntoView({ block: 'start' });
});

$('social-form').addEventListener('input', (event) => {
  socialDirty = true;
  if (['social-endpoint', 'social-account'].includes(event.target.id)) $('social-token').value = '';
  renderSocial();
});
$('social-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!state.social || state.mode === 'demo') return;
  const lines = (id) => $(id).value.split('\n').map((line) => line.trim()).filter(Boolean);
  const settings = {
    enabled: true, endpoint: $('social-endpoint').value.trim(), accountId: $('social-account').value.trim(),
    token: $('social-token').value.trim(), groups: lines('social-groups'), friends: lines('social-friends'),
  };
  if (!settings.groups.length && !settings.friends.length) return notify('请至少填写一个允许回复的群或好友。', 'error');
  saveSocial($('social-save'), settings);
});
$('social-disable').addEventListener('click', () => saveSocial($('social-disable'), { enabled: false }));

function saveSocial(control, settings) {
  if (state.mode === 'demo' || control.disabled) return;
  task(control, async () => {
    renderControls();
    const fields = $('social-form').querySelectorAll('input, textarea');
    for (const field of fields) field.disabled = true;
    try {
      await api('/api/social', settings);
      socialDirty = false;
      $('social-token').value = '';
      await refresh(true);
    } finally {
      for (const field of fields) field.disabled = false;
    }
  }, settings.enabled ? '配置已保存。' : '已关闭群聊与好友回复。');
}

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
  if (await confirmAction({ title: '清空本机聊天历史？', text: '这会删除面板保存的对话、近期上下文和项目任务记录。已保存的记忆可在「长期记忆」单独管理。', label: '清空历史', danger: true })) {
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
