import { createHash } from 'node:crypto';
import { registerProject } from './project-files.mjs';
import { abortable, runProjectTask } from './project-agent.mjs';
import { withDraft } from './project-check.mjs';
import { createReviews } from './project-review.mjs';
import { createInbox, describe, loadInput, prepareDelivery, taskTitle, withReport } from './project-delivery.mjs';

function conflict(message) {
  return Object.assign(new Error(message), { status: 409 });
}

const missing = '没有找到这个任务或项目已撤权。发送「/历史」查看最近任务。';
const stale = '消息缺少有效编号或已过期，请重新发送。';
const help = [
  '发送 /项目 查看授权名称。下面的「项目名」替换为实际名称。',
  '/计划 项目名 需求 · 只读拆解步骤',
  '/诊断 项目名 问题 · 只读分析',
  '/草稿 项目名 需求 · 在副本试改，/变更 编号、/应用 编号 或 /放弃 编号',
  '/任务 项目名 需求 · 直接修改',
  '/排队 项目名 需求 · 空闲后直接执行',
  '/测试 项目名 · 独立运行隔离测试',
  '/队列、/状态、/进度 编号、/取消 编号',
  '/历史、/结果 编号、/继续 编号 要求',
  '/取件 编号 序号、/预览 编号',
].join('\n');

function interrupted(item) {
  if (!['running', 'cancelling', 'queued', 'review'].includes(item?.status)) return item;
  return withReport({ ...item, status: 'interrupted', progress: '已中断', artifacts: [],
    result: item.status === 'review' ? '已退出，临时草稿失效，未自动应用。' : '上次退出时任务未结束，请检查项目文件。不会自动重跑。' });
}

