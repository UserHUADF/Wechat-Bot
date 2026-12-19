import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { openProjectFiles } from './project-files.mjs';
import { renderPreview, staticPage } from './project-preview.mjs';

const labels = {
  running: '执行中', cancelling: '正在取消', cancelled: '已取消',
  finished: '已结束', failed: '未完成', interrupted: '已中断',
  review: '等待确认', discarded: '已放弃', restored: '已恢复', queued: '排队中',
};

export function taskTitle(task) {
  const kind = task.planOnly ? '计划' : task.testOnly ? '测试' : task.readOnly ? '只读诊断' : task.draft ? '草稿' : '';
  return `#${task.id} ${task.project} · ${kind ? kind + ' · ' : ''}${labels[task.status]}`;
}

function planLines(task) {
  return task.plan?.steps.map((title, i) => `${i < task.plan.completed ? '✓' : '○'} ${title}`) ?? [];
}

function report(task) {
  return Buffer.from([
    taskTitle(task), '需求：' + task.request, task.result, ...planLines(task),
    ...(task.changes?.length ? ['改动清单', ...task.changes] : []),
  ].join('\n') + '\n');
}

export function artifact(name, bytes) {
  return { name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export function withReport(task, project) {
  const first = artifact(`task-${task.id}.txt`, report(task));
  let preview;
  if (project && process.platform === 'darwin' && task.status === 'finished') {
    const name = task.changes?.find((path) => /\.html$/i.test(path)) ?? 'index.html';
    try {
      preview = artifact(name, Buffer.from(staticPage(openProjectFiles(project), name)));
    } catch {
      // Most projects have no static entry page.
    }
  }
  return { ...task, preview, artifacts: [first, ...(task.artifacts ?? [])] };
}

export function describe(task) {
  if (!task) return '暂无任务。发送「/项目」查看已授权的项目。';
  const parts = [taskTitle(task), task.result || task.progress, ...planLines(task)];
  if (task.status === 'running') {
    parts.push(`已用时 ${Math.max(0, Math.floor((Date.now() - task.startedAt) / 1000))} 秒。`);
    if (task.changes?.length) parts.push('涉及文件：' + task.changes.join('、').slice(0, 350));
  }
  if (task.status === 'review') parts.push(`原项目未修改。请在电脑查看差异，发「/应用 ${task.id}」或「/放弃 ${task.id}」。退出后草稿失效。`);
  if (task.artifacts?.length) {
    const listing = task.artifacts.map(({ name }, index) => `${index + 1}. ${name}`).join('\n');
    parts.push(listing.length > 600 ? listing.slice(0, 600) + '…（电脑可查看完整清单）' : listing);
    parts.push(`取报告发「/取件 ${task.id} 1」，其他文件替换末尾编号。`);
  }
  if ((task.readOnly || task.testOnly) && task.result) parts.push(`确认修改请发「/继续 ${task.id} 具体要求」。`);
  if (task.preview) parts.push(`发送「/预览 ${task.id}」查看静态页面。`);
  return parts.join('\n');
}

export async function prepareDelivery(project, task, index, signal) {
  const files = openProjectFiles(project);
  files.verifyRoot();
  if (index === undefined) {
    if (process.platform !== 'darwin') return '静态页面预览仅支持 Mac。';
    if (!task.preview) return '此任务没有可预览的静态页面。';
    const html = staticPage(files, task.preview.name);
    if (createHash('sha256').update(html).digest('hex') !== task.preview.sha256) {
      return '页面或样式已变化，未发送。请使用最近完成的任务编号。';
    }
    const bytes = await renderPreview(html, signal);
    return { name: `preview-${task.id}.png`, mime: 'image/png', bytes };
  }
  const item = task.artifacts?.[index - 1];
  if (!item) return '取件编号无效，请用「/结果 任务号」查看清单。';
  const bytes = index === 1 ? report(task) : Buffer.from(files.readText(item.name));
  if (item.size !== bytes.length || artifact(item.name, bytes).sha256 !== item.sha256) {
    return '文件与任务记录不符，已停止发送。请在电脑上核对。';
  }
  let name = basename(item.name);
  if (!/\.(?:txt|md|log|json|css|html|js|mjs|csv)$/i.test(name)) name += '.txt';
  if (Buffer.byteLength(name) > 255 || /[\u202a-\u202e\u2066-\u2069]/.test(name)) name = `task-${task.id}-${index}.txt`;
  return { name, mime: 'text/plain', bytes };
}

// Only retain short-lived references. Downloading needs an explicit, project-scoped command.
export function createInbox() {
  const pending = new Map();
  return {
    clear() { pending.clear(); },
    receive(id, items) {
      if (items.length !== 1) return '请一次发送一张图片、一个文本文件或一条语音。';
      const [item] = items;
      const voice = item.voice_item?.text;
      if (item.type === 3 && (typeof voice !== 'string' || !voice.trim() || voice.length > 1200)) {
        return '没有可用的微信语音转写或转写过长，请改发文字。';
      }
      if (pending.size >= 12) pending.delete(pending.keys().next().value);
      const expiry = setTimeout(() => pending.delete(id), 30 * 60_000);
      expiry.unref();
      pending.set(id, { item, expires: Date.now() + 30 * 60_000 });
      const label = item.type === 3 ? '语音转写：' + voice : item.type === 2 ? '图片' : '文件';
      return `附件 #${id} · ${label}\n30 分钟内发「/诊断 项目名 #${id} 问题」只读分析，或「/任务 项目名 #${id} 要求」执行。首次选用后仅限该项目。`;
    },
    select(id, project, requireVoice) {
      const ref = pending.get(id);
      if (!ref || ref.expires <= Date.now() || (ref.project && ref.project !== project)) return;
      if (requireVoice && ref.item.type !== 3) return null;
      ref.project = project;
      return ref.item;
    },
  };
}

export async function loadInput(item, transport, signal) {
  if (item.type === 3) return { voice: item.voice_item.text };
  const { bytes, name, mime } = await transport.downloadAttachment(item, signal);
  if (mime === 'image/jpeg' || mime === 'image/png') {
    return { image: `data:${mime};base64,${bytes.toString('base64')}` };
  }
  const text = bytes.toString('utf8');
  if (text.length > 24000) throw Object.assign(new Error('请将文本附件缩短到 24000 字符以内。'), { code: 'MEDIA' });
  return { document: { name, text } };
}
