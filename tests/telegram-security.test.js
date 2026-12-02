const test = require('node:test');
const assert = require('node:assert/strict');
const Seller = require('../models/Seller');
const { linkTelegramSeller, resolveLinkedTelegramSeller } = require('../services/telegramLinkService');
const { hashTelegramConnectionToken } = require('../services/telegramSessionService');
const Listing = require('../models/Listing');
const Conversation = require('../models/Conversation');
const MessageRoutingService = require('../services/messageRoutingService');
const { runTool, toolDefinitions } = require('../services/sellerBusinessService');

test('Telegram linking uses an expiring, single-use token and does not trust usernames', async () => {
  const originalFindOne = Seller.findOne;
  const originalFindOneAndUpdate = Seller.findOneAndUpdate;
  const token = 'a'.repeat(64);
  let updateFilter;
  let update;
  const linkedSeller = { _id: 'seller-1', fullName: 'Seller' };
  Seller.findOne = async () => null;
  Seller.findOneAndUpdate = async (filter, updateArg) => {
    updateFilter = filter;
    update = updateArg;
    return linkedSeller;
  };
  try {
    const result = await linkTelegramSeller(`CONNECT_${token}`, { id: 991, username: 'untrusted_name' }, 992);
    assert.equal(result.seller, linkedSeller);
    assert.equal(updateFilter.telegramConnectionTokenHash, hashTelegramConnectionToken(token));
    assert.equal(updateFilter.telegramConnectionTokenUsedAt, null);
    assert.ok(updateFilter.telegramConnectionTokenExpiresAt.$gt instanceof Date);
    assert.equal(update.$set.telegramUserId, '991');
    assert.equal(update.$set.telegramConnected, true);
    assert.equal(update.$set.telegramUsername, 'untrusted_name');
    assert.equal(update.$unset.telegramConnectionTokenHash, 1);
  } finally {
    Seller.findOne = originalFindOne;
    Seller.findOneAndUpdate = originalFindOneAndUpdate;
  }
});

test('seller A cannot update seller B listing or reply to seller B conversation', async () => {
  const originalFindOne = Listing.findOne;
  const originalConversationFindOne = Conversation.findOne;
  let listingFilter;
  let conversationFilter;
  Listing.findOne = async (filter) => { listingFilter = filter; return null; };
  Conversation.findOne = (filter) => {
    conversationFilter = filter;
    return { lean: async () => null };
  };
  try {
    await assert.rejects(
      runTool('update_listing', { listingId: 'listing-b', price: 1 }, { seller: { _id: 'seller-a' } }),
      /not found or it does not belong/
    );
    assert.equal(String(listingFilter.sellerId), 'seller-a');
    await assert.rejects(
      MessageRoutingService.replyToBuyer('507f1f77bcf86cd799439011', '507f1f77bcf86cd799439022', 'hello'),
      /not owned by this seller/
    );
    assert.equal(String(conversationFilter.sellerId), '507f1f77bcf86cd799439011');
  } finally {
    Listing.findOne = originalFindOne;
    Conversation.findOne = originalConversationFindOne;
  }
});

test('seller lookup uses only linked Telegram numeric user ID and connected state', async () => {
  const originalFindOne = Seller.findOne;
  let query;
  Seller.findOne = async (value) => { query = value; return null; };
  try {
    assert.equal(await resolveLinkedTelegramSeller(123, 456), null);
    assert.deepEqual(query, { telegramUserId: '123', telegramConnected: true });
    assert.equal(await resolveLinkedTelegramSeller(null, 456), null);
  } finally {
    Seller.findOne = originalFindOne;
  }
});

