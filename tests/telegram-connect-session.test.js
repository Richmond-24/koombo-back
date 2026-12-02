const test = require('node:test');
const assert = require('node:assert/strict');

const {
  generateTelegramConnectionToken,
  hashTelegramConnectionToken,
  parseTelegramConnectToken,
  buildTelegramConnectLink,
  isTelegramSessionExpired,
  shouldResetTelegramSession,
} = require('../services/telegramSessionService');

test('generateTelegramConnectionToken creates a secure single-use token', () => {
  const token = generateTelegramConnectionToken();
  assert.ok(token);
  assert.match(token, /^[a-f0-9]+$/);
  assert.ok(token.length >= 32);
  assert.equal(hashTelegramConnectionToken(token).length, 64);
});

test('parseTelegramConnectToken supports CONNECT_ prefix, legacy forms, and nonce-bearing links', () => {
  assert.equal(parseTelegramConnectToken('CONNECT_abc123'), 'abc123');
  assert.equal(parseTelegramConnectToken('CONNECT_abc123_nonce-1'), 'abc123');
  assert.equal(parseTelegramConnectToken('seller_abc123'), 'abc123');
  assert.equal(parseTelegramConnectToken('abc123'), 'abc123');
  assert.equal(parseTelegramConnectToken(''), null);
});

test('buildTelegramConnectLink includes the nonce for onboarding polling', () => {
  const link = buildTelegramConnectLink('SwoopCommerceBot', 'abc123', 'nonce-1');
  assert.equal(link, 'https://t.me/SwoopCommerceBot?start=CONNECT_abc123_nonce-1');
});

test('verify session expiry and reset conditions', () => {
  const now = new Date();
  const expiredSession = { lastActivityAt: new Date(now.getTime() - 1000 * 60 * 60) };
  const activeSession = { lastActivityAt: new Date(now.getTime() - 1000 * 30) };

  assert.equal(isTelegramSessionExpired(expiredSession, now), true);
  assert.equal(isTelegramSessionExpired(activeSession, now), false);
  assert.equal(shouldResetTelegramSession(expiredSession, now), true);
  assert.equal(shouldResetTelegramSession(activeSession, now), false);
});
