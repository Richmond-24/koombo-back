'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const AgentSession = require('../models/AgentSession');
const business = require('../services/sellerBusinessService');
const { executeSellerIntent } = require('../services/ai/sellerIntentExecutor');

function session() { return { draft: {}, pendingAction: null, pendingMedia: [], save: async function save() {} }; }

test('product actions ask sellers to choose between multiple matching listings', async () => {
  const originalFind = business.matchSellerListing;
  const originalSend = require('../services/telegramService').sendMessage;
  const originalSession = AgentSession.findOne;
  let sent = '';
  business.matchSellerListing = async () => ({ status: 'ambiguous', choices: ['Black Hoodie', 'Blue Hoodie'] });
  require('../services/telegramService').sendMessage = async (_chat, text) => { sent = text; };
  AgentSession.findOne = async () => session();
  try {
    await executeSellerIntent({ intent: 'DELETE_PRODUCT', arguments: { productName: 'hoodie' }, seller: { _id: 'seller-1' }, telegramUserId: 10, telegramChatId: 20, telegramService: require('../services/telegramService') });
    assert.match(sent, /Which product did you mean/);
    assert.match(sent, /Black Hoodie/);
  } finally {
    business.matchSellerListing = originalFind;
    require('../services/telegramService').sendMessage = originalSend;
    AgentSession.findOne = originalSession;
  }
});

test('AI product update resolves its listing ID through the seller business layer and stages confirmation', async () => {
  const originalFind = business.matchSellerListing;
  const originalSend = require('../services/telegramService').sendMessage;
  const originalSession = AgentSession.findOne;
  const pending = session();
  let sent = '';
  business.matchSellerListing = async (sellerId, name) => {
    assert.equal(sellerId, 'seller-a');
    assert.equal(name, 'Nike Air Max');
    return { status: 'match', listing: { _id: 'listing-owned-by-backend', title: 'Nike Air Max', price: 850, stock: 4 } };
  };
  require('../services/telegramService').sendMessage = async (_chat, text) => { sent = text; };
  AgentSession.findOne = async () => pending;
  try {
    await executeSellerIntent({ intent: 'UPDATE_PRICE', arguments: { productName: 'Nike Air Max', price: 750 }, seller: { _id: 'seller-a' }, telegramUserId: 10, telegramChatId: 20, telegramService: require('../services/telegramService') });
    assert.equal(pending.pendingAction.args.listingId, 'listing-owned-by-backend');
    assert.equal(pending.pendingAction.args.update.price, 750);
    assert.match(sent, /Reply Yes or \/confirm/);
  } finally {
    business.matchSellerListing = originalFind;
    require('../services/telegramService').sendMessage = originalSend;
    AgentSession.findOne = originalSession;
  }
});
