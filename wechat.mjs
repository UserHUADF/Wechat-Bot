import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import pkg from './package.json' with { type: 'json' };
import { downloadAttachment, uploadAttachment } from './wechat-media.mjs';

const DEFAULT_ORIGIN = 'https://ilinkai.weixin.qq.com';
// iLink expects the Tencent protocol version in both header and body.
const PROTOCOL_VERSION = '2.4.10';
const [major, minor, patch] = PROTOCOL_VERSION.split('.').map(Number);
const APP_HEADERS = {
  'iLink-App-Id': 'bot',
  'iLink-App-ClientVersion': String((major << 16) | (minor << 8) | patch),
};
const BASE_INFO = {
  channel_version: PROTOCOL_VERSION,
  bot_agent: 'WechatCompanion/' + pkg.version,
};
const LONG_POLL_TIMEOUT = 35_000;
const LARGE_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id', 'seq']);

function trustedOrigin(value) {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.weixin.qq.com') ||
    url.port || url.username || url.password ||
    url.pathname !== '/' || url.search || url.hash
  ) {
    throw new Error('微信返回的接口地址不受信任。');
  }
  return url.origin;
}

function requestError(message, code, sessionExpired = false) {
  return Object.assign(new Error(message), { code, sessionExpired });
}

async function requestJson(origin, path, {
  query, body, token, signal, timeoutMs = 15_000,
} = {}) {
  const url = new URL(`/ilink/bot/${path}`, origin);
  if (query) url.search = new URLSearchParams(query);

  const headers = { ...APP_HEADERS };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers.AuthorizationType = 'ilink_bot_token';
    headers['X-WECHAT-UIN'] = Buffer.from(
      String(randomBytes(4).readUInt32BE(0)),
    ).toString('base64');
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  let responseText;
  try {
    response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: requestSignal,
      redirect: 'error',
    });
    if (response.ok) responseText = await response.text();
  } catch {
    signal?.throwIfAborted();
    if (timeout.aborted) {
      throw requestError('微信接口请求超时。', 'TIMEOUT');
    }
    throw requestError('无法连接微信接口，请检查网络。', 'NETWORK');
  }

  if (!response.ok) {
    const expired = Boolean(token) && [401, 403].includes(response.status);
    throw requestError(`微信接口返回 HTTP ${response.status}。`, response.status, expired);
  }
  let data;
  try {
    data = JSON.parse(responseText, (key, value, context) => (
      LARGE_ID_FIELDS.has(key) && typeof value === 'number'
        ? (context?.source ?? String(value))
        : value
    ));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
  } catch {
    throw requestError('微信接口返回的响应无法解析。', 'RESPONSE');
  }

  const codes = [data.errcode, data.ret].filter((code) => code !== undefined)
    .map((code) => typeof code === 'string' && /^-?\d+$/.test(code.trim()) ? Number(code) : code);
  const failureCode = codes.includes(-14) ? -14 : codes.find((code) => Number.isSafeInteger(code) && code !== 0);
  if (failureCode !== undefined) {
    const expired = failureCode === -14 && Boolean(token);
    const message = expired ? '微信会话已失效。' : `微信接口返回错误 ${failureCode}。`;
    throw requestError(message, failureCode, expired);
  }
  if (path === 'sendmessage' && codes.some((code) => !Number.isSafeInteger(code))) {
    throw requestError('微信发送状态无法确认。', 'RESPONSE');
  }
  return data;
}

async function terminalPin(signal) {
  if (!process.stdin.isTTY) {
    throw new Error('微信需要输入手机上显示的配对码，请在终端运行连接命令。');
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await terminal.question('请输入手机微信显示的配对码：', { signal })).trim();
  } finally {
    terminal.close();
  }
}

