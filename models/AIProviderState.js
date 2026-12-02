'use strict';

const mongoose = require('mongoose');

const providerStateSchema = new mongoose.Schema({
  _id: { type: String, default: 'openrouter' },
  consecutiveFailures: { type: Number, default: 0 },
  cooldownUntil: { type: Date, default: null },
  circuitOpenUntil: { type: Date, default: null },
  lastFailureClass: { type: String, default: null },
}, { collection: 'ai_provider_state', timestamps: true });

module.exports = mongoose.models.AIProviderState || mongoose.model('AIProviderState', providerStateSchema);
