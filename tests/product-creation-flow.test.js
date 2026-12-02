'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const flowService = require('../services/productCreationFlow');

test('product creation progresses through persisted media/name/price/stock/description/confirmation states', () => {
  const flow = flowService.createFlow();
  assert.equal(flowService.promptFor(flow), '📦 Send a product photo or video first.');
  assert.equal(flow.state, 'WAITING_FOR_MEDIA');
  assert.equal(flowService.attachMedia(flow).state, 'WAITING_FOR_NAME');
  assert.equal(flowService.consumeText(flow, 'Nike sneakers').state, 'WAITING_FOR_CATEGORY');
  assert.equal(flowService.consumeText(flow, 'Yes').state, 'WAITING_FOR_CONDITION');
  assert.equal(flowService.consumeText(flow, 'Brand New').state, 'WAITING_FOR_DETAIL');
  assert.equal(flowService.consumeText(flow, 'Skip').state, 'WAITING_FOR_DETAIL');
  assert.equal(flowService.consumeText(flow, '10').state, 'WAITING_FOR_DETAIL');
  assert.equal(flowService.consumeText(flow, 'Skip').state, 'WAITING_FOR_PRICE');
  assert.equal(flowService.consumeText(flow, 'GH₵ 850').state, 'WAITING_FOR_STOCK');
  assert.equal(flowService.consumeText(flow, '5').state, 'WAITING_FOR_DESCRIPTION');
  assert.equal(flowService.consumeText(flow, 'Skip').state, 'WAITING_FOR_CONFIRMATION');
  assert.equal(flow.data.description, '');
});

test('creation flow rejects invalid price/stock and can seed data from a cheap intent', () => {
  const flow = flowService.createFlow({ name: 'Hoodie shirt', price: 0 });
  flowService.attachMedia(flow);
  assert.equal(flow.state, 'WAITING_FOR_CATEGORY');
  assert.equal(flowService.consumeText(flow, 'Yes').state, 'WAITING_FOR_CONDITION');
  assert.equal(flowService.consumeText(flow, 'Used').state, 'WAITING_FOR_DETAIL');
  assert.equal(flowService.consumeText(flow, 'Skip').state, 'WAITING_FOR_DETAIL');
  assert.equal(flowService.consumeText(flow, 'M').state, 'WAITING_FOR_DETAIL');
  assert.equal(flowService.consumeText(flow, 'Skip').state, 'WAITING_FOR_DETAIL');
  assert.equal(flowService.consumeText(flow, 'Skip').state, 'WAITING_FOR_PRICE');
  assert.equal(flowService.consumeText(flow, 'free').ok, false);
  assert.equal(flowService.consumeText(flow, '150').state, 'WAITING_FOR_STOCK');
  assert.equal(flowService.consumeText(flow, '2.5').ok, false);
  assert.equal(flowService.consumeText(flow, '2').state, 'WAITING_FOR_DESCRIPTION');
});