export async function bindWeChat(showQR, signal, askPIN = terminalPin) {
  const deadline = AbortSignal.timeout(8 * 60_000);
  const bindingSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { qrcode, qrcode_img_content: qrContent } = await requestJson(
        DEFAULT_ORIGIN,
        'get_bot_qrcode',
        { query: { bot_type: '3' }, body: { local_token_list: [] }, signal: bindingSignal },
      );
      if (typeof qrcode !== 'string' || !qrcode || typeof qrContent !== 'string' || !qrContent) {
        throw new Error('微信未返回可用的绑定二维码。');
      }
      await showQR(qrContent);

      let pollOrigin = DEFAULT_ORIGIN;
      let pin;
      while (!bindingSignal.aborted) {
        const query = { qrcode };
        if (pin) query.verify_code = pin;
        const result = await requestJson(pollOrigin, 'get_qrcode_status', {
          query,
          signal: bindingSignal,
          timeoutMs: LONG_POLL_TIMEOUT,
        }).catch((error) => {
          if (['TIMEOUT', 'NETWORK', 502, 503, 504, 524].includes(error.code)) {
            return { status: 'wait' };
          }
          throw error;
        });
        if (result.status?.includes('need_verifycode')) {
          do {
            pin = await askPIN(bindingSignal);
            bindingSignal.throwIfAborted();
          } while (!/^\d+$/.test(pin));
          continue;
        }
        if (result.status === 'confirmed') {
          const { bot_token: token, ilink_bot_id: botId, ilink_user_id: ownerId, baseurl } = result;
          if (![token, botId, ownerId].every((item) => typeof item === 'string' && item.trim())) {
            throw new Error('微信绑定成功响应缺少账号资料，请重新连接。');
          }
          return { token, ownerId, botId, baseUrl: trustedOrigin(baseurl || pollOrigin) };
        }
        if (result.status === 'expired' || result.status === 'verify_code_blocked') break;
        if (result.status === 'binded_redirect') {
          throw new Error('微信提示此机器人已绑定，请使用原连接或在微信内检查绑定状态。');
        }
        if (result.status === 'scaned') pin = undefined;
        if (result.status === 'scaned_but_redirect' && result.redirect_host) {
          pollOrigin = trustedOrigin(`https://${result.redirect_host}`);
        }
        await delay(1000, undefined, { signal: bindingSignal });
      }
      bindingSignal.throwIfAborted();
    }
  } catch (error) {
    if (deadline.aborted && !signal?.aborted) {
      throw new Error('微信扫码超时，请重新运行连接命令。');
    }
    throw error;
  }
  throw new Error('微信二维码已失效，请重新运行连接命令。');
}

export function createWeChat({ token, ownerId, baseUrl }) {
  if (!token || !ownerId) throw new Error('缺少微信连接资料，请先扫码绑定。');
  const origin = trustedOrigin(baseUrl || DEFAULT_ORIGIN);
  const post = (path, body, signal, timeoutMs) => requestJson(origin, path, {
    body: { ...body, base_info: BASE_INFO },
    token,
    signal,
    timeoutMs,
  });
  let nextPollTimeout = LONG_POLL_TIMEOUT;

  function replyEnvelope(message, clientId = `wechat-companion-${randomUUID()}`) {
    if (message.from_user_id !== ownerId || message.group_id || message.message_type !== 1 || message.message_state === 1) {
      throw new Error('这条消息不属于已绑定账号的私聊。');
    }
    if (typeof message.context_token !== 'string' || !message.context_token.trim()) {
      throw new Error('微信消息缺少回复凭据。');
    }
    return {
      from_user_id: '', to_user_id: ownerId, client_id: clientId,
      message_type: 2, message_state: 2, context_token: message.context_token,
    };
  }

  return {
    async poll(cursor, signal) {
      try {
        const data = await post('getupdates', { get_updates_buf: cursor }, signal, nextPollTimeout);
        if (Number.isFinite(data.longpolling_timeout_ms) && data.longpolling_timeout_ms > 0) {
          nextPollTimeout = Math.max(1000, Math.min(120_000, data.longpolling_timeout_ms + 1000));
        }
        return data;
      } catch (error) {
        if (error.code === 'TIMEOUT') return { get_updates_buf: cursor, msgs: [] };
        throw error;
      }
    },
    async reply(message, text, signal, clientId) {
      let offset = 0;
      try {
        while (true) {
          const msg = replyEnvelope(message, offset === 0 ? clientId : undefined);
          let end = Math.min(offset + 4000, text.length);
          if (end < text.length && text.codePointAt(end - 1) > 0xffff) end--;
          msg.item_list = [{ type: 1, text_item: { text: text.slice(offset, end) } }];
          signal?.throwIfAborted();
          const result = await post('sendmessage', { msg }, signal);
          if (end === text.length) return result;
          offset = end;
        }
      } catch (error) {
        if (!offset) throw error;
        throw requestError('微信长消息已部分发送，后续结果未确认。', 'RESPONSE', error?.sessionExpired);
      }
    },
    downloadAttachment,
    async replyAttachment(message, attachment, signal, clientId) {
      const msg = replyEnvelope(message, clientId);
      msg.item_list = [await uploadAttachment(attachment, ownerId, post, signal)];
      signal?.throwIfAborted();
      return post('sendmessage', { msg }, signal);
    },
    notifyStart(signal) {
      return post('msg/notifystart', {}, signal, 5000);
    },
    notifyStop(signal) {
      return post('msg/notifystop', {}, signal, 5000);
    },
  };
}
