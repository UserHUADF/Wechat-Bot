import { createHash } from 'node:crypto';
import { registerProject } from './project-files.mjs';
import { runProjectTask } from './project-agent.mjs';
import { createInbox, describe, loadInput, prepareDelivery, taskTitle, withReport } from './project-delivery.mjs';

function conflict(message) {
  return Object.assign(new Error(message), { status: 409 });
}

const missing = '没有找到这个任务或项目已撤权。发送「/历史」查看最近任务。';
const stale = '消息缺少有效编号或已过期，请重新发送。';

export function createProjectService(store, dataDir) {
  let owner;
  let projects = [];
  let task = null;
  let history = [];
  let controller;
  let transfer;
  const inbox = createInbox();
  let resumedAt = Number(store.get('agent-resumed') ?? 0);

  function saveTask(next) {
    task = next && { ...next, updatedAt: Date.now() };
    store.set('agent-task', JSON.stringify(task));
  }

  function saveHistory(items) {
    history = items.slice(0, 49);
    store.set('agent-history', JSON.stringify(history));
  }

  function tasks() {
    return task ? [task, ...history] : history;
  }

  function bind(account) {
    inbox.clear();
    owner = createHash('sha256').update(JSON.stringify([account.ownerId, account.token])).digest('hex');
    const changed = owner !== store.get('agent-owner');
    if (changed) {
      projects = [];
      store.set('agent-projects', '[]');
      saveHistory([]);
      saveTask(null);
      store.set('agent-owner', owner);
    } else {
      projects = JSON.parse(store.get('agent-projects') ?? '[]');
      task = JSON.parse(store.get('agent-task') ?? 'null');
      history = JSON.parse(store.get('agent-history') ?? '[]').filter((item) => item.id !== task?.id);
      if (['running', 'cancelling'].includes(task?.status)) {
        saveTask({ ...task, status: 'interrupted', result: '上次退出时任务未结束，请检查项目文件。不会自动重跑。' });
      }
      if (task?.result && !task.artifacts) saveTask(withReport(task));
    }
    return changed;
  }

  function cancel() {
    if (!controller || controller.signal.aborted) return;
    saveTask({ ...task, status: 'cancelling', progress: '正在停止任务' });
    controller.abort();
  }

  async function command({ id, entry, transport }, acknowledge, ask, deliver) {
    const text = entry.text.replace(/^／/, '/');
    const created = Number(entry.message.create_time_ms);
    const fresh = entry.stableId && Number.isSafeInteger(created) && created >= resumedAt &&
      created <= Date.now() + 60000 && created >= Date.now() - 10 * 60000;
    if (entry.attachments?.length) return fresh ? inbox.receive(id, entry.attachments) : stale;
    if (text === '/项目') {
      return projects.length ? '已授权项目：' + projects.map((p) => p.name).join('、') + '\n发送「/任务 项目名 需求」开始。也可先发截图，再用「/诊断 项目名 #附件号 问题」。' :
        '请先在电脑的「项目」页登记项目名和目录。';
    }
    const find = (number) => tasks().find((item) => item.id === Number(number));
    const list = text.match(/^\/历史(?:\s+(\S+))?$/);
    if (list) {
      const recent = tasks().filter((item) => !list[1] || item.project === list[1]).slice(0, 10);
      return recent.length ? recent.map((item) => taskTitle(item) + ' ' + item.request.slice(0, 60)).join('\n') +
        '\n发「/结果 编号」查看详情或「/继续 编号 要求」续做。' : '暂无匹配的任务。';
    }
    const query = text.match(/^\/(?:状态|结果)(?:\s+#?(\d+))?$/);
    if (query) {
      if (!query[1]) return describe(tasks()[0]);
      const result = find(query[1]);
      return result ? describe(result) : missing;
    }
    const stop = text.match(/^\/取消(?:\s+#?(\d+))?$/);
    if (stop) {
      if (!fresh || !controller || (stop[1] && Number(stop[1]) !== task.id) || created < task.requestedAt) {
        return '没有匹配的运行中任务。发送「/状态」查看最近任务。';
      }
      cancel();
      return describe(task);
    }
    const pickup = text.match(/^\/取件\s+#?(\d+)\s+(\d+)$/) || text.match(/^\/预览\s+#?(\d+)$/);
    if (pickup) {
      const target = find(pickup[1]);
      if (!target) return missing;
      if (!fresh || created < target.requestedAt) return stale;
      if (!target.result) return '任务尚未结束，请稍后再取。';
      if (transfer) return '上一次取件或预览还在处理中，请稍后再试。';
      const project = projects.find((item) => item.name === target.project);
      transfer = new AbortController();
      const { signal } = transfer;
      try {
        let output;
        try {
          output = await prepareDelivery(project, target, pickup[2] && Number(pickup[2]), signal);
        } catch {
          return pickup[2] ? '取件失败，请检查项目目录和原文件是否仍可访问。' :
            '无法生成预览，请检查任务中的 HTML 或项目根目录的 index.html。仅支持静态页面。';
        }
        if (typeof output === 'string') return output;
        if (!signal.aborted) await deliver(output, signal);
        return;
      } finally {
        transfer = undefined;
      }
    }
    const follow = text.match(/^\/继续\s+#?(\d+)(?:\s+([\s\S]+))?$/);
    const match = text.match(/^\/(任务|诊断)\s+(\S+)\s+([\s\S]+)$/);
    if (!match && !follow) return '可用指令：/项目、/任务 项目名 需求、/诊断 项目名 问题、/状态、/取消、/历史、/结果 编号、/继续 编号 要求、/取件 编号 序号、/预览 编号。';
    const prior = follow && find(follow[1]);
    if (follow && !prior) return missing;
    if (prior?.readOnly && !follow[2]) return '诊断不会自动修改。请在「/继续 任务号」后写明确认执行的要求。';
    const name = prior ? prior.project : match[2];
    const request = prior ? follow[2] || '继续上次未完成的任务，先复核当前进度。' : match[3];
    const readOnly = match?.[1] === '诊断';
    const project = projects.find((p) => p.name === name);
    if (!project) return '这个项目未授权。发送「/项目」查看项目名，或在电脑上登记目录。';
    if (!ask) return '请先在电脑的「接入设置」配置模型服务商。';
    if (controller) return `任务 #${task.id} 仍在处理。本次未启动，请稍后重新发送。可用「/状态」或「/取消」。`;
    if (request.length > 4000) return '任务描述请控制在 4000 字符以内。';
    if (!fresh || created < project.since || (prior && created < prior.requestedAt)) return stale;

    const selection = request.match(/^#(\d+)(?:\s+([\s\S]+))?$/);
    const media = selection && inbox.select(Number(selection[1]), project, !selection[2] && !readOnly);
    if (selection && media === null) return '请在附件编号后写明任务要求，或先用「/诊断 项目名 #附件号」。';
    if (selection && !media) return '附件不可用、已过期或已用于其他项目，请重新发送。';
    const instruction = media ? selection[2] || (media.type === 3 ? '使用选定语音转写的需求。' : '分析附件中的问题并给出建议。') : request;

    controller = new AbortController();
    const { signal } = controller;
    try {
      saveHistory(tasks());
      saveTask({ id, project: name, request, readOnly, previousId: prior?.id, requestedAt: created,
        startedAt: Date.now(), progress: media ? '正在准备附件' : '正在查看项目', status: 'running', result: null });
      await acknowledge(`已接收任务 #${id} · ${name}${readOnly ? '（只读诊断）' : ''}。发送「/状态」查看进度，或「/取消 ${id}」停止。`, signal);
      let attachment;
      if (media && !signal.aborted) {
        try {
          attachment = await loadInput(media, transport, signal);
        } catch (error) {
          if (!signal.aborted) {
            saveTask(withReport({ ...task, status: 'failed', progress: '未读取项目',
              result: error.code === 'MEDIA' ? error.message : '附件下载失败，请重新发送或改用文字。' }));
            return describe(task);
          }
        }
      }
      const outcome = await runProjectTask({
        project, request: instruction, signal, ask: (messages) => ask(messages, signal), attachment, readOnly,
        previous: prior ? { id: prior.id, request: prior.request, result: prior.result, changes: prior.changes } : undefined,
        progress: (progress) => saveTask({ ...task, progress }),
      });
      saveTask(withReport({ ...task, ...outcome, progress: '处理结束' }, project));
      return describe(task);
    } finally {
      controller = undefined;
    }
  }

  return {
    bind, command,
    cancel() {
      cancel();
      transfer?.abort();
      inbox.clear();
    },
    state() {
      return { projects: projects.map(({ name, path }) => ({ name, path })), agentTask: task, agentTasks: tasks() };
    },
    addProject(value) {
      if (!owner) throw conflict('请先绑定本人的微信。演示模式不能登记项目。');
      const next = registerProject(value, projects, dataDir);
      projects = [...projects, next];
      store.set('agent-projects', JSON.stringify(projects));
    },
    removeProject(name) {
      if (!projects.some((item) => item.name === name)) throw conflict('项目未登记。');
      if (transfer) throw conflict('请等待当前取件或预览结束。');
      if (task?.project === name && controller) throw conflict('请先取消这个项目的任务，停止后再解除授权。');
      saveHistory(history.filter((item) => item.project !== name));
      if (task?.project === name) saveTask(null);
      inbox.clear();
      projects = projects.filter((item) => item.name !== name);
      store.set('agent-projects', JSON.stringify(projects));
    },
    cancelAgentTask(id) {
      if (!controller || task.id !== id) throw conflict('该任务已结束或不存在。');
      cancel();
    },
    resume() {
      resumedAt = Date.now();
      store.set('agent-resumed', String(resumedAt));
    },
    clearHistory() {
      if (controller) throw conflict('请先取消正在执行的项目任务。');
      if (transfer) throw conflict('请等待当前取件或预览结束。');
      inbox.clear();
      saveHistory([]);
      saveTask(null);
    },
  };
}