export function createProjectService(store, dataDir) {
  let owner;
  let projects = [];
  let task = null;
  let history = [];
  let controller;
  let transfer;
  const waiting = [];
  const reviews = createReviews();
  const inbox = createInbox();
  let resumedAt = Number(store.get('agent-resumed') ?? 0);

  function saveTask(next) {
    task = next && { ...next, updatedAt: Date.now() };
    store.set('agent-task', JSON.stringify(task));
  }

  function saveHistory(items) {
    history = items.slice(0, 49);
    reviews.prune([...(task ? [task] : []), ...history]);
    store.set('agent-history', JSON.stringify(history));
  }

  function tasks() {
    return [...(task ? [task] : []), ...waiting.map((w) => w.item), ...history];
  }

  function saveQueue() {
    store.set('agent-queue', JSON.stringify(waiting.map((w) => w.item)));
  }

  function begin(item, control) {
    controller = control;
    if (task) saveHistory([task, ...history]);
    saveTask({ ...item, status: 'running', startedAt: Date.now(), progress: '正在查看项目' });
  }

  function cancelQueued(index, reason = '已取消排队，未执行。') {
    const [job] = waiting.splice(index, 1);
    const stopped = withReport({ ...job.item, status: 'cancelled', result: reason, progress: '已退出队列', updatedAt: Date.now() });
    saveHistory([stopped, ...history]);
    saveQueue();
    job.control.abort();
    job.ready.resolve(stopped);
    return stopped;
  }

  function advance() {
    controller = undefined;
    while (waiting.length) {
      const next = waiting[0];
      if (next.item.requestedAt < Date.now() - 600000) {
        cancelQueued(0, '等待超过 10 分钟，未自动执行，请重新发送。');
        continue;
      }
      waiting.shift();
      begin(next.item, next.control);
      saveQueue();
      next.ready.resolve(true);
      break;
    }
  }

  function reviewProject(id, action) {
    if (controller || transfer) throw conflict('任务或取件尚未结束，请稍后再操作。');
    const target = tasks().find((item) => item.id === id);
    if (!target) throw conflict(missing);
    const project = projects.find((p) => p.name === target.project);
    if (!project) throw conflict(missing);
    const result = { ...reviews.decide(target, project, action), updatedAt: Date.now() };
    if (task?.id === id) saveTask(result);
    else saveHistory(history.map((item) => item.id === id ? result : item));
    return describe(result);
  }

  function bind(account) {
    inbox.clear();
    reviews.clear();
    owner = createHash('sha256').update(JSON.stringify([account.ownerId, account.token])).digest('hex');
    const changed = owner !== store.get('agent-owner');
    if (changed) {
      projects = [];
      store.set('agent-projects', '[]');
      saveHistory([]);
      saveTask(null);
      saveQueue();
      store.set('agent-owner', owner);
    } else {
      projects = JSON.parse(store.get('agent-projects') ?? '[]');
      const last = JSON.parse(store.get('agent-task') ?? 'null');
      task = interrupted(last);
      const queued = JSON.parse(store.get('agent-queue') ?? '[]');
      const previous = JSON.parse(store.get('agent-history') ?? '[]');
      const distinct = new Map([...queued, ...previous].map((item) => [item.id, item]));
      distinct.delete(task?.id);
      saveHistory([...distinct.values()].map(interrupted));
      saveQueue();
      if (task !== last) saveTask(task);
      if (task?.result && !task.artifacts) saveTask(withReport(task));
    }
    return changed;
  }

  function cancel() {
    if (!controller || controller.signal.aborted) return;
    saveTask({ ...task, status: 'cancelling', progress: '正在停止任务' });
    controller.abort();
  }

  async function command({ id, entry, transport, local }, acknowledge, ask, deliver) {
    const text = entry.text.replace(/^／/, '/');
    const created = Number(entry.message.create_time_ms);
    const fresh = entry.stableId && Number.isSafeInteger(created) && created >= resumedAt &&
      created <= Date.now() + 60000 && created >= Date.now() - 10 * 60000;
    if (entry.attachments?.length) return fresh ? inbox.receive(id, entry.attachments) : stale;
    if (text === '/帮助') return help;
    if (text === '/项目') {
      return projects.length ? '已授权项目：' + projects.map((p) => p.name).join('、') + '\n发送「/任务 项目名 需求」开始，或用「/草稿 项目名 需求」先试改。发送「/帮助」查看指令。' :
        '请先在电脑的「项目」页登记项目名和目录。';
    }
    const find = (number) => tasks().find((item) => item.id === Number(number));
    if (text === '/队列') {
      const jobs = [...(controller ? [task] : []), ...waiting.map((w) => w.item)];
      return jobs.map((item) => taskTitle(item) + ' ' + item.request.slice(0, 60)).join('\n') || '当前没有执行中或排队的任务。';
    }
    const decision = text.match(/^\/(应用|放弃|变更)\s+#?(\d+)$/);
    if (decision) {
      const target = find(decision[2]);
      if (!target) return missing;
      if (decision[1] === '变更') {
        return [taskTitle(target), target.changes?.join('\n').slice(0, 1400) || '暂无变更。',
          reviews.flags(target).hasDiff ? '可在电脑项目页查看完整差异。' : ''].filter(Boolean).join('\n');
      }
      if (!fresh || created < target.updatedAt || created < target.requestedAt) return stale;
      try {
        return reviewProject(target.id, decision[1] === '应用' ? 'apply' : 'discard');
      } catch (error) {
        if (error.status === 409) return error.message;
        throw error;
      }
    }
    const list = text.match(/^\/历史(?:\s+(\S+))?$/);
    if (list) {
      const recent = tasks().filter((item) => !list[1] || item.project === list[1]).slice(0, 10);
      return recent.length ? recent.map((item) => taskTitle(item) + ' ' + item.request.slice(0, 60)).join('\n') +
        '\n发「/结果 编号」查看详情或「/继续 编号 要求」续做。' : '暂无匹配的任务。';
    }
    const query = text.match(/^\/(?:状态|结果|进度)(?:\s+#?(\d+))?$/);
    if (query) {
      if (!query[1]) return describe(tasks()[0]);
      const result = find(query[1]);
      return result ? describe(result) : missing;
    }
    const stop = text.match(/^\/取消(?:\s+#?(\d+))?$/);
    if (stop) {
      const index = waiting.findIndex((job) => job.item.id === Number(stop[1]));
      if (index >= 0 && fresh && created >= waiting[index].item.requestedAt) return describe(cancelQueued(index));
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
    const match = text.match(/^\/(任务|诊断|计划|排队|草稿)\s+(\S+)\s+([\s\S]+)$/) || text.match(/^\/(测试)\s+(\S+)$/);
    if (!match && !follow) return help;
    const prior = follow && find(follow[1]);
    if (follow && !prior) return missing;
    if (prior && (!prior.result || prior.status === 'review')) return '请先处理上一个任务或待确认草稿。';
    if ((prior?.readOnly || prior?.testOnly) && !follow[2]) return '只读或测试任务不会自动修改。请在「/继续 任务号」后写明确认执行的要求。';
    const name = prior ? prior.project : match[2];
    const testOnly = match?.[1] === '测试';
    const planOnly = match?.[1] === '计划';
    const draft = match?.[1] === '草稿' || Boolean(prior?.draft);
    const request = prior ? follow[2] || '继续上次未完成的任务，先复核当前进度。' : testOnly ? '运行隔离测试' : match[3].trim();
    const readOnly = planOnly || match?.[1] === '诊断';
    const project = projects.find((p) => p.name === name);
    if (!project) return '这个项目未授权。发送「/项目」查看项目名，或在电脑上登记目录。';
    if (!ask && !testOnly) return '请先在电脑的「接入设置」配置模型服务商。';
    if (controller && match?.[1] !== '排队') return `任务 #${task.id} 仍在处理。本次未启动。可发「/排队 项目名 需求」加入直接执行队列，或用「/状态」「/取消」。`;
    if (waiting.length >= 5) return '已有 5 项排队，请稍后再试。';
    if (!request || request.length > 4000) return '任务描述请控制在 1–4000 字符。';
    if (!fresh || created < project.since || (prior && created < prior.requestedAt)) return stale;

    const selection = request.match(/^#(\d+)(?:\s+([\s\S]+))?$/);
    if (selection && match?.[1] === '排队') return '排队目前只接受文字要求，请空闲时再选用附件。';
    const media = selection && inbox.select(Number(selection[1]), project, !selection[2] && !readOnly);
    if (selection && media === null) return '请在附件编号后写明任务要求，或先用「/诊断 项目名 #附件号」。';
    if (selection && !media) return '附件不可用、已过期或已用于其他项目，请重新发送。';
    const instruction = media ? selection[2] || (media.type === 3 ? '使用选定语音转写的需求。' : '分析附件中的问题并给出建议。') : request;

    const control = new AbortController();
    const item = { id, local, project: name, request, readOnly, planOnly, testOnly, draft, previousId: prior?.id,
      requestedAt: created, progress: '等待执行', status: 'queued', result: null };
    const queued = Boolean(controller);
    const ready = Promise.withResolvers();
    if (queued) {
      waiting.push({ item, ready, control });
      saveQueue();
    } else {
      begin(item, control);
    }
    const kind = planOnly ? '只读计划' : readOnly ? '只读诊断' : testOnly ? '隔离测试' : draft ? '草稿' : '直接执行';
    const notice = queued ? `任务 #${id} · ${name} 已排队，前面有 ${waiting.length} 项。发「/取消 ${id}」退出。` :
      `已接收任务 #${id} · ${name}（${kind}）。发送「/状态」查看进度，或「/取消 ${id}」停止。`;
    // A slow acknowledgement should not hold the task for the full result-delivery timeout.
    const receiptSignal = AbortSignal.any([control.signal, AbortSignal.timeout(3000)]);
    const receipt = (async () => acknowledge(notice, receiptSignal))();
    const acknowledged = abortable(receipt, receiptSignal).catch(() => {});
    if (queued) {
      const admitted = await ready.promise;
      if (admitted !== true) return describe(admitted);
    }
    const signal = AbortSignal.any([control.signal, AbortSignal.timeout(10 * 60000)]);
    const journal = new Map();
    try {
      await acknowledged;
      let attachment;
      if (media && !signal.aborted) {
        saveTask({ ...task, progress: '正在准备附件' });
        try {
          attachment = await abortable(loadInput(media, transport, signal), signal);
        } catch (error) {
          if (!signal.aborted) {
            saveTask(withReport({ ...task, status: 'failed', progress: '未读取项目',
              result: error.code === 'MEDIA' ? error.message : '附件下载失败，请重新发送或改用文字。' }));
            return describe(task);
          }
        }
      }
      const execute = (workspace) => runProjectTask({
        project: workspace, request: instruction, signal, ask, attachment, readOnly, planOnly, testOnly, draft,
        previous: prior ? { id: prior.id, request: prior.request, result: prior.result, plan: prior.plan,
          changes: prior.changes, testResult: prior.testResult } : undefined,
        progress: (progress, details) => {
          const trace = [...(task.trace ?? []), { label: progress, at: Date.now() }].slice(-40);
          saveTask({ ...task, ...details, progress, trace });
        },
        onWrite(path, before, after) {
          const last = journal.get(path);
          journal.set(path, { path, before: last && last.after === before ? last.before : before, after });
        },
      });
      const outcome = draft ? await withDraft(project, signal, execute) : await execute(project);
      saveTask(reviews.finish({ ...task, ...outcome, endedAt: Date.now(), progress: '处理结束' }, project, journal));
      return describe(task);
    } catch (error) {
      const stopped = signal.aborted && signal.reason?.name !== 'TimeoutError';
      const reason = stopped ? '任务已取消。' : error.status === 400 ? error.message :
        draft ? '无法准备草稿，请检查目录权限与快照上限（1500 项、16 MiB）。' : '任务中断，请检查项目。';
      saveTask(withReport({ ...task, status: stopped ? 'cancelled' : 'failed', result: reason, progress: '处理结束' }));
      return describe(task);
    } finally {
      advance();
    }
  }

  return {
    bind, command, reviewProject,
    startLocal({ mode, name, request }, ask) {
      if (!projects.some((p) => p.name === name)) throw conflict('请先选择已授权的项目。');
      if (!['计划', '诊断', '草稿', '任务', '排队', '测试'].includes(mode)) throw conflict('任务模式无效。');
      if (mode !== '测试') {
        if (typeof request !== 'string' || !request.trim() || request.length > 4000) throw conflict('请填写 1–4000 字符的任务描述。');
        if (/^#\d+(?:\s|$)/.test(request.trim())) throw conflict('附件请在微信私聊中选用。');
      }
      const now = Date.now();
      // Keep local work out of the chat transcript and use a distinct range from message IDs.
      const id = Math.max(now, Number(store.get('agent-local-id') ?? 0) + 1);
      store.set('agent-local-id', String(id));
      const text = '/' + mode + ' ' + name + (mode === '测试' ? '' : ' ' + request.trim());
      const entry = { text, stableId: String(id), message: { create_time_ms: now } };
      const pending = command({ id, entry, local: true }, async () => {}, ask);
      return { id, pending, accepted: tasks().some((item) => item.id === id) };
    },
    projectDiff(id) {
      const item = tasks().find((item) => item.id === id);
      if (!item) throw conflict(missing);
      return reviews.view(item);
    },
    cancel() {
      while (waiting.length) cancelQueued(0);
      cancel();
      transfer?.abort();
      inbox.clear();
    },
    state() {
      return { projects: projects.map(({ name, path, rules }) => ({ name, path, rules })),
        agentTask: task && reviews.flags(task), agentTasks: tasks().map(reviews.flags) };
    },
    addProject(value) {
      if (!owner) throw conflict('请先绑定本人的微信。演示模式不能登记项目。');
      const next = registerProject(value, projects, dataDir);
      projects = [...projects, next];
      store.set('agent-projects', JSON.stringify(projects));
    },
    setProjectRules(name, rules) {
      if (typeof rules !== 'string' || rules.length > 2000) throw conflict('项目约定请控制在 2000 字符以内。');
      if (!projects.some((p) => p.name === name)) throw conflict('项目未登记。');
      if ((controller && task.project === name) || waiting.some((w) => w.item.project === name)) {
        throw conflict('该项目还有任务，请在任务结束后修改约定。');
      }
      projects = projects.map((p) => p.name === name ? { ...p, rules: rules.trim() } : p);
      store.set('agent-projects', JSON.stringify(projects));
    },
    removeProject(name) {
      if (!projects.some((item) => item.name === name)) throw conflict('项目未登记。');
      if (transfer) throw conflict('请等待当前取件或预览结束。');
      if ((task?.project === name && controller) || waiting.some((job) => job.item.project === name)) {
        throw conflict('请先取消这个项目的任务，停止后再解除授权。');
      }
      saveHistory(history.filter((item) => item.project !== name));
      if (task?.project === name) saveTask(null);
      reviews.prune(tasks());
      inbox.clear();
      projects = projects.filter((item) => item.name !== name);
      store.set('agent-projects', JSON.stringify(projects));
    },
    cancelAgentTask(id) {
      const index = waiting.findIndex((job) => job.item.id === id);
      if (index >= 0) return void cancelQueued(index);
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
      reviews.clear();
      saveHistory([]);
      saveTask(null);
    },
  };
}
