'use strict';

const mongoose = require('mongoose');

const usageSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  scope: { type: String, required: true, index: true },
  period: { type: String, enum: ['minute', 'day', 'month'], required: true },
  window: { type: String, required: true },
  count: { type: Number, default: 0 },
  promptTokens: { type: Number, default: 0 },
  completionTokens: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
}, { collection: 'ai_usage', timestamps: true });

usageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.AIUsage || mongoose.model('AIUsage', usageSchema);
