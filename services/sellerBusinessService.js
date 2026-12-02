'use strict';

const Listing = require('../models/Listing');
const Seller = require('../models/Seller');
const mongoose = require('mongoose');
const MessageRoutingService = require('./messageRoutingService');

const CATEGORY_VALUES = [
  'Electronics',
  'Fashion',
  'Books',
  'Food',
  'Services',
  'Events',
  'Second Hand',
  'Tech Gadgets',
  'Campus Life',
  'Home & Furniture',
  'Other',
];

/**
 * Tools exposed to the Koombo AI seller agent.
 */
const toolDefinitions = [
  {
    type: 'function',
    name: 'get_seller_profile',
    description: 'Get the current linked seller’s non-sensitive store profile.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'get_inventory_summary',
    description: 'Summarize stored product stock totals and out of stock products for the current seller.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'get_my_listings',
    description:
      'List products belonging to the current Koombo seller. Use this when the seller asks about their products, wants to find a product, or wants to modify/sell/archive/delete an existing product.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Optional product name, brand, model, or keyword to search for.',
        },
      },
      additionalProperties: false,
    },
  },

  {
    type: 'function',
    name: 'get_low_stock_products',
    description: 'List the current seller’s products at or below the requested stock threshold. Stock is the Listing stock field.',
    parameters: { type: 'object', properties: { threshold: { type: 'number' } }, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'get_seller_product_analytics',
    description: 'Summarize only the stored views and sales counters for the current seller’s products. Do not infer revenue or payment status.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'get_listing',
    description:
      'Get detailed information about one listing belonging to the current seller.',
    parameters: {
      type: 'object',
      properties: {
        listingId: {
          type: 'string',
          description: 'MongoDB listing ID.',
        },
      },
      required: ['listingId'],
      additionalProperties: false,
    },
  },

  {
    type: 'function',
    name: 'create_listing',
    description:
      'Create a new Koombo seller product listing. Only use this after the required information is known: title, category, and price. If important information is missing, ask the seller for it before calling this tool. New listings enter pending admin review.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Product name/title.',
        },

        description: {
          type: 'string',
          description: 'Detailed product description.',
        },

        category: {
          type: 'string',
          enum: CATEGORY_VALUES,
          description: 'Product category.',
        },

        subcategory: {
          type: 'string',
          description: 'Optional product subcategory.',
        },

        price: {
          type: 'number',
          description: 'Selling price in Ghana cedis (GHS).',
        },

        stock: {
          type: 'number',
          description:
            'Number of units available. Ask the seller if stock is important and unknown.',
        },

        condition: {
          type: 'string',
          description:
            'Product condition, for example New, Used, or Like New.',
        },

        brand: {
          type: 'string',
          description: 'Product brand.',
        },

        model: {
          type: 'string',
          description: 'Product model.',
        },

        location: {
          type: 'string',
          description: 'Seller/product location.',
        },




        productDetails: {
          type: 'object',
          additionalProperties: true,
          description:
            'Additional structured product information.',
        },
      },

      required: ['title', 'category', 'price'],
      additionalProperties: false,
    },
  },

  {
    type: 'function',
    name: 'update_listing',
    description:
      'Update an existing listing belonging to the current seller. Never modify another seller’s listing.',
    parameters: {
      type: 'object',
      properties: {
        listingId: {
          type: 'string',
        },

        title: {
          type: 'string',
        },

        description: {
          type: 'string',
        },

        category: {
          type: 'string',
          enum: CATEGORY_VALUES,
        },

        subcategory: {
          type: 'string',
        },

        price: {
          type: 'number',
        },

        stock: {
          type: 'number',
        },

        condition: {
          type: 'string',
        },

        brand: {
          type: 'string',
        },

        model: {
          type: 'string',
        },

        location: {
          type: 'string',
        },

        productDetails: {
          type: 'object',
          additionalProperties: true,
        },
      },

      required: ['listingId'],
      additionalProperties: false,
    },
  },

  {
    type: 'function',
    name: 'add_media',
    description:
      'Attach uploaded images or videos to an existing listing belonging to the current seller.',
    parameters: {
      type: 'object',
      properties: {
        listingId: {
          type: 'string',
        },

        media: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
          },
        },
      },

      required: ['listingId', 'media'],
      additionalProperties: false,
    },
  },

  {
    type: 'function',
    name: 'mark_listing_sold',
    description:
      'Mark one of the current seller’s listings as sold.',
    parameters: {
      type: 'object',
      properties: {
        listingId: {
          type: 'string',
        },
      },

      required: ['listingId'],
      additionalProperties: false,
    },
  },

  {
    type: 'function',
    name: 'archive_listing',
    description:
      'Archive one of the current seller’s listings.',
    parameters: {
      type: 'object',
      properties: {
        listingId: {
          type: 'string',
        },
      },

      required: ['listingId'],
      additionalProperties: false,
    },
  },

  {
    type: 'function',
    name: 'delete_listing',
    description:
      'Permanently delete one of the current seller’s listings. Only use this when the seller explicitly asks to delete the product.',
    parameters: {
      type: 'object',
      properties: {
        listingId: {
          type: 'string',
        },
      },

      required: ['listingId'],
      additionalProperties: false,
    },
  },
];

