'use strict';

const telegram = require('./telegramService');
const AgentSession = require('../models/AgentSession');
const { resolveLinkedTelegramSeller, linkTelegramSeller } = require('./telegramLinkService');
const business = require('./sellerBusinessService');
const productFlow = require('./productCreationFlow');
const { routeDeterministically } = require('./ai/deterministicRouter');
const { executeSellerIntent } = require('./ai/sellerIntentExecutor');
const { allow } = require('./telegramRateLimiter');
const telegramMessaging = require('./telegramMessaging');

const MENU = { inline_keyboard: [[{ text: '🛍 My Products', callback_data: 'seller:products' }, { text: '➕ Add Product', callback_data: 'seller:add' }], [{ text: '💬 Messages', callback_data: 'seller:messages' }, { text: '📊 Store Activity', callback_data: 'seller:activity' }], [{ text: '🏪 My Store', callback_data: 'seller:store' }, { text: '🤖 Ask Koombo', callback_data: 'seller:ask' }]] };
const help = 'Koombo Seller AI commands:\n/addproduct — create a product\n/products — view your products\n/editproduct NAME | FIELD | VALUE — edit a field\n/deleteproduct NAME — stage deletion\n/stock [NAME | QUANTITY] — view or stage stock update\n/messages — view buyer conversations\n/reply — reply to your latest buyer\n/ai on|off — enable or disable AI assistance\n/confirm — confirm a pending change\n/cancel — cancel a draft or change\n/help — show commands';

