const mongoose = require('mongoose');

const telegramSessionSchema = new mongoose.Schema({
  sellerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Seller',
    required: true,
    index: true,
  },
  telegramUserId: {
    type: String,
    required: true,
    index: true,
  },
  telegramChatId: {
    type: String,
    index: true,
    default: null,
  },
  state: {
    type: String,
    enum: [
      'IDLE',
      'LISTING_WAITING_FOR_PHOTOS',
      'LISTING_WAITING_FOR_DESCRIPTION',
      'LISTING_PROCESSING',
      'LISTING_REVIEW',
      'LISTING_EDITING',
      'WAITING_FOR_MESSAGE_REPLY',
    ],
    default: 'IDLE',
  },
  currentAction: {
    type: String,
    default: 'IDLE',
  },
  draftListingId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Listing',
    default: null,
  },
  lastActivityAt: {
    type: Date,
    default: Date.now,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
  updatedAt: {
    type: Date,
    default: Date.now,
  },
}, {
  timestamps: true,
  collection: 'telegram_sessions',
});

telegramSessionSchema.index({ sellerId: 1, telegramUserId: 1 }, { unique: true });
telegramSessionSchema.index({ lastActivityAt: 1 });

module.exports = mongoose.models.TelegramSession || mongoose.model('TelegramSession', telegramSessionSchema);