test('listing tools reject missing seller context and scope detail lookups by seller ID', async () => {
  await assert.rejects(
    runTool('get_my_listings', {}, {}),
    /Seller account is not connected/
  );

  const originalFindOne = Listing.findOne;
  let query;
  Listing.findOne = async (filter) => {
    query = filter;
    return null;
  };
  try {
    await assert.rejects(
      runTool('get_listing', { listingId: 'listing-1' }, { seller: { _id: 'seller-1' } }),
      /Listing not found/
    );
    assert.equal(String(query.sellerId), 'seller-1');
    assert.equal(query._id, 'listing-1');
  } finally {
    Listing.findOne = originalFindOne;
  }
  assert.equal(toolDefinitions.some((tool) => /order|payment|earnings/i.test(tool.name)), false);
  assert.equal(toolDefinitions.some((tool) => Object.hasOwn(tool.parameters?.properties || {}, 'sellerId')), false);
});

test('Telegram linking accepts findOneAndUpdate results without a document save method', async () => {
  const originalFindOne = Seller.findOne;
  const originalFindOneAndUpdate = Seller.findOneAndUpdate;
  let updateFilter;
  let update;
  const linkedSeller = {
    _id: 'seller-2',
    fullName: 'Seller Two',
    telegramUserId: '991',
    telegramChatId: '992',
    telegramConnected: false,
    storeUrl: '',
  };

  Seller.findOne = async () => null;
  Seller.findOneAndUpdate = async (filter, updateArg) => {
    updateFilter = filter;
    update = updateArg;
    return linkedSeller;
  };

  try {
    const result = await linkTelegramSeller(`CONNECT_${'a'.repeat(64)}`, { id: 991, username: 'seller_two' }, 992);
    assert.equal(result.linked, true);
    assert.equal(updateFilter.telegramUserId, undefined);
    assert.equal(update.$set.telegramUserId, '991');
    assert.equal(result.seller.storeUrl, '');
  } finally {
    Seller.findOne = originalFindOne;
    Seller.findOneAndUpdate = originalFindOneAndUpdate;
  }
});

test('buyer message saves emit a conversation update event to buyer and seller rooms', async () => {
  const originalListingFindById = Listing.findById;
  const originalConversationFindOne = Conversation.findOne;
  const originalConversationCreate = Conversation.create;
  const originalMessageCreate = MessageRoutingService.__proto__ ? null : null;
  const originalUpdateOne = Conversation.updateOne;
  const previousSocket = global.__koomboSocketServer;

  const events = [];
  global.__koomboSocketServer = {
    to(room) {
      return {
        emit(event, payload) {
          events.push({ room, event, payload });
        },
      };
    },
  };

  Listing.findById = async () => ({ sellerId: 'seller-9', status: 'active', isActive: true });
  Conversation.findOne = async () => ({ _id: 'conv-123', buyerId: 'buyer-7', sellerId: 'seller-9', listingId: 'listing-9', status: 'open' });
  Conversation.create = async () => ({ _id: 'conv-123', buyerId: 'buyer-7', sellerId: 'seller-9', listingId: 'listing-9', status: 'open', toObject: () => ({ _id: 'conv-123', buyerId: 'buyer-7', sellerId: 'seller-9', listingId: 'listing-9', status: 'open' }) });
  Conversation.updateOne = async () => ({ ok: true });

  try {
    const { conversation, message } = await MessageRoutingService.saveBuyerMessage({
      buyerId: 'buyer-7',
      listingId: 'listing-9',
      text: 'Hello there',
      buyerName: 'Buyer Seven',
    });

    assert.equal(String(conversation._id), 'conv-123');
    assert.equal(message.text, 'Hello there');
    assert.ok(events.some((event) => event.room === 'buyer:buyer-7' && event.event === 'conversation:updated'));
    assert.ok(events.some((event) => event.room === 'seller:seller-9' && event.event === 'conversation:updated'));
  } finally {
    Listing.findById = originalListingFindById;
    Conversation.findOne = originalConversationFindOne;
    Conversation.create = originalConversationCreate;
    Conversation.updateOne = originalUpdateOne;
    global.__koomboSocketServer = previousSocket;
  }
});
