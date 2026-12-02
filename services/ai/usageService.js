'use strict';

const AIUsage = require('../../models/AIUsage');
const AIProviderState = require('../../models/AIProviderState');

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const persistence = {
  async incrementWithinLimit({ key, scope, period, window, limit, now }) {
    try {
      const row = await AIUsage.findOneAndUpdate(
        { key, count: { $lt: limit } },
        { $inc: { count: 1 }, $setOnInsert: { key, scope, period, window, expiresAt: new Date(now.getTime() + 400 * 86400_000) } },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      );
      return Boolean(row);
    } catch (error) {
      if (error?.code === 11000) return false;
      throw error;
    }
  },
  async addMetrics({ key, promptTokens, completionTokens }) {
    await AIUsage.updateOne({ key }, { $inc: { promptTokens, completionTokens } });
  },
  getState() { return AIProviderState.findById('openrouter').lean(); },
  incrementFailures() { return AIProviderState.findOneAndUpdate({ _id: 'openrouter' }, { $inc: { consecutiveFailures: 1 } }, { upsert: true, new: true, setDefaultsOnInsert: true }); },
  async updateState(update) { await AIProviderState.updateOne({ _id: 'openrouter' }, update, { upsert: true, setDefaultsOnInsert: true }); },
};

function createUsageService({ store = persistence, env = process.env, now = () => new Date() } = {}) {
  function enabled(seller) {
    return String(env.AI_ENABLED || 'true').toLowerCase() !== 'false' &&
      String(env.AI_AGENT_ENABLED || 'true').toLowerCase() !== 'false' &&
      seller?.aiEnabled !== false;
  }

  function windows(current) {
    const minute = new Date(current);
    minute.setUTCSeconds(0, 0);
    return [
      { period: 'minute', window: minute.toISOString().slice(0, 16), limit: positiveInt(env.AI_LIMIT_PER_MINUTE, 8) },
      { period: 'day', window: current.toISOString().slice(0, 10), limit: positiveInt(env.AI_LIMIT_PER_DAY, 100) },
      { period: 'month', window: current.toISOString().slice(0, 7), limit: positiveInt(env.AI_LIMIT_PER_MONTH, 2000) },
    ];
  }

  async function authorize({ seller, sellerId, fallback = false } = {}) {
    if (!enabled(seller)) throw Object.assign(new Error('AI assistance is disabled.'), { code: 'AI_DISABLED' });
    const state = await store.getState();
    const current = now();
    if (state?.cooldownUntil && new Date(state.cooldownUntil) > current && (!fallback || state.lastFailureClass === 'billing')) {
      throw Object.assign(new Error('AI provider cooldown is active.'), { code: 'AI_COOLDOWN' });
    }
    if (!fallback && state?.circuitOpenUntil && new Date(state.circuitOpenUntil) > current) {
      throw Object.assign(new Error('AI provider circuit is open.'), { code: 'AI_CIRCUIT_OPEN' });
    }
    const scope = String(sellerId || seller?._id || '');
    if (!scope) throw Object.assign(new Error('Authenticated seller is required for AI usage.'), { code: 'AI_SELLER_REQUIRED' });
    for (const bucket of windows(current)) {
      const key = `${scope}:${bucket.period}:${bucket.window}`;
      const allowed = await store.incrementWithinLimit({ ...bucket, key, scope, now: current });
      if (!allowed) throw Object.assign(new Error(`AI ${bucket.period} usage limit reached.`), { code: `AI_${bucket.period.toUpperCase()}_LIMIT` });
    }
    return { allowed: true, scope };
  }

  async function recordSuccess({ sellerId, usage } = {}) {
    await store.updateState({ $set: { consecutiveFailures: 0, circuitOpenUntil: null } });
    if (sellerId && typeof store.addMetrics === 'function') {
      const current = now();
      const promptTokens = Math.max(0, Number(usage?.prompt_tokens ?? usage?.input_tokens) || 0);
      const completionTokens = Math.max(0, Number(usage?.completion_tokens ?? usage?.output_tokens) || 0);
      for (const bucket of windows(current)) {
        const key = `${sellerId}:${bucket.period}:${bucket.window}`;
        await store.addMetrics({ key, promptTokens, completionTokens });
      }
    }
  }

  async function recordFailure(error) {
    const classification = error?.classification || error?.code || 'provider_error';
    const current = now();
    if (classification === 'billing') {
      await store.updateState({ $set: { cooldownUntil: new Date(current.getTime() + positiveInt(env.AI_BILLING_COOLDOWN_MS, 6 * 60 * 60_000)), lastFailureClass: classification } });
      return;
    }
    if (classification === 'rate_limit') {
      const retryMs = Math.min(5 * 60_000, Math.max(1000, Number(error?.retryAfterMs) || 60_000));
      await store.updateState({ $set: { cooldownUntil: new Date(current.getTime() + retryMs), lastFailureClass: classification } });
      return;
    }
    if (!['timeout', 'provider_error', 'model_unavailable', 'invalid_output'].includes(classification)) {
      await store.updateState({ $set: { lastFailureClass: classification } });
      return;
    }
    const state = await store.incrementFailures();
    if (Number(state?.consecutiveFailures || 0) >= positiveInt(env.AI_CIRCUIT_FAILURES, 3)) {
      await store.updateState({ $set: { circuitOpenUntil: new Date(current.getTime() + positiveInt(env.AI_CIRCUIT_COOLDOWN_MS, 120_000)), lastFailureClass: classification } });
    } else {
      await store.updateState({ $set: { lastFailureClass: classification } });
    }
  }

  return { authorize, recordSuccess, recordFailure, isEnabled: enabled };
}

const service = createUsageService();
module.exports = { ...service, createUsageService };
