const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const ConnectorProfile = require('../models/ConnectorProfile');
const Seller = require('../models/Seller');
const Listing = require('../models/Listing');
const Referral = require('../models/Referral');
const CommissionLedger = require('../models/CommissionLedger');
const ConnectorWithdrawal = require('../models/ConnectorWithdrawal');
const mongoose = require('mongoose');
const {
  getWithdrawalMinimum,
  deriveAvailableBalance,
  isWithdrawalAllowed,
  getGhanaMobileMoneyProviders,
  createPaystackTransfer,
  createPaystackRecipient,
  createPaystackTransferReference,
  verifyPaystackWebhookSignature,
} = require('../services/connectorLedgerService');
const CONNECTOR_JWT_SECRET = process.env.CONNECTOR_JWT_SECRET || process.env.JWT_SECRET || 'dev-connector-secret';
const { requireAdmin: requireAdminJwt } = require('./hero');

function authorizeConnector(req, res) {
  if (!mongoose.Types.ObjectId.isValid(String(req.params.id || ''))) {
    res.status(400).json({ success: false, error: 'Invalid connector ID' });
    return false;
  }
  const token = String(req.header('authorization') || '').replace(/^Bearer\s+/i, '');
  try {
    const claims = jwt.verify(token, CONNECTOR_JWT_SECRET);
    if (String(claims.id) !== String(req.params.id)) {
      res.status(403).json({ success: false, error: 'Forbidden' });
      return false;
    }
    return true;
  } catch (_error) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return false;
  }
}

function normalizeMobileMoneyNumber(value) {
  return String(value || '').replace(/[^0-9+]/g, '').replace(/^\+/, '');
}

async function getConnectorLedgerSummary(connectorId) {
  const [connector, entries] = await Promise.all([
    ConnectorProfile.findById(connectorId).select('minimumWithdrawalAmount earningsBalance').lean(),
    CommissionLedger.find({ connectorId }).sort({ createdAt: -1 }).lean(),
  ]);

  const totalEarned = entries.reduce((sum, entry) => {
    if (!entry || !String(entry.transactionType || '').startsWith('commission_')) return sum;
    const amount = Number(entry.amount || 0);
    return sum + (amount > 0 ? amount : 0);
  }, 0);

  const pending = entries.reduce((sum, entry) => {
    if (!entry || !String(entry.transactionType || '').startsWith('commission_')) return sum;
    const amount = Number(entry.amount || 0);
    return sum + (String(entry.status || '').toLowerCase() === 'pending' && amount > 0 ? amount : 0);
  }, 0);

  const totalWithdrawn = entries.reduce((sum, entry) => {
    if (!entry || entry.transactionType !== 'withdrawal_success') return sum;
    const amount = Number(entry.amount || 0);
    return sum + (amount < 0 ? Math.abs(amount) : 0);
  }, 0);

  const availableBalance = Number((deriveAvailableBalance(entries) || 0).toFixed(2));
  return {
    totalEarned: Number(totalEarned.toFixed(2)),
    pending: Number(pending.toFixed(2)),
    availableBalance,
    totalWithdrawn: Number(totalWithdrawn.toFixed(2)),
    minimumWithdrawalAmount: Number(connector?.minimumWithdrawalAmount || getWithdrawalMinimum()),
  };
}

router.get('/referral/:code', async (req, res) => {
  try {
    const connector = await ConnectorProfile.findOne({ referralCode: String(req.params.code).trim() }).select('fullName referralCode').lean();
    if (!connector) return res.status(404).json({ success: false, error: 'Invalid invite code' });
    return res.json({ success: true, connector: { fullName: connector.fullName, referralCode: connector.referralCode } });
  } catch (err) {
    console.error('[connectors:referral] error', err);
    return res.status(500).json({ success: false, error: 'Unable to validate invite code' });
  }
});

