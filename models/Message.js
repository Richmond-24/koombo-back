const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema({
  conversationId: { type: mongoose.Schema.Types.Mixed, required: true, index: true },
  senderType: { type: String, enum: ['buyer', 'seller', 'system'], required: true },
  senderId: { type: mongoose.Schema.Types.Mixed, required: true, index: true },
  text: { type: String },
  attachments: [{ type: String }],
  channel: { type: String, enum: ['koombo', 'telegram', 'whatsapp'], default: 'koombo' },
  externalId: { type: String, index: true, sparse: true },
  createdAt: { type: Date, default: Date.now },
  readAt: { type: Date, default: null }
}, { collection: 'messages', timestamps: true });

messageSchema.index({ conversationId: 1, createdAt: -1 });

module.exports = mongoose.models.Message || mongoose.model('Message', messageSchema);