toolDefinitions.push(
  {
    type: 'function', name: 'get_seller_conversations',
    description: 'List active buyer conversations for the currently authenticated seller. Do not reveal internal IDs to the seller.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    type: 'function', name: 'reply_to_buyer',
    description: 'Send a concise reply to a buyer in one of this seller’s active conversations. Use a conversation returned by get_seller_conversations and never claim delivery beyond successful storage.',
    parameters: { type: 'object', properties: { conversationId: { type: 'string' }, message: { type: 'string' } }, required: ['conversationId', 'message'], additionalProperties: false },
  }
);

/**
 * Fields that the AI is allowed to update.
 */
function cleanUpdate(data = {}) {
  const allowed = [
    'title',
    'description',
    'category',
    'subcategory',
    'price',
    'stock',
    'condition',
    'brand',
    'model',
    'location',
    'productDetails',
  ];

  const output = {};

  for (const key of allowed) {
    if (
      data[key] !== undefined &&
      data[key] !== null &&
      data[key] !== ''
    ) {
      output[key] = data[key];
    }
  }

  if (output.price !== undefined) {
    const price = Number(output.price);

    if (!Number.isFinite(price) || price <= 0) {
      throw new Error('Price must be greater than zero.');
    }

    output.price = price;
  }

  if (output.stock !== undefined) {
    const stock = Number(output.stock);

    if (!Number.isInteger(stock) || stock < 0) {
      throw new Error('Stock must be a whole number greater than or equal to zero.');
    }

    output.stock = stock;
  }

  return output;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^$()|[\]\\]/g, '\\$&');
}

/**
 * Make sure the listing belongs to the seller making the request.
 */
async function ownedListing(sellerId, listingId) {
  if (!sellerId) {
    throw new Error('Seller account is required.');
  }

  if (!listingId) {
    throw new Error('Listing ID is required.');
  }

  const listing = await Listing.findOne({
    _id: listingId,
    sellerId,
  });

  if (!listing) {
    throw new Error(
      'Listing not found or it does not belong to this seller.'
    );
  }

  return listing;
}

async function requireSeller(sellerId) {
  if (!mongoose.Types.ObjectId.isValid(String(sellerId || ''))) throw new Error('Seller account is required.');
  const seller = await Seller.findById(sellerId);
  if (!seller || seller.status === 'rejected') throw new Error('Seller account is unavailable.');
  return seller;
}

function validateCloudinaryMedia(media = []) {
  if (!Array.isArray(media) || media.length === 0 || media.length > 10) {
    throw new Error('At least one product photo or video is required (maximum 10 files).');
  }
  const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  return media.map((item) => {
    const url = String(item?.secure_url || item?.url || '');
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('Product media must come from Koombo media storage.'); }
    const hostAllowed = Boolean(cloudName) && parsed.protocol === 'https:' && (
      (parsed.hostname === 'res.cloudinary.com' && parsed.pathname.startsWith(`/${cloudName}/`)) ||
      parsed.hostname === cloudName + '.res.cloudinary.com'
    );
    const resourceType = String(item?.resource_type || item?.type || '').toLowerCase();
    if (!hostAllowed || !item?.public_id || !['image', 'video'].includes(resourceType)) {
      throw new Error('Product media must be uploaded through Koombo media storage.');
    }
    return {
      type: resourceType,
      resource_type: resourceType,
      url,
      secure_url: url,
      public_id: String(item.public_id),
      format: item.format ? String(item.format) : undefined,
      width: Number.isFinite(Number(item.width)) ? Number(item.width) : undefined,
      height: Number.isFinite(Number(item.height)) ? Number(item.height) : undefined,
      bytes: Number.isFinite(Number(item.bytes)) ? Number(item.bytes) : undefined,
    };
  });
}

