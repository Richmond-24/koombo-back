const mongoose = require('mongoose');

const listingSchema = new mongoose.Schema(
{
  // ==================== SELLER INFORMATION ====================
  businessName: String,

  sellerName: {
    type: String,
    required: true
  },

  sellerEmail: {
    type: String,
    required: true
  },

  sellerPhone: String,
  location: String,

  userType: {
    type: String,
    enum: ['student', 'vendor'],
    default: 'student'
  },

  // ==================== PRODUCT INFORMATION ====================

  title: {
    type: String,
    required: true
  },

  description: String,

  category: {
    type: String,
    enum: [
      'Electronics',
      'Fashion',
      'Books',
      'Beauty',
      'Sports',
      'Phones & Accessories',
      'Food',
      'Services',
      'Events',
      'Second Hand',
      'Tech Gadgets',
      'Campus Life',
      'Home & Furniture',
      'Other'
    ],
    required: true
  },

  subcategory: String,
  brand: String,
  model: String,
  gender: String,
  size: String,
  color: String,
  material: String,
  dimensions: String,
  availability: String,
  processor: String,
  ram: String,
  storage: String,
  author: String,
  course: String,
  edition: String,
  serviceName: String,
  portion: String,
  productDetails: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  },

  condition: {
    type: String,
    enum: ['New', 'Like New', 'Good', 'Fair', 'Poor', 'Brand New', 'Like New', 'Slightly Used', 'Used', 'Heavily Used'],
    default: 'New'
  },

  conditionNotes: String,

  price: {
    type: Number,
    required: true
  },

  // Optional stock count when created via seller flows
  stock: {
    type: Number,
    default: 0
  },

  discount: {
    type: Number,
    default: 0,
    min: 0,
    max: 100
  },

  edition: String,

  // ==================== DELIVERY & PAYMENT ====================

  deliveryType: {
    type: String,
    enum: ['self', 'unimart'],
    default: 'self'
  },

  paymentMethod: {
    type: String,
    enum: ['mtn', 'telecel', 'cash'],
    default: 'mtn'
  },

  // ==================== METADATA ====================

  tags: [String],
  imageUrls: [String],
  // Structured media metadata for images/videos uploaded to Cloudinary
  media: [
    {
      type: { type: String, enum: ['image', 'video', 'raw'], default: 'image' },
      url: String,
      secure_url: String,
      public_id: String,
      resource_type: { type: String, enum: ['image', 'video', 'raw'], default: 'image' },
      format: String,
      width: Number,
      height: Number,
      duration: Number,
      bytes: Number,
      uploadedAt: { type: Date, default: Date.now }
    }
  ],
  // Telegram-specific file id placeholder (if seller uploads via Telegram)
  telegramPhotoFileId: String,
  // Telegram metadata for idempotency and tracing
  telegramUpdateId: { type: Number, sparse: true },
  telegramMessageId: { type: Number, sparse: true },
  telegramChatId: { type: Number, index: true, sparse: true },
  // Optional short product videos (stored as CDN URLs)
  videoUrls: [String],
  confidence: Number,
  // Source and ownership
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', index: true },
  connectorCommissionIssuedAt: Date,
  connectorCommissionLedgerRef: { type: mongoose.Schema.Types.ObjectId, ref: 'CommissionLedger', sparse: true },
  source: { type: String, enum: ['telegram', 'web', 'manual'], default: 'web' },
  currency: { type: String, default: 'GHS' },

  // ==================== APPROVAL ====================

  status: {
    type: String,
    enum: ['draft', 'pending_review', 'approved', 'rejected', 'archived', 'sold', 'pending', 'active'],
    default: 'pending_review'
  },

  isActive: {
    type: Boolean,
    default: false
  },

  // ==================== ADMIN ====================

  adminNotes: String,
  rejectionReason: String,

  featured: {
    type: Boolean,
    default: false
  },

  // ==================== ANALYTICS ====================

  views: {
    type: Number,
    default: 0
  },

  sales: {
    type: Number,
    default: 0
  },

  // ==================== FLASH DEAL ====================

  isFlashDeal: {
    type: Boolean,
    default: false
  },

  flashDealExpiry: Date,

  // ==================== FOOD ====================

  preparationTime: String,
  deliveryFee: Number,
  chef: String,
  cuisine: String,

  isVegetarian: {
    type: Boolean,
    default: false
  },

  isVegan: {
    type: Boolean,
    default: false
  },

  spicyLevel: {
    type: String,
    enum: ['mild', 'medium', 'hot', 'extra hot']
  },

  // ==================== SERVICES ====================

  providerName: String,
  serviceAvailability: String,
  serviceDuration: String,

  onlineAvailable: {
    type: Boolean,
    default: false
  },

  qualifications: [String],

  // ==================== EVENTS ====================

  eventDate: Date,
  eventEndDate: Date,
  eventLocation: String,

  attendingCount: {
    type: Number,
    default: 0
  },

  maxAttendees: Number,

  isFree: {
    type: Boolean,
    default: false
  },

  eventType: {
    type: String,
    enum: ['academic', 'social', 'sports', 'cultural', 'other']
  },

  // ==================== TECH GADGETS ====================

  specs: {
    processor: String,
    ram: String,
    storage: String,
    screenSize: String,
    batteryLife: String,
    warranty: String
  },

  // ==================== SECOND HAND ====================

  usageDuration: String,
  originalPurchaseDate: Date,

  hasOriginalBox: {
    type: Boolean,
    default: false
  },

  hasReceipt: {
    type: Boolean,
    default: false
  },

  // ==================== HOME & FURNITURE ====================

  dimensions: {
    width: Number,
    height: Number,
    depth: Number,

    unit: {
      type: String,
      default: 'cm'
    }
  },

  material: String,

  requiresAssembly: {
    type: Boolean,
    default: false
  },

  color: String,

  // ==================== CAMPUS LIFE ====================

  organizer: String,
  contactEmail: String,
  contactPhone: String,
  website: String,

  // ==================== TIMESTAMPS ====================

  approvedAt: Date,
  rejectedAt: Date

},
{
  timestamps: true,
  collection: 'listings'
}
);