async function answer(chatId, text, params) { return telegram.sendMessage(chatId, text, { params }); }
async function sessionFor(seller, userId, chatId) {
  const query = { sellerId: seller._id, telegramUserId: String(userId) };
  let session = await AgentSession.findOne(query);
  if (!session) {
    try {
      session = await AgentSession.create({ ...query, telegramChatId: String(chatId), draft: {}, pendingMedia: [], messages: [] });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      session = await AgentSession.findOne(query);
    }
  }
  const now = new Date();
  const lastActivity = new Date(session.lastActivityAt || session.updatedAt || 0).getTime();
  if (now.getTime() - lastActivity > 24 * 60 * 60_000) {
    session.messages = [];
    session.draft = {};
    session.pendingMedia = [];
    session.pendingAction = null;
  }
  session.telegramChatId = String(chatId);
  session.lastActivityAt = now;
  await session.save();
  return session;
}
async function beginProductFlow(session, chatId, data = {}) {
  session.draft = productFlow.createFlow(data);
  session.pendingMedia = [];
  await session.save();
  const prompt = productFlow.promptFor(session.draft);
  session.markModified?.('draft');
  await session.save();
  await answer(chatId, prompt);
}
function legacyFlow(session) {
  const old = session.draft || {};
  if (old.state) {
    const flow = productFlow.normalizeFlow({ ...old });
    flow.mediaAttached = Boolean(flow.mediaAttached || session.pendingMedia?.length);
    if (flow.data.title && !flow.data.name) flow.data.name = flow.data.title;
    productFlow.advance(flow);
    return flow;
  }
  const map = { media: 'WAITING_FOR_MEDIA', name: 'WAITING_FOR_NAME', price: 'WAITING_FOR_PRICE', stock: 'WAITING_FOR_STOCK', description: 'WAITING_FOR_DESCRIPTION', confirm: 'WAITING_FOR_CONFIRMATION' };
  if (!map[old.step]) return null;
  const data = { ...(old.data || {}) };
  if (data.title && !data.name) data.name = data.title;
  const flow = { state: map[old.step], data, mediaAttached: Boolean(session.pendingMedia?.length), updatedAt: session.lastActivityAt };
  productFlow.advance(flow);
  return flow;
}
async function showProducts(seller, chatId) {
  const items = await business.getSellerListings(seller._id, { limit: 20 });
  await answer(chatId, items.length ? '🛍 Your products\n\n' + items.map((item) => `• ${item.title} — GH₵${item.price} · stock ${item.stock ?? 0} · ${item.status}`).join('\n') : 'You have no products yet. Say “I want to list a product” to begin.');
}
async function showMessages(seller, chatId) {
  return telegramMessaging.showConversations(seller, chatId);
}
function titleMatch(listings, query) {
  const normalized = String(query || '').trim().toLowerCase();
  const exact = listings.filter((item) => String(item.title).trim().toLowerCase() === normalized);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const matches = listings.filter((item) => normalized && String(item.title).toLowerCase().includes(normalized));
  return matches.length === 1 ? matches[0] : null;
}
async function stage(seller, userId, chatId, name, args, preview) {
  const session = await sessionFor(seller, userId, chatId);
  session.pendingAction = { name, args, createdAt: new Date() };
  await session.save();
  await answer(chatId, `${preview}\n\nReply Yes or /confirm to continue, or No or /cancel to discard.`);
}
async function confirmPending(seller, userId, chatId, session) {
  if (session.draft?.state === 'WAITING_FOR_CONFIRMATION' || session.draft?.step === 'confirm') {
    if (!allow(`seller-write:${String(seller._id)}`, { limit: 5, windowMs: 10 * 60_000 })) return answer(chatId, 'For safety, product changes are limited to five per ten minutes. Try again later.');
    const data = session.draft.data || {};
    try {
      const product = await business.createProduct(seller._id, { ...data, title: data.name || data.title, category: data.category || 'Other', media: session.pendingMedia || [] });
      session.draft = {};
      session.pendingMedia = [];
      await session.save();
      return answer(chatId, `✅ Product submitted. “${product.title}” is waiting for Koombo review.`);
    } catch (error) {
      console.error('[telegramSeller] create confirmation failed:', error?.message || error);
      return answer(chatId, 'I could not submit that product. Check the details and try /confirm again, or /cancel.');
    }
  }
  const pending = session.pendingAction;
  if (!pending?.name) return answer(chatId, 'There is no pending change to confirm.');
  if (Date.now() - new Date(pending.createdAt).getTime() > 10 * 60_000) {
    session.pendingAction = null;
    await session.save();
    return answer(chatId, 'That confirmation expired. Please request the change again.');
  }
  if (!allow(`seller-write:${String(seller._id)}`, { limit: 5, windowMs: 10 * 60_000 })) return answer(chatId, 'For safety, product changes are limited to five per ten minutes. Try again later.');
  try {
    let result;
    if (pending.name === 'delete_listing') result = await business.deleteProduct(seller._id, pending.args.listingId);
    else result = await business.updateProduct(seller._id, pending.args.listingId, pending.args.update || pending.args);
    session.pendingAction = null;
    await session.save();
    return answer(chatId, pending.name === 'delete_listing' ? `✅ Deleted ${result.title}.` : '✅ Product updated.');
  } catch (error) {
    console.error('[telegramSeller] confirmed change failed:', error?.message || error);
    return answer(chatId, 'I could not complete that change. Your pending action is still available; please try again.');
  }
}
async function cancelPending(chatId, session) {
  session.draft = {};
  session.pendingMedia = [];
  session.pendingAction = null;
  await session.save();
  await answer(chatId, '❌ Cancelled.');
}
async function processProductFlow({ session, seller, message, chatId }) {
  const flow = legacyFlow(session);
  if (!flow) return false;
  const isMedia = Boolean(message.photo?.length || message.video?.file_id);
  try {
    if (flow.state === 'WAITING_FOR_MEDIA' && isMedia) {
      const file = message.video || message.photo[message.photo.length - 1];
      const uploaded = await telegram.downloadAndUploadTelegramMedia(file.file_id, { folder: 'koombo_seller_products', resource_type: 'auto' });
      session.pendingMedia = [...(session.pendingMedia || []), { ...uploaded, type: uploaded.resource_type, resource_type: uploaded.resource_type }];
      productFlow.attachMedia(flow);
      session.draft = flow;
      session.markModified?.('draft');
      await session.save();
      await answer(chatId, productFlow.promptFor(flow));
      return true;
    }
    if (flow.state === 'WAITING_FOR_MEDIA') {
      session.draft = flow;
      await session.save();
      await answer(chatId, productFlow.promptFor(flow));
      return true;
    }
    if (flow.state === 'WAITING_FOR_CONFIRMATION') {
      session.draft = flow;
      await session.save();
      await answer(chatId, productFlow.promptFor(flow));
      return true;
    }
    const received = productFlow.consumeText(flow, message.text || message.caption || '');
    session.draft = flow;
    session.markModified?.('draft');
    await session.save();
    await answer(chatId, received.ok ? received.prompt : received.error);
    return true;
  } catch (error) {
    console.error('[telegramSeller] product draft failed:', error?.message || error);
    await answer(chatId, 'I could not save that product detail. Please try again or /cancel.');
    return true;
  }
}

