const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeTelegramListingCategory } = require('../services/telegramPoller');

test('normalizeTelegramListingCategory matches the Listing schema enum values', () => {
  assert.equal(normalizeTelegramListingCategory('electronics'), 'Electronics');
  assert.equal(normalizeTelegramListingCategory('home & furniture'), 'Home & Furniture');
  assert.equal(normalizeTelegramListingCategory('second hand'), 'Second Hand');
  assert.equal(normalizeTelegramListingCategory('tech gadgets'), 'Tech Gadgets');
  assert.equal(normalizeTelegramListingCategory('campus life'), 'Campus Life');
  assert.equal(normalizeTelegramListingCategory('food'), 'Food');
  assert.equal(normalizeTelegramListingCategory('unknown value'), 'Other');
});
