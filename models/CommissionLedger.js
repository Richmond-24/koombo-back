const mongoose = require('mongoose');

const commissionLedgerSchema = new mongoose.Schema({
  connectorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ConnectorProfile',
    required: true,
    index: true,
  },
  orderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Listing',
    index: true,
    sparse: true,
  },
  transactionType: {
    type: String,
    enum: [
      'commission_earned',
      'commission_pending',
      'commission_approved',
      'commission_available',
      'withdrawal_requested',
      'withdrawal_processing',
      'withdrawal_success',
      'withdrawal_failed',
      'withdrawal_reversed',
      'commission_reversed',
    ],
    required: true,
    index: true,
  },
  amount: {
    type: Number,
    required: true,
    default: 0,
  },
  currency: {
    type: String,
    default: 'GHS',
  },
  transactionReference: {
    type: String,
    required: true,
    index: true,
    unique: true,
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'available', 'processing', 'success', 'failed', 'reversed'],
    default: 'pending',
    index: true,
  },
  description: {
    type: String,
    trim: true,
    default: '',
  },
  metadata: {
    type: mongoose.Schema.Types.Mixed,
    default: {},
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
  updatedAt: {
    type: Date,
    default: Date.now,
  },
});

commissionLedgerSchema.pre('save', function preSave() {
  this.updatedAt = new Date();
});

module.exports = mongoose.models.CommissionLedger || mongoose.model('CommissionLedger', commissionLedgerSchema);