// ==================== INDEXES ====================

listingSchema.index({ title: 'text', description: 'text', tags: 'text' });

listingSchema.index({ status: 1, isActive: 1, createdAt: -1 });
listingSchema.index({ category: 1, status: 1, isActive: 1 });
listingSchema.index({ price: 1, status: 1, isActive: 1 });

// Telegram idempotency index (sparse to allow other listings without telegram metadata)




// ==================== VIRTUALS ====================

listingSchema.virtual('discountedPrice').get(function () {

  if (!this.discount || this.discount === 0) {
    return this.price;
  }

  return this.price * (1 - this.discount / 100);

});



listingSchema.virtual('isFlashDealActive').get(function () {

  if (!this.isFlashDeal) return false;

  if (!this.flashDealExpiry) return this.discount > 0;

  return this.flashDealExpiry > new Date();

});



// ==================== METHODS ====================

listingSchema.methods.incrementViews = async function () {

  this.views = (this.views || 0) + 1;

  return this.save();

};



listingSchema.methods.markAsSold = async function () {
  const wasAlreadySold = this.status === 'sold';
  this.status = 'sold';
  this.isActive = false;
  await this.save();
  if (!wasAlreadySold && !this.connectorCommissionIssuedAt && this.sellerId) {
    const seller = await mongoose.model('Seller').findById(this.sellerId).select('referredByConnector referredByCode').lean();
    let connectorId = seller?.referredByConnector;
    if (!connectorId && seller?.referredByCode) {
      const connector = await mongoose.model('ConnectorProfile').findOne({ referralCode: seller.referredByCode }).select('_id').lean();
      connectorId = connector?._id;
    }
    if (connectorId) {
      const commission = Math.max(0, Number(this.price) || 0) * 0.01;
      if (commission > 0) {
        const issuedAt = new Date();
        const claim = await this.constructor.updateOne({ _id: this._id, connectorCommissionIssuedAt: { $exists: false } }, { $set: { connectorCommissionIssuedAt: issuedAt } });
        if (claim.modifiedCount) {
          try {
            const CommissionLedger = mongoose.model('CommissionLedger');
            const CommissionLedgerEntry = require('../models/CommissionLedger');
            const alreadyRecorded = await CommissionLedgerEntry.findOne({ connectorId, orderId: this._id, transactionType: 'commission_earned' }).lean();
            if (!alreadyRecorded) {
              const ledgers = [
                { connectorId, orderId: this._id, transactionType: 'commission_earned', amount: commission, currency: 'GHS', transactionReference: `COMM-${this._id}-${Date.now()}-earned`, status: 'pending', description: `Commission earned for successful sale of ${this.title || 'listing'}` },
                { connectorId, orderId: this._id, transactionType: 'commission_pending', amount: 0, currency: 'GHS', transactionReference: `COMM-${this._id}-${Date.now()}-pending`, status: 'pending', description: `Commission pending payout review for ${this.title || 'listing'}` },
                { connectorId, orderId: this._id, transactionType: 'commission_approved', amount: 0, currency: 'GHS', transactionReference: `COMM-${this._id}-${Date.now()}-approved`, status: 'approved', description: `Commission approved for ${this.title || 'listing'}` },
                { connectorId, orderId: this._id, transactionType: 'commission_available', amount: 0, currency: 'GHS', transactionReference: `COMM-${this._id}-${Date.now()}-available`, status: 'available', description: `Commission available for withdrawal for ${this.title || 'listing'}` },
              ];
              const entries = await CommissionLedger.insertMany(ledgers);
              const ledgerRef = entries?.[0]?._id;
              if (ledgerRef) {
                await this.constructor.updateOne({ _id: this._id }, { $set: { connectorCommissionLedgerRef: ledgerRef } });
              }
            }
            const credit = await mongoose.model('ConnectorProfile').findByIdAndUpdate(connectorId, { $inc: { earningsBalance: commission } }, { new: true });
            if (!credit) throw new Error('Referring connector no longer exists');
          } catch (err) {
            await this.constructor.updateOne({ _id: this._id, connectorCommissionIssuedAt: issuedAt }, { $unset: { connectorCommissionIssuedAt: 1, connectorCommissionLedgerRef: 1 } });
            throw err;
          }
        }
      }
    }
  }
  return this;

};



// ==================== STATICS ====================

listingSchema.statics.findActive = function () {

  return this.find({
    status: 'active',
    isActive: true
  });

};



listingSchema.statics.findFlashDeals = function (limit = 10) {

  return this.find({
    status: 'active',
    isActive: true,
    isFlashDeal: true,
    discount: { $gt: 0 }
  })
  .sort({ discount: -1 })
  .limit(limit);

};



// ==================== MIDDLEWARE ====================

// Update timestamps when status changes

listingSchema.pre('save', async function () {

  if (this.isModified('status')) {

    if (this.status === 'active') {
      this.approvedAt = new Date();
    }

    if (this.status === 'rejected') {
      this.rejectedAt = new Date();
    }

  }

});



// Ensure flash deal has discount

listingSchema.pre('save', async function () {

  if (this.isFlashDeal && this.discount === 0) {

    this.discount = 10;

  }

});



// ==================== EXPORT ====================

const Listing =
  mongoose.models.Listing ||
  mongoose.model('Listing', listingSchema);

console.log('✅ Listing model loaded');

module.exports = Listing;
