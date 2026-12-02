'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  deriveAvailableBalance,
  getWithdrawalMinimum,
  isWithdrawalAllowed,
} = require('../services/connectorLedgerService');

test('deriveAvailableBalance totals verified commission movement and subtracts successful withdrawals', () => {
  const entries = [
    { type: 'commission_earned', amount: 120, status: 'pending' },
    { type: 'commission_available', amount: 120, status: 'available' },
    { type: 'withdrawal_requested', amount: -50, status: 'pending' },
    { type: 'withdrawal_success', amount: -50, status: 'success' },
  ];

  assert.equal(deriveAvailableBalance(entries), 70);
});

test('short withdrawals are blocked by the GH₵100 minimum', () => {
  const result = isWithdrawalAllowed({ amount: 99, availableBalance: 500, minimumWithdrawalAmount: 100 });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /minimum/i);
});

test('minimum withdrawal amount can be configured from env and defaults to GH₵100', () => {
  assert.equal(getWithdrawalMinimum({ env: {} }), 100);
  assert.equal(getWithdrawalMinimum({ env: { KOOMBO_MINIMUM_WITHDRAWAL_GHS: '150' } }), 150);
});
