'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const linking = require('../services/telegramLinkService');
const mappingModel = require('../models/TelegramMessageMapping');
const business = require('../services/sellerBusinessService');
const telegram = require('../services/telegramService');
const messaging = require('../services/telegramMessaging');

test('seller Telegram reply maps to the linked seller conversation without AI', async () => {
  const oldResolve = linking.resolveLinkedTelegramSeller;
  const oldFind = mappingModel.findOne;
  const oldUpdateOne = mappingModel.updateOne;
  const oldReply = business.replyToBuyer;
  const oldRoutingReply = require('../services/messageRoutingService').replyToBuyer;
  const oldSend = telegram.sendMessage;
  const oldAgentSessionFind = require('../models/AgentSession').findOne;
  const oldAgentSessionCreate = require('../models/AgentSession').create;
  const oldAgentSessionUpdate = require('../models/AgentSession').updateOne;
  const oldAgentSessionFindOneAndUpdate = require('../models/AgentSession').findOneAndUpdate;
  const oldTelegramSessionFind = require('../models/TelegramSession').findOne;
  const oldTelegramSessionCreate = require('../models/TelegramSession').create;
  const oldConnectStateUpdateMany = require('../models/TelegramConnectState').updateMany;
  const fakeSession = { sellerId: 'seller-a', telegramUserId: '11', telegramChatId: '22', messages: [], draft: {}, pendingMedia: [], pendingAction: null, lastActivityAt: new Date(), save: async () => fakeSession };
  require('../models/AgentSession').findOne = async () => fakeSession;
  require('../models/AgentSession').create = async () => fakeSession;
  require('../models/AgentSession').updateOne = async () => ({ ok: true });
  require('../models/AgentSession').findOneAndUpdate = async () => fakeSession;
  require('../models/TelegramSession').findOne = async () => null;
  require('../models/TelegramSession').create = async () => ({ toObject: () => ({}) });
  require('../models/TelegramConnectState').updateMany = async () => ({ ok: true });
  let filter;
  let forwarded;
  linking.resolveLinkedTelegramSeller = async () => ({ _id: 'seller-a', aiEnabled: true });
  mappingModel.findOne = async (query) => { filter = query; return { _id: 'mapping-1', conversationId: '507f1f77bcf86cd799439022' }; };
  mappingModel.updateOne = async () => ({ ok: true });
  const fakeConversation = {
    _id: 'conversation-a',
    sellerId: 'seller-a',
    buyerId: 'buyer-a',
    listingId: 'listing-a',
    status: 'open',
  };
  require('../models/Conversation').findOne = () => ({ lean: async () => fakeConversation });
  require('../models/Message').create = async (doc) => ({ ...doc, createdAt: new Date(), toObject() { return { ...this }; } });
  require('../models/Conversation').findOneAndUpdate = async () => ({ _id: 'conversation-a', sellerId: 'seller-a', buyerId: 'buyer-a', listingId: 'listing-a', status: 'open' });
  require('../services/messageRoutingService').replyToBuyer = async (...args) => { forwarded = args; return { delivered: true }; };
  telegram.sendMessage = async () => ({ ok: true, result: { message_id: 1 } });
  const { handleTelegramSellerUpdate } = require('../services/telegramSellerController');
  try {
    const result = await handleTelegramSellerUpdate({ message: { chat: { id: 22 }, from: { id: 11 }, text: 'Yes, size 42 is available.', reply_to_message: { message_id: 900 } } });
    assert.equal(result.handled, true);
    assert.equal(result.replied, true);
    assert.deepEqual(filter, { telegramChatId: '22', telegramMessageId: 900, sellerId: 'seller-a' });
    assert.deepEqual(forwarded, ['seller-a', '507f1f77bcf86cd799439022', 'Yes, size 42 is available.']);
  } finally {
    linking.resolveLinkedTelegramSeller = oldResolve;
    mappingModel.findOne = oldFind;
    mappingModel.updateOne = oldUpdateOne;
    business.replyToBuyer = oldReply;
    require('../services/messageRoutingService').replyToBuyer = oldRoutingReply;
    telegram.sendMessage = oldSend;
    require('../models/AgentSession').findOne = oldAgentSessionFind;
    require('../models/AgentSession').create = oldAgentSessionCreate;
    require('../models/AgentSession').updateOne = oldAgentSessionUpdate;
    require('../models/AgentSession').findOneAndUpdate = oldAgentSessionFindOneAndUpdate;
    require('../models/TelegramSession').findOne = oldTelegramSessionFind;
    require('../models/TelegramSession').create = oldTelegramSessionCreate;
    require('../models/TelegramConnectState').updateMany = oldConnectStateUpdateMany;
  }
});

