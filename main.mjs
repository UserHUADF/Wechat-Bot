import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';

import QRCode from 'qrcode';
import { createCompanion, messageText } from './chat.mjs';
import { generateReply, OPENAI_MODEL } from './model.mjs';
import { acquireInstanceLock } from './history-store.mjs';
import { bindWeChat, createWeChat } from './wechat.mjs';

const stateDir = join(homedir(), 'Library', 'Application Support', '微信陪聊');
const accountFile = join(stateDir, 'account.json');
const apiKeyFile = join(stateDir, 'openai-api-key');
const qrFile = join(stateDir, '微信绑定.png');
const shutdown = new AbortController();
for (const event of ['SIGINT', 'SIGTERM']) {
  process.once(event, () => shutdown.abort());
}

async function saveAccount(account) {
  const tempFile = `${accountFile}.tmp`;
  await writeFile(tempFile, JSON.stringify(account), { mode: 0o600 });
  await rename(tempFile, accountFile);
}

async function loadAccount() {
  try {
    const account = JSON.parse(await readFile(accountFile, 'utf8'));
    if (account.token && account.ownerId && account.baseUrl) return account;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
  }
  throw new Error('本机微信绑定记录无法读取。请运行 npm run link 重新绑定。');
}

async function loadApiKey() {
  if (process.env.OPENAI_API_KEY?.trim()) return process.env.OPENAI_API_KEY.trim();
  const key = await readFile(apiKeyFile, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  if (!key.trim()) throw new Error('请用「开始陪聊.command」在终端配置 OpenAI API 密钥。');
  return key.trim();
}

async function linkAccount(signal) {
  console.log('首次使用请在手机微信中启用「微信 ClawBot」，然后扫码确认绑定。');
  try {
    const credentials = await bindWeChat(async (code) => {
      const png = await QRCode.toBuffer(code, { width: 460, margin: 4 });
      await writeFile(qrFile, png, { mode: 0o600 });
      console.log(`请用微信扫屏幕上的二维码。若预览未弹出，可打开 ${qrFile}`);
      execFile('open', [qrFile], () => {});
    }, signal);
    const account = { ...credentials, cursor: '' };
    await saveAccount(account);
    console.log('微信绑定成功。');
    return account;
  } finally {
    await rm(qrFile, { force: true });
  }
}

async function runDemo(respond, signal) {
  console.log('OpenAI API 对话模式。输入「新对话」清空上下文，按 Ctrl+C 退出。');
  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  signal.addEventListener('abort', () => input.close(), { once: true });
  try {
    for await (const line of input) {
      if (signal.aborted) break;
      const text = line.trim();
      if (text) await respond(text, (answer) => console.log(`陪聊：${answer}`), signal);
    }
  } finally {
    input.close();
  }
}

async function listenOnWeChat(account, respond, signal) {
  const wechat = createWeChat(account);
  const seen = new Set();
  const started = await wechat.notifyStart(signal).then(() => true, () => false);
  try {
    console.log('已就绪。请在手机微信的「微信 ClawBot」会话里发一句话。');
    while (!signal.aborted) {
      let batch;
      try {
        batch = await wechat.poll(account.cursor, signal);
      } catch (error) {
        if (signal.aborted) break;
        if (error.sessionExpired) {
          throw new Error('微信会话暂时不可用。请稍后重启，若仍然收到提示，再运行 npm run link 重新绑定。');
        }
        console.warn('微信暂时连接失败，五秒后重试。');
        await delay(5000, undefined, { signal });
        continue;
      }

      for (const message of batch.msgs ?? []) {
        if (signal.aborted) break;
        const text = messageText(message, account.ownerId);
        if (!text) continue;
        const messageId = message.client_id || message.message_id || message.seq;
        if (messageId && seen.has(messageId)) continue;

        try {
          await respond(text, (reply) => wechat.reply(message, reply, signal), signal);
        } catch (error) {
          if (signal.aborted || error.sessionExpired) throw error;
          console.warn('微信未确认这条回复的送达，可以在手机上重新发一句。');
        }
        if (messageId) {
          seen.add(messageId);
          if (seen.size > 512) seen.delete(seen.values().next().value);
        }
      }

      if (!signal.aborted && typeof batch.get_updates_buf === 'string' && batch.get_updates_buf &&
          batch.get_updates_buf !== account.cursor) {
        account.cursor = batch.get_updates_buf;
        await saveAccount(account);
      }
    }
  } finally {
    if (started) {
      try {
        await wechat.notifyStop(AbortSignal.timeout(3000));
      } catch {
        // 本地仍可正常关闭。
      }
    }
  }
}

async function main(signal) {
  const mode = process.argv[2];
  if (mode === '--link') {
    await linkAccount(signal);
    return;
  }

  const apiKey = await loadApiKey();
  signal.throwIfAborted();
  console.log(`当前模型 ${OPENAI_MODEL} 通过 OpenAI API 回复。`);
  const respond = createCompanion((messages, abort) => generateReply(apiKey, messages, abort));
  if (mode === '--demo') {
    await runDemo(respond, signal);
    return;
  }
  const account = (await loadAccount()) ?? (await linkAccount(signal));
  await listenOnWeChat(account, respond, signal);
}

let lock;
try {
  if (process.argv[2] !== '--demo') {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    lock = acquireInstanceLock(join(stateDir, 'companion.sqlite'));
  }
  await main(shutdown.signal);
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error(error.message);
    process.exitCode = 1;
  }
} finally {
  lock?.close();
}