// Record one unique browser visitor for a connector's public invite link.
// The browser supplies a random visitor ID; no contact or device data is stored.
router.post('/referral/:code/click', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim();
    const visitorId = String(req.body?.visitorId || '').trim();
    if (!/^[a-zA-Z0-9_-]{12,100}$/.test(visitorId)) {
      return res.status(400).json({ success: false, error: 'A valid visitor ID is required' });
    }
    const connector = await ConnectorProfile.findOne({ referralCode: code, status: 'active' }).select('_id referralCode').lean();
    if (!connector) return res.status(404).json({ success: false, error: 'Invalid invite code' });
    await Referral.findOneAndUpdate(
      { referralCode: connector.referralCode, visitorId },
      {
        $setOnInsert: { connectorId: connector._id, clickedAt: new Date(), createdAt: new Date() },
        $set: { lastClickedAt: new Date() },
        $inc: { clickCount: 1 },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    return res.json({ success: true });
  } catch (err) {
    console.error('[connectors:referral-click] error', err);
    return res.status(500).json({ success: false, error: 'Unable to record invite link visit' });
  }
});

router.get('/:id/recruited-sellers', async (req, res) => {
  try {
    if (!authorizeConnector(req, res)) return;
    const connector = await ConnectorProfile.findById(req.params.id).select('referralCode').lean();
    if (!connector) return res.status(404).json({ success: false, error: 'Not found' });
    if (connector.status !== 'active') return res.status(403).json({ success: false, error: 'Connector account is disabled' });
    const sellers = await Seller.find({ $or: [{ referredByConnector: req.params.id }, ...(connector.referralCode ? [{ referredByCode: connector.referralCode }] : [])] }).sort({ createdAt: -1 }).lean();
    const sellerIds = sellers.map((seller) => seller._id);
    const sales = await Listing.aggregate([
      { $match: { sellerId: { $in: sellerIds }, status: 'sold' } },
      { $group: { _id: '$sellerId', totalSales: { $sum: 1 }, totalValue: { $sum: '$price' } } },
    ]);
    const salesBySeller = new Map(sales.map((row) => [String(row._id), row]));
    const sellerRows = sellers.map((seller) => {
      const metrics = salesBySeller.get(String(seller._id)) || { totalSales: 0, totalValue: 0 };
      return { id: seller._id, businessName: seller.businessName || '', ownerName: seller.fullName, joinedAt: seller.createdAt, totalSales: metrics.totalSales, totalEarningsForConnector: metrics.totalValue * 0.01, status: seller.status };
    });
    const pendingVisits = await Referral.find({ referralCode: connector.referralCode, visitorId: { $exists: true }, businessId: { $exists: false } }).sort({ lastClickedAt: -1 }).lean();
    const visitRows = pendingVisits.map((visit) => ({
      id: `visit-${visit._id}`,
      businessName: 'Invite Link Visitor',
      ownerName: 'Signup not completed',
      joinedAt: visit.lastClickedAt || visit.clickedAt || visit.createdAt,
      totalSales: 0,
      totalEarningsForConnector: 0,
      status: 'pending',
      isLinkVisitor: true,
    }));
    return res.json({ success: true, sellers: [...sellerRows, ...visitRows] });
  } catch (err) {
    console.error('[connectors:recruited-sellers] error', err);
    return res.status(500).json({ success: false, error: 'Unable to fetch recruited sellers' });
  }
});

