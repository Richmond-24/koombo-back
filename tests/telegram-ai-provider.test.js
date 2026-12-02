'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const provider = require('../services/ai/openrouterProvider');
const usageService = require('../services/ai/usageService');

function withEnv(values, fn) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

test('OpenRouter adapter requests strict structured JSON and returns an ID-free intent', async () => {
  const originalFetch = global.fetch;
  const original = Object.fromEntries(['authorize', 'recordSuccess', 'recordFailure'].map((key) => [key, usageService[key]]));
  let payload;
  global.fetch = async (_url, options) => {
    payload = JSON.parse(options.body);
    return { ok: true, headers: { get: () => null }, json: async () => ({ model: 'test/model', choices: [{ message: { content: '{"intent":"UPDATE_PRICE","arguments":{"productName":"Nike Air Max","price":750}}' } }] }) };
  };
  usageService.authorize = async () => ({ allowed: true });
  usageService.recordSuccess = async () => {};
  usageService.recordFailure = async () => {};
  try {
    await withEnv({ OPENROUTER_API_KEY: 'test-key', OPENROUTER_PRIMARY_MODEL: 'test/model', OPENROUTER_FALLBACK_MODEL: '' }, async () => {
      const result = await provider.generateIntent({ seller: { _id: 'seller-1' }, userText: 'Change the Nike Air Max price to 750.' });
      assert.deepEqual(result.intent, 'UPDATE_PRICE');
      assert.deepEqual(result.arguments, { productName: 'Nike Air Max', price: 750 });
      assert.equal(payload.model, 'test/model');
      assert.equal(payload.response_format.json_schema.strict, true);
      assert.deepEqual(payload.messages.at(-1), { role: 'user', content: 'Change the Nike Air Max price to 750.' });
    });
  } finally {
    global.fetch = originalFetch;
    Object.assign(usageService, original);
  }
});

test('invalid JSON, unsupported properties, and invalid values are rejected', () => {
  assert.throws(() => provider.parseIntent('not json'), { code: 'AI_INVALID_JSON' });
  assert.throws(() => provider.parseIntent('{"intent":"DELETE_PRODUCT","arguments":{"productName":"hoodie","listingId":"123"}}'), { code: 'AI_INVALID_JSON' });
  assert.throws(() => provider.parseIntent('{"intent":"UPDATE_PRICE","arguments":{"productName":"shoes","price":-4}}'), { code: 'AI_INVALID_JSON' });
});

test('OpenRouter provider classifies billing, rate limits, and timeout errors', () => {
  assert.equal(provider.classifyError({ status: 402 }), 'billing');
  assert.equal(provider.classifyError({ status: 429 }), 'rate_limit');
  assert.equal(provider.classifyError({ name: 'AbortError' }), 'timeout');
  assert.equal(provider.classifyError({ status: 503 }), 'provider_error');
});

test('missing OpenRouter credentials do not make module import fail', async () => {
  await withEnv({ OPENROUTER_API_KEY: '', OPENROUTER_PRIMARY_MODEL: 'test/model' }, async () => {
    await assert.rejects(provider.generateIntent({ seller: { _id: 'seller-1' }, userText: 'hello' }), { code: 'AI_NOT_CONFIGURED' });
  });
});

test('usage controls run before every external OpenRouter call', async () => {
  const originalFetch = global.fetch;
  const original = Object.fromEntries(['authorize', 'recordSuccess', 'recordFailure'].map((key) => [key, usageService[key]]));
  let calls = 0;
  global.fetch = async () => { calls += 1; throw new Error('should not make request'); };
  usageService.authorize = async () => { throw Object.assign(new Error('limit reached'), { code: 'AI_DAY_LIMIT' }); };
  usageService.recordSuccess = async () => {};
  usageService.recordFailure = async () => {};
  try {
    await withEnv({ OPENROUTER_API_KEY: 'test-key', OPENROUTER_PRIMARY_MODEL: 'primary/model' }, async () => {
      await assert.rejects(provider.generateIntent({ seller: { _id: 'seller-1' }, userText: 'help' }), { code: 'AI_DAY_LIMIT' });
      assert.equal(calls, 0);
    });
  } finally {
    global.fetch = originalFetch;
    Object.assign(usageService, original);
  }
});