test('a Telegram reply that matches no mapping asks the seller to reply to a buyer card', async () => {
  const oldResolve = linking.resolveLinkedTelegramSeller;
  const oldFind = mappingModel.findOne;
  const oldSend = telegram.sendMessage;
  const sent = [];
  linking.resolveLinkedTelegramSeller = async () => ({ _id: 'seller-a', aiEnabled: true });
  mappingModel.findOne = async () => null;
  telegram.sendMessage = async (_chatId, text) => { sent.push(text); return { ok: true, result: { message_id: 1 } }; };
  const { handleTelegramSellerUpdate } = require('../services/telegramSellerController');
  try {
    const result = await handleTelegramSellerUpdate({ message: { chat: { id: 22 }, from: { id: 11 }, text: 'Hello?', reply_to_message: { message_id: 404 } } });
    assert.equal(result.handled, true);
    assert.equal(result.replyUnmatched, true);
    assert.match(sent.join('\n'), /could not match that reply/i);
  } finally {
    linking.resolveLinkedTelegramSeller = oldResolve;
    mappingModel.findOne = oldFind;
    telegram.sendMessage = oldSend;
  }
});

test('a bare CONNECT_ deep-link argument is recognised so connecting never fails silently', () => {
  assert.equal(messaging.extractConnectToken('/start CONNECT_abc123_xY-9'), 'CONNECT_abc123_xY-9');
  assert.equal(messaging.extractConnectToken('CONNECT_abc123_xY-9'), 'CONNECT_abc123_xY-9');
  assert.equal(messaging.extractConnectToken('hello there'), null);
});

test('buyer message cards tell the seller how to reply', async () => {
  const oldListingFind = require('../models/Listing').findById;
  require('../models/Listing').findById = () => ({
    select: () => ({ lean: async () => ({ title: 'Blue Hoodie', price: 120 }) }),
  });
  const messageRouting = require('../services/messageRoutingService');
  const oldSend = telegram.sendMessage;
  const oldSellerFind = require('../models/Seller').findById;
  const oldMappingUpdate = mappingModel.findOneAndUpdate;
  let sentText = '';
  require('../models/Seller').findById = () => ({
    select: () => ({ lean: async () => ({ _id: 'seller-a', telegramConnected: true, telegramChatId: '555' }) }),
  });
  telegram.sendMessage = async (_chatId, text) => { sentText = text; return { ok: true, result: { message_id: 777 } }; };
  mappingModel.findOneAndUpdate = async () => ({ ok: true });
  try {
    const delivery = await messageRouting.deliverToSeller({
      conversation: { _id: 'conv-1', sellerId: 'seller-a', listingId: 'listing-1' },
      message: { text: 'Is the size 42 available?' },
      buyerName: 'Ama',
    });
    assert.equal(delivery.delivered, true);
    assert.equal(delivery.telegramMessageId, 777);
    assert.match(sentText, /New buyer message/);
    assert.match(sentText, /Blue Hoodie/);
    assert.match(sentText, /GH₵120/);
    assert.match(sentText, /Ama/);
    assert.match(sentText, /Reply directly to this message/);
  } finally {
    require('../models/Listing').findById = oldListingFind;
    require('../models/Seller').findById = oldSellerFind;
    telegram.sendMessage = oldSend;
    mappingModel.findOneAndUpdate = oldMappingUpdate;
  }
});
