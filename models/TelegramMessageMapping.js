const mongoose = require('mongoose');

const mappingSchema = new mongoose.Schema({
  telegramChatId: { type: String, required: true, index: true },
  telegramMessageId: { type: Number, required: true, index: true },
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', required: true, index: true },
  conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true, index: true },
  listingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Listing', required: true, index: true },
  createdAt: { type: Date, default: Date.now }
}, { collection: 'telegram_message_mappings' });

mappingSchema.index({ telegramChatId: 1, telegramMessageId: 1 }, { unique: true });

module.exports = mongoose.models.TelegramMessageMapping || mongoose.model('TelegramMessageMapping', mappingSchema);
