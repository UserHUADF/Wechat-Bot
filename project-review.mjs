import { openProjectFiles } from './project-files.mjs';
import { artifact, withReport } from './project-delivery.mjs';

function conflict(message) {
  return Object.assign(new Error(message), { status: 409 });
}

// Keep source text out of SQLite, periodic state responses and WeChat status messages.
export function createReviews() {
  const cache = new Map();

  function retain(id, files, pending) {
    const bytes = files.reduce((n, item) => n + Buffer.byteLength(item.before ?? '') + Buffer.byteLength(item.after), 0);
    let total = bytes + [...cache.values()].reduce((n, item) => n + item.bytes, 0);
    for (const [key, entry] of cache) {
      if (total <= 32 * 1024 * 1024 && cache.size < 10) break;
      if (entry.pending) continue;
      cache.delete(key);
      total -= entry.bytes;
    }
    if (total > 32 * 1024 * 1024 || cache.size >= 10) return false;
    cache.set(id, { files, bytes, pending });
    return true;
  }

  function finish(task, project, journal) {
    const files = [...journal.values()].filter(({ before, after }) => before !== after);
    if (task.draft) {
      task.artifacts = [];
      if (task.status === 'finished' && files.length) {
        if (retain(task.id, files, true)) {
          cache.get(task.id).report = task.result;
          task.status = 'review';
          task.progress = '等待确认';
          task.changes = files.map((f) => f.path);
          task.result = '草稿仅保存在本次运行中，原项目未修改。\n' + task.result;
        } else {
          task.status = 'failed';
          task.result = '草稿空间不足，未应用任何修改。请先处理已有草稿或缩小任务。';
        }
      } else {
        task.result = '原项目未修改，未保留草稿。\n' + task.result;
      }
      return withReport(task);
    }
    if (files.length && !retain(task.id, files, false)) task.result += '\n本次变更过大或空间已满，未保留恢复点。';
    return withReport(task, project);
  }

  function decide(task, project, action) {
    const entry = cache.get(task.id);
    if (!entry) throw conflict('差异已失效，请重新执行任务。');
    if (action !== 'restore' && task.status !== 'review') throw conflict('该任务没有待确认的草稿。');
    if (action === 'discard') {
      cache.delete(task.id);
      return withReport({ ...task, status: 'discarded', progress: '已放弃', result: '草稿已放弃，原项目未修改。', artifacts: [] });
    }
    const restore = action === 'restore';
    if (!restore && action !== 'apply') throw conflict('未知的草稿操作。');
    if (restore && (entry.pending || task.status === 'restored')) throw conflict('该任务不能恢复。');
    const files = restore ? entry.files.filter((file) => file.before !== null)
      .map(({ path, before, after }) => ({ path, before: after, after: before })) : entry.files;
    if (!files.length) throw conflict('该任务仅新增文件，恢复操作不会删除文件。');
    let changed = files;
    let partial = false;
    try {
      openProjectFiles(project).applyChanges(files);
    } catch (error) {
      if (!error.applied?.length) throw conflict(error.status === 400 ? error.message : '文件不可访问或目录权限不足，未写入。');
      partial = true;
      changed = files.filter((file) => error.applied.includes(file.path));
      entry.files = restore ? entry.files.filter((file) => !error.applied.includes(file.path)) : changed;
    }
    entry.pending = false;
    const result = partial ? '部分文件写入失败。请核对已写入的文件清单。' :
      restore ? '已恢复本次编辑前的内容，新增文件保留。' : '已应用草稿。以下为应用前的检查记录。\n' + entry.report;
    return withReport({
      ...task, status: partial ? 'failed' : restore ? 'restored' : 'finished', progress: '处理结束', result,
      changes: changed.map((f) => f.path), artifacts: changed.map((f) => artifact(f.path, Buffer.from(f.after))),
      testResult: restore || partial ? '未运行项目测试。' : task.testResult,
    }, project);
  }

  return {
    finish, decide,
    clear() { cache.clear(); },
    prune(tasks) {
      for (const id of cache.keys()) if (!tasks.some((item) => item.id === id)) cache.delete(id);
    },
    flags(task) {
      const entry = cache.get(task.id);
      return entry ? { ...task, hasDiff: true, canRestore: !entry.pending && task.status !== 'restored' &&
        entry.files.some((file) => file.before !== null) } : task;
    },
    view(task) {
      const entry = cache.get(task.id);
      if (!entry) throw conflict('差异仅在本次运行中保留，请重新检查项目。');
      return { files: entry.files };
    },
  };
}
