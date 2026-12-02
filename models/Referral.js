const mongoose = require('mongoose');

const referralSchema = new mongoose.Schema({
  referralCode: { type: String, index: true },
  connectorId: { type: mongoose.Schema.Types.ObjectId, ref: 'ConnectorProfile', index: true },
  businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', index: true },
  visitorId: { type: String, trim: true },
  clickCount: { type: Number, default: 0, min: 0 },
  clickedAt: { type: Date, default: Date.now },
  lastClickedAt: { type: Date, default: Date.now },
  convertedAt: Date,
  createdAt: { type: Date, default: Date.now },
});

referralSchema.index({ referralCode: 1, businessId: 1 }, { unique: true, partialFilterExpression: { businessId: { $exists: true } } });
referralSchema.index({ referralCode: 1, visitorId: 1 }, { unique: true, partialFilterExpression: { visitorId: { $exists: true } } });

module.exports = mongoose.models.Referral || mongoose.model('Referral', referralSchema);
