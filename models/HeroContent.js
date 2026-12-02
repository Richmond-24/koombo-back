const mongoose = require('mongoose');

const heroContentSchema = new mongoose.Schema({
  eyebrow: { type: String, default: 'THE CAMPUS MARKETPLACE', maxlength: 100 },
  title: { type: String, default: 'Everything campus needs, all in one place.', maxlength: 180 },
  description: { type: String, default: 'Discover great finds, local services, and campus events from your community.', maxlength: 600 },
  primaryCtaText: { type: String, default: 'Explore marketplace', maxlength: 60 },
  primaryCtaUrl: { type: String, default: '/listings', maxlength: 300 },
  secondaryCtaText: { type: String, default: 'Start selling', maxlength: 60 },
  secondaryCtaUrl: { type: String, default: '/seller/signup', maxlength: 300 },
  imageUrl: { type: String, default: '' },
  updatedAt: { type: Date, default: Date.now },
}, { timestamps: true });

module.exports = mongoose.models.HeroContent || mongoose.model('HeroContent', heroContentSchema);