router.get('/:id/stats', async (req, res) => {
  try {
    if (!authorizeConnector(req, res)) return;
    const connector = await ConnectorProfile.findById(req.params.id).select('referralCode earningsBalance minimumWithdrawalAmount status').lean();
    if (!connector) return res.status(404).json({ success: false, error: 'Not found' });
    if (connector.status !== 'active') return res.status(403).json({ success: false, error: 'Connector account is disabled' });
    const sellers = await Seller.find({ $or: [{ referredByConnector: req.params.id }, ...(connector.referralCode ? [{ referredByCode: connector.referralCode }] : [])] }).select('_id status').lean();
    const sellerIds = sellers.map((seller) => seller._id);
    const [sales] = await Listing.aggregate([{ $match: { sellerId: { $in: sellerIds }, status: 'sold' } }, { $group: { _id: null, totalNetworkSales: { $sum: '$price' } } }]);
    const sellersRecruited = sellers.length;
    const [linkClicks, registeredReferrals, summary] = await Promise.all([
      Referral.countDocuments({ referralCode: connector.referralCode, visitorId: { $exists: true } }),
      Referral.countDocuments({ connectorId: req.params.id, businessId: { $exists: true } }),
      getConnectorLedgerSummary(req.params.id),
    ]);
    const activeSellers = sellers.filter((seller) => seller.status === 'active').length;
    const totalEarnings = summary.totalEarned || connector.earningsBalance || 0;
    return res.json({ success: true, stats: { totalEarnings, pending: summary.pending, availableBalance: summary.availableBalance, minimumWithdrawalAmount: summary.minimumWithdrawalAmount, sellersRecruited, totalReferrals: Math.max(sellersRecruited, registeredReferrals), activeSellers, linkClicks, totalNetworkSales: sales?.totalNetworkSales || 0, avgEarningsPerSeller: sellersRecruited ? totalEarnings / sellersRecruited : 0 } });
  } catch (err) {
    console.error('[connectors:stats] error', err);
    return res.status(500).json({ success: false, error: 'Unable to fetch connector stats' });
  }
});

router.get('/:id/ledger-summary', async (req, res) => {
  try {
    if (!authorizeConnector(req, res)) return;
    const summary = await getConnectorLedgerSummary(req.params.id);
    return res.json({ success: true, summary });
  } catch (err) {
    console.error('[connectors:ledger-summary] error', err && err.stack ? err.stack : err);
    return res.status(500).json({ success: false, error: 'Unable to load ledger summary' });
  }
});

router.get('/:id/withdrawals', async (req, res) => {
  try {
    if (!authorizeConnector(req, res)) return;
    const items = await ConnectorWithdrawal.find({ connectorId: req.params.id }).sort({ createdAt: -1 }).limit(50).lean();
    return res.json({ success: true, withdrawals: items });
  } catch (err) {
    console.error('[connectors:withdrawals] error', err && err.stack ? err.stack : err);
    return res.status(500).json({ success: false, error: 'Unable to fetch withdrawals' });
  }
});

router.get('/:id/payout-settings', async (req, res) => {
  try {
    if (!authorizeConnector(req, res)) return;
    const connector = await ConnectorProfile.findById(req.params.id).select('_id fullName mobileMoneyNumber mobileMoneyNetwork paystackRecipientCode minimumWithdrawalAmount').lean();
    if (!connector) return res.status(404).json({ success: false, error: 'Not found' });
    const summary = await getConnectorLedgerSummary(req.params.id);
    return res.json({
      success: true,
      minimumWithdrawalAmount: Number(connector.minimumWithdrawalAmount || getWithdrawalMinimum()),
      availableBalance: summary.availableBalance,
      payoutSettings: {
        mobileMoneyNumber: connector.mobileMoneyNumber || '',
        mobileMoneyNetwork: connector.mobileMoneyNetwork || '',
        paystackRecipientCode: connector.paystackRecipientCode || '',
      },
      supportedNetworks: getGhanaMobileMoneyProviders(),
    });
  } catch (err) {
    console.error('[connectors:payout-settings] error', err && err.stack ? err.stack : err);
    return res.status(500).json({ success: false, error: 'Unable to fetch payout settings' });
  }
});

router.get('/payout-settings/providers', async (req, res) => {
  try {
    return res.json({ success: true, providers: getGhanaMobileMoneyProviders() });
  } catch (err) {
    console.error('[connectors:providers] error', err && err.stack ? err.stack : err);
    return res.status(500).json({ success: false, error: 'Unable to load providers' });
  }
});

