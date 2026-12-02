'use strict';

const usageService = require('./usageService');

const INTENTS = [
  'CREATE_PRODUCT', 'GET_PRODUCTS', 'GET_PRODUCT', 'GET_INVENTORY', 'GET_LOW_STOCK',
  'UPDATE_PRICE', 'UPDATE_STOCK', 'DELETE_PRODUCT', 'GET_STORE_INFO',
  'GET_STORE_ACTIVITY', 'GET_MESSAGES', 'HELP', 'UNKNOWN',
];
const ARGUMENT_KEYS = new Set(['productName', 'name', 'description', 'category', 'price', 'stock', 'lowStockThreshold']);
const intentSchema = {
  type: 'object', additionalProperties: false, required: ['intent', 'arguments'],
  properties: {
    intent: { type: 'string', enum: INTENTS },
    arguments: {
      type: 'object', additionalProperties: false, required: [],
      properties: {
        productName: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' },
        category: { type: 'string' }, price: { type: 'number' }, stock: { type: 'integer' },
        lowStockThreshold: { type: 'integer' },
      },
    },
  },
};

function classifyError(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  if (status === 402 || /insufficient_quota|credit|billing|payment required/i.test(String(error?.message || ''))) return 'billing';
  if (status === 429) return 'rate_limit';
  if (status === 404) return 'model_unavailable';
  if (status === 408 || error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT') return 'timeout';
  if (status >= 500 || ['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND'].includes(error?.code)) return 'provider_error';
  if (error?.code === 'AI_INVALID_JSON') return 'invalid_output';
  return 'request_error';
}

function parseIntent(content) {
  let parsed;
  try { parsed = JSON.parse(String(content || '').trim()); }
  catch { throw Object.assign(new Error('OpenRouter returned invalid structured output.'), { code: 'AI_INVALID_JSON', classification: 'invalid_output' }); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !INTENTS.includes(parsed.intent) || !parsed.arguments || typeof parsed.arguments !== 'object' || Array.isArray(parsed.arguments)) {
    throw Object.assign(new Error('OpenRouter returned an invalid intent shape.'), { code: 'AI_INVALID_JSON', classification: 'invalid_output' });
  }
  for (const key of Object.keys(parsed.arguments)) {
    if (!ARGUMENT_KEYS.has(key)) throw Object.assign(new Error('OpenRouter returned unsupported intent arguments.'), { code: 'AI_INVALID_JSON', classification: 'invalid_output' });
  }
  const args = parsed.arguments;
  for (const key of ['productName', 'name', 'description', 'category']) {
    if (args[key] !== undefined && (typeof args[key] !== 'string' || args[key].length > 3000)) throw Object.assign(new Error('OpenRouter returned invalid text arguments.'), { code: 'AI_INVALID_JSON', classification: 'invalid_output' });
  }
  if (args.price !== undefined && (typeof args.price !== 'number' || !Number.isFinite(args.price) || args.price <= 0)) throw Object.assign(new Error('OpenRouter returned an invalid price.'), { code: 'AI_INVALID_JSON', classification: 'invalid_output' });
  for (const key of ['stock', 'lowStockThreshold']) {
    if (args[key] !== undefined && (!Number.isInteger(args[key]) || args[key] < 0)) throw Object.assign(new Error('OpenRouter returned invalid inventory arguments.'), { code: 'AI_INVALID_JSON', classification: 'invalid_output' });
  }
  return { intent: parsed.intent, arguments: args };
}

function retryAfterMs(response) {
  const header = response.headers?.get?.('retry-after');
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(1000, date - Date.now()) : undefined;
}

async function requestModel({ model, userText, history = [], instructions, beforeRequest, maxRetries: retryOverride }) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw Object.assign(new Error('OpenRouter is not configured.'), { code: 'AI_NOT_CONFIGURED', classification: 'request_error' });
  const timeoutMs = Math.min(60_000, Math.max(1000, Number(process.env.OPENROUTER_TIMEOUT_MS) || 12_000));
  const messages = [{ role: 'system', content: instructions }];
  for (const entry of history.slice(-4)) {
    if (['user', 'assistant'].includes(entry?.role) && typeof entry.content === 'string') messages.push({ role: entry.role, content: entry.content.slice(0, 1500) });
  }
  messages.push({ role: 'user', content: String(userText || '').slice(0, 4000) });
  const configuredRetries = Math.min(1, Math.max(0, Number.parseInt(process.env.OPENROUTER_MAX_RETRIES || '1', 10) || 0));
  const maxRetries = retryOverride === undefined ? configuredRetries : retryOverride;
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    await beforeRequest();
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), timeoutMs);
    try {
      const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Title': 'Koombo Seller AI' };
      if (process.env.KOOMBO_BACKEND_URL) headers['HTTP-Referer'] = process.env.KOOMBO_BACKEND_URL;
      const response = await fetch(process.env.OPENROUTER_API_URL || 'https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages,
          temperature: 0,
          max_tokens: 250,
          response_format: { type: 'json_schema', json_schema: { name: 'koombo_seller_intent', strict: true, schema: intentSchema } },
        }),
        signal: abortController.signal,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = Object.assign(new Error(body?.error?.message || `OpenRouter request failed (${response.status})`), { status: response.status, retryAfterMs: retryAfterMs(response) });
        error.classification = classifyError(error);
        throw error;
      }
      const text = body?.choices?.[0]?.message?.content;
      const result = parseIntent(typeof text === 'string' ? text : Array.isArray(text) ? text.map((part) => part?.text || '').join('') : '');
      return { ...result, model: body.model || model, usage: body.usage || null };
    } catch (error) {
      lastError = error;
      if (!error.classification) error.classification = classifyError(error);
      const retryableTransport = ['timeout', 'provider_error'].includes(error.classification) && !error.status;
      if (attempt >= maxRetries || !retryableTransport) throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

const instructions = `Convert the seller's request into one JSON intent only. Never execute actions, invent business facts, choose database IDs, or include sellerId/listingId/buyerId/conversationId. Use product names from the user's words only. Supported intents: ${INTENTS.join(', ')}. If the request is unsupported or ambiguous, use UNKNOWN. For price/stock edits and deletion, return the requested fields only; application logic will resolve the seller's own product and request confirmation.`;

async function generateIntent({ seller, sellerId, userText, history = [] }) {
  const primary = String(process.env.OPENROUTER_PRIMARY_MODEL || '').trim();
  const fallback = String(process.env.OPENROUTER_FALLBACK_MODEL || '').trim();
  if (!primary) throw Object.assign(new Error('AI primary model is not configured.'), { code: 'AI_NOT_CONFIGURED', classification: 'request_error' });
  if (!process.env.OPENROUTER_API_KEY) throw Object.assign(new Error('OpenRouter is not configured.'), { code: 'AI_NOT_CONFIGURED', classification: 'request_error' });
  const models = fallback && fallback !== primary ? [primary, fallback] : [primary];
  let lastError;
  for (let index = 0; index < models.length; index += 1) {
    const isFallback = index > 0;
    try {
      const result = await requestModel({
        model: models[index], userText, history, instructions,
        maxRetries: isFallback ? 0 : undefined,
        beforeRequest: () => usageService.authorize({ seller, sellerId, fallback: isFallback }),
      });
      await usageService.recordSuccess({ sellerId: String(sellerId || seller?._id), usage: result.usage });
      return result;
    } catch (error) {
      lastError = error;
      await usageService.recordFailure(error);
      const mayFallback = isFallback === false && models.length > 1 && ['timeout', 'rate_limit', 'provider_error', 'model_unavailable', 'invalid_output'].includes(error.classification);
      if (!mayFallback) throw error;
    }
  }
  throw lastError;
}

module.exports = { generateIntent, parseIntent, classifyError, intentSchema, INTENTS };
