// /backend/routes/listings.js

const express = require('express');
const router = express.Router();
const Listing = require('../models/Listing');
const { buildListingQuery } = require('../services/listingQueryService');
// legacy parser kept for specialized CloudinaryStorage usage
const parser = require('../middleware/parser');
// memory-storage parser that accepts images and videos (used for Telegram/web uploads)
const uploadParser = require('../middleware/upload');
const cloudinary = require('cloudinary').v2;

const normalizeCategory = (value) => {
  const normalized = (value || '').toString().trim().toLowerCase();
  const categoryMap = {
    'textbooks & education': 'Books',
    'books': 'Books',
    'electronics': 'Electronics',
    'phones & tablets': 'Electronics',
    'computers & laptops': 'Electronics',
    'clothing & apparel': 'Fashion',
    'fashion': 'Fashion',
    'furniture & home': 'Home & Furniture',
    'home & furniture': 'Home & Furniture',
    'sports & outdoors': 'Sports',
    'sports': 'Sports',
    'beauty': 'Beauty',
    'gaming': 'Other',
    'kitchen & dining': 'Other',
    'food': 'Food',
    'services': 'Services',
    'events': 'Events',
    'second hand': 'Second Hand',
    'tech gadgets': 'Tech Gadgets',
    'campus life': 'Campus Life',
    'other': 'Other',
  };

  return categoryMap[normalized] || 'Other';
};

const isPendingListing = (listing = {}) => {
  const status = String(listing.status || '').trim().toLowerCase();
  return status === 'pending' || status === 'pending_review' || (!listing.isActive && !['sold', 'rejected', 'archived'].includes(status));
};

const isLiveListing = (listing = {}) => {
  const status = String(listing.status || '').trim().toLowerCase();
  return listing.isActive === true || ['active', 'approved'].includes(status);
};