router.post('/:id/payout-settings', async (req, res) => {
  try {
    if (!authorizeConnector(req, res)) return;
    const connector = await ConnectorProfile.findById(req.params.id).select('_id fullName').lean();
    if (!connector) return res.status(404).json({ success: false, error: 'Not found' });
    const body = req.body || {};
    const network = String(body.mobileMoneyNetwork || body.network || '').trim();
    const phone = normalizeMobileMoneyNumber(body.mobileMoneyNumber || body.phone || '');
    const allowedNetworks = new Set(getGhanaMobileMoneyProviders().map((provider) => provider.id));
    if (!network || !allowedNetworks.has(network)) {
      return res.status(400).json({ success: false, error: 'Unsupported Ghana mobile money network.' });
    }
    if (!phone || phone.length < 9) {
      return res.status(400).json({ success: false, error: 'Enter a valid Ghana mobile money number.' });
    }
    const minimumWithdrawalAmount = Number(body.minimumWithdrawalAmount ?? getWithdrawalMinimum());
    const record = await ConnectorProfile.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          mobileMoneyNumber: phone,
          mobileMoneyNetwork: network,
          paystackRecipientName: String(body.paystackRecipientName || connector.fullName || '').trim(),
          minimumWithdrawalAmount: Number.isFinite(minimumWithdrawalAmount) && minimumWithdrawalAmount > 0 ? minimumWithdrawalAmount : getWithdrawalMinimum(),
          payoutDetailsLastUpdatedAt: new Date(),
        },
      },
      { new: true }
    ).select('_id mobileMoneyNumber mobileMoneyNetwork minimumWithdrawalAmount paystackRecipientCode');
    return res.json({ success: true, payoutSettings: record });
  } catch (err) {
    console.error('[connectors:payout-settings:update] error', err && err.stack ? err.stack : err);
    return res.status(500).json({ success: false, error: 'Unable to update payout settings' });
  }
});

