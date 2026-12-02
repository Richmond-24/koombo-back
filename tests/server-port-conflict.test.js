const test = require('node:test');
const assert = require('node:assert/strict');

const { isPortConflictError } = require('../lib/portErrors');

test('detects EADDRINUSE port conflict errors', () => {
  const error = {
    code: 'EADDRINUSE',
    message: 'listen EADDRINUSE: address already in use :::5000',
  };

  assert.equal(isPortConflictError(error), true);
});

test('ignores unrelated runtime errors', () => {
  const error = {
    code: 'ECONNRESET',
    message: 'socket hang up',
  };

  assert.equal(isPortConflictError(error), false);
});