async function handleTelegramSellerUpdate({ message, callback_query: callback } = {}) {
  const msg = message || callback?.message;
  const from = message?.from || callback?.from;
  if (!msg?.chat?.id || !from?.id) return { handled: false };
  const chatId = msg.chat.id;
  const telegramUserId = String(from.id);
  const text = String(message?.text || '').trim();
  const data = String(callback?.data || '');

  if (text.startsWith('/start')) {
    const token = text.split(/\s+/, 2)[1] || '';
    const linked = token ? await linkTelegramSeller(token, from, chatId) : null;
    if (linked?.linked) await telegramMessaging.markOnboardingLinked(linked.seller);
    if (linked?.reason === 'conflict') {
      await answer(chatId, '⚠️ This Telegram account is already connected to a different Koombo seller.\n\nEach Telegram account can only manage one Koombo store. Sign in to the seller you want to use, disconnect Telegram there, then connect again.');
      return { handled: true, conflict: true };
    }
    if (linked?.reason === 'expired-or-used') {
      await answer(chatId, '⌛ That connection link has expired or was already used.\n\nOpen your Koombo seller dashboard and press “Connect Telegram” again to get a fresh link.');
      return { handled: true, expired: true };
    }
    const seller = linked?.seller || await resolveLinkedTelegramSeller(telegramUserId, chatId);
    if (!seller) await answer(chatId, '👋 Welcome to Koombo Seller AI.\n\nThis Telegram account is not connected to a Koombo store yet. Sign in to your seller dashboard and press “Connect Telegram” to link it — buyer messages will then arrive here.');
    else await answer(chatId, `🤖 Koombo Seller AI\n\nHello, ${seller.fullName || 'Seller'}. Manage your store and answer buyer messages here.`, MENU);
    return { handled: true, connected: Boolean(seller) };
  }
  const seller = await resolveLinkedTelegramSeller(telegramUserId, chatId);
  if (seller && seller.telegramConnected === false) {
    seller.telegramConnected = true;
    if (!seller.telegramChatId) seller.telegramChatId = String(chatId);
    await seller.save();
  }
  if (!seller) {
    if (text.startsWith('/') || data.startsWith('seller:')) await answer(chatId, 'Please link this Telegram account using the secure one-time Koombo link first.');
    return { handled: Boolean(text.startsWith('/') || data.startsWith('seller:')), unauthorized: true };
  }
  const sellerId = String(seller._id);
  if (!allow(`seller:${sellerId}`, { limit: 45, windowMs: 60_000 })) { await answer(chatId, 'You’re sending requests quickly. Please wait a moment and try again.'); return { handled: true, limited: true }; }

  if (callback) {
    if (!data.startsWith('seller:')) return { handled: false };
    await telegram.answerCallbackQuery(callback.id);
    if (data === 'seller:products') await showProducts(seller, chatId);
    else if (data === 'seller:add') { const session = await sessionFor(seller, telegramUserId, chatId); await beginProductFlow(session, chatId); }
    else if (data === 'seller:messages') await showMessages(seller, chatId);
    else if (data === 'seller:activity') { const activity = await business.getStoreActivity(seller._id); await answer(chatId, '📊 Store activity\n\n' + activity.products.map((item) => `${item.title}: ${item.views} views · ${item.recordedSales} recorded sales`).join('\n')); }
    else if (data === 'seller:store') { const profile = await business.getSellerProfile(seller._id); await answer(chatId, `🏪 ${profile.businessName || profile.fullName || 'Your store'}\nStatus: ${profile.status || 'available'}`); }
    else if (data === 'seller:ask') await answer(chatId, 'Ask me in your own words about products, stock, or store activity.');
    return { handled: true };
  }

  if (message?.reply_to_message?.message_id && text) {
    const reply = await telegramMessaging.handleReplyToMapping({
      seller,
      chatId,
      telegramUserId,
      replyToMessageId: message.reply_to_message.message_id,
      text,
    });
    return reply;
  }

  const command = text.startsWith('/') ? text.split(/\s+/)[0].split('@')[0].toLowerCase() : '';
  const argText = command ? text.slice(text.indexOf(' ') + 1).trim() : '';
  const session = await sessionFor(seller, telegramUserId, chatId);
  if (command === '/help') { await answer(chatId, help); return { handled: true }; }
  if (command === '/products' || command === '/list') { await showProducts(seller, chatId); return { handled: true }; }
  if (command === '/messages') { await showMessages(seller, chatId); return { handled: true }; }
  if (command === '/reply') { return telegramMessaging.startReplyToLatest(seller, chatId); }
  if (command === '/ai') {
    if (!['on', 'off'].includes(argText.toLowerCase())) { await answer(chatId, `AI assistance is ${seller.aiEnabled === false ? 'off' : 'on'}. Use /ai on or /ai off to change it.`); return { handled: true }; }
    seller.aiEnabled = argText.toLowerCase() === 'on';
    await seller.save();
    await answer(chatId, `AI assistance is now ${seller.aiEnabled ? 'on' : 'off'}. Deterministic seller commands remain available.`);
    return { handled: true };
  }
  if (command === '/orders') { await answer(chatId, 'Order management is unavailable because this backend has no seller order model/service yet.'); return { handled: true }; }
  if (command === '/addproduct') { await beginProductFlow(session, chatId); return { handled: true }; }
  if (command === '/cancel') { await cancelPending(chatId, session); return { handled: true }; }
  if (command === '/confirm') { await confirmPending(seller, telegramUserId, chatId, session); return { handled: true }; }
  if (command === '/stock') {
    if (!argText) return executeSellerIntent({ intent: 'GET_INVENTORY', seller, telegramUserId, telegramChatId: chatId, telegramService: telegram });
    const split = argText.match(/^(.+?)\s*[|,]\s*(\d+)$/);
    if (!split) { await answer(chatId, 'Use /stock PRODUCT NAME | QUANTITY'); return { handled: true }; }
    const match = await business.matchSellerListing(seller._id, split[1]);
    if (match.status !== 'match') { await answer(chatId, match.status === 'ambiguous' ? `Which product did you mean?\n${match.choices.join('\n')}` : 'I could not find that product in your store.'); return { handled: true }; }
    await stage(seller, telegramUserId, chatId, 'update_listing', { listingId: String(match.listing._id), update: { stock: Number(split[2]) } }, `Change ${match.listing.title} stock from ${match.listing.stock ?? 0} to ${split[2]}?`);
    return { handled: true };
  }
  if (command === '/deleteproduct') return executeSellerIntent({ intent: 'DELETE_PRODUCT', arguments: { productName: argText }, seller, telegramUserId, telegramChatId: chatId, telegramService: telegram });
  if (command === '/editproduct') {
    const parts = argText.split('|').map((part) => part.trim());
    if (parts.length < 3) { await answer(chatId, 'Use /editproduct NAME | FIELD | VALUE (name, description, category, price, stock).'); return { handled: true }; }
    const match = await business.matchSellerListing(seller._id, parts[0]);
    const field = ({ name: 'title', description: 'description', category: 'category', price: 'price', stock: 'stock' })[parts[1].toLowerCase()];
    if (!field || match.status !== 'match') { await answer(chatId, !field ? 'Supported fields are name, description, category, price, and stock.' : match.status === 'ambiguous' ? `Which product did you mean?\n${match.choices.join('\n')}` : 'I could not find that product.'); return { handled: true }; }
    const value = ['price', 'stock'].includes(field) ? Number(parts.slice(2).join(' ')) : parts.slice(2).join(' | ');
    if ((field === 'price' && (!Number.isFinite(value) || value <= 0)) || (field === 'stock' && (!Number.isInteger(value) || value < 0))) { await answer(chatId, 'Enter a valid price or whole-number stock quantity.'); return { handled: true }; }
    await stage(seller, telegramUserId, chatId, 'update_listing', { listingId: String(match.listing._id), update: { [field]: value } }, `Change ${match.listing.title} ${field} from “${match.listing[field]}” to “${value}”?`);
    return { handled: true };
  }
  if (command && command !== '/start') { await answer(chatId, 'Unknown command. Send /help to see seller commands.'); return { handled: true }; }

  const deterministic = routeDeterministically(text);
  const flow = legacyFlow(session);
  if (deterministic.intent === 'CONFIRM') {
    // Positive replies belong to the active product question first (such as
    // accepting the suggested Electronics → Laptop category). Only treat Yes
    // as an action confirmation at final review or for a staged edit/delete.
    if (flow && flow.state !== 'WAITING_FOR_CONFIRMATION') {
      return { handled: await processProductFlow({ session, seller, message, chatId }) };
    }
    await confirmPending(seller, telegramUserId, chatId, session);
    return { handled: true };
  }
  if (deterministic.intent === 'CANCEL') { await cancelPending(chatId, session); return { handled: true }; }
  if (deterministic.intent === 'HELP') { await answer(chatId, help); return { handled: true }; }
  if (deterministic.intent === 'SKIP' && flow?.state !== 'WAITING_FOR_DESCRIPTION' && flow?.state !== 'WAITING_FOR_DETAIL') { await answer(chatId, 'There is nothing to skip right now.'); return { handled: true }; }

  const hasMedia = Boolean(message?.photo?.length || message?.video?.file_id);
  if (flow?.state === 'WAITING_FOR_CONFIRMATION') {
    session.draft = flow;
    await answer(chatId, productFlow.promptFor(flow));
    return { handled: true };
  }
  if (session.pendingAction) {
    await answer(chatId, 'A product change is waiting for confirmation. Reply Yes or /confirm to apply it, or No or /cancel to discard it.');
    return { handled: true };
  }
  if (flow && flow.state !== 'WAITING_FOR_CONFIRMATION') {
    session.draft = flow;
    return { handled: await processProductFlow({ session, seller, message, chatId }) };
  }
  if (!flow && hasMedia) {
    session.draft = productFlow.createFlow();
    await session.save();
    productFlow.promptFor(session.draft);
    session.markModified?.('draft');
    const result = await processProductFlow({ session, seller, message, chatId });
    return { handled: result };
  }

  if (deterministic.handled) {
    await executeSellerIntent({ ...deterministic, seller, telegramUserId, telegramChatId: chatId, telegramService: telegram });
    return { handled: true, deterministic: true };
  }
  return { handled: false };
}

module.exports = { handleTelegramSellerUpdate, help, MENU };
