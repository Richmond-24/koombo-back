const mongoose = require('mongoose');

const connectorWithdrawalSchema = new mongoose.Schema({
  connectorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ConnectorProfile',
    required: true,
    index: true,
  },
  ledgerEntryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CommissionLedger',
    index: true,
    sparse: true,
  },
  amount: {
    type: Number,
    required: true,
    min: 0,
  },
  currency: {
    type: String,
    default: 'GHS',
  },
  status: {
    type: String,
    enum: ['pending', 'processing', 'success', 'failed', 'reversed'],
    default: 'pending',
    index: true,
  },
  network: {
    type: String,
    trim: true,
    default: '',
  },
  mobileMoneyNumber: {
    type: String,
    trim: true,
    default: '',
  },
  paystackRecipientCode: {
    type: String,
    trim: true,
    default: '',
  },
  paystackTransferCode: {
    type: String,
    trim: true,
    default: '',
  },
  paystackTransferReference: {
    type: String,
    trim: true,
    default: '',
  },
  failureReason: {
    type: String,
    default: '',
  },
  requestedAt: {
    type: Date,
    default: Date.now,
  },
  processedAt: Date,
  completedAt: Date,
  createdAt: {
    type: Date,
    default: Date.now,
  },
  updatedAt: {
    type: Date,
    default: Date.now,
  },
});

connectorWithdrawalSchema.pre('save', function preSave() {
  this.updatedAt = new Date();
});

module.exports = mongoose.models.ConnectorWithdrawal || mongoose.model('ConnectorWithdrawal', connectorWithdrawalSchema);
