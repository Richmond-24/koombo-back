const mongoose = require('mongoose');

const conversationSchema = new mongoose.Schema({
  // Anonymous shop buyers are identified by a generated string id
  // (koombo_buyer_id in localStorage); registered users use their ObjectId.
  // Mixed keeps both working — there is no User collection in this backend.
  buyerId: { type: mongoose.Schema.Types.Mixed, required: true, index: true },
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', required: true, index: true },
  listingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Listing', required: true, index: true },
  channel: { type: String, enum: ['koombo', 'telegram', 'whatsapp'], default: 'koombo' },
  status: { type: String, enum: ['open', 'closed', 'archived'], default: 'open' },
  lastMessage: { type: String, default: '' },
  lastMessageAt: { type: Date, default: Date.now, index: true },
  metadata: { type: mongoose.Schema.Types.Mixed },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
}, { collection: 'conversations', timestamps: true });

conversationSchema.index({ sellerId: 1, buyerId: 1, listingId: 1 }, { unique: true, partialFilterExpression: { status: { $exists: true } } });

conversationSchema.pre('save', function() { this.updatedAt = new Date(); });

module.exports = mongoose.models.Conversation || mongoose.model('Conversation', conversationSchema);