async function getSellerProfile(sellerId) {
  const seller = await requireSeller(sellerId);
  return { fullName: seller.fullName, businessName: seller.businessName, location: seller.location, categories: seller.categories || [], status: seller.status };
}

async function getSellerListings(sellerId, { query = '', limit = 20 } = {}) {
  await requireSeller(sellerId);
  const filter = { sellerId, status: { $ne: 'archived' } };
  const safeQuery = String(query || '').trim().slice(0, 100);
  if (safeQuery) filter.title = { $regex: escapeRegExp(safeQuery), $options: 'i' };
  return Listing.find(filter).sort({ createdAt: -1 }).limit(Math.min(50, Math.max(1, Number(limit) || 20))).lean();
}

async function matchSellerListing(sellerId, productName) {
  const query = String(productName || '').trim().slice(0, 100);
  if (!query) return { status: 'not_found' };
  const listings = await getSellerListings(sellerId, { query, limit: 50 });
  const normalized = query.toLowerCase();
  const exact = listings.filter((item) => String(item.title || '').trim().toLowerCase() === normalized);
  const matches = exact.length ? exact : listings.filter((item) => String(item.title || '').toLowerCase().includes(normalized));
  if (!matches.length) return { status: 'not_found' };
  if (matches.length > 1) return { status: 'ambiguous', choices: matches.map((item) => item.title) };
  return { status: 'match', listing: matches[0] };
}

async function getInventory(sellerId) {
  const listings = await getSellerListings(sellerId, { limit: 50 });
  return listings.map((item) => ({ title: item.title, stock: Number(item.stock || 0), status: item.status }));
}

async function getLowStockProducts(sellerId, threshold = 5) {
  const safeThreshold = Number.isInteger(Number(threshold)) && Number(threshold) >= 0 ? Number(threshold) : 5;
  return (await getInventory(sellerId)).filter((item) => item.stock <= safeThreshold);
}

async function getListing(sellerId, listingId) {
  await requireSeller(sellerId);
  return ownedListing(sellerId, listingId);
}

async function createProduct(sellerId, data = {}) {
  const seller = await requireSeller(sellerId);
  const title = String(data.title || data.name || '').trim().slice(0, 160);
  const price = Number(data.price);
  const stock = data.stock === undefined ? 0 : Number(data.stock);
  const category = String(data.category || 'Other').trim();
  if (!title) throw new Error('A product name is required.');
  if (!Number.isFinite(price) || price <= 0) throw new Error('Price must be greater than zero.');
  if (!Number.isInteger(stock) || stock < 0) throw new Error('Stock must be a whole number greater than or equal to zero.');
  if (!CATEGORY_VALUES.includes(category)) throw new Error('Choose a valid Koombo product category.');
  const media = validateCloudinaryMedia(data.media);
  const images = media.filter((item) => item.resource_type === 'image');
  const videos = media.filter((item) => item.resource_type === 'video');
  const detailKeys = [
    'brand', 'model', 'gender', 'size', 'color', 'material', 'dimensions',
    'processor', 'ram', 'storage', 'author', 'course', 'edition', 'serviceName',
    'portion', 'cuisine', 'serviceAvailability', 'serviceDuration', 'eventLocation',
  ];
  const productDetails = data.productDetails && typeof data.productDetails === 'object' && !Array.isArray(data.productDetails)
    ? Object.fromEntries(Object.entries(data.productDetails)
      .filter(([, value]) => value !== undefined && value !== null && String(value).trim())
      .map(([key, value]) => [String(key).slice(0, 60), String(value).trim().slice(0, 300)]))
    : {};
  const identifyingFields = Object.fromEntries(detailKeys
    .filter((key) => data[key] !== undefined && data[key] !== null && String(data[key]).trim())
    .map((key) => [key, String(data[key]).trim().slice(0, 300)]));
  return Listing.create({
    sellerName: seller.fullName,
    sellerEmail: seller.email,
    sellerPhone: seller.phone,
    businessName: seller.businessName || '',
    sellerId: seller._id,
    userType: 'vendor',
    title,
    description: String(data.description || '').trim().slice(0, 3000),
    category,
    subcategory: String(data.subcategory || 'Other').trim().slice(0, 80),
    price,
    stock,
    condition: data.condition || 'New',
    ...identifyingFields,
    productDetails,
    imageUrls: images.map((item) => item.secure_url),
    videoUrls: videos.map((item) => item.secure_url),
    media,
    source: 'telegram',
    status: 'pending_review',
    isActive: false,
    currency: 'GHS',
  });
}

