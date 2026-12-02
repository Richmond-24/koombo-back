'use strict';

const business = require('../sellerBusinessService');
const productFlow = require('../productCreationFlow');
const { getSession: getAgentSession } = require('./agentService');

async function getSession({ seller, telegramUserId, telegramChatId }) {
  return getAgentSession({ seller, telegramUserId, telegramChatId });
}

async function send(chatId, text, telegramService) {
  await telegramService.sendMessage(chatId, text);
}

function matchMessage(result, productName, action) {
  if (result.status === 'not_found') return `I couldn't find “${productName}” in your products.`;
  if (result.status === 'ambiguous') return `I found more than one match. Which product did you mean?\n${result.choices.map((title) => `• ${title}`).join('\n')}`;
  return null;
}

async function executeSellerIntent({ intent, arguments: args = {}, seller, telegramUserId, telegramChatId, telegramService }) {
  const chatId = telegramChatId;
  const sendReply = (message) => send(chatId, message, telegramService);
  if (!seller?._id) throw new Error('Authenticated seller is required.');

  if (intent === 'HELP') return sendReply('I can manage products, stock, buyer conversations, and store activity. Try “show my products”, “what is running low”, or “I want to list a product”.');
  if (intent === 'UNAVAILABLE_BUSINESS_DATA') return sendReply('Order, payment, and verified revenue data are not available in this backend.');
  if (intent === 'GET_PRODUCTS') {
    const products = await business.getSellerListings(seller._id, { limit: 20 });
    return sendReply(products.length ? `🛍 Your products\n${products.map((item) => `• ${item.title} — GH₵${item.price} · stock ${item.stock ?? 0} · ${item.status}`).join('\n')}` : 'You have no products yet. Say “I want to list a product” to begin.');
  }
  if (intent === 'GET_INVENTORY' || intent === 'GET_LOW_STOCK') {
    const rows = intent === 'GET_INVENTORY' ? await business.getInventory(seller._id) : await business.getLowStockProducts(seller._id, args.lowStockThreshold ?? 5);
    return sendReply(rows.length ? `${intent === 'GET_INVENTORY' ? '📦 Your stock' : '⚠️ Low stock'}\n${rows.map((item) => `• ${item.title}: ${item.stock} left`).join('\n')}` : intent === 'GET_INVENTORY' ? 'No products found.' : 'No products are at or below that stock level.');
  }
  if (intent === 'GET_STORE_INFO') {
    const profile = await business.getSellerProfile(seller._id);
    return sendReply(`🏪 ${profile.businessName || profile.fullName || 'Your store'}\nStatus: ${profile.status || 'available'}${profile.location ? `\nLocation: ${profile.location}` : ''}`);
  }
  if (intent === 'GET_STORE_ACTIVITY') {
    const activity = await business.getStoreActivity(seller._id);
    return sendReply(activity.products.length ? `📊 Stored product activity\n${activity.products.slice(0, 10).map((item) => `• ${item.title}: ${item.views} views · ${item.recordedSales} recorded sales`).join('\n')}` : 'No stored product activity is available.');
  }
  if (intent === 'GET_MESSAGES') return sendReply('Use /messages to open your buyer conversations. Reply directly to a buyer message in Telegram to respond.');
  if (intent === 'CREATE_PRODUCT') {
    const session = await getSession({ seller, telegramUserId, telegramChatId });
    const data = {};
    if (typeof args.name === 'string') data.name = args.name.slice(0, 160);
    if (typeof args.price === 'number') data.price = args.price;
    if (Number.isInteger(args.stock)) data.stock = args.stock;
    if (typeof args.description === 'string') data.description = args.description.slice(0, 3000);
    if (typeof args.category === 'string') data.category = args.category;
    session.draft = productFlow.createFlow(data);
    session.pendingMedia = [];
    await session.save();
    const prompt = productFlow.promptFor(session.draft);
    session.markModified?.('draft');
    await session.save();
    return sendReply(prompt);
  }

  if (['GET_PRODUCT', 'UPDATE_PRICE', 'UPDATE_STOCK', 'DELETE_PRODUCT'].includes(intent)) {
    const productName = String(args.productName || '').trim();
    if (!productName) return sendReply('Which product do you mean? Please send its name.');
    const match = await business.matchSellerListing(seller._id, productName);
    const message = matchMessage(match, productName, intent);
    if (message) return sendReply(message);
    const listing = match.listing;
    if (intent === 'GET_PRODUCT') return sendReply(`${listing.title}\nPrice: GH₵${listing.price}\nStock: ${listing.stock ?? 0}\nStatus: ${listing.status}`);

    let update;
    let preview;
    if (intent === 'UPDATE_PRICE') {
      if (!Number.isFinite(args.price) || args.price <= 0) return sendReply('What price should I set?');
      update = { price: args.price };
      preview = `Change ${listing.title} price from GH₵${listing.price} to GH₵${args.price}?`;
    } else if (intent === 'UPDATE_STOCK') {
      if (!Number.isInteger(args.stock) || args.stock < 0) return sendReply('How many units should I set?');
      update = { stock: args.stock };
      preview = `Change ${listing.title} stock from ${listing.stock ?? 0} to ${args.stock}?`;
    }
    const session = await getSession({ seller, telegramUserId, telegramChatId });
    session.pendingAction = intent === 'DELETE_PRODUCT'
      ? { name: 'delete_listing', args: { listingId: String(listing._id) }, createdAt: new Date() }
      : { name: 'update_listing', args: { listingId: String(listing._id), update }, createdAt: new Date() };
    await session.save();
    if (intent === 'DELETE_PRODUCT') preview = `Delete “${listing.title}”? This cannot be undone.`;
    return sendReply(`${preview}\n\nReply Yes or /confirm to continue, or No or /cancel to discard.`);
  }
  if (intent === 'UNKNOWN') return sendReply('I can help manage your products, stock, store details, and buyer messages. Try “show my products”, “change Air Max price to 750”, or “I want to list a product”.');
  return sendReply('I could not match that request to a supported store action. Try /help.');
}

module.exports = { executeSellerIntent };
