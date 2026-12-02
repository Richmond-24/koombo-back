const mongoose = require('mongoose');

const agentSessionSchema = new mongoose.Schema({
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', required: true, index: true },
  telegramUserId: { type: String, required: true, index: true },
  telegramChatId: { type: String, required: true, index: true },
  messages: { type: [mongoose.Schema.Types.Mixed], default: [] },
  draft: { type: mongoose.Schema.Types.Mixed, default: {} },
  pendingAction: { type: mongoose.Schema.Types.Mixed, default: null },
  pendingMedia: { type: [mongoose.Schema.Types.Mixed], default: [] },
  lastActivityAt: { type: Date, default: Date.now },
}, { timestamps: true, collection: 'agent_sessions' });

agentSessionSchema.index({ sellerId: 1, telegramUserId: 1 }, { unique: true });

module.exports = mongoose.models.AgentSession || mongoose.model('AgentSession', agentSessionSchema);
