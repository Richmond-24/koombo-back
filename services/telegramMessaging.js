'use strict';

/**
 * Telegram side of buyer ↔ seller messaging.
 *
 * Flow:
 *   1. A buyer messages a listing on Koombo.
 *   2. messageRoutingService.deliverToSeller pushes a card to the seller's
 *      Telegram chat and maps that Telegram message id to the conversation.
 *   3. The seller replies to that Telegram message (or uses /reply).
 *   4. This module posts the reply into the Koombo conversation, which emits a
 *      socket event so the buyer sees it instantly in the app.
 */

const telegram = require('./telegramService');
const Seller = require('../models/Seller');
const Conversation = require('../models/Conversation');
const TelegramMessageMapping = require('../models/TelegramMessageMapping');
const { resolveLinkedTelegramSeller } = require('./telegramLinkService');
const messageRouting = require('./messageRoutingService');
const { allow } = require('./telegramRateLimiter');

const MAX_REPLY_LENGTH = 4000;
const ONBOARDING_SESSION_WINDOW_MS = 1000 * 60 * 60;

/**
 * When a seller connects from the onboarding wizard, the wizard only has a
 * nonce to poll with. Stamp the nonce row so the step flips to "connected"
 * the moment /start succeeds, instead of waiting for a dashboard session.
 */
async function markOnboardingLinked(seller) {
  if (!seller?._id) return;
  try {
    const TelegramConnectState = require('../models/TelegramConnectState');
    await TelegramConnectState.updateMany(
      {
        sellerId: seller._id,
        status: 'pending',
        createdAt: { $gte: new Date(Date.now() - ONBOARDING_SESSION_WINDOW_MS) },
      },
      {
        $set: {
          status: 'connected',
          telegramUserId: String(seller.telegramUserId || ''),
          telegramUsername: seller.telegramUsername || null,
          telegramChatId: seller.telegramChatId || null,
        },
      },
    );
  } catch (error) {
    console.warn('[telegramMessaging] could not stamp onboarding state:', error?.message || error);
  }
}

async function sendReplyPrompt(chatId, mapping) {
  const sent = await telegram.sendMessage(
    chatId,
    '✍️ Send your reply to this buyer now, or use /cancel to stop.\n\nThe next message you send will be delivered to the buyer on Koombo.',
  );
  return sent;
}

/**
 * Best-effort recognition of a connection deep-link argument.
 * The bot is expected to send /start CONNECT_<token>_<nonce>; this helper makes
 * the connect flow tolerate the argument arriving without the /start command.
 */
function extractConnectToken(text) {
  const match = /(?:^|\s)(CONNECT_[A-Za-z0-9]+(?:_[A-Za-z0-9_-]+)?)(?:\s|$)/i.exec(String(text || ''));
  return match ? match[1] : null;
}

async function notifyUnmatchedReply(chatId) {
  await telegram.sendMessage(
    chatId,
    [
      'I could not match that reply to a Koombo buyer conversation.',
      '',
      'Reply directly to the buyer message card (the “💬 New buyer message” card) so the answer reaches the right buyer.',
      'You can also open your conversations with /messages.',
    ].join('\n'),
  );
}

/**
 * Handles a Telegram message that replies to a buyer message card.
 * Returns { handled: true } once a response was produced.
 */
async function handleReplyToMapping({ seller, chatId, telegramUserId, replyToMessageId, text }) {
  const mapping = await TelegramMessageMapping.findOne({
    telegramChatId: String(chatId),
    telegramMessageId: Number(replyToMessageId),
    sellerId: seller._id,
  });
  if (!mapping) {
    await notifyUnmatchedReply(chatId);
    return { handled: true, replyUnmatched: true };
  }

  if (!allow(`seller-reply:${String(seller._id)}`, { limit: 30, windowMs: 60_000 })) {
    await telegram.sendMessage(chatId, 'You are replying very quickly. Wait a moment and send the reply again.');
    return { handled: true, limited: true };
  }

  try {
    await messageRouting.replyToBuyer(seller._id, mapping.conversationId, text);
    // Keep the conversation "awaiting reply" cleared for the next message.
    await TelegramMessageMapping.updateOne(
      { _id: mapping._id },
      { $set: { repliedAt: new Date() } },
    ).catch(() => null);
    await telegram.sendMessage(chatId, '✅ Sent to the buyer on Koombo.');
    return { handled: true, replied: true, conversationId: String(mapping.conversationId) };
  } catch (error) {
    console.error('[telegramMessaging] reply failed:', error?.message || error);
    await telegram.sendMessage(
      chatId,
      'I could not deliver that reply. The conversation may have been closed by the buyer or removed. Use /messages to check your open conversations.',
    );
    return { handled: true, replyFailed: true };
  }
}

async function showConversations(seller, chatId) {
  const conversations = await messageRouting.getSellerConversations(seller._id, { limit: 8 });
  if (!conversations.length) {
    await telegram.sendMessage(chatId, '💬 You have no open buyer conversations yet. New messages from buyers on Koombo will appear here automatically.');
    return { handled: true };
  }

  await telegram.sendMessage(chatId, '💬 Your open buyer conversations\n\nReply to a message below to answer that buyer.');

  for (const item of conversations) {
    const conversation = item.conversation;
    const last = item.lastMessage || {};
    const who = last.senderType === 'seller' ? 'You' : 'Buyer';
    const body = [
      `💬 ${item.listingTitle || 'Koombo product'}`,
      '',
      `${who}: ${String(last.text || 'Open the conversation to continue.').slice(0, 500)}`,
      '',
      '↩️ Reply directly to this message to answer the buyer.',
    ].join('\n');

    const sent = await telegram.sendMessage(chatId, body);
    const telegramMessageId = Number(sent?.result?.message_id || sent?.message_id || 0);
    if (telegramMessageId) {
      await messageRouting.saveTelegramReplyMapping({
        chatId,
        telegramMessageId,
        sellerId: seller._id,
        conversation,
      });
    }
  }
  return { handled: true };
}

/**
 * /reply — lets a seller answer the most recent buyer conversation without
 * having to find the original card.
 */
async function startReplyToLatest(seller, chatId) {
  const conversations = await messageRouting.getSellerConversations(seller._id, { limit: 1 });
  const conversation = conversations[0]?.conversation;
  if (!conversation) {
    await telegram.sendMessage(chatId, '💬 There is no open buyer conversation to reply to yet.');
    return { handled: true };
  }

  const sent = await telegram.sendMessage(
    chatId,
    `✍️ Reply to the latest buyer conversation about “${conversations[0].listingTitle || 'your product'}”.\n\nSend your message now, or /cancel to stop.`,
  );
  const telegramMessageId = Number(sent?.result?.message_id || sent?.message_id || 0);
  if (telegramMessageId) {
    await messageRouting.saveTelegramReplyMapping({
      chatId,
      telegramMessageId,
      sellerId: seller._id,
      conversation,
    });
  }
  return { handled: true, awaitingReply: true };
}

module.exports = {
  extractConnectToken,
  markOnboardingLinked,
  handleReplyToMapping,
  showConversations,
  startReplyToLatest,
  sendReplyPrompt,
};
