export const OPENAI_MODEL = 'gpt-6.2-sol';
export const DEFAULT_PROVIDER = Object.freeze({
  name: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  model: OPENAI_MODEL,
  protocol: 'responses',
});

export function normalizeProviderBaseUrl(value) {
  const address = typeof value === 'string' ? value.trim() : '';
  if (!/^https?:\/\//i.test(address) || address.length > 2048 || /[\u0000-\u0020\\?#]/.test(address)) {
    throw Object.assign(new Error('请填写服务商提供的 API 基础地址。'), { status: 400 });
  }
  let url;
  try {
    url = new URL(address);
  } catch {
    throw Object.assign(new Error('请填写有效的 API 基础地址。'), { status: 400 });
  }
  if (url.username || url.password || (url.protocol === 'http:' && !['127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw Object.assign(new Error('API 基础地址须使用 HTTPS，本机回环地址可以使用 HTTP。'), { status: 400 });
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (/\/(?:models|responses|chat\/completions)$/i.test(path)) {
    throw Object.assign(new Error('请填写 API 基础地址，去掉末尾的接口路径。'), { status: 400 });
  }
  return url.origin + path;
}

async function requestModelApi(apiKey, url, signal, timeoutMs, options) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(url, {
    ...options,
    headers: {
      ...options.headers,
      Authorization: `Bearer ${apiKey}`,
    },
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) {
    throw Object.assign(new Error(`模型服务返回 HTTP ${response.status}。`), { httpStatus: response.status });
  }
  return response.json();
}

export async function listModels(apiKey, baseUrl, signal) {
  const url = normalizeProviderBaseUrl(baseUrl) + '/models';
  const data = await requestModelApi(apiKey, url, signal, 15_000, { method: 'GET' });
  if (!Array.isArray(data?.data)) throw new Error('服务商未返回模型列表。');
  const names = data.data
    .map((model) => typeof model?.id === 'string' ? model.id.trim() : '')
    .filter(Boolean);
  return [...new Set(names)].sort();
}

export async function generateReply(apiKey, messages, signal, provider = DEFAULT_PROVIDER, project = false) {
  const baseUrl = normalizeProviderBaseUrl(provider.baseUrl);
  const { model, protocol } = provider;
  const responses = protocol === 'responses';
  const [system, ...input] = messages.map((message) => {
    const { role, content, image } = message;
    if (!image || !project || role !== 'user') return { role, content };
    return { role, content: responses
      ? [{ type: 'input_text', text: content }, { type: 'input_image', image_url: image }]
      : [{ type: 'text', text: content }, { type: 'image_url', image_url: { url: image } }] };
  });
  const requestBody = responses
    ? { model, instructions: system.content, input, store: false }
    : { model, messages: [system, ...input] };
  if (responses && baseUrl === DEFAULT_PROVIDER.baseUrl && model === OPENAI_MODEL) {
    requestBody.reasoning = { effort: 'low' };
    requestBody.max_output_tokens = project ? 8192 : 768;
  }
  const path = responses ? '/responses' : '/chat/completions';
  const data = await requestModelApi(apiKey, baseUrl + path, signal, project ? 120_000 : 60_000, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
  });
  if (!responses) {
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new Error('模型服务返回了空回复。');
    return text.trim();
  }
  if (data?.status !== 'completed' || !Array.isArray(data.output)) {
    throw new Error('模型服务未返回完整回复。');
  }

  const replies = [];
  for (const item of data.output) {
    if (item.type !== 'message' || item.role !== 'assistant') continue;
    for (const part of item.content) {
      if (part.type === 'output_text') replies.push(part.text);
      if (part.type === 'refusal') replies.push(part.refusal);
    }
  }
  const text = replies.join('\n').trim();
  if (!text) throw new Error('模型服务返回了空回复。');
  return text;
}