router.post('/:id/withdrawals/request', async (req, res) => {
  try {
    if (!authorizeConnector(req, res)) return;
    const connector = await ConnectorProfile.findById(req.params.id).select('_id fullName mobileMoneyNumber mobileMoneyNetwork paystackRecipientCode minimumWithdrawalAmount paystackRecipientName');
    if (!connector) return res.status(404).json({ success: false, error: 'Not found' });

    const amount = Number(req.body?.amount || 0);
    const summary = await getConnectorLedgerSummary(req.params.id);
    const validation = isWithdrawalAllowed({ amount, availableBalance: summary.availableBalance, minimumWithdrawalAmount: connector.minimumWithdrawalAmount || summary.minimumWithdrawalAmount });
    if (!validation.allowed) {
      return res.status(400).json({ success: false, error: validation.reason });
    }

    const mobileMoneyNumber = normalizeMobileMoneyNumber(req.body?.mobileMoneyNumber || connector.mobileMoneyNumber || '');
    const network = String(req.body?.mobileMoneyNetwork || connector.mobileMoneyNetwork || '').trim();
    if (!mobileMoneyNumber || !network) {
      return res.status(400).json({ success: false, error: 'Add and verify your Ghana mobile money number and network before requesting a withdrawal.' });
    }

    const existingPending = await ConnectorWithdrawal.findOne({ connectorId: req.params.id, status: { $in: ['pending', 'processing'] } }).lean();
    if (existingPending) {
      return res.status(409).json({ success: false, error: 'There is already a pending withdrawal request for this connector.' });
    }

    const withdrawalId = new mongoose.Types.ObjectId();
    const withdrawalReference = createPaystackTransferReference('KOOMBO-WD');
    const transferRequest = {
      connectorId: req.params.id,
      _id: withdrawalId,
      amount: validation.amount,
      currency: 'GHS',
      status: 'pending',
      network,
      mobileMoneyNumber,
      paystackTransferReference: withdrawalReference,
      requestedAt: new Date(),
    };

    const safeWithdrawal = await ConnectorWithdrawal.create({
      ...transferRequest,
      paystackRecipientCode: connector.paystackRecipientCode || '',
      paystackTransferReference: withdrawalReference,
    });

    await CommissionLedger.create({
      connectorId: req.params.id,
      transactionType: 'withdrawal_requested',
      amount: -validation.amount,
      currency: 'GHS',
      transactionReference: `${withdrawalReference}-reserve`,
      status: 'pending',
      description: `Withdrawal requested for ${validation.amount.toFixed(2)} GHS to ${network}`,
      metadata: { withdrawalId: String(safeWithdrawal._id) },
    });

    try {
      let recipientCode = connector.paystackRecipientCode || '';
      if (!recipientCode) {
        const createdRecipient = await createPaystackRecipient({
          name: String(connector.paystackRecipientName || connector.fullName || 'Koombo Connector'),
          type: 'mobile_money',
          currency: 'GHS',
          phone: mobileMoneyNumber,
          network,
        });
        recipientCode = createdRecipient?.recipient_code || createdRecipient?.code || createdRecipient?.recipientCode || '';
        if (recipientCode) {
          await ConnectorProfile.findByIdAndUpdate(req.params.id, { $set: { paystackRecipientCode: recipientCode, paystackRecipientName: String(connector.paystackRecipientName || connector.fullName || 'Koombo Connector'), payoutDetailsLastUpdatedAt: new Date() } });
        }
      }

      if (!recipientCode) {
        throw new Error('Paystack recipient code could not be created.');
      }

      const transfer = await createPaystackTransfer({
        recipientCode,
        amountGhs: validation.amount,
        reason: 'Connector mobile money withdrawal',
        metadata: { connectorId: String(req.params.id), withdrawalId: String(safeWithdrawal._id), channel: 'mobile_money' },
      });

      safeWithdrawal.status = 'processing';
      safeWithdrawal.paystackTransferCode = transfer?.transfer_code || '';
      safeWithdrawal.paystackTransferReference = transfer?.reference || withdrawalReference;
      safeWithdrawal.processedAt = new Date();
      await safeWithdrawal.save();

      await CommissionLedger.create({
        connectorId: req.params.id,
        transactionType: 'withdrawal_processing',
        amount: 0,
        currency: 'GHS',
        transactionReference: `${transfer?.reference || withdrawalReference}-processing`,
        status: 'processing',
        description: `Paystack transfer is being processed for ${validation.amount.toFixed(2)} GHS`,
        metadata: { withdrawalId: String(safeWithdrawal._id), transferCode: transfer?.transfer_code || '' },
      });

      return res.status(201).json({ success: true, withdrawal: safeWithdrawal.toObject(), summary: await getConnectorLedgerSummary(req.params.id) });
    } catch (err) {
      safeWithdrawal.status = 'failed';
      safeWithdrawal.failureReason = err && err.message ? err.message : 'Unable to reach Paystack';
      safeWithdrawal.completedAt = new Date();
      await safeWithdrawal.save();
      await CommissionLedger.create({
        connectorId: req.params.id,
        transactionType: 'withdrawal_failed',
        amount: validation.amount,
        currency: 'GHS',
        transactionReference: `${withdrawalReference}-failed`,
        status: 'failed',
        description: `Withdrawal failed and the amount was restored to available balance. ${err && err.message ? err.message : ''}`.trim(),
        metadata: { withdrawalId: String(safeWithdrawal._id) },
      });
      return res.status(400).json({ success: false, error: 'Paystack transfer could not be created. The reserved amount has been restored.', details: err && err.message ? err.message : 'Transfer request failed' });
    }
  } catch (err) {
    console.error('[connectors:withdrawal-request] error', err && err.stack ? err.stack : err);
    return res.status(500).json({ success: false, error: 'Unable to request withdrawal' });
  }
});

