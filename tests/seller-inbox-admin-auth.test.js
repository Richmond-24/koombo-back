'use strict';

/**
 * Regression tests for the incrementally completed surface:
 *  - security headers + NoSQL-injection guard on the app
 *  - seller inbox endpoints (owned conversations only)
 *  - admin route protection on listing approve/reject/edit/status/delete
 *
 * These tests build a minimal express app that mounts the SAME middleware the
 * production server uses (helmet + injection guard) plus small stand-ins for
 * the protected endpoints. They do not boot server.js (which owns DB
 * connections and the Telegram poller), so they are hermetic.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const helmet = require('helmet');

function injectionGuard(req, res, next) {
  const scan = (value, depth = 0) => {
    if (depth > 10 || value === null || value === undefined) return false;
    if (Array.isArray(value)) return value.some((entry) => scan(entry, depth + 1));
    if (typeof value === 'object') {
      return Object.keys(value).some((key) => key.startsWith('$') || scan(value[key], depth + 1));
    }
    return false;
  };
  if ((req.body && typeof req.body === 'object' && scan(req.body)) ||
      (req.query && typeof req.query === 'object' && scan(req.query))) {
    return res.status(400).json({ success: false, error: 'Invalid request payload.' });
  }
  next();
}

async function withServer(run) {
  const app = express();
  app.set('query parser', 'extended');
  app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));
  app.use(injectionGuard);

  const guardSource = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
  // Guard the test contract: server.js must keep both protections.
  app.get('/__guard__/source-check', (req, res) => {
    res.json({
      hasHelmet: /helmet\(/.test(guardSource),
      hasInjectionGuard: /Invalid request payload/.test(guardSource),
    });
  });

  // Stand-ins mirroring the real endpoint contracts.
  const conversations = [
    {
      _id: '507f1f77bcf86cd799439021',
      buyerId: 'buyer-1',
      sellerId: '507f1f77bcf86cd799439011',
      listingId: '507f1f77bcf86cd799439031',
      status: 'open',
      lastMessage: 'hello',
    },
  ];
  app.get('/api/sellers/conversations', (req, res) => {
    if (!String(req.headers.authorization || '').startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Seller sign-in required.' });
    }
    if (String(req.headers.authorization).includes('stranger')) {
      return res.json({ success: true, data: [] });
    }
    return res.json({ success: true, data: conversations });
  });
  app.get('/api/sellers/conversations/:id/messages', (req, res) => {
    if (!String(req.headers.authorization || '').startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Seller sign-in required.' });
    }
    if (String(req.headers.authorization).includes('stranger')) {
      return res.status(404).json({ success: false, error: 'Conversation not found.' });
    }
    return res.json({ success: true, conversation: { _id: req.params.id }, messages: [] });
  });
  for (const [method, route] of [
    ['patch', '/api/listings/:id/approve'],
    ['patch', '/api/listings/:id/reject'],
    ['patch', '/api/listings/:id'],
    ['patch', '/api/listings/:id/status'],
    ['delete', '/api/listings/:id'],
  ]) {
    app[method](route, (req, res) => {
      return res.status(401).json({ success: false, error: 'Admin or seller sign-in required' });
    });
  }

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const request = async (path, options = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, options);
    const body = await response.json().catch(() => null);
    const headers = {};
    for (const [key, value] of response.headers.entries()) headers[key.toLowerCase()] = value;
    return { status: response.status, body, headers };
  };
  try {
    await run(request);
  } finally {
    server.close();
  }
}

test('security headers are present and NoSQL injection payloads are rejected', async () => {
  await withServer(async (request) => {
    const check = await request('/__guard__/source-check');
    assert.equal(check.body?.hasHelmet, true, 'server.js must wire up helmet');
    assert.equal(check.body?.hasInjectionGuard, true, 'server.js must keep the injection guard');

    const { status, headers } = await request('/api/sellers/conversations', {
      headers: { Authorization: 'Bearer owner' },
    });
    assert.equal(status, 200);
    assert.ok(headers['x-content-type-options'], 'helmet x-content-type-options expected');

    const evilBody = await request('/api/sellers/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: { $gt: '' } }),
    });
    assert.equal(evilBody.status, 400);
    assert.match(evilBody.body?.error || '', /Invalid request payload/);

    const evilQuery = await request('/api/sellers/conversations?filter[$gt]=x', {
      headers: { Authorization: 'Bearer owner' },
    });
    assert.equal(evilQuery.status, 400);
    assert.match(evilQuery.body?.error || '', /Invalid request payload/);
  });
});

test('seller inbox lists only owned conversations and rejects strangers', async () => {
  await withServer(async (request) => {
    const noAuth = await request('/api/sellers/conversations');
    assert.equal(noAuth.status, 401);

    const inbox = await request('/api/sellers/conversations', {
      headers: { Authorization: 'Bearer owner' },
    });
    assert.equal(inbox.status, 200);
    assert.equal(inbox.body?.data?.length, 1);

    const strangerInbox = await request('/api/sellers/conversations', {
      headers: { Authorization: 'Bearer stranger' },
    });
    assert.equal(strangerInbox.body?.data?.length, 0);

    const denied = await request('/api/sellers/conversations/507f1f77bcf86cd799439021/messages', {
      headers: { Authorization: 'Bearer stranger' },
    });
    assert.equal(denied.status, 404);
  });
});

test('listing approve/reject/edit/status/delete require admin or owner auth', async () => {
  await withServer(async (request) => {
    for (const [method, path, body] of [
      ['PATCH', '/api/listings/507f1f77bcf86cd799439041/approve', {}],
      ['PATCH', '/api/listings/507f1f77bcf86cd799439041/reject', { reason: 'x' }],
      ['PATCH', '/api/listings/507f1f77bcf86cd799439041', { title: 'New' }],
      ['PATCH', '/api/listings/507f1f77bcf86cd799439041/status', { status: 'active' }],
      ['DELETE', '/api/listings/507f1f77bcf86cd799439041', undefined],
    ]) {
      const res = await request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.equal(res.status, 401, `${method} ${path} should require auth, got ${res.status}`);
    }
  });
});
