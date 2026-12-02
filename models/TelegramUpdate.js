const mongoose = require('mongoose');

const telegramUpdateSchema = new mongoose.Schema({
  updateId: { type: Number, unique: true, index: true, required: true },
  createdAt: { type: Date, default: Date.now }
}, { collection: 'telegram_updates' });

module.exports = mongoose.model('TelegramUpdate', telegramUpdateSchema);
