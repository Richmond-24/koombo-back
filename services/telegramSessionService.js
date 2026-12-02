const crypto = require('crypto');
const TelegramSession = require('../models/TelegramSession');

const TELEGRAM_SESSION_TIMEOUT_MS = 1000 * 60 * 60; // 1 hour
const DEFAULT_SESSION_TTL_MS = 1000 * 60 * 60; // 1 hour

function generateTelegramConnectionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashTelegramConnectionToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function parseTelegramConnectToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;

  const trimmed = rawToken.trim();
  if (!trimmed) return null;

  const withoutStartPrefix = trimmed.replace(/^start=/i, '');
  const withPrefix = withoutStartPrefix.replace(/^CONNECT_/i, '').replace(/^seller_/i, '');
  const segments = withPrefix.split('_').filter(Boolean);
  const candidate = segments[0] || null;

  if (!candidate || !/^[A-Za-z0-9]+$/.test(candidate)) return null;
  return candidate.length >= 6 ? candidate : null;
}

function buildTelegramConnectLink(botUsername, token, nonce = null) {
  const username = String(botUsername || 'SwoopCommerceBot').replace(/^@/, '').trim();
  const safeToken = String(token || '').trim();
  const safeNonce = String(nonce || '').trim();
  if (!username || !safeToken) return null;
  return `https://t.me/${username}?start=CONNECT_${safeToken}${safeNonce ? `_${safeNonce}` : ''}`;
}

function isTelegramSessionExpired(session, now = new Date()) {
  if (!session || !session.lastActivityAt) return true;
  const last = new Date(session.lastActivityAt);
  const diff = now.getTime() - last.getTime();
  return diff >= (session.sessionTimeoutMs || TELEGRAM_SESSION_TIMEOUT_MS);
}

function shouldResetTelegramSession(session, now = new Date()) {
  return !session || isTelegramSessionExpired(session, now);
}

async function getTelegramSession({ sellerId, telegramUserId, telegramChatId }) {
  if (!sellerId && !(telegramUserId || telegramChatId)) return null;

  const query = {};
  if (sellerId) query.sellerId = sellerId;
  if (telegramUserId) query.telegramUserId = String(telegramUserId);
  if (telegramChatId) query.telegramChatId = String(telegramChatId);

  const session = await TelegramSession.findOne(query).sort({ updatedAt: -1 }).lean();
  if (!session) return null;

  const now = new Date();
  if (shouldResetTelegramSession(session, now)) {
    await resetTelegramSession({ sellerId: session.sellerId, telegramUserId: session.telegramUserId, telegramChatId: session.telegramChatId });
    return null;
  }

  return session;
}

async function createTelegramSession({ sellerId, telegramUserId, telegramChatId, initialState = 'IDLE', currentAction = 'IDLE' }) {
  if (!sellerId || !telegramUserId) {
    throw new Error('sellerId and telegramUserId are required to create a Telegram session');
  }

  const now = new Date();
  const payload = {
    sellerId,
    telegramUserId: String(telegramUserId),
    telegramChatId: telegramChatId ? String(telegramChatId) : null,
    state: initialState,
    currentAction,
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
    sessionTimeoutMs: DEFAULT_SESSION_TTL_MS,
  };

  const existing = await TelegramSession.findOne({ sellerId, telegramUserId: String(telegramUserId) });

  if (existing) {
    existing.telegramChatId = payload.telegramChatId || existing.telegramChatId;
    existing.state = payload.state;
    existing.currentAction = payload.currentAction;
    existing.lastActivityAt = now;
    existing.updatedAt = now;
    existing.sessionTimeoutMs = DEFAULT_SESSION_TTL_MS;
    await existing.save();
    return existing.toObject();
  }

  const session = await TelegramSession.create(payload);
  return session.toObject();
}

async function updateTelegramSession({ sellerId, telegramUserId, telegramChatId, state, currentAction, draftListingId }) {
  if (!sellerId && !(telegramUserId || telegramChatId)) {
    return null;
  }

  const query = {};
  if (sellerId) query.sellerId = sellerId;
  if (telegramUserId) query.telegramUserId = String(telegramUserId);
  if (telegramChatId) query.telegramChatId = String(telegramChatId);

  const session = await TelegramSession.findOne(query);
  if (!session) {
    return null;
  }

  if (state) session.state = state;
  if (currentAction !== undefined) session.currentAction = currentAction;
  if (draftListingId !== undefined) session.draftListingId = draftListingId;
  session.lastActivityAt = new Date();
  session.updatedAt = new Date();
  session.sessionTimeoutMs = DEFAULT_SESSION_TTL_MS;
  await session.save();
  return session.toObject();
}

async function resetTelegramSession({ sellerId, telegramUserId, telegramChatId }) {
  const query = {};
  if (sellerId) query.sellerId = sellerId;
  if (telegramUserId) query.telegramUserId = String(telegramUserId);
  if (telegramChatId) query.telegramChatId = String(telegramChatId);

  if (!Object.keys(query).length) return null;

  const session = await TelegramSession.findOne(query);
  if (!session) return null;

  session.state = 'IDLE';
  session.currentAction = 'IDLE';
  session.draftListingId = null;
  session.lastActivityAt = new Date();
  session.updatedAt = new Date();
  await session.save();
  return session.toObject();
}

async function setTelegramSessionState({ sellerId, telegramUserId, telegramChatId, state, currentAction = 'IDLE' }) {
  return updateTelegramSession({ sellerId, telegramUserId, telegramChatId, state, currentAction });
}

module.exports = {
  TELEGRAM_SESSION_TIMEOUT_MS,
  DEFAULT_SESSION_TTL_MS,
  generateTelegramConnectionToken,
  hashTelegramConnectionToken,
  parseTelegramConnectToken,
  buildTelegramConnectLink,
  isTelegramSessionExpired,
  shouldResetTelegramSession,
  getTelegramSession,
  createTelegramSession,
  updateTelegramSession,
  resetTelegramSession,
  setTelegramSessionState,
};
