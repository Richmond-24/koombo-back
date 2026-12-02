const mongoose = require('mongoose');

const bonanzaWaitlistSchema = new mongoose.Schema({
  fullName: { type: String, required: true, trim: true, maxlength: 120 },
  email: { type: String, lowercase: true, trim: true, maxlength: 254, unique: true, index: true, sparse: true, default: undefined },
  phone: { type: String, trim: true, maxlength: 40, default: '' },
  avatarUrl: { type: String, trim: true, maxlength: 2048, default: '' },
  authProvider: { type: String, enum: ['local', 'google', 'facebook'], default: 'local', index: true },
  googleId: { type: String, trim: true, maxlength: 255, default: '', select: false, index: true, sparse: true },
  facebookId: { type: String, trim: true, maxlength: 255, default: '', select: false, index: true, sparse: true },
  registrationSource: { type: String, default: 'bonanza_campaign', immutable: true },
  waitlistStatus: { type: String, enum: ['New', 'Contacted', 'Early Community Member', 'Launch Notified'], default: 'New' },
  welcomeEmailStatus: { type: String, enum: ['pending', 'sent', 'failed'], default: 'pending', index: true },
  welcomeEmailSentAt: { type: Date, default: null },
  welcomeEmailProvider: { type: String, default: 'resend' },
  welcomeEmailMessageId: { type: String, default: '' },
  welcomeEmailError: { type: String, default: '', maxlength: 2000 },
  welcomeEmailAttempts: { type: Number, default: 0 },
  lastContactedAt: { type: Date, default: null },
  existingFields: { type: mongoose.Schema.Types.Mixed, default: {} },
  registeredAt: { type: Date, default: Date.now, index: true },
}, { timestamps: true, collection: 'bonanza_waitlist' });

bonanzaWaitlistSchema.index({ fullName: 'text', email: 'text' });

module.exports = mongoose.model('BonanzaWaitlist', bonanzaWaitlistSchema);