test('primary model gets one fallback attempt for provider failure and invalid JSON', async () => {
  const originalFetch = global.fetch;
  const original = Object.fromEntries(['authorize', 'recordSuccess', 'recordFailure'].map((key) => [key, usageService[key]]));
  const requestedModels = [];
  const fallbackChecks = [];
  let call = 0;
  global.fetch = async (_url, options) => {
    requestedModels.push(JSON.parse(options.body).model);
    call += 1;
    if (call === 1) return { ok: false, status: 503, headers: { get: () => null }, json: async () => ({ error: { message: 'temporarily unavailable' } }) };
    return { ok: true, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: '{"intent":"GET_PRODUCTS","arguments":{}}' } }] }) };
  };
  usageService.authorize = async (args) => { fallbackChecks.push(Boolean(args.fallback)); };
  usageService.recordSuccess = async () => {};
  usageService.recordFailure = async () => {};
  try {
    await withEnv({ OPENROUTER_API_KEY: 'test-key', OPENROUTER_PRIMARY_MODEL: 'primary/model', OPENROUTER_FALLBACK_MODEL: 'fallback/model' }, async () => {
      const result = await provider.generateIntent({ seller: { _id: 'seller-1' }, userText: 'show products' });
      assert.equal(result.intent, 'GET_PRODUCTS');
      assert.deepEqual(requestedModels, ['primary/model', 'fallback/model']);
      assert.deepEqual(fallbackChecks, [false, true]);
    });
  } finally {
    global.fetch = originalFetch;
    Object.assign(usageService, original);
  }
});

test('billing exhaustion does not retry or call the fallback model', async () => {
  const originalFetch = global.fetch;
  const original = Object.fromEntries(['authorize', 'recordSuccess', 'recordFailure'].map((key) => [key, usageService[key]]));
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return { ok: false, status: 402, headers: { get: () => null }, json: async () => ({ error: { message: 'Payment required' } }) };
  };
  usageService.authorize = async () => {};
  usageService.recordSuccess = async () => {};
  usageService.recordFailure = async () => {};
  try {
    await withEnv({ OPENROUTER_API_KEY: 'test-key', OPENROUTER_PRIMARY_MODEL: 'primary/model', OPENROUTER_FALLBACK_MODEL: 'fallback/model' }, async () => {
      await assert.rejects(provider.generateIntent({ seller: { _id: 'seller-1' }, userText: 'hello' }), { status: 402, classification: 'billing' });
      assert.equal(calls, 1);
    });
  } finally {
    global.fetch = originalFetch;
    Object.assign(usageService, original);
  }
});

test('429, timeout, empty output, and invalid JSON each receive at most one model fallback', async () => {
  const originalFetch = global.fetch;
  const original = Object.fromEntries(['authorize', 'recordSuccess', 'recordFailure'].map((key) => [key, usageService[key]]));
  usageService.authorize = async () => {};
  usageService.recordSuccess = async () => {};
  usageService.recordFailure = async () => {};
  try {
    for (const failure of ['429', 'timeout', 'empty', 'invalid-json']) {
      let calls = 0;
      global.fetch = async () => {
        calls += 1;
        if (calls > 1) return { ok: true, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: '{"intent":"HELP","arguments":{}}' } }] }) };
        if (failure === 'timeout') throw Object.assign(new Error('request timed out'), { name: 'AbortError' });
        if (failure === 'empty') return { ok: true, headers: { get: () => null }, json: async () => ({ choices: [] }) };
        if (failure === 'invalid-json') return { ok: true, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: 'not json' } }] }) };
        return { ok: false, status: 429, headers: { get: () => '1' }, json: async () => ({ error: { message: 'rate limited' } }) };
      };
      await withEnv({ OPENROUTER_API_KEY: 'test-key', OPENROUTER_PRIMARY_MODEL: 'primary/model', OPENROUTER_FALLBACK_MODEL: 'fallback/model', OPENROUTER_MAX_RETRIES: '0' }, async () => {
        const result = await provider.generateIntent({ seller: { _id: 'seller-1' }, userText: 'help' });
        assert.equal(result.intent, 'HELP', failure);
      });
      assert.equal(calls, 2, failure);
    }
  } finally {
    global.fetch = originalFetch;
    Object.assign(usageService, original);
  }
});

test('a failed fallback stops after exactly one fallback attempt', async () => {
  const originalFetch = global.fetch;
  const original = Object.fromEntries(['authorize', 'recordSuccess', 'recordFailure'].map((key) => [key, usageService[key]]));
  let calls = 0;
  global.fetch = async () => { calls += 1; return { ok: false, status: 503, headers: { get: () => null }, json: async () => ({ error: { message: 'unavailable' } }) }; };
  usageService.authorize = async () => {};
  usageService.recordSuccess = async () => {};
  usageService.recordFailure = async () => {};
  try {
    await withEnv({ OPENROUTER_API_KEY: 'test-key', OPENROUTER_PRIMARY_MODEL: 'primary/model', OPENROUTER_FALLBACK_MODEL: 'fallback/model', OPENROUTER_MAX_RETRIES: '0' }, async () => {
      await assert.rejects(provider.generateIntent({ seller: { _id: 'seller-1' }, userText: 'hello' }));
      assert.equal(calls, 2);
    });
  } finally {
    global.fetch = originalFetch;
    Object.assign(usageService, original);
  }
});