async function updateProduct(sellerId, listingId, data = {}) {
  await requireSeller(sellerId);
  const listing = await ownedListing(sellerId, listingId);
  const update = cleanUpdate(data);
  delete update.listingId;
  if (Object.keys(update).length === 0) throw new Error('No valid product fields were supplied.');
  Object.assign(listing, update);
  await listing.save();
  return listing;
}

async function updateStock(sellerId, listingId, quantity) {
  return updateProduct(sellerId, listingId, { stock: quantity });
}

async function updatePrice(sellerId, listingId, price) {
  return updateProduct(sellerId, listingId, { price });
}

async function deleteProduct(sellerId, listingId) {
  await requireSeller(sellerId);
  const listing = await ownedListing(sellerId, listingId);
  const result = { title: listing.title, listingId: String(listing._id) };
  await listing.deleteOne();
  return result;
}

async function getStoreActivity(sellerId) {
  await requireSeller(sellerId);
  const listings = await Listing.find({ sellerId, status: { $ne: 'archived' } }).select('title views sales status').sort({ views: -1, sales: -1 }).limit(20).lean();
  return { products: listings.map((item) => ({ title: item.title, views: Number(item.views || 0), recordedSales: Number(item.sales || 0), status: item.status })), metricSource: 'stored Listing views and sales counters' };
}

async function getSellerConversations(sellerId, options) {
  await requireSeller(sellerId);
  return MessageRoutingService.getSellerConversations(sellerId, options);
}

async function getConversation(sellerId, conversationId) {
  await requireSeller(sellerId);
  return MessageRoutingService.getConversation(sellerId, conversationId);
}

async function replyToBuyer(sellerId, conversationId, message) {
  await requireSeller(sellerId);
  return MessageRoutingService.replyToBuyer(sellerId, conversationId, message);
}

/**
 * Normalize media URLs.
 */
function getMediaUrl(item) {
  if (!item || typeof item !== 'object') {
    return null;
  }

  return (
    item.secure_url ||
    item.url ||
    item.imageUrl ||
    item.videoUrl ||
    null
  );
}

/**
 * Determine whether uploaded media is a video.
 */
function isVideoMedia(item) {
  if (!item) return false;

  const resourceType = String(
    item.resource_type ||
    item.resourceType ||
    ''
  ).toLowerCase();

  const type = String(
    item.type ||
    ''
  ).toLowerCase();

  return (
    resourceType === 'video' ||
    type === 'video'
  );
}

/**
 * Prevent duplicate media URLs.
 */
function appendUnique(array, value) {
  const current = Array.isArray(array)
    ? array
    : [];

  if (!value) {
    return current;
  }

  if (current.includes(value)) {
    return current;
  }

  return [
    ...current,
    value,
  ];
}

/**
 * Execute an AI agent tool.
 */
