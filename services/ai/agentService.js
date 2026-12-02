'use strict';

const AgentSession = require('../../models/AgentSession');
const provider = require('./provider');

const MEMORY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_HISTORY = 8;

async function getSession({ seller, telegramUserId, telegramChatId }) {
  let session = await AgentSession.findOne({ sellerId: seller._id, telegramUserId: String(telegramUserId) });
  if (!session) {
    session = await AgentSession.create({ sellerId: seller._id, telegramUserId: String(telegramUserId), telegramChatId: String(telegramChatId), messages: [], draft: {}, pendingMedia: [] });
  }
  const lastActivity = new Date(session.lastActivityAt || session.updatedAt || 0).getTime();
  if (Date.now() - lastActivity > MEMORY_TTL_MS) {
    session.messages = [];
    session.draft = {};
    session.pendingMedia = [];
    session.pendingAction = null;
  }
  session.telegramChatId = String(telegramChatId);
  session.lastActivityAt = new Date();
  return session;
}

async function interpretMessage({ seller, telegramUserId, telegramChatId, userText }) {
  const text = String(userText || '').trim().slice(0, 4000);
  if (!text) throw Object.assign(new Error('A text request is required.'), { code: 'AI_EMPTY_INPUT' });
  const session = await getSession({ seller, telegramUserId, telegramChatId });
  const history = (session.messages || []).filter((message) => ['user', 'assistant'].includes(message.role) && typeof message.content === 'string').slice(-MAX_HISTORY);
  session.messages.push({ role: 'user', content: text, createdAt: new Date() });
  const intent = await provider.generateIntent({ seller, sellerId: String(seller._id), userText: text, history });
  session.messages.push({ role: 'assistant', content: JSON.stringify({ intent: intent.intent, arguments: intent.arguments }), createdAt: new Date() });
  session.messages = session.messages.slice(-MAX_HISTORY);
  session.lastActivityAt = new Date();
  await session.save();
  return { intent: intent.intent, arguments: intent.arguments };
}

module.exports = { interpretMessage, getSession };