// ==================== CREATE LISTING ====================
router.post('/', async (req, res) => {
  try {
    const listingData = req.body;

    console.log("📦 Creating new listing:", {
      title: listingData.title,
      sellerEmail: listingData.sellerEmail,
      category: listingData.category,
      imagesCount: listingData.imageUrls?.length || 0,
      videosCount: listingData.videoUrls?.length || 0
    });

    if (listingData.imageUrls && listingData.imageUrls.length > 0) {
      console.log("📸 Received Cloudinary URLs:", listingData.imageUrls);
    }
    if (listingData.videoUrls && listingData.videoUrls.length > 0) {
      console.log("🎬 Received video URLs:", listingData.videoUrls);
    }

    // Prepare media array if provided
    const mediaArray = [];
    if (Array.isArray(listingData.media) && listingData.media.length > 0) {
      for (const m of listingData.media) {
        mediaArray.push({
          type: m.type || m.resource_type || (m.duration ? 'video' : 'image'),
          url: m.url || null,
          secure_url: m.secure_url || m.url || null,
          public_id: m.public_id || null,
          resource_type: m.resource_type || (m.duration ? 'video' : 'image'),
          format: m.format || null,
          width: m.width || null,
          height: m.height || null,
          duration: m.duration || null,
          bytes: m.bytes || null,
        });
      }
    }

    const listing = new Listing({
      ...listingData,
      category: normalizeCategory(listingData.category),
      media: mediaArray,
      imageUrls: Array.isArray(listingData.imageUrls) && listingData.imageUrls.length > 0
        ? listingData.imageUrls
        : mediaArray.filter(m => m.resource_type === 'image').map(m => m.secure_url || m.url).filter(Boolean),
      videoUrls: Array.isArray(listingData.videoUrls) && listingData.videoUrls.length > 0
        ? listingData.videoUrls
        : mediaArray.filter(m => m.resource_type === 'video').map(m => m.secure_url || m.url).filter(Boolean),
      status: 'pending',
      isActive: false
    });

    await listing.save();

    console.log(`✅ Listing saved: ${listing.title} with ${listing.imageUrls.length} images`);

    res.status(201).json({
      success: true,
      data: {
        id: listing._id,
        title: listing.title,
        imageUrls: listing.imageUrls,
        videoUrls: listing.videoUrls,
        createdAt: listing.createdAt
      },
      message: "Listing submitted successfully"
    });

  } catch (error) {
    console.error("❌ Error creating listing:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== TELEGRAM / MULTIPART CREATE (images/videos) ====================
// Accepts multipart/form-data from Telegram/web flows and uploads files to Cloudinary
router.post('/telegram', uploadParser.any(), async (req, res) => {
  try {
    const body = req.body || {};

    // Helper to upload a multer memory file buffer to Cloudinary
    const uploadBuffer = async (file) => {
      if (!file || !file.buffer) return null;

      const resourceType = file.mimetype && file.mimetype.startsWith('video/') ? 'video' : 'image';
      const folder = resourceType === 'video' ? 'unimart_folder/videos' : 'unimart_folder';

      const uploaded = await new Promise((resolve, reject) => {
        const uploadStream = cloudinary.uploader.upload_stream(
          {
            folder,
            resource_type: resourceType,
            public_id: `product-${Date.now()}-${Math.round(Math.random() * 1e9)}`,
            allowed_formats: resourceType === 'video' ? ['mp4', 'mov', 'webm', 'mkv'] : ['jpg', 'jpeg', 'png', 'webp'],
            transformation: resourceType === 'image' ? [{ width: 1200, crop: 'limit' }] : undefined,
          },
          (err, result) => {
            if (err) return reject(err);
            resolve(result);
          }
        );

        uploadStream.end(file.buffer);
      });

      if (!uploaded) return null;

      return {
        type: resourceType,
        url: uploaded.secure_url || uploaded.url,
        secure_url: uploaded.secure_url || uploaded.url,
        public_id: uploaded.public_id || uploaded.asset_id || null,
        resource_type: resourceType,
        format: uploaded.format || null,
        width: uploaded.width || null,
        height: uploaded.height || null,
        duration: uploaded.duration || null,
        bytes: uploaded.bytes || null,
      };
    };

    const files = Array.isArray(req.files) ? req.files : [];
    const media = [];
    const imageUrls = [];
    const videoUrls = [];

    for (const f of files) {
      try {
        const uploaded = await uploadBuffer(f);
        if (!uploaded) continue;
        media.push(uploaded);
        if (uploaded.resource_type === 'image') imageUrls.push(uploaded.secure_url);
        else if (uploaded.resource_type === 'video') videoUrls.push(uploaded.secure_url);
      } catch (err) {
        console.warn('Upload failed for file', f.originalname, err && err.message);
      }
    }

    // Build listing document
    const listingData = {
      ...body,
      imageUrls: Array.isArray(body.imageUrls) && body.imageUrls.length > 0 ? body.imageUrls : imageUrls,
      videoUrls: Array.isArray(body.videoUrls) && body.videoUrls.length > 0 ? body.videoUrls : videoUrls,
      media,
      source: 'telegram',
      status: 'pending',
      isActive: false,
    };

    // Persist
    const listing = new Listing(listingData);
    await listing.save();

    return res.status(201).json({ success: true, data: listing, message: 'Listing created via Telegram upload' });
  } catch (error) {
    console.error('[telegram create] Error creating listing:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== GET ALL LISTINGS ====================
router.get('/', async (req, res) => {
  try {
    const { page = 1, limit = 10, status, category, userType, search, sellerId } = req.query;
    const query = buildListingQuery({ status, category, userType, search, sellerId });

    console.log('🔍 Fetching listings with query:', query);

    const listings = await Listing.find(query)
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip((parseInt(page) - 1) * parseInt(limit));

    const total = await Listing.countDocuments(query);

    console.log(`📊 Found ${listings.length} listings`);

    res.json({
      success: true,
      data: listings,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });

  } catch (error) {
    console.error('Error fetching listings:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== GET SINGLE LISTING ====================
router.get('/:id', async (req, res) => {
  try {
    const listing = await Listing.findById(req.params.id);
    if (!listing) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }
    res.json({ success: true, data: listing });
  } catch (error) {
    console.error('Error fetching listing:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== DASHBOARD STATS ====================
router.get('/stats/overview', async (req, res) => {
  try {
    const totalListings = await Listing.countDocuments();
    const pendingListings = await Listing.countDocuments({
      $or: [
        { status: { $in: ['pending', 'pending_review'] } },
        { status: { $exists: false }, isActive: false }
      ]
    });
    const activeListings = await Listing.countDocuments({
      $or: [
        { status: { $in: ['active', 'approved'] } },
        { isActive: true }
      ]
    });
    const soldListings = await Listing.countDocuments({ status: 'sold' });
    const rejectedListings = await Listing.countDocuments({ status: 'rejected' });

    // Calculate total revenue from sold items
    const soldItems = await Listing.find({ status: 'sold' });
    const totalRevenue = soldItems.reduce((sum, item) => sum + (item.price || 0), 0);

    // Get student vs vendor counts
    const studentListings = await Listing.countDocuments({ userType: 'student' });
    const vendorListings = await Listing.countDocuments({ userType: 'vendor' });

    // Get flash deals count
    const flashDeals = await Listing.countDocuments({ 
      isFlashDeal: true, 
      discount: { $gt: 0 } 
    });

    // Get category counts
    const categories = await Listing.aggregate([
      { $group: { _id: '$category', count: { $sum: 1 } } }
    ]);

    const categoryStats = {};
    categories.forEach(cat => {
      if (cat._id) {
        const key = cat._id.toLowerCase().replace(/\s+/g, '');
        categoryStats[key] = cat.count;
      }
    });

    res.json({
      success: true,
      data: {
        total: totalListings,
        pending: pendingListings,
        active: activeListings,
        sold: soldListings,
        rejected: rejectedListings,
        totalRevenue,
        students: studentListings,
        vendors: vendorListings,
        flashDeals,
        ...categoryStats
      }
    });

  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== ANALYTICS - SALES TREND ====================
router.get('/analytics/sales-trend', async (req, res) => {
  try {
    const { period = '30d' } = req.query;
    
    // Calculate date range
    const endDate = new Date();
    const startDate = new Date();
    
    if (period === '7d') startDate.setDate(startDate.getDate() - 7);
    else if (period === '30d') startDate.setDate(startDate.getDate() - 30);
    else if (period === '90d') startDate.setDate(startDate.getDate() - 90);
    else if (period === '1y') startDate.setFullYear(startDate.getFullYear() - 1);
    else if (period === '24h') startDate.setHours(startDate.getHours() - 24);

    // Get sold items in date range
    const soldItems = await Listing.find({
      status: 'sold',
      updatedAt: { $gte: startDate, $lte: endDate }
    });

    // Group by date
    const salesByDate = {};
    soldItems.forEach(item => {
      const date = item.updatedAt.toISOString().split('T')[0];
      if (!salesByDate[date]) {
        salesByDate[date] = {
          revenue: 0,
          orders: 0
        };
      }
      salesByDate[date].revenue += item.price || 0;
      salesByDate[date].orders += 1;
    });

    // Format for chart
    const result = [];
    const currentDate = new Date(startDate);
    while (currentDate <= endDate) {
      const dateStr = currentDate.toISOString().split('T')[0];
      const dayData = salesByDate[dateStr] || { revenue: 0, orders: 0 };
      
      result.push({
        date: dateStr,
        revenue: dayData.revenue,
        orders: dayData.orders
      });
      
      currentDate.setDate(currentDate.getDate() + 1);
    }

    res.json({ success: true, data: result });

  } catch (error) {
    console.error('Error fetching sales trend:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== ANALYTICS - CATEGORY PERFORMANCE ====================
router.get('/analytics/categories', async (req, res) => {
  try {
    const categories = await Listing.aggregate([
      { $match: { status: 'sold' } },
      { $group: {
        _id: '$category',
        revenue: { $sum: '$price' },
        count: { $sum: 1 }
      }},
      { $sort: { revenue: -1 } }
    ]);

    const result = categories.map(cat => ({
      name: cat._id || 'Uncategorized',
      value: cat.revenue,
      count: cat.count
    }));

    res.json({ success: true, data: result });

  } catch (error) {
    console.error('Error fetching category performance:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== ANALYTICS - TOP PRODUCTS ====================
router.get('/analytics/top-products', async (req, res) => {
  try {
    const { limit = 5 } = req.query;

    const topProducts = await Listing.find({ status: 'sold' })
      .sort({ views: -1, sales: -1 })
      .limit(parseInt(limit))
      .select('title category price views imageUrls');

    const result = topProducts.map(p => ({
      name: p.title,
      category: p.category,
      sold: p.sales || Math.floor(Math.random() * 100) + 50, // Mock if no sales data
      views: p.views || Math.floor(Math.random() * 1000) + 500,
      revenue: (p.price || 0) * (p.sales || Math.floor(Math.random() * 100) + 50)
    }));

    res.json({ success: true, data: result });

  } catch (error) {
    console.error('Error fetching top products:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== ANALYTICS - GEO DISTRIBUTION ====================
router.get('/analytics/geo', async (req, res) => {
  try {
    const locations = await Listing.aggregate([
      { $match: { location: { $exists: true, $ne: '' } } },
      { $group: {
        _id: '$location',
        count: { $sum: 1 }
      }},
      { $sort: { count: -1 } },
      { $limit: 5 }
    ]);

    const total = await Listing.countDocuments({ location: { $exists: true, $ne: '' } });

    const result = locations.map(loc => ({
      name: loc._id.split(',')[0].trim(), // Get city name
      count: loc.count,
      percentage: Math.round((loc.count / total) * 100)
    }));

    res.json({ success: true, data: result });

  } catch (error) {
    console.error('Error fetching geo distribution:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== ANALYTICS - ACTIVITY FEED ====================
router.get('/analytics/activity', async (req, res) => {
  try {
    const { limit = 8 } = req.query;

    // Get recent activities
    const recentListings = await Listing.find()
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .select('title sellerName status createdAt');

    const activities = recentListings.map((listing, index) => {
      const colors = ['#27ae60', '#f97316', '#2980b9', '#e74c3c', '#8e44ad'];
      const actions = {
        pending: 'pending approval',
        active: 'approved and live',
        sold: 'marked as sold',
        rejected: 'rejected'
      };

      return {
        color: colors[index % colors.length],
        description: `Listing "${listing.title}" by ${listing.sellerName} is ${actions[listing.status] || listing.status}`,
        time: listing.createdAt
      };
    });

    res.json({ success: true, data: activities });

  } catch (error) {
    console.error('Error fetching activity feed:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== UPDATE LISTING ====================
router.patch('/:id/status', async (req, res) => {
  try {
    const status = String(req.body?.status || '').trim().toLowerCase();
    const allowedStatuses = ['draft', 'pending', 'pending_review', 'active', 'approved', 'rejected', 'archived', 'sold'];
    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid listing status.' });
    }
    const isActive = ['active', 'approved'].includes(status);
    const update = { status, isActive };
    if (isActive) update.approvedAt = new Date();
    if (status === 'rejected') update.rejectedAt = new Date();
    const listing = await Listing.findByIdAndUpdate(req.params.id, update, { new: true, runValidators: true });
    if (!listing) return res.status(404).json({ success: false, error: 'Listing not found' });
    return res.json({ success: true, data: listing });
  } catch (error) {
    console.error('Error updating listing status:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

router.patch('/:id', async (req, res) => {
  try {
    let listing;
    if (req.body?.status === 'sold') {
      listing = await Listing.findById(req.params.id);
      if (listing && listing.status !== 'sold') await listing.markAsSold();
    } else {
      listing = await Listing.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true });
    }

    if (!listing) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }

    res.json({ success: true, data: listing });

  } catch (error) {
    console.error('Error updating listing:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== DELETE LISTING ====================
router.delete('/:id', async (req, res) => {
  try {
    const listing = await Listing.findById(req.params.id);

    if (!listing) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }

    // Delete images from Cloudinary
    if (listing.imageUrls && listing.imageUrls.length > 0) {
      try {
        for (const imageUrl of listing.imageUrls) {
          const urlParts = imageUrl.split('/');
          const publicIdWithExtension = urlParts[urlParts.length - 1];
          const publicId = `unimart_folder/${publicIdWithExtension.split('.')[0]}`;
          await cloudinary.uploader.destroy(publicId);
        }
        console.log('🗑️ Deleted images from Cloudinary');
      } catch (cloudinaryError) {
        console.error('Error deleting from Cloudinary:', cloudinaryError);
      }
    }

    // Remove uploaded product videos as well as the listing record.
    if (listing.videoUrls && listing.videoUrls.length > 0) {
      for (const videoUrl of listing.videoUrls) {
        try {
          const uploadIndex = videoUrl.indexOf('/upload/');
          if (uploadIndex < 0) continue;
          const assetPath = videoUrl.slice(uploadIndex + '/upload/'.length).replace(/^v\d+\//, '');
          const publicId = assetPath.replace(/\.[^/.]+$/, '');
          await cloudinary.uploader.destroy(publicId, { resource_type: 'video' });
        } catch (cloudinaryError) {
          console.error('Error deleting video from Cloudinary:', cloudinaryError);
        }
      }
    }

    await Listing.findByIdAndDelete(req.params.id);
    console.log(`🗑️ Listing deleted: ${listing.title}`);
    res.json({ success: true, message: 'Listing deleted' });

  } catch (error) {
    console.error('Error deleting listing:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== APPROVE LISTING ====================
router.patch('/:id/approve', async (req, res) => {
  try {
    const listing = await Listing.findByIdAndUpdate(
      req.params.id,
      {
        ...req.body,
        status: 'active',
        isActive: true,
        approvedAt: new Date()
      },
      { new: true }
    );

    if (!listing) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }

    console.log(`✅ Listing approved: ${listing.title}`);
    res.json({ success: true, data: listing, message: 'Listing approved' });

  } catch (error) {
    console.error('Error approving listing:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Upload a video created by an admin and attach it to the product.
router.post('/:id/video', uploadParser.single('video'), async (req, res) => {
  try {
    if (!req.file?.buffer || !req.file.mimetype?.startsWith('video/')) {
      return res.status(400).json({ success: false, error: 'Choose a valid video file.' });
    }
    const listing = await Listing.findById(req.params.id);
    if (!listing) return res.status(404).json({ success: false, error: 'Listing not found' });

    const uploaded = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({
        folder: 'unimart_folder/videos',
        resource_type: 'video',
        allowed_formats: ['mp4', 'mov', 'webm', 'mkv'],
      }, (error, result) => error ? reject(error) : resolve(result));
      stream.end(req.file.buffer);
    });
    const url = uploaded.secure_url || uploaded.url;
    listing.videoUrls = [...new Set([...(listing.videoUrls || []), url])];
    listing.media = [...(listing.media || []), {
      type: 'video', url, secure_url: url, public_id: uploaded.public_id,
      resource_type: 'video', format: uploaded.format, width: uploaded.width,
      height: uploaded.height, duration: uploaded.duration, bytes: uploaded.bytes,
    }];
    await listing.save();
    return res.json({ success: true, data: listing });
  } catch (error) {
    console.error('Error uploading listing video:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== REJECT LISTING ====================
router.patch('/:id/reject', async (req, res) => {
  try {
    const { reason } = req.body;

    const listing = await Listing.findByIdAndUpdate(
      req.params.id,
      {
        status: 'rejected',
        isActive: false,
        rejectionReason: reason || 'Rejected by admin',
        rejectedAt: new Date()
      },
      { new: true }
    );

    if (!listing) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }

    console.log(`❌ Listing rejected: ${listing.title}`);
    res.json({ success: true, data: listing, message: 'Listing rejected' });

  } catch (error) {
    console.error('Error rejecting listing:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==================== DEBUG ENDPOINT ====================
router.get('/debug/check', async (req, res) => {
  try {
    const count = await Listing.countDocuments();
    const recent = await Listing.find()
      .sort({ createdAt: -1 })
      .limit(5)
      .select('title imageUrls status sellerName price');

    const statusCounts = {
      pending: await Listing.countDocuments({ status: 'pending' }),
      active: await Listing.countDocuments({ status: 'active' }),
      sold: await Listing.countDocuments({ status: 'sold' }),
      rejected: await Listing.countDocuments({ status: 'rejected' })
    };

    res.json({
      success: true,
      totalListings: count,
      statusCounts,
      recentListings: recent,
      message: 'Debug endpoint - check imageUrls field'
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;