router.post('/paystack/webhook', async (req, res) => {
  try {
    const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(JSON.stringify(req.body || {}));
    const signature = String(req.header('x-paystack-signature') || '');
    const isValid = verifyPaystackWebhookSignature(rawBody, signature);
    if (!isValid) {
      return res.status(401).json({ success: false, error: 'Invalid Paystack signature' });
    }

    const payload = typeof req.body === 'object' && req.body ? req.body : JSON.parse(rawBody.toString());
    const event = payload?.event;
    const paymentData = payload?.data || {};
    const transferCode = paymentData.transfer_code || paymentData.reference || paymentData.id || '';
    const reference = paymentData.reference || transferCode;

    if (!reference) {
      return res.status(200).json({ success: true, ignored: true });
    }

    let withdrawal = await ConnectorWithdrawal.findOne({ $or: [{ paystackTransferReference: reference }, { paystackTransferCode: transferCode }] }).sort({ createdAt: -1 }).lean();
    if (!withdrawal && paymentData?.metadata?.withdrawalId) {
      withdrawal = await ConnectorWithdrawal.findById(paymentData.metadata.withdrawalId).lean();
    }

    if (!withdrawal) {
      return res.status(200).json({ success: true, ignored: true, message: 'No matching withdrawal record found' });
    }

    if (event === 'transfer.success') {
      await ConnectorWithdrawal.updateOne({ _id: withdrawal._id }, { $set: { status: 'success', paystackTransferReference: reference, paystackTransferCode: transferCode, completedAt: new Date(), processedAt: new Date(), updatedAt: new Date() } });
      await CommissionLedger.create({
        connectorId: withdrawal.connectorId,
        transactionType: 'withdrawal_success',
        amount: 0,
        currency: 'GHS',
        transactionReference: `${reference}-success`,
        status: 'success',
        description: 'Paystack transfer succeeded',
        metadata: { withdrawalId: String(withdrawal._id), transferCode },
      });
      return res.status(200).json({ success: true, status: 'success' });
    }

    if (event === 'transfer.failed') {
      await ConnectorWithdrawal.updateOne({ _id: withdrawal._id }, { $set: { status: 'failed', failureReason: paymentData?.failure_reason || 'Paystack transfer failed', completedAt: new Date(), updatedAt: new Date() } });
      await CommissionLedger.create({
        connectorId: withdrawal.connectorId,
        transactionType: 'withdrawal_failed',
        amount: Number(withdrawal.amount || 0),
        currency: 'GHS',
        transactionReference: `${reference}-failed`,
        status: 'failed',
        description: 'Paystack transfer failed. Amount restored to available balance.',
        metadata: { withdrawalId: String(withdrawal._id), transferCode },
      });
      return res.status(200).json({ success: true, status: 'failed' });
    }

    if (event === 'transfer.reversed') {
      await ConnectorWithdrawal.updateOne({ _id: withdrawal._id }, { $set: { status: 'reversed', failureReason: 'Transfer reversed by Paystack', completedAt: new Date(), updatedAt: new Date() } });
      await CommissionLedger.create({
        connectorId: withdrawal.connectorId,
        transactionType: 'withdrawal_reversed',
        amount: Number(withdrawal.amount || 0),
        currency: 'GHS',
        transactionReference: `${reference}-reversed`,
        status: 'reversed',
        description: 'Paystack transfer was reversed and the amount restored to available balance.',
        metadata: { withdrawalId: String(withdrawal._id), transferCode },
      });
      return res.status(200).json({ success: true, status: 'reversed' });
    }

    return res.status(200).json({ success: true, event, ignored: true });
  } catch (err) {
    console.error('[connectors:paystack-webhook] error', err && err.stack ? err.stack : err);
    return res.status(500).json({ success: false, error: 'Unable to process Paystack webhook' });
  }
});

router.get('/admin/ledger', requireAdmin, async (req, res) => {
  try {
    const { connectorId } = req.query;
    const filter = connectorId ? { connectorId: new mongoose.Types.ObjectId(String(connectorId)) } : {};
    const ledger = await CommissionLedger.find(filter).sort({ createdAt: -1 }).limit(200).lean();
    return res.json({ success: true, ledger });
  } catch (err) {
    console.error('[connectors:admin-ledger] error', err && err.stack ? err.stack : err);
    return res.status(500).json({ success: false, error: 'Unable to fetch ledger history' });
  }
});

