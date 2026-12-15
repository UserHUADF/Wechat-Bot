import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import { reviewMemory } from './auto-memory.mjs';
import { createCompanionService } from './companion-service.mjs';

const MEMORY_SUBJECT = '以后叫我小鹿';
const HABIT = '我每周末跑步';

async function setup(t, classify, heldReply) {
  const dataDir = await mkdtemp(join(tmpdir(), 'wechat-auto-memory-test-'));
  const inbox = [];
  const sent = [];
  const reviews = [];
  const replies = [];
  let service;
  t.after(async () => {
    await service?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  await writeFile(join(dataDir, 'account.json'), JSON.stringify({
    token: 'wechat-token', ownerId: 'owner', botId: 'bot', baseUrl: 'https://ilinkai.weixin.qq.com',
  }));
  await writeFile(join(dataDir, 'provider.json'), JSON.stringify({
    name: '测试', model: 'mock', key: 'model-key', protocol: 'responses', baseUrl: 'https://mock.invalid/v1',
  }));

  t.mock.method(globalThis, 'fetch', async (url, { body, signal }) => {
    if (String(url) === 'https://mock.invalid/v1/responses') {
      const payload = JSON.parse(body);
      let text = '普通聊天回复';
      if (payload.instructions.startsWith('你是自动长期记忆筛选器。')) {
        const review = { input: payload.input, instructions: payload.instructions, sentCount: sent.length, signal };
        reviews.push(review);
        text = JSON.stringify(await classify(review));
      } else {
        replies.push(payload.instructions);
      }
      return Response.json({ status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
      ] });
    }
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/getupdates')) {
      while (!inbox.length) await delay(5, undefined, { signal });
      return Response.json({ msgs: inbox.splice(0) });
    }
    if (pathname.endsWith('/sendmessage')) {
      const message = JSON.parse(body).msg;
      sent.push(message);
      if (heldReply?.contextToken === message.context_token) await heldReply.finished;
    }
    return Response.json({ ret: 0 });
  });

  service = await createCompanionService({ dataDir });
  function receive(id, text, timestamp = Date.now()) {
    inbox.push({
      message_id: id, message_type: 1, from_user_id: 'owner', create_time_ms: timestamp,
      context_token: `context-${id}`, item_list: [{ type: 1, text_item: { text } }],
    });
  }
  async function restart() {
    await service.stop();
    service = await createCompanionService({ dataDir });
    return service;
  }
  return { service, receive, restart, sent, reviews, replies };
}

test('自动记忆只读取当条私聊，回复成功后保存，并尊重停用和查重', async (t) => {
  const holdReply = Promise.withResolvers();
  t.after(() => holdReply.resolve());
  const { service, receive, restart, reviews, replies, sent } = await setup(t, ({ input }) => {
    return JSON.parse(input[0].content).message === HABIT
      ? { category: 'habit', quote: HABIT }
      : { category: 'address', quote: MEMORY_SUBJECT };
  }, { contextToken: 'context-4', finished: holdReply.promise });
  assert.equal(service.getState().autoMemoryEnabled, false);
  service.addMemory({ text: '我喜欢听爵士演出。' });
  receive(1, '我每天都喝无糖咖啡。');
  await t.waitFor(() => assert.equal(service.getState().messages.at(-1)?.status, 'accepted'));
  assert.equal(reviews.length, 0);

  const beforeEnable = Date.now() - 1_000;
  await service.setAutoMemory(true);
  assert.equal(service.getState().autoMemoryEnabled, true);
  receive(2, '以后叫我旧名字', beforeEnable);
  receive(3, '记住这条密码 abc12345');
  await t.waitFor(() => assert.equal(service.getState().messages.filter(({ status }) => status === 'accepted').length, 3));
  assert.equal(reviews.length, 0);

  receive(4, MEMORY_SUBJECT);
  await t.waitFor(() => assert.equal(sent.length, 4));
  assert.equal(service.getState().messages.at(-1)?.status, 'sending');
  assert.equal(reviews.length, 0);
  holdReply.resolve();
  await t.waitFor(() => assert.equal(service.getState().memories.length, 2));
  const candidate = service.getState().memories.find(({ source }) => source === 'automatic');
  assert.equal(candidate.text, MEMORY_SUBJECT);
  assert.equal(candidate.category, 'address');
  assert.equal(candidate.enabled, true);
  assert.ok(service.getState().memories.some(({ source, text }) => source === 'manual' && text === '我喜欢听爵士演出。'));
  assert.equal(reviews[0].sentCount, 4);
  assert.deepEqual(reviews[0].input, [{ role: 'user', content: JSON.stringify({ message: MEMORY_SUBJECT }) }]);
  assert.doesNotMatch(reviews[0].instructions, /爵士演出|无糖咖啡|旧名字|abc12345|普通聊天回复/);

  receive(5, '我们接着聊吧。');
  await t.waitFor(() => assert.equal(sent.length, 5));
  assert.match(replies.at(-1), new RegExp(MEMORY_SUBJECT));
  service.updateMemory(candidate.id, { text: candidate.text, enabled: false });
  receive(6, MEMORY_SUBJECT);
  await t.waitFor(() => assert.equal(reviews.length, 2));
  assert.doesNotMatch(replies.at(-1), new RegExp(MEMORY_SUBJECT));
  receive(7, HABIT);
  await t.waitFor(() => assert.ok(service.getState().memories.some(({ text }) => text === HABIT)));
  const reopened = await restart();
  assert.equal(reopened.getState().autoMemoryEnabled, true);
  assert.equal(reopened.getState().memories.length, 3);
  const saved = reopened.getState().memories.find(({ id }) => id === candidate.id);
  assert.equal(saved.enabled, false);
});

test('模型不能改写原话或把临时、含糊和敏感片段作为记忆', async () => {
  for (const message of ['今天好累', '下周六买菜', '我可能喜欢下雨天', '记住我的验证码1234']) {
    assert.equal(await reviewMemory(message, () => assert.fail('不应发给筛选模型')), null);
  }
  const ask = async () => JSON.stringify({ category: 'habit', quote: '我每周末游泳' });
  assert.equal(await reviewMemory(HABIT, ask), null);
});

test('失败或关闭自动记录时，普通回复继续且迟到的候选不会写入', async (t) => {
  const pending = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  t.after(() => pending.resolve(null));
  const { service, receive, restart, sent, reviews } = await setup(t, async ({ input }) => {
    if (JSON.parse(input[0].content).message !== MEMORY_SUBJECT) throw new Error('模拟筛选接口失败');
    const result = await pending.promise;
    delivered.resolve();
    return result;
  });
  await service.setAutoMemory(true);
  receive(1, HABIT);
  await t.waitFor(() => assert.equal(reviews.length, 1));
  receive(2, MEMORY_SUBJECT);
  await t.waitFor(() => assert.equal(reviews.length, 2));

  receive(3, '嗯，谢谢你。');
  await t.waitFor(() => assert.equal(sent.length, 3));
  await service.setAutoMemory(false);
  assert.ok(reviews[1].signal.aborted);
  pending.resolve({ category: 'address', quote: MEMORY_SUBJECT });
  await delivered.promise;
  await yieldTurn();
  assert.deepEqual(service.getState().memories, []);
  const reopened = await restart();
  assert.equal(reopened.getState().autoMemoryEnabled, false);
  assert.deepEqual(reopened.getState().memories, []);
  assert.equal(reopened.getState().messages.filter(({ status }) => status === 'accepted').length, 3);
});
