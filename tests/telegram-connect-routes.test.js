'use strict';

/**
 * Telegram connection route tests.
 *
 * These run without MongoDB: the models are stubbed so the route logic, the
 * status codes and the polling contract can be verified. They do not replace
 * a real end-to-end check against Telegram (see docs/TELEGRAM_MESSAGING.md).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const Seller = require('../models/Seller');
const TelegramConnectState = require('../models/TelegramConnectState');

function withStubbedDb(fn) {
  return async () => {
    // Treat the database as connected for route-level tests.
    const mongoose = require('mongoose');
    const previousState = mongoose.connection.readyState;
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    try {
      await fn();
    } finally {
      Object.defineProperty(mongoose.connection, 'readyState', { value: previousState, configurable: true });
    }
  };
}

async function withServer(run) {
  const router = require('../routes/telegram-connect');
  const app = express();
  app.use(express.json());
  app.use('/api/sellers', router);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const request = async (path, options) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, options);
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  try {
    await run(request);
  } finally {
    server.close();
  }
}

const fakeSeller = {
  _id: '507f1f77bcf86cd799439011',
  email: 'seller@example.com',
  fullName: 'Seller One',
  telegramConnected: false,
  save: async () => undefined,
};

test('telegram config exposes the bot handle used for deep links', withStubbedDb(async () => {
  await withServer(async (request) => {
    const { status, body } = await request('/api/sellers/telegram/config');
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.ok(typeof body.botUsername === 'string');
    assert.equal(body.connectTtlMs, 15 * 60 * 1000);
  });
}));

test('connect requires a session or a seller id', withStubbedDb(async () => {
  await withServer(async (request) => {
    const { status, body } = await request('/api/sellers/telegram/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(status, 400);
    assert.match(body.error, /sign in|seller account id/i);
  });
}));

test('connect issues a single-use deep link for a known seller id + email', withStubbedDb(async () => {
  const originalFindById = Seller.findById;
  const originalStateUpdate = TelegramConnectState.findOneAndUpdate;
  let saved = null;
  Seller.findById = async () => ({ ...fakeSeller, save: async () => { saved = 'saved'; } });
  TelegramConnectState.findOneAndUpdate = () => ({ lean: async () => ({ nonce: 'abcdefgh12345678' }) });
  try {
    await withServer(async (request) => {
      const { status, body } = await request('/api/sellers/telegram/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sellerId: fakeSeller._id, email: 'seller@example.com', nonce: 'abcdefgh12345678' }),
      });
      assert.equal(status, 200);
      assert.equal(body.success, true);
      assert.match(body.telegramLink, /^https:\/\/t\.me\/[^?]+\?start=CONNECT_[A-Za-z0-9]+_[A-Za-z0-9_-]+$/);
      assert.equal(body.sellerId, fakeSeller._id);
      assert.equal(body.nonce, 'abcdefgh12345678');
      assert.equal(saved, 'saved', 'the connection token must be persisted on the seller');
    });
  } finally {
    Seller.findById = originalFindById;
    TelegramConnectState.findOneAndUpdate = originalStateUpdate;
  }
}));

test('connect refuses a seller id when the email does not match', withStubbedDb(async () => {
  const originalFindById = Seller.findById;
  Seller.findById = async () => ({ ...fakeSeller, save: async () => undefined });
  try {
    await withServer(async (request) => {
      const { status, body } = await request('/api/sellers/telegram/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sellerId: fakeSeller._id, email: 'someone-else@example.com' }),
      });
      assert.equal(status, 403);
      assert.match(body.error, /does not match/i);
    });
  } finally {
    Seller.findById = originalFindById;
  }
}));

test('status by nonce reports pending for an unknown nonce so the wizard can keep polling', withStubbedDb(async () => {
  const originalFindOne = TelegramConnectState.findOne;
  TelegramConnectState.findOne = () => ({ lean: async () => null });
  try {
    await withServer(async (request) => {
      const { status, body } = await request('/api/sellers/telegram/status?nonce=abcdefgh12345678');
      assert.equal(status, 200);
      assert.equal(body.connected, false);
      assert.equal(body.status, 'pending');
    });
  } finally {
    TelegramConnectState.findOne = originalFindOne;
  }
}));

test('status by nonce reports connected once the bot stamped the row', withStubbedDb(async () => {
  const originalFindOne = TelegramConnectState.findOne;
  TelegramConnectState.findOne = () => ({
    lean: async () => ({
      nonce: 'abcdefgh12345678',
      sellerId: fakeSeller._id,
      status: 'connected',
      telegramUsername: 'seller_one',
      telegramUserId: '12345',
      expiresAt: new Date(Date.now() + 60_000),
    }),
  });
  try {
    await withServer(async (request) => {
      const { status, body } = await request('/api/sellers/telegram/status?nonce=abcdefgh12345678');
      assert.equal(status, 200);
      assert.equal(body.connected, true);
      assert.equal(body.telegramUsername, 'seller_one');
      assert.equal(body.sellerId, fakeSeller._id);
    });
  } finally {
    TelegramConnectState.findOne = originalFindOne;
  }
}));

test('a malformed nonce is rejected with an actionable message', withStubbedDb(async () => {
  await withServer(async (request) => {
    const { status, body } = await request('/api/sellers/telegram/status?nonce=zz');
    assert.equal(status, 400);
    assert.match(body.error, /invalid/i);
  });
}));

test('disconnect requires a seller session', withStubbedDb(async () => {
  await withServer(async (request) => {
    const { status } = await request('/api/sellers/telegram/disconnect', { method: 'POST' });
    assert.equal(status, 401);
  });
}));