router.get('/admin/withdrawals', requireAdmin, async (req, res) => {
  try {
    const items = await ConnectorWithdrawal.find({}).populate('connectorId', 'fullName email referralCode').sort({ createdAt: -1 }).limit(200).lean();
    return res.json({ success: true, withdrawals: items });
  } catch (err) {
    console.error('[connectors:admin-withdrawals] error', err && err.stack ? err.stack : err);
    return res.status(500).json({ success: false, error: 'Unable to fetch payout requests' });
  }
});

async function getReferralAnalytics(connector, range) {
  const referralFilter = { $or: [
    { referredByConnector: connector._id },
    ...(connector.referralCode ? [{ referredByCode: connector.referralCode }] : [])
  ] };
  const referrals = await Seller.find(referralFilter).sort({ createdAt: -1 }).limit(10)
    .select('fullName businessName status createdAt').lean();
  const rangeDays = ({ '7d': 7, '30d': 30, '90d': 90 })[range] || 7;
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - rangeDays + 1);
  startDate.setHours(0, 0, 0, 0);
  const [rangeReferrals, totalReferrals, referralsInRange] = await Promise.all([
    Seller.aggregate([
      { $match: { ...referralFilter, createdAt: { $gte: startDate } } },
      { $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
        count: { $sum: 1 },
      } },
      { $sort: { _id: 1 } },
    ]),
    Seller.countDocuments(referralFilter),
    Seller.countDocuments({ ...referralFilter, createdAt: { $gte: startDate } }),
  ]);

  return {
    totalReferrals,
    referralsInRange,
    rangeDays,
    referralsByDate: rangeReferrals.map(({ _id, count }) => ({ date: _id, count })),
    recentActivity: referrals.map((seller) => ({
      id: seller._id,
      type: 'seller_signup',
      name: seller.businessName || seller.fullName || 'Seller',
      status: seller.status,
      createdAt: seller.createdAt,
    })),
  };
}

// Simple admin auth: expects x-admin-secret header to match ADMIN_SECRET env var
function requireAdmin(req, res, next) {
  const secret = String(req.header('x-admin-secret') || '').trim();
  if (process.env.ADMIN_SECRET && secret === process.env.ADMIN_SECRET) {
    return next();
  }
  return res.status(401).json({ success: false, error: 'Unauthorized' });
}

// List connectors (paginated)
router.get('/', requireAdminJwt, async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Number(req.query.limit) || 20);
    const skip = (page - 1) * limit;
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim().toLowerCase();

    const filter = {};
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = new RegExp(escaped, 'i');
      filter.$or = [{ fullName: pattern }, { email: pattern }, { username: pattern }, { referralCode: pattern }];
    }
    if (status === 'active' || status === 'disabled') filter.status = status;

    const [total, overallTotal, statusRows, items] = await Promise.all([
      ConnectorProfile.countDocuments(filter),
      ConnectorProfile.countDocuments({}),
      ConnectorProfile.aggregate([{ $group: { _id: { $ifNull: ['$status', 'active'] }, count: { $sum: 1 } } }]),
      ConnectorProfile.aggregate([
      { $match: filter },
      { $sort: { createdAt: -1 } },
      { $skip: skip },
      { $limit: limit },
      {
        $lookup: {
          from: Seller.collection.name,
          let: { connectorId: '$_id', referralCode: '$referralCode' },
          pipeline: [
            { $match: { $expr: { $or: [
              { $eq: ['$referredByConnector', '$$connectorId'] },
              { $and: [
                { $ne: ['$$referralCode', null] },
                { $eq: ['$referredByCode', '$$referralCode'] }
              ] }
            ] } } },
            { $count: 'count' }
          ],
          as: 'referralCount'
        }
      },
      {
        $lookup: {
          from: Seller.collection.name,
          let: { connectorId: '$_id', referralCode: '$referralCode' },
          pipeline: [
            { $match: { $expr: { $or: [
              { $eq: ['$referredByConnector', '$$connectorId'] },
              { $and: [ { $ne: ['$$referralCode', null] }, { $eq: ['$referredByCode', '$$referralCode'] } ] }
            ] } } },
            { $sort: { createdAt: -1 } },
            { $limit: 10 },
            { $project: { fullName: 1, businessName: 1, status: 1, createdAt: 1 } }
          ],
          as: 'recentReferrals'
        }
      },
      { $addFields: { totalReferrals: { $ifNull: [{ $arrayElemAt: ['$referralCount.count', 0] }, 0] } } },
      { $addFields: { recentActivity: { $map: { input: '$recentReferrals', as: 'seller', in: {
        id: '$$seller._id',
        type: { $literal: 'seller_signup' },
        name: { $ifNull: ['$$seller.businessName', { $ifNull: ['$$seller.fullName', 'Seller'] }] },
        status: '$$seller.status',
        createdAt: '$$seller.createdAt',
      } } } } },
      { $project: { passwordHash: 0, referralCount: 0, recentReferrals: 0 } }
      ]),
    ]);

    const counts = { total: overallTotal, active: 0, disabled: 0 };
    statusRows.forEach((row) => {
      if (row._id === 'active') counts.active = row.count;
      if (row._id === 'disabled') counts.disabled = row.count;
    });

    res.json({ success: true, items, total, count: overallTotal, counts, page, limit, pages: Math.ceil(total / limit) });
  } catch (err) {
    console.error('[connectors:list] error', err && err.stack ? err.stack : err);
    res.status(500).json({ success: false, error: 'Unable to list connectors' });
  }
});