async function runTool(name, args = {}, context = {}) {
  const {
    seller,
    session,
  } = context;

  if (!seller?._id) {
    throw new Error(
      'Seller account is not connected.'
    );
  }

  const sellerId = seller._id;

  switch (name) {
    case 'get_seller_profile':
      return {
        success: true,
        profile: {
          fullName: seller.fullName,
          businessName: seller.businessName,
          location: seller.location,
          categories: seller.categories || [],
          status: seller.status,
        },
      };

    case 'get_seller_conversations': {
      const conversations = await getSellerConversations(sellerId, { limit: 10 });
      return { success: true, conversations: conversations.map((item) => ({ conversationId: String(item.conversation._id), listingTitle: item.listingTitle, lastMessage: item.lastMessage?.text || '', lastSender: item.lastMessage?.senderType || 'buyer' })) };
    }

    case 'reply_to_buyer': {
      const result = await replyToBuyer(sellerId, args.conversationId, args.message);
      return { success: true, saved: true, message: 'Reply added to the Koombo buyer conversation.' };
    }

    case 'get_inventory_summary': {
      const listings = await Listing.find({ sellerId, status: { $nin: ['archived', 'sold'] } }).select('title stock status').lean();
      const outOfStock = listings.filter((item) => Number(item.stock || 0) <= 0);
      return {
        success: true,
        productCount: listings.length,
        recordedUnits: listings.reduce((total, item) => total + Math.max(0, Number(item.stock || 0)), 0),
        outOfStock: outOfStock.map((item) => ({ title: item.title, stock: Number(item.stock || 0), status: item.status })),
      };
    }
    // ============================================================
    // GET MY LISTINGS
    // ============================================================

    case 'get_my_listings': {
      const filter = {
        sellerId,
      };

      const query = String(
        args.query || ''
      ).trim().slice(0, 100);

      if (query) {
        const safeQuery = escapeRegExp(query);
        filter.$or = [
          {
            title: {
              $regex: safeQuery,
              $options: 'i',
            },
          },

          {
            description: {
              $regex: safeQuery,
              $options: 'i',
            },
          },

          {
            brand: {
              $regex: safeQuery,
              $options: 'i',
            },
          },

          {
            model: {
              $regex: safeQuery,
              $options: 'i',
            },
          },
        ];
      }

      const listings =
        await Listing.find(filter)
          .sort({
            createdAt: -1,
          })
          .limit(20)
          .lean();

      return {
        success: true,

        count: listings.length,

        listings: listings.map((listing) => ({
          id: String(listing._id),

          title: listing.title,

          price: listing.price,

          currency:
            listing.currency || 'GHS',

          category:
            listing.category,

          status:
            listing.status,

          stock:
            listing.stock,

          isActive:
            listing.isActive,

          imageUrls:
            listing.imageUrls || [],

          videoUrls:
            listing.videoUrls || [],
        })),
      };
    }

    case 'get_low_stock_products': {
      const threshold = Number.isFinite(Number(args.threshold)) ? Math.min(100000, Math.max(0, Math.floor(Number(args.threshold)))) : 5;
      const listings = await Listing.find({ sellerId, status: { $nin: ['archived', 'sold'] }, stock: { $lte: threshold } })
        .sort({ stock: 1, createdAt: -1 }).limit(50).lean();
      return { success: true, threshold, count: listings.length, products: listings.map((item) => ({ id: String(item._id), title: item.title, stock: item.stock, status: item.status })) };
    }

    case 'get_seller_product_analytics': {
      const filter = { sellerId };
      const query = String(args.query || '').trim().slice(0, 100);
      if (query) filter.title = { $regex: escapeRegExp(query), $options: 'i' };
      const listings = await Listing.find(filter).select('title views sales status').sort({ views: -1, sales: -1 }).limit(50).lean();
      return { success: true, metricSource: 'stored Listing counters', products: listings.map((item) => ({ id: String(item._id), title: item.title, views: Number(item.views || 0), recordedSales: Number(item.sales || 0), status: item.status })) };
    }

    // ============================================================
    // GET SINGLE LISTING
    // ============================================================

    case 'get_listing': {
      const listing =
        await ownedListing(
          sellerId,
          args.listingId
        );

      return {
        success: true,

        listing: {
          id: String(listing._id),

          title:
            listing.title,

          description:
            listing.description,

          category:
            listing.category,

          subcategory:
            listing.subcategory,

          price:
            listing.price,

          currency:
            listing.currency || 'GHS',

          stock:
            listing.stock,

          condition:
            listing.condition,

          brand:
            listing.brand,

          model:
            listing.model,

          location:
            listing.location,

          status:
            listing.status,

          isActive:
            listing.isActive,

          imageUrls:
            listing.imageUrls || [],

          videoUrls:
            listing.videoUrls || [],

          media:
            listing.media || [],
        },
      };
    }

    // ============================================================
    // CREATE LISTING
    // ============================================================

    case 'create_listing': {
      const listing = await createProduct(sellerId, {
        ...args,
        media: session?.pendingMedia || [],
      });
      if (session) { session.pendingMedia = []; session.draft = {}; await session.save(); }
      return { success: true, listingId: String(listing._id), title: listing.title, price: listing.price, currency: 'GHS', stock: listing.stock, status: listing.status, isActive: listing.isActive, message: 'Product submitted and waiting for Koombo review.' };
    }

    // ============================================================
    // UPDATE LISTING
    // ============================================================

    case 'update_listing': {
      const listing =
        await ownedListing(
          sellerId,
          args.listingId
        );

      const update =
        cleanUpdate(args);

      delete update.listingId;

      if (
        Object.keys(update).length === 0
      ) {
        throw new Error(
          'No valid fields were supplied to update.'
        );
      }

      Object.assign(
        listing,
        update
      );

      await listing.save();

      return {
        success: true,

        listingId:
          String(listing._id),

        title:
          listing.title,

        price:
          listing.price,

        category:
          listing.category,

        stock:
          listing.stock,

        status:
          listing.status,

        message:
          'Listing updated successfully.',
      };
    }

    // ============================================================
    // ADD MEDIA
    // ============================================================

    case 'add_media': {
      const listing =
        await ownedListing(
          sellerId,
          args.listingId
        );

      const media = validateCloudinaryMedia(args.media);

      if (!media.length) {
        throw new Error(
          'No media was supplied.'
        );
      }

      let added = 0;

      for (const item of media) {
        const url =
          getMediaUrl(item);

        if (!url) {
          continue;
        }

        const existingMedia =
          Array.isArray(listing.media)
            ? listing.media
            : [];

        const alreadyExists =
          existingMedia.some(
            (existing) =>
              getMediaUrl(existing) === url
          );

        if (!alreadyExists) {
          listing.media = [
            ...existingMedia,
            item,
          ];

          added += 1;
        }

        if (isVideoMedia(item)) {
          listing.videoUrls =
            appendUnique(
              listing.videoUrls,
              url
            );
        } else {
          listing.imageUrls =
            appendUnique(
              listing.imageUrls,
              url
            );
        }
      }

      await listing.save();

      return {
        success: true,

        listingId:
          String(listing._id),

        title:
          listing.title,

        added,

        imageCount:
          listing.imageUrls?.length || 0,

        videoCount:
          listing.videoUrls?.length || 0,

        message:
          `${added} new media item(s) attached to the listing.`,
      };
    }

    // ============================================================
    // MARK SOLD
    // ============================================================

    case 'mark_listing_sold': {
      const listing =
        await ownedListing(
          sellerId,
          args.listingId
        );

      // Prefer the existing model method if available.
      if (
        typeof listing.markAsSold ===
        'function'
      ) {
        await listing.markAsSold();
      } else {
        listing.status = 'sold';
        listing.isActive = false;

        await listing.save();
      }

      return {
        success: true,

        listingId:
          String(listing._id),

        title:
          listing.title,

        status:
          listing.status,

        message:
          'Listing marked as sold.',
      };
    }

    // ============================================================
    // ARCHIVE
    // ============================================================

    case 'archive_listing': {
      const listing =
        await ownedListing(
          sellerId,
          args.listingId
        );

      listing.status =
        'archived';

      listing.isActive =
        false;

      await listing.save();

      return {
        success: true,

        listingId:
          String(listing._id),

        title:
          listing.title,

        status:
          listing.status,

        message:
          'Listing archived successfully.',
      };
    }

    // ============================================================
    // DELETE
    // ============================================================

    case 'delete_listing': {
      const listing =
        await ownedListing(
          sellerId,
          args.listingId
        );

      const listingId =
        String(listing._id);

      const title =
        listing.title;

      await listing.deleteOne();

      return {
        success: true,

        listingId,

        title,

        deleted: true,

        message:
          'Listing deleted successfully.',
      };
    }

    // ============================================================
    // UNKNOWN TOOL
    // ============================================================

    default:
      throw new Error(
        `Unknown agent tool: ${name}`
      );
  }
}

module.exports = {
  toolDefinitions,
  runTool,
  getSellerProfile,
  getSellerListings,
  matchSellerListing,
  getInventory,
  getLowStockProducts,
  getListing,
  createProduct,
  updateProduct,
  updateStock,
  updatePrice,
  deleteProduct,
  getStoreActivity,
  getSellerConversations,
  getConversation,
  replyToBuyer,
};
