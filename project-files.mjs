import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { opendir } from 'node:fs/promises';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';

const MAX_BYTES = 512 * 1024;
const PAGE = 12000;

function requireValid(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { status: 400 });
}

export function allowedName(name) {
  return Boolean(name) && name.isWellFormed() && !/^[. ]|[. ]$|[\x00-\x1f\\/:*?"<>|]/.test(name) &&
    !/^(node_modules|id_rsa|id_ed25519|con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) &&
    !/(^|[._-])(credentials?|secrets?|tokens?|passwords?|private[_-]?key|api[_-]?key|account|provider)([._-]|$)/i.test(name) &&
    !/\.(env|pem|key|p12|pfx|jks|kdbx|sqlite\w*|db)$/i.test(name);
}

export function directoryId(path) {
  const info = lstatSync(path, { bigint: true });
  requireValid(info.isDirectory(), '需要一个真实的项目目录。');
  return `${info.dev}:${info.ino}`;
}

function overlaps(a, b) {
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}

export function registerProject({ name, path, rules = '' }, projects, dataDir) {
  requireValid(typeof name === 'string' && /^[\p{Script=Han}a-zA-Z0-9_-]{1,32}$/u.test(name),
    '项目名限 1–32 个汉字、英文字母、数字、下划线或短横线。');
  requireValid(typeof path === 'string' && isAbsolute(path) && !path.startsWith('\\\\'), '请填写已有项目目录的绝对路径。');
  let root, rootId;
  try {
    root = realpathSync.native(path);
    rootId = directoryId(root);
  } catch {
    throw Object.assign(new Error('找不到这个目录或无法访问，请先在电脑上创建项目文件夹。'), { status: 400 });
  }
  const home = homedir();
  const protectedDirs = [realpathSync.native(dataDir), import.meta.dirname, join(home, 'Library'), join(home, 'AppData')];
  requireValid(dirname(root) !== root && dirname(dirname(root)) !== dirname(root) &&
    ![home, ...['Desktop', 'Documents', 'Downloads'].map((part) => join(home, part))].includes(root) &&
    !root.split(sep).some((part) => part.startsWith('.')) &&
    !protectedDirs.some((dir) => overlaps(root, dir)),
    '请指定独立项目文件夹，避开主目录、桌面、隐藏目录、应用和数据目录。');
  requireValid(!projects.some((p) => p.name === name || p.rootId === rootId || overlaps(p.path, root)),
    '项目名已登记，或目录与其他项目重叠。');
  requireValid(typeof rules === 'string' && rules.length <= 2000, '项目约定请控制在 2000 字符以内。');
  return { name, path: root, rootId, since: Date.now(), ...(rules.trim() && { rules: rules.trim() }) };
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function openProjectFiles(project, onWrite) {
  const root = project.path;
  const seen = new Map();

  function verifyRoot() {
    requireValid(realpathSync.native(root) === root && directoryId(root) === project.rootId,
      '项目目录已变动，请在电脑上重新登记。');
  }

  function locate(path, create = false) {
    verifyRoot();
    requireValid(typeof path === 'string' && path.length <= 1024 && path.split('/').every(allowedName),
      '只允许项目内的相对路径，不能使用隐藏文件、敏感文件或特殊路径。');
    let file = root;
    const target = join(root, path);
    for (const part of path.split('/')) {
      file = join(file, part);
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (!info && create) break;
      requireValid(info && (info.isDirectory() || (file === target && info.isFile() && info.nlink === 1)),
        '路径不存在，或包含链接、特殊文件。');
    }
    return target;
  }

  function load(file) {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      requireValid(info.isFile() && info.nlink === 1 && info.size <= MAX_BYTES && realpathSync.native(file) === file,
        '只支持原路径下不超过 512 KiB 的文本文件。');
      const bytes = Buffer.alloc(info.size);
      requireValid(readSync(fd, bytes) === bytes.length && fstatSync(fd).size === bytes.length, '文件读取时发生变化。');
      const text = bytes.toString('utf8');
      requireValid(!text.includes('\0') && Buffer.from(text).equals(bytes), '只支持 UTF-8 文本。');
      return text;
    } finally {
      closeSync(fd);
    }
  }

  function save(path, text, before) {
    requireValid(typeof text === 'string' && text.isWellFormed() && !text.includes('\0') && Buffer.byteLength(text) <= MAX_BYTES,
      '写入内容必须是不超过 512 KiB 的 UTF-8 文本。');
    const create = before === null;
    const file = locate(path, create);
    if (create) {
      requireValid(!lstatSync(file, { throwIfNoEntry: false }), '文件已存在，请先读取再精确修改。');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(locate(path, true), text, { flag: 'wx', mode: 0o600 });
    } else {
      const temporary = join(dirname(file), `.wechat-${randomUUID()}.tmp`);
      const mode = lstatSync(file).mode & 0o777;
      requireValid(mode & 0o222, '文件为只读，不能修改。');
      accessSync(file, constants.W_OK);
      writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
      try {
        chmodSync(temporary, mode);
        requireValid(load(locate(path)) === before, '文件已变化，请先重新读取。');
        renameSync(temporary, file);
      } catch (error) {
        unlinkSync(temporary);
        throw error;
      }
    }
    seen.set(path, digest(text));
    onWrite?.(path, before, text);
    return text;
  }

  async function search({ path = '.', query, names = false }, signal) {
    requireValid(typeof query === 'string' && query.trim() && query.length <= 200 && !/[\r\n]/.test(query),
      'query 需要 1–200 字符的单行关键词。');
    verifyRoot();
    const pending = [path];
    let entries = 0, bytes = 0, count = 0, output = '';
    const limit = () => output + '已达搜索上限，请缩小目录或细化关键词。';
    while (pending.length) {
      signal?.throwIfAborted();
      const base = pending.shift();
      const dir = base === '.' ? root : locate(base);
      requireValid(realpathSync.native(dir) === dir, '无法搜索该目录。');
      for await (const item of await opendir(dir)) {
        if (++entries > 3000 || bytes > 16 * 1024 * 1024) return limit();
        if (entries % 16 === 0) await yieldTurn();
        signal?.throwIfAborted();
        if (!allowedName(item.name)) continue;
        const name = base === '.' ? item.name : base + '/' + item.name;
        if (item.isDirectory()) {
          if (!['dist', 'build', 'coverage', 'vendor', 'target'].includes(item.name)) pending.push(name);
          continue;
        }
        if (!item.isFile() || (names && !name.includes(query))) continue;
        let text;
        try {
          const file = locate(name);
          if (names) {
            output += name + '\n';
            if (++count >= 40 || output.length > 10000) return limit();
            continue;
          }
          const size = lstatSync(file).size;
          if (size > MAX_BYTES) continue;
          bytes += size;
          if (bytes > 16 * 1024 * 1024) return limit();
          text = load(file);
        } catch { continue; }
        if (!text.includes(query)) continue;
        let offset = 0, line = 0;
        for (const value of text.split('\n')) {
          line++;
          const index = value.indexOf(query);
          if (index >= 0) {
            const excerpt = value.slice(Math.max(0, index - 80), index + query.length + 120).toWellFormed();
            output += `${name}:${line} offset=${offset} ${excerpt}\n`;
            if (++count >= 40 || output.length > 10000) return limit();
          }
          offset += value.length + 1;
        }
      }
    }
    verifyRoot();
    return output.trimEnd() || '（未找到匹配项）';
  }

  return {
    verifyRoot, search,
    applyChanges(changes) {
      for (const { path, before } of changes) {
        const file = locate(path, true);
        const info = lstatSync(file, { throwIfNoEntry: false });
        requireValid(before === null ? !info : info && load(file) === before,
          `文件冲突，${path} 已变化。请重新检查项目。`);
        let parent = dirname(file);
        while (parent !== root && !lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
        const directory = lstatSync(parent);
        requireValid(directory.isDirectory() && (directory.mode & 0o222), `${path} 的上级目录为只读，不能写入。`);
        accessSync(parent, constants.W_OK | constants.X_OK);
        if (info) {
          requireValid(info.mode & 0o222, `${path} 为只读，不能修改。`);
          accessSync(file, constants.W_OK);
        }
      }
      // Preflight the entire batch, then check each file again at replacement time.
      const applied = [];
      try {
        for (const { path, before, after } of changes) {
          save(path, after, before);
          applied.push(path);
        }
      } catch (error) {
        error.applied = applied;
        throw error;
      }
    },
    readText(path) {
      return load(locate(path));
    },
    list(path = '.', offset = 0) {
      verifyRoot();
      const dir = path === '.' ? root : locate(path);
      requireValid(Number.isSafeInteger(offset) && offset >= 0, 'offset 需要非负整数。');
      const result = [];
      let skipped = 0;
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        if (!allowedName(item.name) || !(item.isDirectory() || (item.isFile() &&
            lstatSync(join(dir, item.name), { throwIfNoEntry: false })?.nlink === 1))) continue;
        if (skipped++ < offset) continue;
        if (result.length === 100) {
          result.push(`更多条目请用 offset=${offset + 100}`);
          break;
        }
        result.push(item.name + (item.isDirectory() ? '/' : ''));
      }
      return result.join('\n') || '（空目录）';
    },
    read(path, offset = 0) {
      const text = load(locate(path));
      requireValid(Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length &&
        (offset === 0 || text.codePointAt(offset - 1) <= 0xffff), 'offset 需要位于文件范围内的字符边界。');
      seen.set(path, digest(text));
      let next = offset + PAGE;
      if (text.codePointAt(next - 1) > 0xffff) next--;
      return text.slice(offset, next) + (text.length > next ? `\n（继续读取请用 offset=${next}）` : '');
    },
    create(path, content) {
      return save(path, content, null);
    },
    edit(path, before, after) {
      const text = load(locate(path));
      requireValid(seen.get(path) === digest(text), '文件未读取或已变化，请先重新读取。');
      requireValid(typeof before === 'string' && before && typeof after === 'string' &&
        text.includes(before) && text.indexOf(before) === text.lastIndexOf(before), 'before 必须精确且唯一匹配，after 必须为文本。');
      requireValid(before !== after, '替换内容与原文相同，未写入。请检查之前的结果。');
      return save(path, text.replace(before, () => after), text);
    },
  };
}
