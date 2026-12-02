'use strict';

const crypto = require('crypto');
const Seller = require('../models/Seller');
const TelegramConnectState = require('../models/TelegramConnectState');
const telegramService = require('./telegramService');
const { buildSellerStoreUrl } = require('./sellerStoreService');
const { hashTelegramConnectionToken, parseTelegramConnectToken } = require('./telegramSessionService');

const TELEGRAM_CONNECT_TTL_MS = 15 * 60 * 1000;
const TELEGRAM_CONNECT_TOKEN_PATTERN = /^[a-f0-9]{16,128}$/i;

function isTelegramConnectToken(token) {
  return TELEGRAM_CONNECT_TOKEN_PATTERN.test(String(token || ''));
}

async function sendSellerStoreLink(chatId, seller) {
  try {
    const baseUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    const storeUrl = seller.storeUrl || buildSellerStoreUrl(seller, baseUrl).toString();
    if (!seller.storeUrl && typeof seller.save === 'function') {
      seller.storeUrl = storeUrl;
      await seller.save();
    }
    await telegramService.sendMessage(
      chatId,
      `✅ Telegram connected successfully!\n\nThis chat is now linked to your Koombo seller account. You can receive notifications and buyer messages here, and reply directly to them from Telegram.\n\nStore link: ${storeUrl}`,
    );
  } catch (error) {
    console.warn('[telegramLinkService] Failed to send seller store-share message:', error?.message || error);
  }
}

/**
 * Creates (or refreshes) the onboarding connect state for a nonce. The nonce is
 * short and opaque; it never grants access to the seller account by itself.
 */
