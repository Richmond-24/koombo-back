const mongoose = require('mongoose');

const connectorProfileSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true, sparse: true },
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', index: true, sparse: true },
  fullName: { type: String, trim: true },
  email: { type: String, trim: true, lowercase: true, required: true },
  username: { type: String, trim: true },
  passwordHash: { type: String },
  referralCode: { type: String },
  referredByCode: { type: String, index: true, sparse: true },
  earningsBalance: { type: Number, default: 0, min: 0 },
  minimumWithdrawalAmount: { type: Number, default: 100, min: 0 },
  mobileMoneyNumber: { type: String, trim: true, default: '' },
  mobileMoneyNetwork: { type: String, trim: true, default: '' },
  paystackRecipientCode: { type: String, trim: true, default: '' },
  paystackRecipientName: { type: String, trim: true, default: '' },
  payoutDetailsLastUpdatedAt: { type: Date },
  status: { type: String, enum: ['active', 'disabled'], default: 'active' },
  authProvider: { type: String, enum: ['local','google'], default: 'local' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

// Indexes
connectorProfileSchema.index({ email: 1 });
connectorProfileSchema.index({ username: 1 }, { unique: true, sparse: true });
connectorProfileSchema.index({ referralCode: 1 }, { unique: true, sparse: true });

connectorProfileSchema.pre('save', function() {
  this.updatedAt = new Date();
});

module.exports = mongoose.models.ConnectorProfile || mongoose.model('ConnectorProfile', connectorProfileSchema);
