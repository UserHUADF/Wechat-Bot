export const SYSTEM_PROMPT = [
  '你是一个用中文聊天的 AI 伙伴。回复自然、温和，先理解对方当下的需求。',
  '遵循本轮明确给出的格式、长度和交流方式。用户要求只回复指定文字时，逐字回复。',
  '只根据对方说过的内容回忆，细节不确定时直说。对方只想倾诉时，只回应倾诉本身。',
  '遇到多项条件的问题，先逐项核对再回答。平常用一到三句话。',
].join('');

const RESET_MESSAGES = new Set(['新对话', '开启新对话', '/new']);
const HISTORY_TURNS = 6;
const HISTORY_CHARACTERS = 3600;

export function isResetMessage(text) {
  return RESET_MESSAGES.has(text);
}

function privateItems(message, ownerId) {
  return message.message_type === 1 && message.message_state !== 1 && message.from_user_id === ownerId &&
    !message.group_id && typeof message.context_token === 'string' && message.context_token.trim() &&
    Array.isArray(message.item_list) && !message.item_list.some((item) => item?.is_completed === false) ? message.item_list : [];
}

export function messageAttachments(message, ownerId) {
  return privateItems(message, ownerId).filter((item) => [2, 3, 4].includes(item?.type));
}

export function messageText(message, ownerId) {
  return privateItems(message, ownerId)
    .filter((item) => item?.type === 1 && typeof item.text_item?.text === 'string')
    .map((item) => item.text_item.text)
    .join('\n')
    .trim();
}

export function createCompanion(generate) {
  const history = [];

  return async function respond(text, deliver, signal) {
    if (isResetMessage(text)) {
      await deliver('已经开启新对话。接下来想聊什么？');
      history.length = 0;
      return;
    }

    if (text.length > 1200) {
      await deliver('这条消息有点长。可以分几条发给我。');
      return;
    }

    const userMessage = { role: 'user', content: text };
    let answer;
    try {
      answer = await generate([
        { role: 'system', content: SYSTEM_PROMPT }, ...history, userMessage,
      ], signal);
    } catch (error) {
      if (signal.aborted) throw error;
      const status = error.httpStatus ? `（OpenAI API HTTP ${error.httpStatus}）` : '';
      console.warn(`模型暂时未能生成回复${status}。`);
      await deliver('刚才没能生成回复，你可以再发一次。');
      return;
    }

    await deliver(answer);
    history.push(userMessage, { role: 'assistant', content: answer });
    while (history.length > HISTORY_TURNS * 2 ||
      history.reduce((size, message) => size + message.content.length, 0) > HISTORY_CHARACTERS) {
      history.splice(0, 2);
    }
  };
}
