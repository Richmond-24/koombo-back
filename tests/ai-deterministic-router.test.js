'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { routeDeterministically } = require('../services/ai/deterministicRouter');

test('common product, inventory, low-stock, confirmation and help requests are deterministic', () => {
  assert.equal(routeDeterministically('show my products').intent, 'GET_PRODUCTS');
  assert.equal(routeDeterministically('check inventory').intent, 'GET_INVENTORY');
  assert.deepEqual(routeDeterministically('what is running low').arguments, {});
  assert.equal(routeDeterministically('yes').intent, 'CONFIRM');
  assert.equal(routeDeterministically('no').intent, 'CANCEL');
  assert.equal(routeDeterministically('skip').intent, 'SKIP');
  assert.equal(routeDeterministically('help').intent, 'HELP');
  assert.equal(routeDeterministically('show my messages').intent, 'GET_MESSAGES');
});

test('product creation and mutations extract only text facts, never database IDs', () => {
  assert.deepEqual(routeDeterministically('Add a product called Nike Air Max for 850 cedis with 5 units available.'), {
    handled: true, intent: 'CREATE_PRODUCT', arguments: { price: 850, stock: 5, name: 'Nike Air Max' }, confidence: 1,
  });
  assert.deepEqual(routeDeterministically('Change the Nike Air Max price to 750'), {
    handled: true, intent: 'UPDATE_PRICE', arguments: { productName: 'nike air max', price: 750 }, confidence: 1,
  });
  assert.deepEqual(routeDeterministically('Change the price of Air Max to 750'), {
    handled: true, intent: 'UPDATE_PRICE', arguments: { productName: 'air max', price: 750 }, confidence: 1,
  });
  assert.deepEqual(routeDeterministically('I have 10 black hoodies in stock'), {
    handled: true, intent: 'UPDATE_STOCK', arguments: { productName: 'black hoodies', stock: 10 }, confidence: 1,
  });
  assert.deepEqual(routeDeterministically('set sneakers inventory to 20'), {
    handled: true, intent: 'UPDATE_STOCK', arguments: { productName: 'sneakers', stock: 20 }, confidence: 1,
  });
  assert.deepEqual(routeDeterministically('Add Nike Air Max, 850 cedis, 5 available'), {
    handled: true, intent: 'CREATE_PRODUCT', arguments: { price: 850, stock: 5, name: 'Nike Air Max' }, confidence: 1,
  });
  assert.equal(routeDeterministically('remove the hoodie').intent, 'DELETE_PRODUCT');
  assert.equal('listingId' in routeDeterministically('remove the hoodie').arguments, false);
});

test('unrecognized requests remain unhandled and revenue questions are explicitly unavailable', () => {
  assert.deepEqual(routeDeterministically('tell me a joke'), { handled: false });
  assert.equal(routeDeterministically('how much did I earn today').intent, 'UNAVAILABLE_BUSINESS_DATA');
});
