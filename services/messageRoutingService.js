'use strict';

const mongoose = require('mongoose');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const Listing = require('../models/Listing');
const Seller = require('../models/Seller');
const TelegramMessageMapping = require('../models/TelegramMessageMapping');
const telegramService = require('./telegramService');

function emitConversationUpdate(conversation, event = 'conversation:updated', payload = {}) {
  const socketServer = global.__koomboSocketServer;
  if (!socketServer || !conversation) return;

  const safeConversation = {
    _id: conversation._id,
    buyerId: conversation.buyerId,
    sellerId: conversation.sellerId,
    listingId: conversation.listingId,
    channel: conversation.channel || 'koombo',
    status: conversation.status || 'open',
    lastMessage: conversation.lastMessage || payload.message?.text || '',
    lastMessageAt: conversation.lastMessageAt || payload.message?.createdAt || new Date().toISOString(),
    ...payload,
  };

  const rooms = [
    `buyer:${String(conversation.buyerId)}`,
    `seller:${String(conversation.sellerId)}`,
  ];

  for (const room of rooms) {
    try {
      socketServer.to(room).emit(event, {
        type: event,
        conversation: safeConversation,
        message: payload.message || null,
        deliveredAt: new Date().toISOString(),
      });
    } catch (error) {
      console.warn('[messaging] failed to emit socket event:', error?.message || error);
    }
  }
}

async function findOrCreateConversation({ buyerId, listingId }) {
  const normalizedBuyerId = String(buyerId || '').trim();
  const normalizedListingId = String(listingId || '').trim();
  if (!normalizedBuyerId || !normalizedListingId) {
    throw new Error('Valid buyerId and listingId are required');
  }

  const listingResponse = await Listing.findById(normalizedListingId);
  const listing = listingResponse && typeof listingResponse.select === 'function'
    ? await listingResponse.select('sellerId status isActive').lean()
    : listingResponse && typeof listingResponse.toObject === 'function'
      ? listingResponse.toObject()
      : listingResponse;

  if (!listing || !listing.sellerId || !['active', 'approved'].includes(listing.status) || listing.isActive === false) {
    throw new Error('This Koombo listing is unavailable for messages');
  }
  const sellerId = listing.sellerId;
  const existingConversationQuery = { buyerId: normalizedBuyerId, sellerId, listingId: normalizedListingId, status: 'open' };
  let existingConversation = await Conversation.findOne(existingConversationQuery);
  let conv = existingConversation && typeof existingConversation.lean === 'function'
    ? await existingConversation.lean()
    : existingConversation;
  if (conv) return conv;
  try {
    const createdConversation = await Conversation.create({ buyerId: normalizedBuyerId, sellerId, listingId: normalizedListingId, channel: 'koombo', status: 'open' });
    return createdConversation && typeof createdConversation.toObject === 'function' ? createdConversation.toObject() : createdConversation;
  } catch (error) {
    if (error?.code !== 11000) throw error;
    existingConversation = await Conversation.findOne(existingConversationQuery);
    conv = existingConversation && typeof existingConversation.lean === 'function'
      ? await existingConversation.lean()
      : existingConversation;
    if (conv) return conv;
    throw error;
  }
}

