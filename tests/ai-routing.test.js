'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const AgentSession = require('../models/AgentSession');
const Seller = require('../models/Seller');
const business = require('../services/sellerBusinessService');
const telegram = require('../services/telegramService');
const linking = require('../services/telegramLinkService');

test('known product read is executed locally and unrecognized text is left for AI escalation', async () => {
  const originalResolve = linking.resolveLinkedTelegramSeller;
  const originalSession = AgentSession.findOne;
  const originalListings = business.getSellerListings;
  const originalSend = telegram.sendMessage;
  const originalSellerFindOne = Seller.findOne;
  let sent = '';
  linking.resolveLinkedTelegramSeller = async () => ({ _id: '507f1f77bcf86cd799439011', fullName: 'Seller', aiEnabled: true });
  const { handleTelegramSellerUpdate } = require('../services/telegramSellerController');
  AgentSession.findOne = async () => ({ draft: {}, pendingAction: null, pendingMedia: [], save: async () => {} });
  business.getSellerListings = async () => [{ title: 'Blue Hoodie', price: 50, stock: 3, status: 'active' }];
  telegram.sendMessage = async (_chatId, text) => { sent = text; return { ok: true }; };
  Seller.findOne = async () => null;
  try {
    const known = await handleTelegramSellerUpdate({ message: { chat: { id: 22 }, from: { id: 11 }, text: 'show my products' } });
    assert.equal(known.handled, true);
    assert.equal(known.deterministic, true);
    assert.match(sent, /Blue Hoodie/);
    const unknown = await handleTelegramSellerUpdate({ message: { chat: { id: 22 }, from: { id: 11 }, text: 'Tell me a joke' } });
    assert.deepEqual(unknown, { handled: false });
  } finally {
    linking.resolveLinkedTelegramSeller = originalResolve;
    AgentSession.findOne = originalSession;
    business.getSellerListings = originalListings;
    telegram.sendMessage = originalSend;
    Seller.findOne = originalSellerFindOne;
  }
});