// Real referral activity for one connector. Earnings are not returned because
// the current data model does not record commissions or payouts.
router.get('/:id/analytics', async (req, res) => {
  try {
    const token = String(req.header('authorization') || '').replace(/^Bearer\s+/i, '');
    let claims;
    try {
      claims = jwt.verify(token, CONNECTOR_JWT_SECRET);
    } catch (_error) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    if (String(claims.id) !== String(req.params.id)) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }

    const connector = await ConnectorProfile.findById(req.params.id).select('_id referralCode').lean();
    if (!connector) return res.status(404).json({ success: false, error: 'Not found' });

    return res.json({ success: true, data: {
      ...await getReferralAnalytics(connector, req.query.range),
    } });
  } catch (err) {
    console.error('[connectors:analytics] error', err && err.stack ? err.stack : err);
    return res.status(500).json({ success: false, error: 'Unable to fetch connector analytics' });
  }
});

// Connector profile for the authenticated owner.
router.get('/:id', async (req, res) => {
  try {
    if (!authorizeConnector(req, res)) return;
    const id = req.params.id;
    const connector = await ConnectorProfile.findById(id).select('_id fullName referralCode status').lean();
    if (!connector) return res.status(404).json({ success: false, error: 'Not found' });
    if (connector.status !== 'active') return res.status(403).json({ success: false, error: 'Connector account is disabled' });
    return res.json({ success: true, connector });
  } catch (err) {
    console.error('[connectors:get] error', err && err.stack ? err.stack : err);
    res.status(500).json({ success: false, error: 'Unable to fetch connector' });
  }
});

// Create connector (admin)
router.post('/', (req, res, next) => {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (token) return requireAdminJwt(req, res, next);
  return requireAdmin(req, res, next);
}, async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.fullName || !body.email) {
      return res.status(400).json({ success: false, error: 'fullName and email are required' });
    }

    const referralCode = (body.referralCode || '').trim() || generateReferralCode();

    const record = await ConnectorProfile.create({
      fullName: String(body.fullName).trim(),
      email: String(body.email).trim().toLowerCase(),
      referralCode,
      status: body.status || 'active',
    });

    res.status(201).json({ success: true, connector: record });
  } catch (err) {
    console.error('[connectors:create] error', err && err.stack ? err.stack : err);
    res.status(500).json({ success: false, error: 'Unable to create connector' });
  }
});

function generateReferralCode() {
  return 'KB-' + Math.random().toString(36).slice(2, 9).toUpperCase();
}

module.exports = router;
