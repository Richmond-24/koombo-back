'use strict';

const telegramService = require('../telegramService');
const { resolveLinkedTelegramSeller } = require('../telegramLinkService');
const { interpretMessage } = require('./agentService');
const { executeSellerIntent } = require('./sellerIntentExecutor');

async function handleTelegramAgentMessage({ message }) {
  if (!message?.chat?.id || !message?.from?.id) return { handled: false };
  const chatId = message.chat.id;
  const telegramUserId = String(message.from.id);
  const seller = await resolveLinkedTelegramSeller(telegramUserId, chatId);
  if (!seller) {
    await telegramService.sendMessage(chatId, 'Please link this Telegram account with the secure one-time Koombo seller link first.');
    return { handled: true, unauthorized: true };
  }
  const text = String(message.text || message.caption || '').trim();
  if (!text) {
    await telegramService.sendMessage(chatId, 'I can help with text requests. Use /addproduct before sending product photos or videos.');
    return { handled: true };
  }
  try {
    const intent = await interpretMessage({ seller, telegramUserId, telegramChatId: chatId, userText: text });
    await executeSellerIntent({ ...intent, seller, telegramUserId, telegramChatId: chatId, telegramService });
    return { handled: true, intent: intent.intent };
  } catch (error) {
    console.error('[agent] structured intent processing failed:', { code: error?.code, classification: error?.classification, status: error?.status });
    await telegramService.sendMessage(chatId, 'AI assistance is temporarily unavailable. Deterministic commands still work: /products, /stock, /addproduct, /messages, /help.');
    return { handled: true, unavailable: true };
  }
}

module.exports = { handleTelegramAgentMessage };
