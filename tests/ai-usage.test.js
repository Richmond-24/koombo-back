'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createUsageService } = require('../services/ai/usageService');

function fakeStore() {
  const buckets = new Map();
  const state = {};
  return {
    state,
    buckets,
    async incrementWithinLimit({ key, limit }) {
      const count = buckets.get(key) || 0;
      if (count >= limit) return false;
      buckets.set(key, count + 1);
      return true;
    },
    async getState() { return { ...state }; },
    async incrementFailures() { state.consecutiveFailures = (state.consecutiveFailures || 0) + 1; return { ...state }; },
    async updateState(update) { Object.assign(state, update.$set || {}); },
  };
}

test('AI usage enforces minute, daily, and monthly seller limits and records windows', async () => {
  const store = fakeStore();
  const service = createUsageService({ store, env: { AI_LIMIT_PER_MINUTE: '5', AI_LIMIT_PER_DAY: '1', AI_LIMIT_PER_MONTH: '2' }, now: () => new Date('2026-09-30T12:34:00.000Z') });
  await service.authorize({ sellerId: 'seller-a' });
  assert.equal(store.buckets.size, 3);
  await assert.rejects(service.authorize({ sellerId: 'seller-a' }), { code: 'AI_DAY_LIMIT' });
  await service.authorize({ sellerId: 'seller-b' });
});

test('AI enabled state can be disabled globally or per seller', async () => {
  const service = createUsageService({ store: fakeStore(), env: { AI_ENABLED: 'false' } });
  await assert.rejects(service.authorize({ sellerId: 'seller-a' }), { code: 'AI_DISABLED' });
  const sellerService = createUsageService({ store: fakeStore(), env: { AI_ENABLED: 'true' } });
  await assert.rejects(sellerService.authorize({ seller: { _id: 'seller-a', aiEnabled: false } }), { code: 'AI_DISABLED' });
});

test('billing cooldown blocks primary and fallback requests; rate-limit cooldown permits one fallback attempt', async () => {
  const store = fakeStore();
  const service = createUsageService({ store, env: { AI_BILLING_COOLDOWN_MS: '60000' }, now: () => new Date('2026-09-30T12:34:00.000Z') });
  await service.recordFailure({ classification: 'billing' });
  await assert.rejects(service.authorize({ sellerId: 'seller-a' }), { code: 'AI_COOLDOWN' });
  await assert.rejects(service.authorize({ sellerId: 'seller-a', fallback: true }), { code: 'AI_COOLDOWN' });

  store.state.cooldownUntil = new Date('2026-09-30T12:35:00.000Z');
  store.state.lastFailureClass = 'rate_limit';
  assert.deepEqual(await service.authorize({ sellerId: 'seller-a', fallback: true }), { allowed: true, scope: 'seller-a' });
});

test('consecutive provider failures open a circuit breaker and a success resets it', async () => {
  const store = fakeStore();
  const service = createUsageService({ store, env: { AI_CIRCUIT_FAILURES: '2', AI_CIRCUIT_COOLDOWN_MS: '60000' }, now: () => new Date('2026-09-30T12:34:00.000Z') });
  await service.recordFailure({ classification: 'provider_error' });
  await service.recordFailure({ classification: 'timeout' });
  await assert.rejects(service.authorize({ sellerId: 'seller-a' }), { code: 'AI_CIRCUIT_OPEN' });
  assert.deepEqual(await service.authorize({ sellerId: 'seller-a', fallback: true }), { allowed: true, scope: 'seller-a' });
  await service.recordSuccess();
  assert.equal(store.state.consecutiveFailures, 0);
  assert.equal(store.state.circuitOpenUntil, null);
});
