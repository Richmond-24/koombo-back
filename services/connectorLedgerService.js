const crypto = require('crypto');
const axios = require('axios');

const DEFAULT_MINIMUM_WITHDRAWAL_GHS = 100;

function normalizeAmount(value) {
  const numeric = Number(value || 0);
  if (!Number.isFinite(numeric)) return 0;
  return Math.round((numeric + Number.EPSILON) * 100) / 100;
}

function getWithdrawalMinimum({ env = process.env } = {}) {
  const rawValue = String(env?.KOOMBO_MINIMUM_WITHDRAWAL_GHS || env?.PAYSTACK_MINIMUM_WITHDRAWAL_GHS || DEFAULT_MINIMUM_WITHDRAWAL_GHS).trim();
  const numeric = Number(rawValue);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return DEFAULT_MINIMUM_WITHDRAWAL_GHS;
  }
  return numeric;
}

function calculateReferralCommission(amount) {
  return normalizeAmount((Number(amount) || 0) * 0.01);
}

function calculateTransferAmountInPesewas(amountGhs) {
  const numeric = Number(amountGhs || 0);
  return Math.max(1, Math.round((numeric + Number.EPSILON) * 100));
}

function isWithdrawalAllowed({ amount, availableBalance, minimumWithdrawalAmount }) {
  const requested = normalizeAmount(amount);
  const minimum = Number(minimumWithdrawalAmount ?? getWithdrawalMinimum());
  const balance = normalizeAmount(availableBalance);

  if (!Number.isFinite(requested) || requested <= 0) {
    return { allowed: false, reason: 'Withdrawal amount must be greater than zero.' };
  }

  if (requested < minimum) {
    return { allowed: false, reason: `Minimum withdrawal is GH₵${minimum.toFixed(2)}.` };
  }

  if (requested > balance) {
    return { allowed: false, reason: 'Withdrawal exceeds your available balance.' };
  }

  return { allowed: true, amount: requested, minimumWithdrawalAmount: minimum };
}

function deriveAvailableBalance(entries = []) {
  const ledgerEntries = Array.isArray(entries) ? entries : [];
  let total = 0;

  for (const entry of ledgerEntries) {
    if (!entry) continue;

    const transactionType = String(entry.transactionType || entry.type || '').toLowerCase();
    const status = String(entry.status || '').toLowerCase();
    const amount = Number(entry.amount || 0);
    if (!Number.isFinite(amount)) continue;

    if (transactionType === 'commission_available' || (transactionType.startsWith('commission_') && status === 'available')) {
      total += amount;
      continue;
    }

    if (transactionType === 'commission_earned' && status === 'approved') {
      total += amount;
      continue;
    }

    if (transactionType === 'withdrawal_requested') {
      if (amount < 0) {
        total += amount;
      }
      continue;
    }

    if (transactionType === 'withdrawal_processing' || transactionType === 'withdrawal_failed' || transactionType === 'withdrawal_reversed') {
      total += amount;
      continue;
    }

    if (transactionType === 'commission_reversed') {
      total += amount;
      continue;
    }

    if (transactionType === 'withdrawal_success') {
      if (amount >= 0) {
        total += amount;
      }
    }
  }

  return Number(total.toFixed(2));
}

function getGhanaMobileMoneyProviders() {
  return [
    { id: 'mtn', name: 'MTN Mobile Money', code: 'mtn', currency: 'GHS' },
    { id: 'telecel', name: 'Telecel Cash', code: 'telecel', currency: 'GHS' },
    { id: 'vodafone', name: 'Vodafone Cash', code: 'vodafone', currency: 'GHS' },
    { id: 'airteltigo', name: 'AirtelTigo Money', code: 'airteltigo', currency: 'GHS' },
  ];
}

function getPaystackSecretKey() {
  return process.env.PAYSTACK_SECRET_KEY || process.env.PAYSTACK_SECRET || '';
}

function createPaystackTransferReference(prefix = 'KOOMBO') {
  const stamp = Date.now();
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${stamp}-${suffix}`;
}

function verifyPaystackWebhookSignature(rawBody, signature) {
  const secret = getPaystackSecretKey();
  if (!secret || !rawBody || !signature) return false;

  const expected = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}

async function listPaystackBanks() {
  const secret = getPaystackSecretKey();
  if (!secret) {
    return [];
  }

  try {
    const response = await axios.get('https://api.paystack.co/bank', {
      headers: { Authorization: `Bearer ${secret}` },
      params: { country: 'GH', use_v2: true },
    });
    return Array.isArray(response?.data?.data) ? response.data.data : [];
  } catch (error) {
    return [];
  }
}

async function createPaystackRecipient({ name, type = 'mobile_money', currency = 'GHS', phone, network }) {
  const secret = getPaystackSecretKey();
  if (!secret) {
    throw new Error('PAYSTACK_SECRET_KEY is not configured.');
  }

  const response = await axios.post(
    'https://api.paystack.co/transferrecipient',
    {
      type,
      name,
      currency,
      description: `${network || 'Mobile Money'} transfer recipient`,
      account_number: String(phone || '').replace(/\s+/g, ''),
      bank_code: 'MTN',
      metadata: {
        mobileMoneyNetwork: network,
        mobileMoneyNumber: String(phone || '').replace(/\s+/g, ''),
      },
    },
    { headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' } }
  );

  if (!response?.data?.status) {
    throw new Error(response?.data?.message || 'Unable to create Paystack recipient.');
  }

  return response.data.data;
}

async function createPaystackTransfer({ recipientCode, amountGhs, reason, metadata = {} }) {
  const secret = getPaystackSecretKey();
  if (!secret) {
    throw new Error('PAYSTACK_SECRET_KEY is not configured.');
  }

  const payload = {
    source: 'balance',
    amount: calculateTransferAmountInPesewas(amountGhs),
    recipient: recipientCode,
    currency: 'GHS',
    reason: reason || 'Koombo connector withdrawal',
    metadata,
  };

  const response = await axios.post('https://api.paystack.co/transfer', payload, {
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
  });

  if (!response?.data?.status) {
    throw new Error(response?.data?.message || 'Unable to create Paystack transfer.');
  }

  return response.data.data;
}

module.exports = {
  DEFAULT_MINIMUM_WITHDRAWAL_GHS,
  normalizeAmount,
  getWithdrawalMinimum,
  calculateReferralCommission,
  calculateTransferAmountInPesewas,
  isWithdrawalAllowed,
  deriveAvailableBalance,
  getGhanaMobileMoneyProviders,
  listPaystackBanks,
  createPaystackRecipient,
  createPaystackTransfer,
  getPaystackSecretKey,
  createPaystackTransferReference,
  verifyPaystackWebhookSignature,
};