async function createConnectState({ sellerId, nonce }) {
  const cleanNonce = String(nonce || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(cleanNonce)) return null;
  const expiresAt = new Date(Date.now() + TELEGRAM_CONNECT_TTL_MS);
  try {
    return await TelegramConnectState.findOneAndUpdate(
      { nonce: cleanNonce },
      {
        $set: {
          nonce: cleanNonce,
          sellerId: sellerId || null,
          status: 'pending',
          telegramUserId: null,
          telegramUsername: null,
          telegramChatId: null,
          expiresAt,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    ).lean();
  } catch (error) {
    if (error?.code === 11000) {
      return TelegramConnectState.findOneAndUpdate(
        { nonce: cleanNonce },
        { $set: { sellerId: sellerId || null, status: 'pending', expiresAt } },
        { new: true },
      ).lean();
    }
    console.warn('[telegramLinkService] could not create connect state:', error?.message || error);
    return null;
  }
}

async function getConnectState(nonce) {
  const cleanNonce = String(nonce || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(cleanNonce)) return null;
  return TelegramConnectState.findOne({ nonce: cleanNonce }).lean().catch(() => null);
}

async function updateConnectState(nonce, patch = {}) {
  const cleanNonce = String(nonce || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(cleanNonce)) return null;
  return TelegramConnectState.findOneAndUpdate(
    { nonce: cleanNonce },
    { $set: { ...patch, updatedAt: new Date() } },
    { new: true },
  ).lean().catch(() => null);
}

/**
 * Issues a fresh single-use Telegram deep link for an authenticated seller.
 * Any previously issued (unused) link is invalidated so a seller can only be
 * connected by the most recently requested link.
 */
async function issueTelegramConnectLink(seller, nonce = null) {
  if (!seller) throw new Error('Seller account is required.');
  const { generateTelegramConnectionToken, buildTelegramConnectLink } = require('./telegramSessionService');
  const botUsername = publicTelegramStatus(null).botUsername;
  const token = generateTelegramConnectionToken();
  const safeNonce = String(nonce || '').trim();
  const telegramLink = buildTelegramConnectLink(botUsername, token, safeNonce || null);
  if (!telegramLink) {
    const error = new Error('Telegram bot username is not configured.');
    error.status = 503;
    throw error;
  }

  const expiresAt = new Date(Date.now() + TELEGRAM_CONNECT_TTL_MS);
  seller.telegramConnectionTokenHash = hashTelegramConnectionToken(token);
  seller.telegramConnectionTokenExpiresAt = expiresAt;
  seller.telegramConnectionTokenUsedAt = null;
  seller.telegramLinkCodeHash = undefined;
  seller.telegramLinkCodeExpiresAt = undefined;
  seller.telegramLinkCodeAttempts = 0;
  await seller.save();

  return { telegramLink, expiresAt, sellerId: String(seller._id) };
}

/**
 * Links a Telegram account to a seller using the single-use token embedded in
 * the bot deep link (/start CONNECT_<token>).
 *
 * A seller re-connecting with a fresh link (for example after switching
 * Telegram accounts) is supported: the token owner is updated in place. The
 * only case refused is when the *Telegram account* is already connected to a
 * different Koombo seller, which would hijack that seller's buyer messages.
 */
async function linkTelegramSeller(rawStartParam, telegramUser, chatId) {
  const token = parseTelegramConnectToken(rawStartParam);
  const telegramUserId = String(telegramUser?.id || '');
  if (!token || !telegramUserId || !chatId) return { linked: false, reason: 'invalid' };

  const rawParam = String(rawStartParam || '').trim().replace(/^start=/i, '').replace(/^CONNECT_/i, '').replace(/^seller_/i, '');
  const segments = rawParam.split('_').filter(Boolean);
  const nonce = segments.length > 1 ? segments.slice(1).join('_') || null : null;
  const statePatch = {
    telegramUserId,
    telegramUsername: telegramUser?.username || null,
    telegramChatId: String(chatId),
  };

  const tokenHash = hashTelegramConnectionToken(token);
  const now = new Date();

  // The Telegram account is the identity: it may only ever drive one seller.
  const telegramAccountOwner = await Seller.findOne({ telegramUserId });
  const tokenOwner = await Seller.findOne({ telegramConnectionTokenHash: tokenHash });

  if (telegramAccountOwner && (!tokenOwner || String(telegramAccountOwner._id) !== String(tokenOwner._id))) {
    if (nonce) await updateConnectState(nonce, { ...statePatch, status: 'conflict' });
    return { linked: false, reason: 'conflict' };
  }

  const query = {
    telegramConnectionTokenHash: tokenHash,
    telegramConnectionTokenUsedAt: null,
    telegramConnectionTokenExpiresAt: { $gt: now },
  };
  if (tokenOwner) query._id = tokenOwner._id;

  let seller = await Seller.findOneAndUpdate(query, {
    $set: {
      telegramConnected: true,
      telegramUserId,
      telegramChatId: String(chatId),
      telegramUsername: telegramUser.username || null,
      telegramFirstName: telegramUser.first_name || null,
      telegramLastName: telegramUser.last_name || null,
      telegramConnectionTokenUsedAt: now,
    },
    $unset: {
      telegramConnectionTokenHash: 1,
      telegramConnectionTokenExpiresAt: 1,
    },
  }, { new: true });

  if (!seller && tokenOwner) {
    // A concurrent /start already consumed this token for this same account.
    seller = await Seller.findOne({
      _id: tokenOwner._id,
      telegramUserId,
      telegramConnected: true,
    });
    if (seller) {
      if (nonce) await updateConnectState(nonce, { ...statePatch, status: 'connected' });
      return { linked: true, seller, alreadyLinked: true };
    }
  }

  if (!seller && telegramAccountOwner) {
    // The token was replaced (for example a newer link was requested) but the
    // Telegram account already belongs to this seller: keep the connection.
    seller = telegramAccountOwner;
    if (!seller.telegramConnected) {
      seller.telegramConnected = true;
      seller.telegramChatId = String(chatId);
      await seller.save();
    }
    if (nonce) await updateConnectState(nonce, { ...statePatch, status: 'connected' });
    return { linked: true, seller, alreadyLinked: true };
  }

  if (seller) {
    if (nonce) await updateConnectState(nonce, { ...statePatch, status: 'connected' });
    await sendSellerStoreLink(chatId, seller);
    return { linked: true, seller };
  }

  if (nonce) await updateConnectState(nonce, { ...statePatch, status: 'expired' });
  return { linked: false, reason: 'expired-or-used' };
}

async function resolveLinkedTelegramSeller(telegramUserId, chatId) {
  if (!telegramUserId) return null;
  const seller = await Seller.findOne({
    telegramUserId: String(telegramUserId),
    telegramConnected: true,
  });
  if (seller && chatId && seller.telegramChatId !== String(chatId)) {
    seller.telegramChatId = String(chatId);
    await seller.save();
  }
  return seller;
}

async function disconnectTelegramSeller(seller) {
  if (!seller) return null;
  seller.telegramConnected = false;
  seller.telegramUserId = undefined;
  seller.telegramChatId = undefined;
  seller.telegramUsername = undefined;
  seller.telegramFirstName = undefined;
  seller.telegramLastName = undefined;
  seller.telegramConnectionTokenHash = undefined;
  seller.telegramConnectionTokenExpiresAt = undefined;
  seller.telegramConnectionTokenUsedAt = undefined;
  await seller.save();
  return seller;
}

function publicTelegramStatus(seller) {
  return {
    connected: Boolean(seller?.telegramConnected),
    telegramUsername: seller?.telegramUsername || null,
    telegramFirstName: seller?.telegramFirstName || null,
    telegramLastName: seller?.telegramLastName || null,
    telegramUserId: seller?.telegramUserId || null,
    botUsername: String(process.env.TELEGRAM_BOT_USERNAME || process.env.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME || process.env.BOT_USERNAME || 'SwoopCommerceBot').replace(/^@/, '').trim(),
  };
}

module.exports = {
  TELEGRAM_CONNECT_TTL_MS,
  isTelegramConnectToken,
  createConnectState,
  getConnectState,
  updateConnectState,
  issueTelegramConnectLink,
  linkTelegramSeller,
  resolveLinkedTelegramSeller,
  disconnectTelegramSeller,
  publicTelegramStatus,
};