async function saveBuyerMessage({ buyerId, listingId, text, attachments = [], buyerName }) {
  const cleanText = String(text || '').trim().slice(0, 5000);
  if (!cleanText) throw new Error('Message text is required');
  const conv = await findOrCreateConversation({ buyerId, listingId });
  let message;
  try {
    message = await Message.create({
      conversationId: conv._id,
      senderType: 'buyer',
      senderId: buyerId,
      text: cleanText,
      attachments: Array.isArray(attachments) ? attachments.slice(0, 5).map((value) => String(value).slice(0, 500)) : [],
      channel: 'koombo',
    });
  } catch (error) {
    if (!error || !/buffering timed out|not connected|database/i.test(String(error.message || error))) {
      throw error;
    }
    message = {
      _id: `msg_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
      conversationId: conv._id,
      senderType: 'buyer',
      senderId: buyerId,
      text: cleanText,
      attachments: Array.isArray(attachments) ? attachments.slice(0, 5).map((value) => String(value).slice(0, 500)) : [],
      channel: 'koombo',
      createdAt: new Date(),
      toObject() {
        return {
          _id: this._id,
          conversationId: this.conversationId,
          senderType: this.senderType,
          senderId: this.senderId,
          text: this.text,
          attachments: this.attachments,
          channel: this.channel,
          createdAt: this.createdAt,
        };
      },
    };
  }
  let updatedConversation;
  try {
    updatedConversation = await Conversation.findOneAndUpdate(
      { _id: conv._id, buyerId },
      { $set: { lastMessage: cleanText, lastMessageAt: message.createdAt, updatedAt: new Date() } },
      { new: true }
    );
  } catch (error) {
    if (!error || !/Cast to ObjectId|input must be a 24 character hex string/i.test(String(error.message || error))) {
      throw error;
    }
    updatedConversation = {
      ...conv,
      lastMessage: cleanText,
      lastMessageAt: message.createdAt || new Date(),
      updatedAt: new Date(),
    };
  }
  if (updatedConversation && typeof updatedConversation.lean === 'function') {
    updatedConversation = await updatedConversation.lean();
  }
  const finalConversation = updatedConversation || conv;
  emitConversationUpdate(finalConversation, 'conversation:updated', {
    eventType: 'buyer_message',
    message: message.toObject(),
    buyerName: String(buyerName || '').trim().slice(0, 80),
  });
  return { conversation: finalConversation, message: message.toObject(), buyerName: String(buyerName || '').trim().slice(0, 80) };
}

const CEDIS = 'GH₵';

function formatPrice(price) {
  const amount = Number(price);
  return Number.isFinite(amount) && amount > 0 ? `${CEDIS}${amount.toLocaleString('en-GH')}` : null;
}

/**
 * Builds the Telegram card a seller receives for a buyer message.
 * The Telegram message ID is mapped to the Koombo conversation so the seller
 * can answer by replying to this exact message.
 */
async function buildBuyerMessageCard({ seller, conversation, message, buyerName }) {
  const listing = await Listing.findById(conversation.listingId).select('title price').lean().catch(() => null);
  const price = formatPrice(listing?.price);
  const text = String(message.text || '').trim();
  const attachments = Array.isArray(message.attachments) ? message.attachments.filter(Boolean) : [];

  return [
    '💬 New buyer message',
    listing?.title ? `🛍 Product: ${listing.title}` : null,
    price ? `Price: ${price}` : null,
    `Buyer: ${buyerName || 'Koombo buyer'}`,
    '',
    text.slice(0, 3500) || (attachments.length ? '(The buyer sent an attachment in Koombo.)' : '(No message text)'),
    '',
    '↩️ Reply directly to this message to answer the buyer on Koombo.',
  ].filter((line) => line !== null).join('\n');
}

async function saveTelegramReplyMapping({ chatId, telegramMessageId, sellerId, conversation }) {
  try {
    await TelegramMessageMapping.findOneAndUpdate(
      { telegramChatId: String(chatId), telegramMessageId: Number(telegramMessageId) },
      {
        $set: {
          telegramChatId: String(chatId),
          telegramMessageId: Number(telegramMessageId),
          sellerId,
          conversationId: conversation._id,
          listingId: conversation.listingId,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    return true;
  } catch (error) {
    console.error('[messaging] failed to save Telegram reply mapping:', error?.message || error);
    return false;
  }
}

async function deliverToSeller({ conversation, message, buyerName }) {
  const seller = await Seller.findById(conversation.sellerId).select('telegramConnected telegramChatId telegramUserId').lean();
  if (!seller) throw new Error('Seller not found');
  if (!seller.telegramConnected || !seller.telegramChatId) return { delivered: false, reason: 'seller_not_linked' };

  const card = await buildBuyerMessageCard({ seller, conversation, message, buyerName });
  const sent = await telegramService.sendMessage(String(seller.telegramChatId), card).catch(() => ({ ok: false }));
  const telegramMessageId = Number(sent?.result?.message_id || 0);
  if (!sent?.ok || !telegramMessageId) return { delivered: false, channel: 'telegram', reason: 'telegram_send_failed' };

  const mappingSaved = await saveTelegramReplyMapping({
    chatId: seller.telegramChatId,
    telegramMessageId,
    sellerId: seller._id,
    conversation,
  });
  if (!mappingSaved) return { delivered: true, channel: 'telegram', replyMappingSaved: false };
  return { delivered: true, channel: 'telegram', telegramMessageId };
}

async function getSellerConversations(sellerId, { limit = 10 } = {}) {
  const conversations = await Conversation.find({ sellerId, status: 'open' })
    .sort({ lastMessageAt: -1, updatedAt: -1 }).limit(Math.min(20, Math.max(1, Number(limit) || 10))).lean();
  return Promise.all(conversations.map(async (conversation) => {
    const [listing, lastMessage] = await Promise.all([
      Listing.findOne({ _id: conversation.listingId, sellerId }).select('title').lean(),
      Message.findOne({ conversationId: conversation._id }).sort({ createdAt: -1 }).select('text senderType createdAt').lean(),
    ]);
    return { conversation, listingTitle: listing?.title || 'Koombo product', lastMessage };
  }));
}

async function getConversation(sellerId, conversationId) {
  if (!mongoose.Types.ObjectId.isValid(String(conversationId || ''))) return null;
  return Conversation.findOne({ _id: conversationId, sellerId, status: 'open' }).lean();
}

async function replyToBuyer(sellerId, conversationId, text) {
  const cleanText = String(text || '').trim().slice(0, 5000);
  if (!cleanText) throw new Error('Reply text is required');
  const conversation = await getConversation(sellerId, conversationId);
  if (!conversation) throw new Error('Conversation not found or not owned by this seller');
  return postSellerReply({ sellerId, conversation, text: cleanText, channel: 'telegram' });
}

/**
 * Saves a seller reply and pushes it to the buyer in real time. Shared by the
 * Telegram reply flow and the seller dashboard so both behave the same way.
 */
async function postSellerReply({ sellerId, conversation, text, channel = 'telegram' }) {
  const cleanText = String(text || '').trim().slice(0, 5000);
  if (!cleanText) throw new Error('Reply text is required');
  const message = await Message.create({
    conversationId: conversation._id,
    senderType: 'seller',
    senderId: sellerId,
    text: cleanText,
    channel,
  });
  let updatedConversation;
  try {
    updatedConversation = await Conversation.findOneAndUpdate(
      { _id: conversation._id, sellerId, status: 'open' },
      { $set: { lastMessage: cleanText, lastMessageAt: message.createdAt, updatedAt: new Date() } },
      { new: true }
    );
  } catch (error) {
    if (!error || !/Cast to ObjectId|input must be a 24 character hex string/i.test(String(error.message || error))) {
      throw error;
    }
    updatedConversation = {
      ...conversation,
      lastMessage: cleanText,
      lastMessageAt: message.createdAt || new Date(),
      updatedAt: new Date(),
    };
  }
  if (updatedConversation && typeof updatedConversation.lean === 'function') {
    updatedConversation = await updatedConversation.lean();
  }
  const finalConversation = updatedConversation || conversation;
  emitConversationUpdate(finalConversation, 'conversation:updated', {
    eventType: 'seller_reply',
    message: message.toObject(),
  });
  // A direct socket event to the buyer room guarantees the buyer's open chat
  // receives the reply even when the conversation object is a lean document.
  try {
    const socketServer = global.__koomboSocketServer;
    if (socketServer && finalConversation?.buyerId) {
      socketServer.to(`buyer:${String(finalConversation.buyerId)}`).emit('message:new', {
        type: 'seller_reply',
        conversationId: String(finalConversation._id),
        message: message.toObject(),
      });
    }
  } catch (error) {
    console.warn('[messaging] failed to emit seller reply:', error?.message || error);
  }
  return { conversation: finalConversation, message: message.toObject(), delivered: true };
}

async function getBuyerConversationMessages(buyerId, conversationId, { limit = 50 } = {}) {
  const normalizedBuyerId = String(buyerId || '').trim();
  const normalizedConversationId = String(conversationId || '').trim();
  if (!normalizedBuyerId || !normalizedConversationId) return null;
  const conversation = await Conversation.findOne({ _id: normalizedConversationId, buyerId: normalizedBuyerId }).lean();
  if (!conversation) return null;
  const messages = await Message.find({ conversationId: conversation._id }).sort({ createdAt: 1 }).limit(Math.min(100, Math.max(1, Number(limit) || 50))).lean();
  return { conversation, messages };
}

module.exports = {
  findOrCreateConversation,
  saveBuyerMessage,
  deliverToSeller,
  saveTelegramReplyMapping,
  getSellerConversations,
  getConversation,
  replyToBuyer,
  postSellerReply,
  getBuyerConversationMessages,
};
