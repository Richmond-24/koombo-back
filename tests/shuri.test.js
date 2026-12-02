'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const shuri = require('../services/shuriService');

const frontendRoute = path.join(__dirname, '../../../koombo-frontend/frontend/app/api/shuri/route.ts');

const withEnv = async (values, fn) => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
};

test('Shuri service includes grounded commerce instructions and tool list', () => {
  assert.match(shuri.SHURI_SYSTEM_PROMPT, /Shuri|commerce assistant/i);
  assert.match(shuri.SHURI_SYSTEM_PROMPT, /live Koombo|retrieved official/i);
  assert.ok(Array.isArray(shuri.MARKETPLACE_TOOLS));
  assert.ok(shuri.MARKETPLACE_TOOLS.some((tool) => tool.function && tool.function.name === 'searchProducts'));
});

test('Shuri fallback never invents products and keeps simple responses concise', async () => {
  await withEnv({ OPENROUTER_API_KEY: '' }, async () => {
    const hello = await shuri.generateShuriReply({ userMessage: 'Hello', history: [] });
    assert.equal(hello.answer, 'Hello! 💜');

    const missing = await shuri.generateShuriReply({ userMessage: 'Find me a laptop', history: [] });
    assert.ok(Array.isArray(missing.products));
    assert.equal(missing.products.length, 0);
    assert.deepEqual(missing.suggestions, []);
  });
});

test('Shuri answers common general Koombo questions from retrieval knowledge', async () => {
  await withEnv({ OPENROUTER_API_KEY: '' }, async () => {
    const overview = await shuri.generateShuriReply({ userMessage: 'What is Koombo?', history: [] });
    assert.match(overview.answer, /agentic commerce|commerce platform|Africa/i);

    const location = await shuri.generateShuriReply({ userMessage: 'What locations do you operate in?', history: [] });
    assert.match(location.answer, /Accra|Kumasi|Ghana|listing/i);

    const returnPolicy = await shuri.generateShuriReply({ userMessage: "What is Koombo's return policy?", history: [] });
    assert.match(returnPolicy.answer, /No public|not confirmed|seller-listing/i);
  });
});

test('The frontend server route proxies Shuri to the backend and never exposes OpenRouter credentials', () => {
  assert.equal(fs.existsSync(frontendRoute), true, 'Shuri frontend route is missing');
  const content = fs.readFileSync(frontendRoute, 'utf8');
  assert.doesNotMatch(content, /OPENROUTER_API_KEY/i);
  assert.doesNotMatch(content, /sk-or-v1-/i);
  assert.match(content, /\/api\/shuri|OpenRouter/i);
});
