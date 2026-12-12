import { createHash } from 'node:crypto';
import { registerProject } from './project-files.mjs';
import { runProjectTask } from './project-agent.mjs';

function conflict(message) {
  return Object.assign(new Error(message), { status: 409 });
}

export function createProjectService(store, dataDir) {
  let owner;
  let projects = [];
  let task = null;
  let controller;
  let resumedAt = Number(store.get('agent-resumed') ?? 0);

  function saveTask(next) {
    task = next && { ...next, updatedAt: Date.now() };
    store.set('agent-task', JSON.stringify(task));
  }

  function bind(account) {
    owner = createHash('sha256').update(JSON.stringify([account.ownerId, account.token])).digest('hex');
    if (owner !== store.get('agent-owner')) {
      projects = [];
      store.set('agent-projects', '[]');
      saveTask(null);
      store.set('agent-owner', owner);
    } else {
      projects = JSON.parse(store.get('agent-projects') ?? '[]');
      task = JSON.parse(store.get('agent-task') ?? 'null');
      if (['running', 'cancelling'].includes(task?.status)) {
        saveTask({ ...task, status: 'interrupted', result: '上次退出时任务未结束，请检查项目文件。不会自动重跑。' });
      }
    }
  }

  function cancel() {
    if (!controller || controller.signal.aborted) return;
    saveTask({ ...task, status: 'cancelling', progress: '正在停止任务' });
    controller.abort();
  }

  function describe() {
    if (!task) return '暂无任务。发送「/项目」查看已授权的项目。';
    const label = {
      running: '执行中', cancelling: '正在取消', cancelled: '已取消',
      finished: '已结束', failed: '未完成', interrupted: '已中断',
    }[task.status];
    return `#${task.id} ${task.project} · ${label}\n${task.result || task.progress}`;
  }

  async function command({ id, entry }, acknowledge, ask) {
    const text = entry.text.replace(/^／/, '/');
    if (text === '/项目') {
      return projects.length ? '已授权项目：' + projects.map((p) => p.name).join('、') + '\n发送「/任务 项目名 需求」开始。' :
        '请先在电脑的「项目」页登记项目名和目录。';
    }
    if (text === '/状态') return describe();
    const stop = text.match(/^\/取消(?:\s+#?(\d+))?$/);
    if (stop) {
      if (!controller || (stop[1] && Number(stop[1]) !== task.id) || entry.timestamp < task.requestedAt) {
        return '没有匹配的运行中任务。发送「/状态」查看最近任务。';
      }
      cancel();
      return describe();
    }
    const match = text.match(/^\/任务\s+(\S+)\s+([\s\S]+)$/);
    if (!match) return '可用指令：/项目、/任务 项目名 需求、/状态、/取消。';
    const [, name, request] = match;
    const project = projects.find((p) => p.name === name);
    if (!project) return '这个项目未授权。发送「/项目」查看项目名，或在电脑上登记目录。';
    if (!ask) return '请先在电脑的「接入设置」配置模型服务商。';
    if (controller) return `任务 #${task.id} 仍在处理。本次未启动，请稍后重新发送。可用「/状态」或「/取消」。`;
    if (request.length > 4000) return '任务描述请控制在 4000 字符以内。';
    const created = Number(entry.message.create_time_ms);
    if (!entry.stableId || !Number.isSafeInteger(created) || created < Math.max(project.since, resumedAt) ||
        created > Date.now() + 60000 || created < Date.now() - 10 * 60000) {
      return '消息缺少有效编号或已过期，未启动任务。请重新发送。';
    }

    controller = new AbortController();
    const { signal } = controller;
    try {
      saveTask({ id, project: name, request, requestedAt: created, startedAt: Date.now(), progress: '正在查看项目', status: 'running', result: null });
      await acknowledge(`已接收任务 #${id} · ${name}。发送「/状态」查看进度，或「/取消 ${id}」停止。`, signal);
      const outcome = await runProjectTask({
        project, request, signal, ask: (messages) => ask(messages, signal),
        progress: (progress) => saveTask({ ...task, progress }),
      });
      saveTask({ ...task, ...outcome, progress: '处理结束' });
      return describe();
    } finally {
      controller = undefined;
    }
  }

  return {
    bind, command, cancel,
    state() {
      return { projects: projects.map(({ name, path }) => ({ name, path })), agentTask: task };
    },
    addProject(value) {
      if (!owner) throw conflict('请先绑定本人的微信。演示模式不能登记项目。');
      const next = registerProject(value, projects, dataDir);
      projects = [...projects, next];
      store.set('agent-projects', JSON.stringify(projects));
    },
    removeProject(name) {
      if (!projects.some((item) => item.name === name)) throw conflict('项目未登记。');
      if (task?.project === name) {
        if (controller) throw conflict('请先取消这个项目的任务，停止后再解除授权。');
        saveTask(null);
      }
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
      saveTask(null);
    },
  };
}
