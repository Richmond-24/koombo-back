// backend/server.js

const dns = require('node:dns');

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // Ignore
}

const express = require('express');
const http = require('node:http');
const { Server: SocketIOServer } = require('socket.io');
const mongoose = require('mongoose');
const cors = require('cors');
const dotenv = require('dotenv');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');
const upload = require('./middleware/upload');
const cloudinary = require('./config/cloudinary');
const { normalizeSellerType, buildSellerStoreUrl } = require('./services/sellerStoreService');
const { buildListingQuery } = require('./services/listingQueryService');
const { isPortConflictError } = require('./lib/portErrors');

dotenv.config();

const app = express();
app.set('query parser', 'extended');
const PORT = process.env.PORT || 5000;

// Production is hosted behind one trusted proxy. Keep local development
// untrusted by default, and allow deployments with a different proxy chain
// to set TRUST_PROXY_HOPS explicitly.
const trustProxyHops = process.env.TRUST_PROXY_HOPS;
if (trustProxyHops === undefined) {
  app.set('trust proxy', process.env.NODE_ENV === 'production' ? 1 : false);
} else if (trustProxyHops.trim().toLowerCase() === 'false') {
  app.set('trust proxy', false);
} else {
  const parsedTrustProxyHops = Number(trustProxyHops);
  if (!Number.isInteger(parsedTrustProxyHops) || parsedTrustProxyHops < 0) {
    throw new Error('TRUST_PROXY_HOPS must be a non-negative integer or false');
  }
  app.set('trust proxy', parsedTrustProxyHops);
}

// ── Zapier webhook ────────────────────────────────────────────────────────────

const ZAPIER_WEBHOOK_URL =
  'https://hooks.zapier.com/hooks/catch/26725705/ux4gb6x/';

// ── CORS ──────────────────────────────────────────────────────────────────────

const FRONTEND_URL =
  process.env.FRONTEND_URL || 'http://localhost:3000';

const ADMIN_URL =
  process.env.ADMIN_URL || 'http://localhost:3001';

const SELLER_APP_URL = process.env.SELLER_APP_URL || process.env.NEXT_PUBLIC_SELLER_APP_URL || '';

// Extra origins (comma-separated) for staging/preview deployments, e.g.
// CORS_EXTRA_ORIGINS="https://my-preview.vercel.app,https://shop.example.com"
const EXTRA_ORIGINS = String(process.env.CORS_EXTRA_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);

const allowedOrigins = [
  FRONTEND_URL,
  ADMIN_URL,
  SELLER_APP_URL,
  ...EXTRA_ORIGINS,

  'http://localhost:3000',
  'http://localhost:3001',

  'https://unimart-listing.vercel.app',
  'https://unimart-admin-ecru.vercel.app',

  'https://unimart-backend-f4ss.onrender.com',
  'https://unimart-backend-2.onrender.com',
  'https://koomboapp.com',
  'https://www.koomboapp.com',
  'https://koombo-back.onrender.com',
];

const uniqueAllowedOrigins = [
  ...new Set(
    allowedOrigins
      .filter(Boolean)
      .map((origin) => String(origin).trim().replace(/\/$/, ''))
  ),
];

console.log('🔒 CORS allowed origins:', uniqueAllowedOrigins);

app.use(
  cors({
    origin: function (origin, callback) {
      // Allow requests without Origin, e.g. curl, Telegram, server-to-server.
      if (!origin) {
        return callback(null, true);
      }

      const normalizedOrigin = String(origin)
        .trim()
        .replace(/\/$/, '');

      if (uniqueAllowedOrigins.includes(normalizedOrigin)) {
        return callback(null, true);
      }

      console.warn(`❌ CORS blocked: ${origin}`);

      // Do not throw a CORS error here.
      // Returning false lets Express handle the request normally.
      return callback(null, false);
    },

    credentials: true,

    methods: [
      'GET',
      'POST',
      'PUT',
      'DELETE',
      'PATCH',
      'OPTIONS',
    ],

    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-CSRF-Token',
      'x-csrf-token',
      'X-Requested-With',
      'Accept',
      'Origin',
    ],

    exposedHeaders: [
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
    ],
  })
);

// ── Middleware ────────────────────────────────────────────────────────────────

// Security headers (helmet is installed in package.json but was never wired
// up). Keep the Socket.IO-friendly defaults: the frontend polls and upgrades
// over the same origin.
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  })
);

app.use(
  express.json({
    limit: '10mb',
    verify: (req, _res, buffer) => {
      req.rawBody = buffer;
    },
  })
);

app.use(
  express.urlencoded({
    extended: true,
    limit: '10mb',
    parameterLimit: 1000,
  })
);

// Parse HTTP-only auth cookies used by seller, connector, and buyer sessions.
app.use(cookieParser());

// Reject MongoDB operator injection in JSON bodies and query strings
// (e.g. {"email":{"$gt":""}}) while leaving legitimate string content
// untouched. express-mongo-sanitize is not installed; this inline guard covers
// the same attack class. Must run AFTER the body parsers above.
app.use((req, res, next) => {
  const scan = (value, depth = 0) => {
    if (depth > 10 || value === null || value === undefined) return false;
    if (Array.isArray(value)) return value.some((entry) => scan(entry, depth + 1));
    if (typeof value === 'object') {
      return Object.keys(value).some((key) => key.startsWith('$') || scan(value[key], depth + 1));
    }
    return false;
  };
  if ((req.body && typeof req.body === 'object' && scan(req.body)) ||
      (req.query && typeof req.query === 'object' && scan(req.query))) {
    return res.status(400).json({ success: false, error: 'Invalid request payload.' });
  }
  next();
});

const parseMediaInputList = (value) => {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => parseMediaInputList(entry));
  }

  if (typeof value !== 'string') {
    return [];
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return [];
  }

  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.flatMap((entry) => parseMediaInputList(entry));
    }
  } catch {
    // fall through to comma/newline parsing below
  }

  return trimmed
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
};

app.use(compression());

// ── Rate limiting ─────────────────────────────────────────────────────────────

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 800,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    if (req.method === 'OPTIONS') return true;
    if (!req.path || !req.path.startsWith('/api/')) return true;
    if (req.path === '/api/health' || req.path === '/api/test') return true;
    if (req.path.startsWith('/api/public/')) return true;
    return false;
  },
  handler: (_req, res) => {
    res.status(429).json({
      success: false,
      error: 'Too many requests. Please slow down and try again in a moment.',
    });
  },
});

app.use('/api/', limiter);

const sellerRegistrationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: false,
  handler: (_req, res) => {
    res.status(429).json({
      success: false,
      error: 'Too many seller registration attempts. Please wait a minute and try again.',
    });
  },
});

// ── Database ──────────────────────────────────────────────────────────────────

const LOCAL_MONGODB_URI = 'mongodb://localhost:27017/unimart';
const MONGODB_URI = process.env.MONGODB_URI || LOCAL_MONGODB_URI;

async function connectDatabase() {
  if (mongoose.connection.readyState === 1) {
    console.log('✅ MongoDB already connected');
    return;
  }

  const candidateUris = [
    process.env.MONGODB_URI,
    LOCAL_MONGODB_URI,
  ].filter(Boolean);

  let lastError = null;

  for (const uri of candidateUris) {
    console.log(`🔌 Connecting to MongoDB using ${uri.startsWith('mongodb+srv') ? 'Atlas' : 'local fallback'}...`);

    try {
      await mongoose.connect(uri, {
        serverSelectionTimeoutMS: 10000,
        connectTimeoutMS: 10000,
        socketTimeoutMS: 45000,
        maxPoolSize: 10,
      });

      console.log('✅ MongoDB connected');
      console.log(`📦 MongoDB database: ${mongoose.connection.name}`);

      mongoose.connection.on('error', (err) => {
        console.error(
          '❌ MongoDB connection error:',
          err && err.message ? err.message : err
        );
      });

      mongoose.connection.on('disconnected', () => {
        console.warn('⚠️ MongoDB disconnected');
      });

      mongoose.connection.on('reconnected', () => {
        console.log('🔄 MongoDB reconnected');
      });

      return;
    } catch (err) {
      lastError = err;
      console.warn(
        `⚠️ MongoDB connection failed for ${uri.startsWith('mongodb+srv') ? 'Atlas' : 'local fallback'}:`,
        err && err.message ? err.message : err
      );

      if (uri === LOCAL_MONGODB_URI) {
        break;
      }

      console.log('🔁 Trying local MongoDB fallback...');
    }
  }

  if (lastError) {
    console.error(
      '❌ MongoDB connection failed for all configured URIs:',
      lastError && lastError.message ? lastError.message : lastError
    );
    throw lastError;
  }
}

// ── Models / Services ─────────────────────────────────────────────────────────

const Listing = require('./models/Listing');
const Seller = require('./models/Seller');
const Conversation = require('./models/Conversation');
const TelegramUpdate = require('./models/TelegramUpdate');

const telegramService = require('./services/telegramService');

const {
  startPolling,
  resolveSellerForTelegramChat,
  shutdownPoller,
} = require('./services/telegramPoller');

const {
  sendSellerWelcomeEmail,
} = require('./services/emailService');

const {
  generateTelegramConnectionToken,
  hashTelegramConnectionToken,
  parseTelegramConnectToken,
  createTelegramSession,
  getTelegramSession,
  setTelegramSessionState,
} = require('./services/telegramSessionService');

const MessageRoutingService =
  require('./services/messageRoutingService');

function handlePortConflict(error) {
  const port = Number(process.env.PORT || 5000);

  console.error('');
  console.error('════════════════════════════════════════════════════');
  console.error(`❌ Port ${port} is already in use.`);
  console.error('A stale Node backend or another service is still listening on this port.');
  console.error('Stop the old process before starting the API again.');
  console.error('Example: ss -lntp | grep :5000 && kill <PID>');
  console.error('════════════════════════════════════════════════════');
  console.error(error && error.stack ? error.stack : error);
  console.error('');

  process.exit(1);
}

// Mount routes implemented in ./routes
try {
  app.use('/api/connectors', require('./routes/connectors'));
} catch (e) {
  console.warn('Connectors route not mounted:', e && e.message);
}
try {
  app.use('/api/connectors/auth', require('./routes/connectors-auth'));
} catch (e) {
  console.warn('Connectors auth route not mounted:', e && e.message);
}
try {
  // General auth clients use /register and /login; share the connector auth
  // implementation so signup and signin follow the same account/session flow.
  app.use('/api/auth', require('./routes/connectors-auth'));
} catch (e) {
  console.warn('Auth compatibility routes not mounted:', e && e.message);
}
try {
  const sellerAuthRoutes = require('./routes/seller-auth');
  app.use('/api/sellers/auth', sellerAuthRoutes);
  app.use('/api/sellers', sellerAuthRoutes);
} catch (e) {
  console.warn('Seller auth routes not mounted:', e && e.message);
}
try {
  app.use('/api/sellers', require('./routes/telegram-connect'));
} catch (e) {
  console.warn('Seller Telegram connection routes not mounted:', e && e.message);
}
try {
  app.use('/api/public', require('./routes/public'));
} catch (e) {
  console.warn('Public catalog routes not mounted:', e && e.message);
}
try {
  app.use('/api/hero', require('./routes/hero'));
} catch (e) {
  console.warn('Hero content route not mounted:', e && e.message);
}
try {
  app.use('/api/bonanza', require('./routes/bonanza'));
} catch (e) {
  console.warn('Bonanza waitlist route not mounted:', e && e.message);
}
try {
  app.use('/api/bonanza', require('./routes/bonanza'));
} catch (e) {
  console.warn('Bonanza waitlist route not mounted:', e && e.message);
}

// ── Telegram process state ────────────────────────────────────────────────────

let telegramPollerStarted = false;
let telegramPollerRetryTimer = null;
let serverInstance = null;
let socketServer = null;
let shuttingDown = false;

// ── Helpers ───────────────────────────────────────────────────────────────────

const sanitizeInput = (input) => {
  if (typeof input !== 'string') return input;

  return input
    .trim()
    .slice(0, 5000);
};

async function uploadFileToCloudinary(file) {
  if (!file || !file.buffer) {
    return null;
  }

  const resourceType =
    file.mimetype && file.mimetype.startsWith('video/')
      ? 'video'
      : 'image';

  const folder =
    resourceType === 'video'
      ? 'unimart_folder/videos'
      : 'unimart_folder';

  const uploadPromise = new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: resourceType,
        public_id: `product-${Date.now()}-${Math.round(Math.random() * 1e9)}`,
        allowed_formats:
          resourceType === 'video'
            ? ['mp4', 'mov', 'avi', 'mkv', 'webm']
            : ['jpg', 'jpeg', 'png', 'webp'],
        transformation:
          resourceType === 'image'
            ? [{ width: 1200, crop: 'limit' }]
            : undefined,
      },
      (error, result) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(result);
      }
    );

    uploadStream.end(file.buffer);
  });

  const uploaded = await uploadPromise;

  if (!uploaded || !uploaded.secure_url) {
    return null;
  }

  return {
    type: resourceType,
    url: uploaded.secure_url,
    secure_url: uploaded.secure_url,
    public_id: uploaded.public_id || uploaded.asset_id || null,
    resource_type: resourceType,
    format: file.originalname ? file.originalname.split('.').pop() : null,
    width: uploaded.width || null,
    height: uploaded.height || null,
    duration: uploaded.duration || null,
    bytes: uploaded.bytes || null,
  };
}

const safeLogValue = (value) => {
  if (typeof value === 'string') {
    return value.length > 8
      ? `${value.slice(0, 4)}...${value.slice(-2)}`
      : value;
  }

  return value;
};

const validateEmail = (email) =>
  /^[^\s@]+@([^\s@]+\.)+[^\s@]+$/.test(email);

async function ensureSellerTelegramSession(
  seller,
  telegramUserId,
  telegramChatId,
  initialState = 'IDLE',
  currentAction = 'IDLE'
) {
  if (!seller || !seller._id || !telegramUserId) {
    return null;
  }

  const existingSession =
    await getTelegramSession({
      sellerId: seller._id,
      telegramUserId,
      telegramChatId,
    });

  if (existingSession) {
    if (telegramChatId) {
      existingSession.telegramChatId =
        String(telegramChatId);

      await setTelegramSessionState({
        sellerId: seller._id,
        telegramUserId,
        telegramChatId,
        state:
          existingSession.state ||
          initialState,
        currentAction:
          existingSession.currentAction ||
          currentAction,
      });
    }

    return existingSession;
  }

  return createTelegramSession({
    sellerId: seller._id,
    telegramUserId,
    telegramChatId,
    initialState,
    currentAction,
  });
}

function buildSellerTelegramMenu() {
  return {
    inline_keyboard: [
      [
        { text: '🛍 Products', callback_data: 'telegram_menu_listings' },
        { text: '➕ Create product', callback_data: 'telegram_menu_list_product' },
      ],
      [
        { text: '📦 Inventory', callback_data: 'telegram_menu_inventory' },
        { text: '🤖 Ask AI', callback_data: 'telegram_menu_ask' },
      ],
      [
        { text: '📊 Sales & orders', callback_data: 'telegram_menu_sales' },
        { text: '⚙️ Settings', callback_data: 'telegram_menu_settings' },
      ],
    ],
  };
}

async function handleTelegramDuplicateUpdate(update) {
  const updateId = Number(
    update && update.update_id
  );

  if (!Number.isFinite(updateId)) {
    return false;
  }

  const existing =
    await TelegramUpdate.findOne({
      updateId,
    }).lean();

  if (existing) {
    return true;
  }

  try {
    await TelegramUpdate.create({
      updateId,
    });

    return false;
  } catch (err) {
    if (err && err.code === 11000) {
      return true;
    }

    console.warn(
      '[telegramDuplicateCheck] update persistence failed',
      err && err.message
    );

    return false;
  }
}

// ── Category helpers ──────────────────────────────────────────────────────────

const normalizeCategory = (value) => {
  const normalized =
    (value || '')
      .toString()
      .trim()
      .toLowerCase();

  const categoryMap = {
    'textbooks & education': 'Books',
    books: 'Books',

    electronics: 'Electronics',
    'phones & tablets': 'Electronics',
    'computers & laptops': 'Electronics',

    'clothing & apparel': 'Fashion',
    fashion: 'Fashion',

    'furniture & home': 'Home & Furniture',
    'home & furniture': 'Home & Furniture',

    'sports & outdoors': 'Other',
    gaming: 'Other',
    'kitchen & dining': 'Other',

    food: 'Food',
    services: 'Services',
    events: 'Events',
    'second hand': 'Second Hand',
    'tech gadgets': 'Tech Gadgets',
    'campus life': 'Campus Life',
    other: 'Other',
  };

  return categoryMap[normalized] || 'Other';
};

// ── Media helpers ─────────────────────────────────────────────────────────────

function sanitizeMediaArray(media) {
  if (!Array.isArray(media)) {
    return [];
  }

  return media
    .slice(0, 8)
    .filter(
      (entry) =>
        entry &&
        typeof entry === 'object'
    )
    .map((entry) => {
      const type =
        entry.resource_type ===
          'video' ||
        entry.type === 'video'
          ? 'video'
          : 'image';

      const url =
        entry.secure_url ||
        entry.url;

      if (
        typeof url !==
          'string' ||
        !url.startsWith('https://')
      ) {
        return null;
      }

      return {
        type,
        url,
        secure_url:
          entry.secure_url ||
          url,
        public_id:
          entry.public_id,
        resource_type:
          type,
        format: entry.format,
        width: entry.width,
        height: entry.height,
        duration:
          entry.duration,
        bytes: entry.bytes,
      };
    })
    .filter(Boolean);
}

const TELEGRAM_CATEGORY_CONFIG = {
  Gadgets: {
    productTypes: [
      'Laptop',
      'Phone',
      'Tablet',
      'Headphones',
      'Smartwatch',
      'Monitor',
      'Camera',
      'Gaming',
      'Accessories',
      'Other',
    ],
    detailKeys: [
      'brand',
      'model',
      'processor',
      'ram',
      'storage',
      'condition',
    ],
  },

  Fashion: {
    productTypes: [
      'Shirt',
      'T-Shirt',
      'Trousers',
      'Jeans',
      'Dress',
      'Skirt',
      'Jacket',
      'Hoodie',
      'Sneakers',
      'Shoes',
      'Sandals',
      'Bag',
      'Accessories',
      'Other',
    ],
    detailKeys: [
      'brand',
      'gender',
      'size',
      'color',
      'condition',
    ],
  },

  Food: {
    productTypes: [
      'Meals',
      'Fast Food',
      'Snacks',
      'Drinks',
      'Pastries',
      'Desserts',
      'Other',
    ],
    detailKeys: [
      'productName',
      'portion',
      'availability',
      'price',
    ],
  },

  Books: {
    productTypes: [
      'Textbook',
      'Lecture Notes',
      'Past Questions',
      'Novel',
      'Academic Book',
      'Other',
    ],
    detailKeys: [
      'title',
      'author',
      'course',
      'edition',
      'condition',
    ],
  },

  'Home & Furniture': {
    productTypes: [
      'Chair',
      'Table',
      'Bed',
      'Wardrobe',
      'Sofa',
      'Appliance',
      'Decoration',
      'Other',
    ],
    detailKeys: [
      'brand',
      'material',
      'dimensions',
      'condition',
    ],
  },

  Services: {
    productTypes: [
      'Tutoring',
      'Graphic Design',
      'Photography',
      'Programming',
      'Repairs',
      'Delivery',
      'Cleaning',
      'Other',
    ],
    detailKeys: [
      'serviceName',
      'location',
      'availability',
      'price',
    ],
  },
};

// ── Draft helpers ─────────────────────────────────────────────────────────────

const normalizeDraftProductDetails = (draft = {}) => {
  const details = {};

  const canonicalKeys = [
    'brand',
    'model',
    'processor',
    'ram',
    'storage',
    'gender',
    'size',
    'color',
    'material',
    'dimensions',
    'availability',
    'portion',
    'edition',
    'author',
    'course',
    'serviceName',
    'productName',
    'subcategory',
    'condition',
    'location',
    'category',
  ];

  for (const key of canonicalKeys) {
    const value = draft[key];

    if (
      value === undefined ||
      value === null ||
      value === ''
    ) {
      continue;
    }

    details[key] =
      sanitizeInput(String(value));
  }

  for (const [key, value] of Object.entries(draft || {})) {
    if (
      key === '$__' ||
      key === '_id' ||
      key === 'imageUrls' ||
      key === 'videoUrls' ||
      key === 'media' ||
      key === 'name' ||
      key === 'title' ||
      key === 'description' ||
      key === 'price' ||
      key === 'stock'
    ) {
      continue;
    }

    if (
      value === undefined ||
      value === null ||
      value === ''
    ) {
      continue;
    }

    if (!(key in details)) {
      details[key] =
        sanitizeInput(String(value));
    }
  }

  return details;
};

const asMediaArray = (value) => {
  if (!value) return [];

  if (Array.isArray(value)) {
    return value
      .map((entry) => String(entry).trim())
      .filter(Boolean)
      .slice(0, 5);
  }

  if (typeof value === 'string') {
    return value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .slice(0, 5);
  }

  return [];
};

const mergeMediaUrls = (...groups) => {
  const seen = new Set();
  const merged = [];

  for (const group of groups) {
    const urls = Array.isArray(group)
      ? group
      : asMediaArray(group);

    for (const url of urls) {
      if (typeof url !== 'string') continue;

      const clean = url.trim();

      if (!clean || seen.has(clean)) {
        continue;
      }

      seen.add(clean);
      merged.push(clean);
    }
  }

  return merged.slice(0, 5);
};

const dedupeMediaUrls = (items = []) => {
  const seen = new Set();
  const deduped = [];

  for (
    const item of Array.isArray(items)
      ? items
      : []
  ) {
    if (typeof item !== 'string') {
      continue;
    }

    const cleaned = item.trim();

    if (!cleaned || seen.has(cleaned)) {
      continue;
    }

    seen.add(cleaned);
    deduped.push(cleaned);
  }

  return deduped.slice(0, 5);
};

const normalizeDraftImageFileIds = (draft = {}) => {
  const ids = [];
  const rawIds = [];

  if (Array.isArray(draft.imageFileIds)) {
    rawIds.push(...draft.imageFileIds);
  }

  if (draft.photo_file_id) {
    rawIds.push(draft.photo_file_id);
  }

  if (Array.isArray(draft.media)) {
    for (const item of draft.media) {
      if (!item || typeof item !== 'object') {
        continue;
      }

      const fileId =
        item.telegram_file_id ||
        item.file_id;

      if (fileId) {
        rawIds.push(fileId);
      }
    }
  }

  for (const value of rawIds) {
    if (
      typeof value !== 'string' &&
      typeof value !== 'number'
    ) {
      continue;
    }

    const id = String(value).trim();

    if (!id || ids.includes(id)) {
      continue;
    }

    ids.push(id);
  }

  return ids.slice(0, 5);
};

const getListingImageUrls = (listing = {}) => {
  const urls = [];

  if (Array.isArray(listing.imageUrls)) {
    urls.push(...listing.imageUrls);
  }

  if (Array.isArray(listing.media)) {
    for (const item of listing.media) {
      if (!item || typeof item !== 'object') {
        continue;
      }

      const resourceType =
        String(
          item.type ||
          item.resource_type ||
          ''
        ).toLowerCase();

      const url =
        item.url ||
        item.secure_url ||
        item.src ||
        item.full_url;

      if (
        (
          resourceType === 'image' ||
          resourceType.includes('image')
        ) &&
        url
      ) {
        urls.push(url);
      }
    }
  }

  return dedupeMediaUrls(urls);
};

const buildTelegramListingPayload = (
  draft = {},
  mediaArray = [],
  sellerData = {}
) => {
  const normalizedCategory =
    normalizeCategory(
      draft.category ||
      sellerData.category ||
      'Other'
    );

  const imageUrls = mergeMediaUrls(
    asMediaArray(draft.imageUrls),

    (mediaArray || [])
      .filter(
        (m) =>
          (m.resource_type || '')
            .startsWith('image')
      )
      .map(
        (m) =>
          m.secure_url ||
          m.url
      )
  );

  const videoUrls = mergeMediaUrls(
    asMediaArray(draft.videoUrls),

    (mediaArray || [])
      .filter(
        (m) =>
          (m.resource_type || '')
            .startsWith('video')
      )
      .map(
        (m) =>
          m.secure_url ||
          m.url
      )
  );

  const productDetails =
    normalizeDraftProductDetails(draft);

  return {
    title:
      sanitizeInput(
        draft.name ||
        draft.title ||
        sellerData.title ||
        'Telegram product draft'
      ) ||
      'Telegram product draft',

    description:
      sanitizeInput(
        draft.description ||
        sellerData.description ||
        ''
      ),

    category: normalizedCategory,

    subcategory:
      sanitizeInput(
        draft.subcategory ||
        draft.productType ||
        draft.type ||
        ''
      ) || undefined,

    brand:
      sanitizeInput(
        draft.brand ||
        productDetails.brand ||
        ''
      ) || undefined,

    model:
      sanitizeInput(
        draft.model ||
        productDetails.model ||
        ''
      ) || undefined,

    condition:
      sanitizeInput(
        draft.condition ||
        productDetails.condition ||
        ''
      ) || undefined,

    price:
      Number(
        draft.price ||
        sellerData.price ||
        0
      ) || 0,

    stock:
      Number(
        draft.stock ||
        sellerData.stock ||
        0
      ) || 0,

    productDetails,

    imageUrls,
    videoUrls,

    media:
      Array.isArray(mediaArray)
        ? mediaArray
        : [],
  };
};

const normalizeTelegramCommand = (value) => {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();

  if (!trimmed) {
    return null;
  }

  const rawToken =
    trimmed.split(/\s+/)[0];

  const token =
    rawToken
      .replace(/^\/+/, '')
      .split('@')[0]
      .toLowerCase();

  if (!token) {
    return null;
  }

  if (
    [
      'start',
      'help',
      'list',
      'products',
      'addproduct',
      'cancel',
    ].includes(token)
  ) {
    return `/${token}`;
  }

  return rawToken.startsWith('/')
    ? `/${token}`
    : null;
};

// ── Telegram media ────────────────────────────────────────────────────────────

const classifyTelegramMedia = (mediaEntry) => {
  if (!mediaEntry || typeof mediaEntry !== 'object') {
    return null;
  }

  const mimeType =
    String(
      mediaEntry.mime_type || ''
    ).toLowerCase();

  const fileName =
    String(
      mediaEntry.file_name || ''
    ).toLowerCase();

  const basename =
    fileName.split(/[\\/]/).pop() ||
    fileName;

  const isVideo =
    mimeType.startsWith('video/') ||
    /\.(mp4|mov|avi|mkv|webm|3gp|m4v)$/i.test(
      fileName
    ) ||
    /(?:^|[\-_])(video|animation|clip|movie)(?:$|[\-_])/i.test(
      basename
    );

  if (isVideo) {
    return 'video';
  }

  const isImage =
    mimeType.startsWith('image/') ||
    /\.(jpe?g|png|webp|gif|bmp|heic|heif|tif|tiff)$/i.test(
      fileName
    ) ||
    /(?:^|[\-_])(photo|image|picture|img)(?:$|[\-_])/i.test(
      basename
    );

  if (isImage) {
    return 'image';
  }

  return null;
};

async function persistTelegramMediaFromMessage(message) {
  const photoIds =
    Array.isArray(message?.photo)
      ? message.photo
          .map(
            (photo) =>
              photo &&
              photo.file_id
          )
          .filter(Boolean)
      : [];

  const videoIds =
    message?.video &&
    message.video.file_id
      ? [message.video.file_id]
      : [];

  const documentId =
    message?.document &&
    message.document.file_id
      ? [message.document.file_id]
      : [];

  const animationId =
    message?.animation &&
    message.animation.file_id
      ? [message.animation.file_id]
      : [];

  const imageIds = [
    ...photoIds,
  ];

  const videoFileIds = [
    ...videoIds,
    ...animationId,
  ];

  for (const document of documentId) {
    if (!document) continue;

    const kind =
      classifyTelegramMedia(
        message.document
      );

    if (kind === 'image') {
      imageIds.push(document);
    }

    if (kind === 'video') {
      videoFileIds.push(document);
    }
  }

  const uploaded = [];
  const imageMedia = [];
  const videoMedia = [];

  const uniqueImageIds = [
    ...new Set(
      (imageIds || []).filter(Boolean)
    ),
  ];

  const uniqueVideoFileIds = [
    ...new Set(
      (videoFileIds || []).filter(Boolean)
    ),
  ];

  try {
    for (const fileId of uniqueImageIds) {
      if (!fileId) continue;

      const tmpPath =
        await telegramService.downloadFileByFileId(
          fileId
        );

      const uploadRes =
        await telegramService.uploadFileToCloudinary(
          tmpPath,
          {
            folder: 'telegram_images',
            resource_type: 'auto',
          }
        );

      if (!uploadRes) {
        throw new Error(
          'Cloudinary upload returned empty result for image'
        );
      }

      uploaded.push({
        public_id: uploadRes.public_id,
        resource_type:
          uploadRes.resource_type ||
          'image',
      });

      imageMedia.push({
        type: 'image',
        url: uploadRes.url || null,
        secure_url:
          uploadRes.secure_url || null,
        public_id:
          uploadRes.public_id || null,
        resource_type:
          uploadRes.resource_type ||
          'image',
        format: uploadRes.format || null,
        width: uploadRes.width || null,
        height: uploadRes.height || null,
        bytes: uploadRes.bytes || null,
      });
    }

    for (const fileId of uniqueVideoFileIds) {
      if (!fileId) continue;

      const tmpPath =
        await telegramService.downloadFileByFileId(
          fileId
        );

      const uploadRes =
        await telegramService.uploadFileToCloudinary(
          tmpPath,
          {
            folder: 'telegram_videos',
            resource_type: 'auto',
          }
        );

      if (!uploadRes) {
        throw new Error(
          'Cloudinary upload returned empty result for video'
        );
      }

      uploaded.push({
        public_id: uploadRes.public_id,
        resource_type:
          uploadRes.resource_type ||
          'video',
      });

      videoMedia.push({
        type: 'video',
        url: uploadRes.url || null,
        secure_url:
          uploadRes.secure_url || null,
        public_id:
          uploadRes.public_id || null,
        resource_type:
          uploadRes.resource_type ||
          'video',
        format: uploadRes.format || null,
        width: uploadRes.width || null,
        height: uploadRes.height || null,
        duration:
          uploadRes.duration || null,
        bytes: uploadRes.bytes || null,
      });
    }

    return {
      imageMedia,
      videoMedia,
    };
  } catch (err) {
    console.error(
      '[persistTelegramMediaFromMessage] upload error:',
      err && err.message
    );

    try {
      const cloudinary =
        require('./config/cloudinary');

      for (const up of uploaded) {
        try {
          await cloudinary.uploader.destroy(
            up.public_id,
            {
              resource_type:
                up.resource_type ||
                'image',
            }
          );
        } catch (cleanupErr) {
          console.warn(
            '[persistTelegramMediaFromMessage] cleanup failed for',
            up.public_id,
            cleanupErr &&
              cleanupErr.message
          );
        }
      }
    } catch (cleanupErr) {
      console.warn(
        '[persistTelegramMediaFromMessage] failed cleanup loop',
        cleanupErr &&
          cleanupErr.message
      );
    }

    throw err;
  }
}

async function persistTelegramMediaFromDraft(draft) {
  const imageFileIds =
    Array.isArray(draft.imageFileIds)
      ? draft.imageFileIds
      : draft.photo_file_id
        ? [draft.photo_file_id]
        : [];

  const videoFileIds =
    Array.isArray(draft.videoFileIds)
      ? draft.videoFileIds
      : draft.video_file_id
        ? [draft.video_file_id]
        : [];

  const uploaded = [];
  const imageMedia = [];
  const videoMedia = [];

  const uniqueImageFileIds = [
    ...new Set(
      (imageFileIds || []).filter(Boolean)
    ),
  ];

  const uniqueVideoFileIds = [
    ...new Set(
      (videoFileIds || []).filter(Boolean)
    ),
  ];

  try {
    for (const fileId of uniqueImageFileIds) {
      if (!fileId) continue;

      const tmpPath =
        await telegramService.downloadFileByFileId(
          fileId
        );

      const uploadRes =
        await telegramService.uploadFileToCloudinary(
          tmpPath,
          {
            folder: 'telegram_images',
            resource_type: 'auto',
          }
        );

      if (!uploadRes) {
        throw new Error(
          'Cloudinary upload returned empty result for image'
        );
      }

      uploaded.push({
        public_id: uploadRes.public_id,
        resource_type:
          uploadRes.resource_type ||
          'image',
      });

      imageMedia.push({
        type: 'image',
        url: uploadRes.url || null,
        secure_url:
          uploadRes.secure_url || null,
        public_id:
          uploadRes.public_id || null,
        resource_type:
          uploadRes.resource_type ||
          'image',
        format: uploadRes.format || null,
        width: uploadRes.width || null,
        height: uploadRes.height || null,
        bytes: uploadRes.bytes || null,
      });
    }

    for (const fileId of uniqueVideoFileIds) {
      if (!fileId) continue;

      const tmpPath =
        await telegramService.downloadFileByFileId(
          fileId
        );

      const uploadRes =
        await telegramService.uploadFileToCloudinary(
          tmpPath,
          {
            folder: 'telegram_videos',
            resource_type: 'auto',
          }
        );

      if (!uploadRes) {
        throw new Error(
          'Cloudinary upload returned empty result for video'
        );
      }

      uploaded.push({
        public_id: uploadRes.public_id,
        resource_type:
          uploadRes.resource_type ||
          'video',
      });

      videoMedia.push({
        type: 'video',
        url: uploadRes.url || null,
        secure_url:
          uploadRes.secure_url || null,
        public_id:
          uploadRes.public_id || null,
        resource_type:
          uploadRes.resource_type ||
          'video',
        format: uploadRes.format || null,
        width: uploadRes.width || null,
        height: uploadRes.height || null,
        duration:
          uploadRes.duration || null,
        bytes: uploadRes.bytes || null,
      });
    }

    return {
      imageMedia,
      videoMedia,
    };
  } catch (err) {
    console.error(
      '[persistTelegramMediaFromDraft] upload error:',
      err && err.message
    );

    try {
      const cloudinary =
        require('./config/cloudinary');

      for (const up of uploaded) {
        try {
          await cloudinary.uploader.destroy(
            up.public_id,
            {
              resource_type:
                up.resource_type ||
                'image',
            }
          );
        } catch (cleanupErr) {
          console.warn(
            '[persistTelegramMediaFromDraft] cleanup failed for',
            up.public_id,
            cleanupErr &&
              cleanupErr.message
          );
        }
      }
    } catch (cleanupErr) {
      console.warn(
        '[persistTelegramMediaFromDraft] failed cleanup loop',
        cleanupErr &&
          cleanupErr.message
      );
    }

    throw err;
  }
}

// ── Zapier webhook ────────────────────────────────────────────────────────────

async function sendWebhookNotification(
  listingData,
  sellerData
) {
  try {
    const payload = {
      seller_name:
        sellerData.sellerName,

      seller_email:
        sellerData.sellerEmail,

      seller_phone:
        sellerData.sellerPhone || '',

      user_type:
        sellerData.userType ||
        'student',

      location:
        sellerData.location || '',

      product_title:
        listingData.title,

      product_description:
        listingData.description,

      product_category:
        listingData.category,

      product_brand:
        listingData.brand || '',

      product_condition:
        listingData.condition,

      product_price:
        listingData.price,

      product_discount:
        listingData.discount || null,

      delivery_type:
        listingData.deliveryType ||
        'self',

      payment_method:
        listingData.paymentMethod ||
        'mtn',

      tags:
        listingData.tags || [],

      image_count:
        listingData.imageUrls?.length ||
        0,

      video_count:
        listingData.videoUrls?.length ||
        0,

      submitted_at:
        new Date().toISOString(),

      email_subject:
        `🎉 Your Koombo listing "${listingData.title}" has been submitted!`,

      email_body:
        `Hi ${sellerData.sellerName} 👋,

Thank you for listing on Koombo!

📦 Product: ${listingData.title}
💰 Price: GH₵${listingData.price}
🏷️ Condition: ${listingData.condition}

Your listing is pending review. You'll be notified once it goes live.

Happy selling! 🚀`,
    };

    const controller =
      new AbortController();

    const tid = setTimeout(
      () => controller.abort(),
      8000
    );

    const response =
      await fetch(
        ZAPIER_WEBHOOK_URL,
        {
          method: 'POST',

          headers: {
            'Content-Type':
              'application/json',
          },

          body:
            JSON.stringify(payload),

          signal:
            controller.signal,
        }
      );

    clearTimeout(tid);

    if (response.ok) {
      console.log(
        '✅ [WEBHOOK] Sent successfully'
      );

      return true;
    }

    console.error(
      '❌ [WEBHOOK] Status:',
      response.status
    );

    return false;
  } catch (err) {
    console.error(
      '❌ [WEBHOOK] Error:',
      err.message
    );

    return false;
  }
}

// ── ROOT / HEALTH ─────────────────────────────────────────────────────────────

app.get('/', (req, res) => {
  res.json({
    message: '🚀 Koombo Backend API',
    version: '1.0.0',
    status: 'running',
  });
});

app.get('/api/health', (req, res) => {
  res.json({
    status: 'healthy',
    mongodb:
      mongoose.connection.readyState === 1
        ? 'connected'
        : 'disconnected',
    telegramPollerStarted,
    timestamp:
      new Date().toISOString(),
  });
});

app.get('/api/test', (req, res) => {
  res.json({
    message: 'API is working!',
  });
});

// ── SELLERS ───────────────────────────────────────────────────────────────────

app.post(
  '/api/sellers/register',
  sellerRegistrationLimiter,
  async (req, res) => {
    try {
      const body = req.body || {};

      if (!body.fullName || !body.email) {
        return res.status(400).json({
          success: false,
          error:
            'Full name and email are required',
        });
      }

      const email =
        String(body.email)
          .toLowerCase()
          .trim();

      const fullName =
        sanitizeInput(body.fullName);

      const businessName =
        body.businessName
          ? sanitizeInput(
              body.businessName
            )
          : undefined;

      const phone =
        body.phone
          ? sanitizeInput(body.phone)
          : undefined;

      const location =
        body.location
          ? sanitizeInput(
              body.location
            )
          : undefined;

      const categories =
        Array.isArray(body.categories)
          ? body.categories
              .map((cat) =>
                sanitizeInput(cat)
              )
              .filter(Boolean)
              .slice(0, 10)
          : [];

      const sellerType = normalizeSellerType(body.sellerType || body.userType || 'student');
      const referredByCode = body.referredByCode ? String(body.referredByCode).trim() : '';
      if (!body.password || String(body.password).length < 8) {
        return res.status(400).json({ success: false, error: 'A password of at least 8 characters is required' });
      }
      let referrerConnector = null;
      if (referredByCode) {
        const ConnectorProfile = require('./models/ConnectorProfile');
        referrerConnector = await ConnectorProfile.findOne({ referralCode: referredByCode }).select('_id').lean();
        if (!referrerConnector) return res.status(400).json({ success: false, error: 'Invalid seller invite code' });
      }

      if (!validateEmail(email)) {
        return res.status(400).json({
          success: false,
          error:
            'Valid email is required',
        });
      }

      let linkedConnector = null;
      if (body.connectorId) {
        const ConnectorProfile = require('./models/ConnectorProfile');
        if (!mongoose.Types.ObjectId.isValid(String(body.connectorId))) return res.status(400).json({ success: false, error: 'Invalid connector account' });
        const connectorToken = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
        let connectorClaims;
        try {
          connectorClaims = require('jsonwebtoken').verify(connectorToken, process.env.CONNECTOR_JWT_SECRET || process.env.JWT_SECRET || 'dev-connector-secret');
        } catch (_error) {
          return res.status(401).json({ success: false, error: 'Sign in to the connector account before linking it to a seller profile.' });
        }
        if (String(connectorClaims.id) !== String(body.connectorId)) return res.status(403).json({ success: false, error: 'Connector session does not match the account being linked.' });
        linkedConnector = await ConnectorProfile.findById(body.connectorId);
        if (!linkedConnector || linkedConnector.email !== email) return res.status(403).json({ success: false, error: 'Connector account does not match this email' });
      }

      const existingSeller =
        await Seller.findOne({
          email,
        });

      if (existingSeller) {
        if (linkedConnector) {
          existingSeller.connectorProfileId = linkedConnector._id;
          await existingSeller.save();
          linkedConnector.sellerId = existingSeller._id;
          await linkedConnector.save();
          const sellerToken = require('jsonwebtoken').sign({ id: existingSeller._id, email: existingSeller.email, role: 'seller' }, process.env.JWT_SECRET || 'dev-secret', { expiresIn: '30d' });
          return res.json({
            success: true,
            sellerId: existingSeller._id.toString(),
            connectorId: linkedConnector._id.toString(),
            token: sellerToken,
            sellerToken,
            connectorToken: require('jsonwebtoken').sign({ id: linkedConnector._id, email: linkedConnector.email }, process.env.CONNECTOR_JWT_SECRET || process.env.JWT_SECRET || 'dev-connector-secret', { expiresIn: '30d' }),
            seller: { id: String(existingSeller._id), _id: String(existingSeller._id), fullName: existingSeller.fullName, businessName: existingSeller.businessName || '', email: existingSeller.email, status: existingSeller.status || 'pending', storeUrl: existingSeller.storeUrl || '' },
          });
        }
        return res.status(409).json({
          success: false,
          error:
            'A seller account already exists for this email address.',
          sellerId:
            existingSeller._id.toString(),
        });
      }

      const createConnector = body.createConnector === true || body.createConnector === 'true';
      let ConnectorProfile = null;
      let signupConnector = null;
      if (createConnector) {
        ConnectorProfile = require('./models/ConnectorProfile');
        const existingConnector = await ConnectorProfile.findOne({ email }).select('_id').lean();
        if (existingConnector) {
          return res.status(409).json({ success: false, error: 'A connector account already exists for this email address.' });
        }
      }

      const sellerPasswordHash = body.password ? await require('bcryptjs').hash(String(body.password), 10) : undefined;
      const seller =
        await Seller.create({
          fullName,
          businessName,
          phone,
          email,
          location,
          categories,
          sellerType,
          ...(sellerPasswordHash ? { passwordHash: sellerPasswordHash } : {}),
          ...(referrerConnector ? { referredByConnector: referrerConnector._id } : {}),
          ...(linkedConnector ? { connectorProfileId: linkedConnector._id } : {}),

          status: 'pending',

          telegramConnected: false,

          welcomeEmailSent: false,
          // Accept optional referral code on registration
          referredByCode: referredByCode || undefined,
        });

      seller.storeUrl = buildSellerStoreUrl(seller, FRONTEND_URL).toString();
      seller.storeSlug = String(seller._id);
      await seller.save();

      if (linkedConnector) {
        linkedConnector.sellerId = seller._id;
        await linkedConnector.save();
      }

      if (createConnector) {
        try {
          const connectorPasswordHash = await require('bcryptjs').hash(String(body.password), 10);
          for (let attempt = 0; attempt < 5 && !signupConnector; attempt += 1) {
            try {
              signupConnector = await ConnectorProfile.create({
                fullName: String(fullName).trim(), email, passwordHash: connectorPasswordHash,
                referralCode: `KB-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
                referredByCode: referredByCode || undefined,
                sellerId: seller._id,
              });
              break;
            } catch (err) {
              if (err?.code !== 11000 || attempt === 4) throw err;
            }
          }
          seller.connectorProfileId = signupConnector._id;
          await seller.save();
        } catch (err) {
          if (signupConnector) await ConnectorProfile.deleteOne({ _id: signupConnector._id });
          await Seller.deleteOne({ _id: seller._id });
          throw err;
        }
      }

      let emailSent = false;
      let emailError = null;

      if (seller.welcomeEmailSent) {
        emailSent = true;
      } else {
        const result = await sendSellerWelcomeEmail(
          seller.toObject ? seller.toObject() : seller
        );

        emailSent = Boolean(result.sent);
        emailError = result.reason || null;

        seller.welcomeEmailAttempted = true;
        seller.welcomeEmailAttemptedAt = new Date();

        if (emailSent) {
          seller.welcomeEmailSent = true;
          seller.welcomeEmailSentAt = new Date();
          seller.welcomeEmailMessageId = result.id || '';
          seller.welcomeEmailError = '';
        } else {
          seller.welcomeEmailError = emailError || 'Resend delivery failed';
        }

        await seller.save();
      }

      const accountId = seller._id;
      const authProfile = {
        id: String(accountId),
        _id: String(accountId),
        name: seller.fullName,
        fullName: seller.fullName,
        email: seller.email,
        role: 'seller',
        status: seller.status,
        profile: {
          businessName: seller.businessName || '',
          phone: seller.phone || '',
          categories: seller.categories || [],
          sellerType,
          storeUrl: seller.storeUrl || '',
          storeSlug: seller.storeSlug || '',
        },
      };

      const sellerToken = require('jsonwebtoken').sign({ id: seller._id, email: seller.email, role: 'seller' }, process.env.JWT_SECRET || 'dev-secret', { expiresIn: '30d' });
      const responsePayload = {
        success: true,
        user: authProfile,
        profile: authProfile,
        sellerId:
          seller._id.toString(),
        token: sellerToken,
        sellerToken,
        ...((linkedConnector || signupConnector) ? { connectorToken: require('jsonwebtoken').sign({ id: (linkedConnector || signupConnector)._id, email: (linkedConnector || signupConnector).email }, process.env.CONNECTOR_JWT_SECRET || process.env.JWT_SECRET || 'dev-connector-secret', { expiresIn: '30d' }) } : {}),
        ...((linkedConnector || signupConnector) ? { connectorId: String((linkedConnector || signupConnector)._id), referralCode: (linkedConnector || signupConnector).referralCode } : {}),
        storeUrl: seller.storeUrl || buildSellerStoreUrl(seller, FRONTEND_URL).toString(),
        sellerType,
        emailSent,
      };

      // If referral code was provided, record a Referral and try to link connector
      try {
        const referredCode = String(body.referredByCode || '').trim();
        if (referredCode) {
          const ConnectorProfile = require('./models/ConnectorProfile');
          const Referral = require('./models/Referral');

          const connector = await ConnectorProfile.findOne({ referralCode: referredCode }).lean();
          if (connector) {
            seller.referredByConnector = connector._id;
            seller.referredByCode = referredCode;
            await seller.save();

            const visitorId = String(body.referralVisitorId || '').trim();
            if (/^[a-zA-Z0-9_-]{12,100}$/.test(visitorId)) {
              await Referral.findOneAndUpdate(
                { referralCode: referredCode, visitorId },
                { $set: { connectorId: connector._id, businessId: seller._id, convertedAt: new Date() }, $setOnInsert: { clickedAt: new Date(), createdAt: new Date() } },
                { upsert: true, new: true, setDefaultsOnInsert: true },
              );
            } else {
              await Referral.create({ referralCode: referredCode, connectorId: connector._id, businessId: seller._id, convertedAt: new Date() });
            }
          }
        }
      } catch (e) {
        console.warn('Referral attach error', e && e.message);
      }

      if (
        emailError &&
        !emailSent
      ) {
        console.warn(
          'Seller registration succeeded but welcome email was not sent:',
          emailError
        );

        responsePayload.emailError =
          emailError;
      }

      return res
        .status(201)
        .json(responsePayload);
    } catch (err) {
      console.error(
        'Seller registration error:',
        err &&
          err.stack
          ? err.stack
          : err
      );

      return res.status(500).json({
        success: false,
        error:
          'Unable to create seller account',
      });
    }
  }
);

// ── TELEGRAM LINK ─────────────────────────────────────────────────────────────

const telegramLinkRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { success: false, error: 'Too many Telegram code requests. Please wait 15 minutes and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
});
// The handler itself lives in ./routes/telegram-connect so the seller
// dashboard, the signup wizard and this legacy URL all share one flow. This
// declaration is kept so the endpoint list below stays documented in place.
void telegramLinkRequestLimiter;

app.get('/api/public/sellers/:sellerId', async (req, res) => {
  try {
    const seller = await Seller.findById(req.params.sellerId).lean();
    if (!seller) return res.status(404).json({ success: false, error: 'Seller not found.' });
    return res.json({ success: true, seller: {
      id: String(seller._id), fullName: seller.fullName || '',
      businessName: seller.businessName || '', phone: seller.phone || '',
      email: seller.email || '', location: seller.location || '',
      categories: Array.isArray(seller.categories) ? seller.categories : [],
      sellerType: seller.sellerType || 'student', status: seller.status || 'pending',
      storeUrl: seller.storeUrl || '', createdAt: seller.createdAt || null,
    } });
  } catch (error) {
    console.error('[publicSellerProfile] lookup failed:', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to load seller profile.' });
  }
});

app.get('/api/sellers/:sellerId', require('./routes/seller-auth').requireSellerAuth, async (req, res) => {
  try {
    const seller = await Seller.findById(req.params.sellerId).lean();

    if (!seller) {
      return res.status(404).json({ success: false, error: 'Seller not found.' });
    }
    if (String(req.seller._id) !== String(seller._id)) return res.status(403).json({ success: false, error: 'You cannot access this seller profile.' });

    return res.json({
      success: true,
      seller: {
        id: String(seller._id),
        _id: String(seller._id),
        fullName: seller.fullName || '',
        businessName: seller.businessName || '',
        phone: seller.phone || '',
        email: seller.email || '',
        location: seller.location || '',
        categories: Array.isArray(seller.categories) ? seller.categories : [],
        sellerType: seller.sellerType || 'student',
        status: seller.status || 'pending',
        storeUrl: seller.storeUrl || '',
        telegramConnected: Boolean(seller.telegramConnected),
        createdAt: seller.createdAt || null,
        updatedAt: seller.updatedAt || null,
      },
    });
  } catch (error) {
    console.error('[sellerProfile] lookup failed:', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to load seller profile.' });
  }
});

// The former sellerId-only route issued account-link credentials without proof
// that the caller controlled the seller account.
app.post('/api/sellers/:sellerId/telegram-link', (req, res) => res.status(410).json({
  success: false,
  error: 'This endpoint has been retired. Use POST /api/sellers/telegram/connect with a seller session.',
}));

app.post('/api/sellers/telegram-init', (req, res) => res.status(410).json({
  success: false,
  error: 'Telegram seller profiles must be linked to an existing seller account using the email verification flow.',
}));

app.get(
  '/api/sellers/:sellerId/telegram-status',
  async (req, res) => {
    try {
      const seller =
        await Seller.findById(
          req.params.sellerId
        );

      if (!seller) {
        return res.status(404).json({
          success: false,
          error:
            'Seller not found',
        });
      }

      return res.json({
        success: true,

        connected:
          Boolean(
            seller.telegramConnected
          ),

        telegramUsername:
          seller.telegramUsername ||
          null,

        telegramFirstName:
          seller.telegramFirstName ||
          null,

        telegramLastName:
          seller.telegramLastName ||
          null,

        telegramUserId:
          seller.telegramUserId ||
          null,
      });
    } catch (err) {
      console.error(
        'Telegram status error:',
        err.message
      );

      return res.status(500).json({
        success: false,
        error:
          'Unable to fetch Telegram connection status',
      });
    }
  }
);

// ── TELEGRAM WEBHOOK ──────────────────────────────────────────────────────────

// Python webhook deployments forward conversational messages here so the
// seller gets the same AI response path as Node long polling deployments.
app.post('/api/telegram/agent-message', async (req, res) => {
  const expectedSecret = String(process.env.BACKEND_SECRET || '').trim();
  const suppliedSecret = String(req.header('x-backend-secret') || '').trim();

  if (!expectedSecret || suppliedSecret !== expectedSecret) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  const message = req.body?.message;
  if (!message?.chat?.id || !message?.from?.id) {
    return res.status(400).json({ success: false, error: 'Telegram message, chat, and sender are required' });
  }

  try {
  const update = req.body?.update || {};
  if (!Number.isSafeInteger(Number(update.update_id))) {
    return res.status(400).json({ success: false, error: 'A valid Telegram update_id is required' });
  }
    if (await handleTelegramDuplicateUpdate(update)) {
      return res.json({ success: true, duplicate: true });
    }
    const deterministic = await require('./services/telegramSellerController').handleTelegramSellerUpdate({ ...update, update });
    if (deterministic.handled) return res.json({ success: true, handled: true });
    const incomingText = String(message.text || '').trim();
    // Some Telegram clients deliver the deep-link argument without the /start
    // command. Treat a bare CONNECT_ token as /start so connecting never fails
    // silently.
    const bareConnectToken = require('./services/telegramMessaging').extractConnectToken(incomingText);
    if (bareConnectToken) {
      const handled = await require('./services/telegramSellerController').handleTelegramSellerUpdate({
        ...update,
        update,
        message: { ...message, text: `/start ${bareConnectToken}` },
      });
      if (handled.handled) return res.json({ success: true, handled: true });
    }
    if (/^\/start(?:\s|$)/i.test(incomingText)) {
      const startParam = incomingText.split(/\s+/, 2)[1] || '';
      const { linkTelegramSeller, resolveLinkedTelegramSeller } = require('./services/telegramLinkService');
      let seller = null;
      if (startParam) {
        const linked = await linkTelegramSeller(startParam, message.from, message.chat.id);
        if (linked.reason === 'conflict') {
          await telegramService.sendMessage(message.chat.id, 'This Telegram account is already connected to another Koombo seller. Contact support if you need to change it.');
          return res.json({ success: true });
        }
        seller = linked.seller || null;
      }
      if (!seller) seller = await resolveLinkedTelegramSeller(message.from.id, message.chat.id);
      if (!seller) {
        await telegramService.sendMessage(message.chat.id, 'Welcome to Koombo Seller AI. Connect securely by verifying your seller email and opening the one-time Telegram link.');
      } else {
        await telegramService.sendMessage(message.chat.id, '🤖 Koombo Seller AI\n\nHello, ' + (seller.fullName || 'Seller') + '. Ask me about products, stock, or stored product metrics.');
      }
      return res.json({ success: true });
    }
    if (/^\/confirm(?:\s|$)/i.test(incomingText) || /^\/cancel(?:\s|$)/i.test(incomingText) || /^\/addproduct(?:\s|$)/i.test(incomingText)) {
      const { resolveLinkedTelegramSeller } = require('./services/telegramLinkService');
      const seller = await resolveLinkedTelegramSeller(message.from.id, message.chat.id);
      if (!seller) {
        await telegramService.sendMessage(message.chat.id, 'Please connect your Koombo seller account first by opening its one-time Telegram link.');
        return res.json({ success: true });
      }
      if (/^\/confirm(?:\s|$)/i.test(incomingText)) {
        try {
          const { confirmPendingAction } = require('./services/ai/agentService');
          const result = await confirmPendingAction({ seller, telegramUserId: message.from.id, telegramChatId: message.chat.id });
          await telegramService.sendMessage(message.chat.id, result.confirmed ? '✅ Confirmed. The listing change is saved.' : result.message);
        } catch (error) {
          console.error('[telegramAgentEndpoint] confirmation failed:', error?.stack || error);
          await telegramService.sendMessage(message.chat.id, 'I could not complete that change. Please try again.');
        }
      } else if (/^\/cancel(?:\s|$)/i.test(incomingText)) {
        const { cancelPendingAction } = require('./services/ai/agentService');
        await cancelPendingAction({ seller, telegramUserId: message.from.id });
        await telegramService.sendMessage(message.chat.id, '❌ The pending change was cancelled.');
      } else {
        await telegramService.sendMessage(message.chat.id, 'Send a product photo or describe the product, including its name, category, and price. I will ask for anything missing and require confirmation before saving.');
      }
      return res.json({ success: true });
    }
    const { handleTelegramAgentMessage } = require('./services/ai/telegramAgentAdapter');
    const result = await handleTelegramAgentMessage({ message, update });
    return res.json({ success: Boolean(result?.handled) });
  } catch (error) {
    console.error('[telegramAgentEndpoint] failed:', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to process Telegram message' });
  }
});

app.post('/api/telegram/authorize', async (req, res) => {
  const expectedSecret = String(process.env.BACKEND_SECRET || '').trim();
  const suppliedSecret = String(req.header('x-backend-secret') || '').trim();
  if (!expectedSecret || suppliedSecret !== expectedSecret) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  const telegramUserId = String(req.body?.telegramUserId || '');
  if (!/^\d{1,24}$/.test(telegramUserId)) {
    return res.status(400).json({ success: false, error: 'Invalid Telegram user ID' });
  }
  try {
    const seller = await Seller.findOne({ telegramUserId, telegramConnected: true }).select('_id').lean();
    return res.json({ success: true, authorized: Boolean(seller) });
  } catch (error) {
    console.error('[telegramAuthorize] lookup failed:', error?.stack || error);
    return res.status(503).json({ success: false, error: 'Unable to authorize Telegram seller' });
  }
});

app.post(
  '/api/telegram/webhook',
  async (req, res) => {
    const pythonWebhookMode =
      String(
        process.env.PYTHON_TELEGRAM_BOT_WEBHOOK ||
          ''
      ).toLowerCase() === 'true';

    const pollerEnabled =
      String(process.env.TELEGRAM_USE_POLLER || '').trim().toLowerCase() === 'true';

    // The Node webhook is the fallback owner when polling and the separate
    // Python webhook are both disabled. Previously that valid configuration
    // acknowledged every update as ignored, leaving Telegram with no handler.
    if (pythonWebhookMode || pollerEnabled) {
      console.log(
        `[telegramWebhook] ignored because updates are owned by ${pythonWebhookMode ? 'the Python webhook' : 'the Node poller'}.`
      );

      return res.status(202).json({
        success: true,
        handledBy:
          pythonWebhookMode
            ? 'python-bot'
            : 'node-poller',
        ignored: true,
      });
    }

    try {
      const expectedSecret =
        process.env.TELEGRAM_WEBHOOK_SECRET ||
        process.env.BOT_WEBHOOK_SECRET ||
        process.env.WEBHOOK_SECRET ||
        '';

      if (!expectedSecret) {
        console.error('[telegramWebhook] TELEGRAM_WEBHOOK_SECRET is required in webhook mode.');
        return res.status(503).json({ success: false, error: 'Webhook authentication is not configured' });
      }

      const secret =
        req.header(
          'x-telegram-bot-api-secret-token'
        );

      if (secret !== expectedSecret) {
        console.warn(
          '[telegramWebhook] secret mismatch'
        );

        return res.status(403).json({
          success: false,
          error: 'Forbidden',
        });
      }

      const update =
        req.body || {};

      if (!Number.isSafeInteger(Number(update.update_id))) {
        return res.status(400).json({ success: false, error: 'Invalid Telegram update' });
      }

      /*
       * IMPORTANT:
       * Callback queries do NOT contain update.message.
       * Therefore callback handling must happen before
       * the "no message" check.
       */

      // ── Callback queries ───────────────────────────────────────────────────

      if (update.callback_query) {
        const cq =
          update.callback_query;

        const data =
          cq.data;

        const fromId =
          String(
            cq.from?.id || ''
          );

        const chatIdCQ =
          cq.message?.chat?.id;

        if (
          !fromId ||
          !chatIdCQ
        ) {
          return res.json({
            success: true,
            ignored: true,
          });
        }

        const duplicateUpdate =
          await handleTelegramDuplicateUpdate(
            update
          );

        if (duplicateUpdate) {
          return res.json({
            success: true,
            ignored: true,
            duplicate: true,
          });
        }

        const deterministic = await require('./services/telegramSellerController').handleTelegramSellerUpdate(update);
        if (deterministic.handled) return res.json({ success: true, handled: true });

        const sellerCQ =
          await Seller.findOne({
            telegramUserId:
              fromId,
            telegramConnected: true,
          });

        if (!sellerCQ) {
          await telegramService.sendMessage(
            chatIdCQ,
            'Please connect your Telegram account from your Koombo seller dashboard first.'
          );

          return res.json({
            success: true,
          });
        }

        if (
          data ===
          'telegram_menu_list_product'
        ) {
          sellerCQ.telegramDraft = {};
          sellerCQ.telegramDraftStep = 1;

          await sellerCQ.save();

          await telegramService.sendMessage(
            chatIdCQ,
            '🛍️ Let’s add a new product.\n\nStep 1 of 6 — Product name\n\nWhat is the name of the product?\n\nExample:\nNike Air Max 270'
          );

          return res.json({
            success: true,
          });
        }

        if (
          data ===
          'telegram_menu_listings'
        ) {
          const listings =
            await Listing.find({
              sellerId: sellerCQ._id,
            })
              .sort({ createdAt: -1 })
              .limit(10)
              .lean();

          if (!listings.length) {
            await telegramService.sendMessage(
              chatIdCQ,
              '📦 You do not have any listings yet.\n\nUse "➕ List a Product" to create your first listing.'
            );
          } else {
            const listingText =
              listings
                .map(
                  (item, index) =>
                    `${index + 1}. ${item.title}\n   GH₵${item.price || 0} • ${item.status || 'pending'}`
                )
                .join('\n\n');

            await telegramService.sendMessage(
              chatIdCQ,
              `📦 Your Koombo Listings\n\n${listingText}`
            );
          }

          return res.json({
            success: true,
          });
        }

        if (data === 'telegram_menu_inventory') {
          const lowStock = await Listing.find({
            sellerId: sellerCQ._id,
            status: { $nin: ['archived', 'sold'] },
            stock: { $lte: 5 },
          }).sort({ stock: 1 }).limit(10).lean();
          const rows = lowStock.length
            ? lowStock.map((item) => `${item.title} — ${item.stock || 0} left`).join('\n')
            : 'No products have 5 or fewer units recorded.';
          await telegramService.sendMessage(chatIdCQ, `📦 Inventory\n\n${rows}`);
          return res.json({ success: true });
        }

        if (data === 'telegram_menu_ask') {
          await telegramService.sendMessage(chatIdCQ, 'Ask me a question about your products, stock, or the stored product views and sales counters.');
          return res.json({ success: true });
        }

        if (data === 'telegram_menu_sales') {
          await telegramService.sendMessage(chatIdCQ, 'This backend has no verified order, payment, or revenue records. I can report stored listing views and sales counters if you ask.');
          return res.json({ success: true });
        }

        if (
          data ===
          'telegram_menu_messages'
        ) {
          await require('./services/telegramMessaging').showConversations(sellerCQ, chatIdCQ);

          return res.json({
            success: true,
          });
        }

        if (
          data ===
          'telegram_menu_dashboard'
        ) {
          await telegramService.sendMessage(
            chatIdCQ,
            '📊 Koombo Seller Dashboard\n\nManage your listings, monitor sales and respond to buyers from your Koombo dashboard.'
          );

          return res.json({
            success: true,
          });
        }

        if (
          data ===
          'telegram_menu_settings'
        ) {
          await telegramService.sendMessage(
            chatIdCQ,
            '⚙️ Koombo Seller Settings\n\nYour Telegram account is connected to your Koombo seller account.'
          );

          return res.json({
            success: true,
          });
        }

        // ── Publish ─────────────────────────────────────────────────────────

        if (data === 'publish') {
          const draft =
            sellerCQ.telegramDraft ||
            {};

          if (
            !draft.name ||
            !draft.price
          ) {
            await telegramService.sendMessage(
              chatIdCQ,
              'Draft incomplete. Use /addproduct to start again.'
            );

            return res.json({
              success: true,
            });
          }

          const media =
            await persistTelegramMediaFromDraft(
              draft
            );

          const mediaArray = [
            ...(media.imageMedia || []),
            ...(media.videoMedia || []),
          ];

          const mediaUrls = {
            imageUrls:
              mergeMediaUrls(
                asMediaArray(
                  draft.imageUrls
                ),

                mediaArray
                  .filter(
                    (m) =>
                      (
                        m.resource_type ||
                        ''
                      ).startsWith(
                        'image'
                      )
                  )
                  .map(
                    (m) =>
                      m.secure_url ||
                      m.url
                  )
              ),

            videoUrls:
              mergeMediaUrls(
                asMediaArray(
                  draft.videoUrls
                ),

                mediaArray
                  .filter(
                    (m) =>
                      (
                        m.resource_type ||
                        ''
                      ).startsWith(
                        'video'
                      )
                  )
                  .map(
                    (m) =>
                      m.secure_url ||
                      m.url
                  )
              ),
          };

          const listingData = {
                                                                                                                                                         sellerName:
              sellerCQ.fullName,

            sellerPhone:
              sellerCQ.phone,

            location:
              sellerCQ.location,

            businessName:
             
              sellerCQ.businessName ||
              sellerCQ.fullName,

            title:
              draft.name,

            description:
              draft.description ||
              '',

            category:
              normalizeCategory(draft.category) || 'Other',

            price:
              Number(
                draft.price
              ) || 0,

            stock:
              Number(
                draft.stock
              ) || 0,

            status: 'pending',

            isActive: false,


            telegramMessageId:
              String(
                cq.message
                  ?.message_id ||
                  ''
              ),

            telegramChatId:
              String(
                chatIdCQ
              ),

            sellerId:
              sellerCQ._id,

            media:
              mediaArray,

            imageUrls:
              mediaUrls.imageUrls,

            videoUrls:
              mediaUrls.videoUrls,
          };

          if (
            Array.isArray(
              draft.imageFileIds
            ) &&
            draft.imageFileIds.length >
              0
          ) {
            listingData.telegramPhotoFileId =
              draft.imageFileIds[
                draft.imageFileIds.length -
                  1
              ];
          } else if (
            draft.photo_file_id
          ) {
            listingData.telegramPhotoFileId =
              draft.photo_file_id;
          }

          const listing =
            await Listing.create(
              listingData
            );

          sellerCQ.telegramDraft =
            null;

          sellerCQ.telegramDraftStep =
            0;

          await sellerCQ.save();

          await telegramService.sendMessage(
            chatIdCQ,
            `🎉 Your product has been submitted to Koombo!\n\n📦 ${listing.title}\n💰 GH₵${listing.price}\n\nYour listing is now waiting for admin approval.`
          );

          return res.json({
            success: true,
            listingId:
              listing._id.toString(),
          });
        }

        // ── Edit ────────────────────────────────────────────────────────────

        if (data === 'edit') {
          sellerCQ.telegramDraftStep =
            1;

          await sellerCQ.save();

          await telegramService.sendMessage(
            chatIdCQ,
            '✏️ Edit mode\n\nStep 1 — Product name\n\nWhat is the product name?'
          );

          return res.json({
            success: true,
          });
        }

        // ── Cancel ──────────────────────────────────────────────────────────

        if (data === 'cancel') {
          sellerCQ.telegramDraft =
            null;

          sellerCQ.telegramDraftStep =
            0;

          await sellerCQ.save();

          await telegramService.sendMessage(
            chatIdCQ,
            '❌ Product creation cancelled.'
          );

          return res.json({
            success: true,
          });
        }

        return res.json({
          success: true,
          ignored: true,
        });
      }

      // ── Normal message updates ─────────────────────────────────────────────

      if (!update.message) {
        return res.json({
          success: true,
          ignored: true,
        });
      }

      const duplicateUpdate =
        await handleTelegramDuplicateUpdate(
          update
        );

      if (duplicateUpdate) {
        return res.json({
          success: true,
          ignored: true,
          duplicate: true,
        });
      }

      const deterministic = await require('./services/telegramSellerController').handleTelegramSellerUpdate(update);
      if (deterministic.handled) return res.json({ success: true, handled: true });

      const message =
        update.message;

      const chatId =
        message.chat?.id;

      const text =
        message.text ||
        message.caption ||
        '';

      if (!chatId) {
        return res.json({
          success: true,
          ignored: true,
        });
      }

      const entities =
        message.entities || [];

      const commandEntity =
        entities.find(
          (item) =>
            item.type ===
            'bot_command'
        );

      const rawCommandText =
        commandEntity &&
        typeof text === 'string'
          ? text.slice(
              commandEntity.offset,
              commandEntity.offset +
                commandEntity.length
            )
          : null;

      const plainCommandText =
        !commandEntity &&
        typeof text === 'string'
          ? normalizeTelegramCommand(
              text
            )
          : null;

      const commandText =
        normalizeTelegramCommand(
          rawCommandText ||
            plainCommandText ||
            text ||
            ''
        );

      if (
        typeof text === 'string' &&
        text.trim().startsWith('/') &&
        !commandText
      ) {
        return res.json({
          success: true,
          ignored: true,
        });
      }

      // ── /start ────────────────────────────────────────────────────────────

      if (commandText === '/start') {
        const rawArgument = String(text || '').trim().split(/\s+/, 2)[1] || '';
        const { linkTelegramSeller, resolveLinkedTelegramSeller } = require('./services/telegramLinkService');
        let seller = null;
        if (rawArgument) {
          const linked = await linkTelegramSeller(rawArgument, message.from, chatId);
          if (linked.reason === 'conflict') {
            await telegramService.sendMessage(chatId, '⚠️ This Telegram account is already connected to a different Koombo seller.\n\nEach Telegram account can only manage one Koombo store. Sign in to that seller, disconnect Telegram there, then connect again.');
            return res.json({ success: true });
          }
          if (linked.reason === 'expired-or-used') {
            await telegramService.sendMessage(chatId, '⌛ That connection link has expired or was already used.\n\nOpen your Koombo seller dashboard and press “Connect Telegram” again for a fresh link.');
            return res.json({ success: true });
          }
          seller = linked.seller || null;
        }
        if (!seller) seller = await resolveLinkedTelegramSeller(message.from?.id, chatId);
        if (!seller) {
          await telegramService.sendMessage(chatId, '👋 Welcome to Koombo Seller AI.\n\nThis Telegram account is not connected to a Koombo store yet. Sign in to your seller dashboard and press “Connect Telegram” to link it — buyer messages will then arrive here.');
          return res.json({ success: true });
        }
        await ensureSellerTelegramSession(seller, String(message.from.id), chatId, 'IDLE', 'start');
        await telegramService.sendMessage(chatId, `🤖 Koombo Seller AI\n\nHello, ${seller.fullName || 'Seller'}. Ask about your products or choose an action below.`, {
          params: { reply_markup: buildSellerTelegramMenu() },
        });
        return res.json({ success: true, connected: true });
      }

      // ── /help ─────────────────────────────────────────────────────────────

      if (commandText === '/help') {
        const helpText = [
          '🤖 Koombo Seller AI',
          '',
          'Ask about your products, stock, and recorded product metrics.',
          '',
          'Available commands:',
          '/start — Open the seller menu',
          '/addproduct — Add a new product',
          '/messages — View and answer buyer messages',
          '/reply — Reply to your latest buyer',
          '/confirm — Confirm a staged listing change',
          '/cancel — Cancel a staged change or listing flow',
          '/help — Show this message',
        ].join('\n');

        await telegramService.sendMessage(
          chatId,
          helpText
        );

        return res.json({
          success: true,
        });
      }

      // ── /list ─────────────────────────────────────────────────────────────

      if (commandText === '/list') {
        let seller =
          await Seller.findOne({
            telegramUserId:
              String(
                message.from?.id
              ),
            telegramConnected: true,
          });

        if (
          !seller &&
          resolveSellerForTelegramChat
        ) {
          seller =
            await resolveSellerForTelegramChat(
              chatId,
              {},
              message.from
            );
        }

        if (!seller) {
          await telegramService.sendMessage(
            chatId,
            'Please connect your Telegram account first from the Koombo seller website.'
          );

          return res.json({
            success: true,
          });
        }

        await telegramService.sendMessage(
          chatId,
          'Use /addproduct or send me a photo or description to start a new Koombo product listing.'
        );

        return res.json({
          success: true,
        });
      }

      // ── /addproduct ──────────────────────────────────────────────────────

      if (
        commandText ===
        '/addproduct'
      ) {
        let sellerAdd =
          await Seller.findOne({
            telegramUserId:
              String(
                message.from?.id
              ),
            telegramConnected: true,
          });

        if (
          !sellerAdd &&
          resolveSellerForTelegramChat
        ) {
          sellerAdd =
            await resolveSellerForTelegramChat(
              chatId,
              {},
              message.from
            );
        }

        if (!sellerAdd) {
          await telegramService.sendMessage(
            chatId,
            'Please connect your Telegram account first from the Koombo seller website.'
          );

          return res.json({
            success: true,
          });
        }

        sellerAdd.telegramDraft =
          {};

        sellerAdd.telegramDraftStep =
          1;

        await sellerAdd.save();

        await telegramService.sendMessage(
          chatId,
          '🛍️ Let’s add a new Koombo product.\n\nStep 1 of 6 — Product name\n\nWhat is the name of the product?\n\nExample:\nNike Air Max 270'
        );

        return res.json({
          success: true,
        });
      }

      // ── /cancel ────────────────────────────────────────────────────────────

      if (commandText === '/confirm') {
        const sellerConfirm = await Seller.findOne({
          telegramUserId: String(message.from?.id),
          telegramConnected: true,
        });
        if (!sellerConfirm) {
          await telegramService.sendMessage(chatId, 'Please link your Koombo seller account first with /start.');
          return res.json({ success: true });
        }
        try {
          const { confirmPendingAction } = require('./services/ai/agentService');
          const result = await confirmPendingAction({
            seller: sellerConfirm,
            telegramUserId: message.from.id,
            telegramChatId: chatId,
          });
          await telegramService.sendMessage(chatId, result.confirmed ? '✅ Confirmed. Your listing change is saved.' : result.message);
        } catch (error) {
          console.error('[agent] confirmed action failed:', error?.stack || error);
          await telegramService.sendMessage(chatId, 'I could not complete that change. Please try again.');
        }
        return res.json({ success: true });
      }

      if (commandText === '/cancel') {
        const sellerForCancel = await Seller.findOne({
          telegramUserId: String(message.from?.id),
          telegramConnected: true,
        });
        if (sellerForCancel) {
          const { cancelPendingAction } = require('./services/ai/agentService');
          await cancelPendingAction({ seller: sellerForCancel, telegramUserId: message.from.id });
        }
        const sellerCancel =
          await Seller.findOne({
            telegramUserId:
              String(
                message.from?.id
              ),
            telegramConnected: true,
          });

        if (sellerCancel) {
          sellerCancel.telegramDraft =
            null;

          sellerCancel.telegramDraftStep =
            0;

          await sellerCancel.save();
        }

        await telegramService.sendMessage(
          chatId,
          '❌ Operation cancelled.'
        );

        return res.json({
          success: true,
        });
      }

      // ── Resolve seller ────────────────────────────────────────────────────

      let seller =
        await Seller.findOne({
          telegramUserId:
            String(
              message.from?.id
            ),
          telegramConnected: true,
        });

      if (
        !seller &&
        resolveSellerForTelegramChat
      ) {
        seller =
          await resolveSellerForTelegramChat(
            chatId,
            {},
            message.from
          );
      }

      if (!seller) {
        await telegramService.sendMessage(
          chatId,
          'Please connect your Telegram account first from the Koombo seller website.'
        );

        return res.json({
          success: true,
        });
      }

      // ── Seller reply to buyer ─────────────────────────────────────────────

      if (
        message.reply_to_message &&
        message.reply_to_message
          .message_id
      ) {
        try {
          const TelegramMessageMapping =
            require(
              './models/TelegramMessageMapping'
            );

          const mapping =
            await TelegramMessageMapping
              .findOne({
                telegramChatId:
                  String(chatId),

                telegramMessageId:
                  Number(
                    message
                      .reply_to_message
                      .message_id
                  ),
              })
              .lean();

          if (mapping) {
            const Conversation =
              require(
                './models/Conversation'
              );

            const conv =
              await Conversation
                .findById(
                  mapping.conversationId
                )
                .lean();

            if (!conv) {
              await telegramService.sendMessage(
                chatId,
                '⚠️ Unable to find the conversation for this reply.'
              );

              return res.json({
                success: true,
              });
            }

            if (
              String(
                conv.sellerId
              ) !==
              String(
                seller._id
              )
            ) {
              await telegramService.sendMessage(
                chatId,
                '⚠️ You are not authorized to reply to this conversation.'
              );

              return res.json({
                success: true,
              });
            }

            const MessageModel =
              require(
                './models/Message'
              );

            await MessageModel.create({
              conversationId:
                conv._id,

              senderType:
                'seller',

              senderId:
                seller._id,

              text:
                sanitizeInput(
                  text || ''
                ),

              channel:
                'telegram',

              externalId:
                String(
                  message.message_id
                ),
            });

            await telegramService.sendMessage(
              chatId,
              '✅ Reply received and saved to the conversation.'
            );

            return res.json({
              success: true,
            });
          }
        } catch (e) {
          console.warn(
            'telegram reply mapping error',
            e &&
              e.message
          );
        }
      }

      // ── Multi-step product listing ────────────────────────────────────────

      if (
        seller.telegramDraftStep &&
        seller.telegramDraftStep > 0
      ) {
        const step =
          Number(
            seller.telegramDraftStep
          ) || 0;

        const draft =
          seller.telegramDraft ||
          {};

        // Step 1
        if (step === 1) {
          const name =
            (text || '').trim();

          if (!name) {
            await telegramService.sendMessage(
              chatId,
              'Please provide a valid product name.'
            );

            return res.json({
              success: true,
            });
          }

          draft.name =
            sanitizeInput(name);

          seller.telegramDraft =
            draft;

          seller.telegramDraftStep =
            2;

          await seller.save();

          await telegramService.sendMessage(
            chatId,
            '✅ Product name saved.\n\nStep 2 of 6 — Price\n\nWhat is the selling price?\n\nExample:\nGH₵850'
          );

          return res.json({
            success: true,
          });
        }

        // Step 2
        if (step === 2) {
          const priceMatch =
            (text || '').match(
              /(\d+(?:\.\d{1,2})?)/
            );

          if (!priceMatch) {
            await telegramService.sendMessage(
              chatId,
              'Please enter a valid price like 850 or 850.00'
            );

            return res.json({
              success: true,
            });
          }

          draft.price =
            Number(
              priceMatch[1]
            );

          seller.telegramDraft =
            draft;

          seller.telegramDraftStep =
            3;

          await seller.save();

          await telegramService.sendMessage(
            chatId,
            '✅ Price saved.\n\nStep 3 of 6 — Stock quantity\n\nHow many units are available?'
          );

          return res.json({
            success: true,
          });
        }

        // Step 3
        if (step === 3) {
          const qty =
            parseInt(
              (text || '').trim(),
              10
            );

          if (
            Number.isNaN(qty) ||
            qty < 0
          ) {
            await telegramService.sendMessage(
              chatId,
              'Please enter a valid stock quantity (whole number).'
            );

            return res.json({
              success: true,
            });
          }

          draft.stock =
            qty;

          seller.telegramDraft =
            draft;

          seller.telegramDraftStep =
            4;

          await seller.save();

          await telegramService.sendMessage(
            chatId,
            '✅ Stock saved.\n\nStep 4 of 6 — Category\n\nWhich category does this belong to? Example: Shoes, Electronics'
          );

          return res.json({
            success: true,
          });
        }

        // Step 4
        if (step === 4) {
          const categoryText =
            (text || '').trim();

          draft.category =
            sanitizeInput(
              categoryText
            ) || 'Other';

          seller.telegramDraft =
            draft;

          seller.telegramDraftStep =
            5;

          await seller.save();

          await telegramService.sendMessage(
            chatId,
            '✅ Category saved.\n\nStep 5 of 6 — Description\n\nAdd a short description for the product.'
          );

          return res.json({
            success: true,
          });
        }

        // Step 5
        if (step === 5) {
          const descr =
            (text || '').trim();

          if (!descr) {
            await telegramService.sendMessage(
              chatId,
              'Please provide a short description.'
            );

            return res.json({
              success: true,
            });
          }

          draft.description =
            sanitizeInput(
              descr
            );

          seller.telegramDraft =
            draft;

          seller.telegramDraftStep =
            6;

          await seller.save();

          await telegramService.sendMessage(
            chatId,
            '✅ Description saved.\n\nStep 6 of 6 — Upload a product photo or video, or send "skip" to continue without media.'
          );

          return res.json({
            success: true,
          });
        }

        // Step 6
        if (step === 6) {
          if (
            Array.isArray(
              message.photo
            ) &&
            message.photo.length
          ) {
            draft.imageFileIds =
              Array.isArray(
                draft.imageFileIds
              )
                ? draft.imageFileIds
                : [];

            for (
              const photo of
                message.photo
            ) {
              if (
                !photo ||
                !photo.file_id
              ) {
                continue;
              }

              if (
                !draft.imageFileIds.includes(
                  photo.file_id
                )
              ) {
                draft.imageFileIds.push(
                  photo.file_id
                );
              }
            }

            draft.photo_file_id =
              draft.imageFileIds[
                draft.imageFileIds.length -
                  1
              ] || null;
          } else if (
            message.video &&
            message.video.file_id
          ) {
            const video =
              message.video;

            draft.video_file_id =
              video.file_id;

            draft.videoFileIds =
              Array.isArray(
                draft.videoFileIds
              )
                ? draft.videoFileIds
                : [];

            if (
              !draft.videoFileIds.includes(
                video.file_id
              )
            ) {
              draft.videoFileIds.push(
                video.file_id
              );
            }
          } else if (
            typeof text === 'string' &&
            text
              .trim()
              .toLowerCase() ===
              'skip'
          ) {
            draft.photo_file_id =
              null;

            draft.video_file_id =
              null;

            draft.imageFileIds =
              [];

            draft.videoFileIds =
              [];
          } else if (
            !message.photo &&
            !message.video
          ) {
            await telegramService.sendMessage(
              chatId,
              'Please upload a product photo or video, or send "skip" to continue without media.'
            );

            return res.json({
              success: true,
            });
          }

          const hasMedia =
            (
              draft.imageFileIds &&
              draft.imageFileIds.length >
                0
            ) ||
            (
              draft.videoFileIds &&
              draft.videoFileIds.length >
                0
            ) ||
            !!draft.photo_file_id ||
            !!draft.video_file_id;

          const mediaStatus =
            hasMedia
              ? 'Includes media'
              : 'No media uploaded';

          const preview =
            `📦 KOOMBO PRODUCT PREVIEW\n\n` +
            `Name: ${draft.name}\n` +
            `Price: GH₵${draft.price}\n` +
            `Stock: ${draft.stock || 0}\n` +
            `Category: ${draft.category || 'Other'}\n` +
            `Description: ${draft.description || ''}\n` +
            `Media: ${mediaStatus}`;

          const replyMarkup = {
            inline_keyboard: [
              [
                {
                  text: '✅ Publish',
                  callback_data:
                    'publish',
                },
                {
                  text: '✏️ Edit',
                  callback_data:
                    'edit',
                },
                {
                  text: '❌ Cancel',
                  callback_data:
                    'cancel',
                },
              ],
            ],
          };

          seller.telegramDraft =
            draft;

          seller.telegramDraftStep =
            6;

          await seller.save();

          await telegramService.sendMessage(
            chatId,
            preview,
            {
              params: {
                reply_markup:
                  replyMarkup,
              },
            }
          );

          return res.json({
            success: true,
          });
        }
      }

      // The AI agent handles ordinary seller questions and product drafts.
      // The explicit /addproduct wizard above retains its established flow.
      const { handleTelegramAgentMessage } = require('./services/ai/telegramAgentAdapter');
      await handleTelegramAgentMessage({ message, update });
      return res.json({ success: true });


    } catch (err) {
      console.error(
        'Telegram webhook error:',
        err &&
          err.stack
          ? err.stack
          : err
      );

      return res.status(500).json({
        success: false,
        error:
          'Unable to process Telegram update',
      });
    }
  }
);

// ── Telegram webhook GET ──────────────────────────────────────────────────────

app.get(
  '/api/telegram/webhook',
  (req, res) => {
    res.json({
      success: true,
      message:
        'Telegram webhook endpoint is reachable',
    });
  }
);

// ── Set webhook ───────────────────────────────────────────────────────────────

app.post(
  '/api/telegram/set-webhook',
  async (req, res) => {
    try {
      const { url } =
        req.body || {};

      if (!url) {
        return res.status(400).json({
          success: false,
          error:
            'Webhook URL is required',
        });
      }

      const secret =
        process.env.TELEGRAM_WEBHOOK_SECRET ||
        process.env.BOT_WEBHOOK_SECRET ||
        process.env.WEBHOOK_SECRET ||
        '';

      const result =
        await telegramService.setWebhook(
          url,
          secret
        );

      return res.json(
        result
      );
    } catch (err) {
      console.error(
        'Set webhook error:',
        err.message
      );

      return res.status(500).json({
        success: false,
        error:
          'Unable to set Telegram webhook',
      });
    }
  }
);

// ── Telegram bot check ────────────────────────────────────────────────────────

app.get(
  '/api/telegram/check-bot',
  async (req, res) => {
    try {
      const info =
        await telegramService.getMe();

      if (!info.ok) {
        return res.status(500).json({
          success: false,
          error: info.error,
        });
      }

      return res.json({
        success: true,
        bot: info.data,
        configuredBotUsername:
          info.configuredBotUsername ||
          null,
      });
    } catch (err) {
      console.error(
        'Check bot error:',
        err &&
          err.stack
          ? err.stack
          : err
      );

      return res.status(500).json({
        success: false,
        error:
          'Unable to check bot',
      });
    }
  }
);

// ── Telegram webhook info ─────────────────────────────────────────────────────

app.get(
  '/api/telegram/webhook-info',
  async (req, res) => {
    try {
      const info =
        await telegramService.getWebhookInfo();

      if (!info.ok) {
        return res.status(500).json({
          success: false,
          error: info.error,
        });
      }

      return res.json({
        success: true,
        data: info.data,
      });
    } catch (err) {
      console.error(
        'Webhook-info error:',
        err &&
          err.stack
          ? err.stack
          : err
      );

      return res.status(500).json({
        success: false,
        error:
          err.message ||
          'Unable to fetch webhook info',
      });
    }
  }
);

// ── Admin-created listing video upload ─────────────────────────────────────────

app.post(
  '/api/listings/:id/video',
  upload.single('video'),
  async (req, res) => {
    try {
      if (!req.file || !req.file.mimetype || !req.file.mimetype.startsWith('video/')) {
        return res.status(400).json({ success: false, error: 'A video file is required' });
      }

      const listing = await Listing.findById(req.params.id);
      if (!listing) {
        return res.status(404).json({ success: false, error: 'Listing not found' });
      }

      const uploaded = await uploadFileToCloudinary(req.file);
      if (!uploaded || !uploaded.secure_url) {
        return res.status(502).json({ success: false, error: 'Video storage upload failed' });
      }

      const videoUrl = uploaded.secure_url;
      listing.videoUrls = Array.isArray(listing.videoUrls) ? listing.videoUrls : [];
      listing.videoUrls.push(videoUrl);
      listing.media = Array.isArray(listing.media) ? listing.media : [];
      listing.media.push({
        type: 'video',
        url: videoUrl,
        secure_url: videoUrl,
        public_id: uploaded.public_id,
        resource_type: 'video',
        format: uploaded.format,
        width: uploaded.width,
        height: uploaded.height,
        duration: uploaded.duration,
        bytes: uploaded.bytes,
        uploadedAt: new Date()
      });
      await listing.save();

      return res.json({ success: true, data: listing, videoUrl, message: 'Video uploaded and attached to listing' });
    } catch (err) {
      console.error('Admin listing video upload failed:', err);
      return res.status(500).json({ success: false, error: err.message || 'Unable to upload listing video' });
    }
  }
);

// The customer web app calls these resources "products", while the database
// and existing admin API call them "listings". Rewrite the aliases before the
// listing handlers so both names reach the same catalog implementation.
app.get('/api/products', (req, res, next) => {
  req.url = `/api/listings${req.url.slice('/api/products'.length)}`;
  next();
});

app.get('/api/public/products', (req, res, next) => {
  req.url = `/api/public/listings${req.url.slice('/api/public/products'.length)}`;
  next();
});

// ── Public listings ───────────────────────────────────────────────────────────

app.get(
  '/api/public/listings',
  async (req, res) => {
    try {
      const category = String(req.query.category || '').trim();
      const search = String(req.query.search || '').trim().slice(0, 80);
      const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 60);

      // The catalog shows every listing that has been approved, including the
      // ones approved through the status endpoint (which does not set isActive).
      const filter = { status: { $in: ['active', 'approved'] } };
      if (category && category.toLowerCase() !== 'all') filter.category = category;
      if (search) {
        const safe = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.$or = [
          { title: { $regex: safe, $options: 'i' } },
          { description: { $regex: safe, $options: 'i' } },
          { businessName: { $regex: safe, $options: 'i' } },
          { sellerName: { $regex: safe, $options: 'i' } },
        ];
      }

      const listings =
        await Listing.find(filter)
          .sort({
            approvedAt: -1,
            createdAt: -1,
          })
          .limit(limit);

      return res.json({
        success: true,
        data: listings.map((listing) => {
          const item = listing.toObject();
          return { ...item, videoUrl: item.videoUrl || item.videoUrls?.[0] || item.video || null };
        }),
      });
    } catch (err) {
      return res.status(500).json({
        error:
          'Unable to fetch listings',
      });
    }
  }
);

app.get('/api/home/featured', async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 12, 1), 50);
    const listings = await Listing.find({ status: 'active', isActive: true })
      .sort({ views: -1, sales: -1, createdAt: -1 })
      .limit(limit);
    return res.json({ success: true, data: listings });
  } catch (err) {
    console.error('Error fetching featured listings:', err);
    return res.status(500).json({ success: false, error: 'Unable to fetch featured products' });
  }
});

// ── All listings ──────────────────────────────────────────────────────────────

app.get(
  '/api/listings',
  async (req, res) => {
    try {
      const {
        status,
        limit = 100,
        page = 1,
        sellerId,
      } = req.query;

      // Seller filtered queries include pending/private listings, so they must
      // be limited to the authenticated owner of the seller account.
      if (sellerId) {
        const sellerAuth = require('./routes/seller-auth');
        const authSeller = await sellerAuth.authenticate(req);
        if (authSeller) {
          req.seller = authSeller;
          if (String(req.seller._id) !== String(sellerId)) {
            return res.status(403).json({ success: false, error: 'You cannot access these seller listings.' });
          }
        }
      }

      const safeLimit = Math.min(
        Math.max(
          Number(limit) || 100,
          1
        ),
        200
      );

      const safePage =
        Math.max(
          Number(page) || 1,
          1
        );

      const query = sellerId
        ? {
            ...buildListingQuery({ status }),
            // Match older listings that predate sellerId persistence by their
            // verified seller email, while keeping the query scoped to owner.
            $and: [
              {
                $or: [
                  { sellerId: req.seller._id },
                  { sellerEmail: req.seller.email },
                ],
              },
            ],
          }
        : buildListingQuery({ status });

      const skip =
        (safePage - 1) *
        safeLimit;

      const [
        listings,
        total,
      ] =
        await Promise.all([
          Listing.find(query)
            .sort({
              createdAt: -1,
            })
            .skip(skip)
            .limit(safeLimit),

          Listing.countDocuments(
            query
          ),
        ]);

      return res.json({
        success: true,
        data: listings,
        total,
        page: safePage,
        pages:
          Math.ceil(
            total /
              safeLimit
          ),
      });
    } catch (err) {
      console.error(
        'Error fetching listings:',
        err
      );

      return res.status(500).json({
        error:
          'Unable to fetch listings',
      });
    }
  }
);

// ── Pending listings ──────────────────────────────────────────────────────────

app.get(
  '/api/listings/pending',
  async (req, res) => {
    try {
      const listings =
        await Listing.find({
          status: {
            $in: [
              'pending',
              'pending_review',
            ],
          },
        }).sort({
          createdAt: -1,
        });

      return res.json({
        success: true,
        data: listings,
        count: listings.length,
      });
    } catch (err) {
      return res.status(500).json({
        error:
          'Unable to fetch pending listings',
      });
    }
  }
);

// ── Pending count ─────────────────────────────────────────────────────────────

app.get(
  '/api/listings/pending/count',
  async (req, res) => {
    try {
      const count =
        await Listing.countDocuments({
          status: {
            $in: [
              'pending',
              'pending_review',
            ],
          },
        });

      return res.json({
        success: true,
        count,
      });
    } catch (err) {
      return res.status(500).json({
        error:
          'Unable to count pending listings',
        count: 0,
      });
    }
  }
);

// ── Single listing ────────────────────────────────────────────────────────────

app.get(
  '/api/listings/:id',
  async (req, res) => {
    try {
      const listing =
        await Listing.findById(
          req.params.id
        );

      if (!listing) {
        return res.status(404).json({
          error:
            'Listing not found',
        });
      }

      return res.json({
        success: true,
        data: listing,
      });
    } catch (err) {
      return res.status(500).json({
        error:
          'Unable to fetch listing',
      });
    }
  }
);

// ── Create listing ────────────────────────────────────────────────────────────

app.post(
  '/api/listings',
  upload.array('files', 10),
  async (req, res) => {
    try {
      const body =
        req.body || {};
      if (body.sellerId) {
        const sellerAuth = require('./routes/seller-auth');
        const authSeller = await sellerAuth.authenticate(req);
        if (authSeller) {
          req.seller = authSeller;
          if (String(req.seller._id) !== String(body.sellerId)) {
            return res.status(403).json({ success: false, error: 'You cannot create listings for this seller.' });
          }
        }
      }
      const uploadedFiles = Array.isArray(req.files) ? req.files : [];

      const uploadedMedia = [];

      for (const file of uploadedFiles) {
        try {
          const uploaded = await uploadFileToCloudinary(file);
          if (uploaded) {
            uploadedMedia.push(uploaded);
          }
        } catch (error) {
          console.error('❌ Cloudinary upload failed for listing media:', error);
        }
      }

      if (!body.sellerName) {
        return res.status(400).json({
          error:
            'Seller name required',
        });
      }

      if (!body.sellerEmail) {
        return res.status(400).json({
          error:
            'Email required',
        });
      }

      if (
        !validateEmail(
          body.sellerEmail
        )
      ) {
        return res.status(400).json({
          error:
            'Invalid email',
        });
      }

      if (!body.title) {
        return res.status(400).json({
          error:
            'Title required',
        });
      }

      // A description is strongly encouraged but not mandatory: a listing that
      // is otherwise complete should not be blocked. The API fills a short
      // placeholder so buyers never see an empty product page.
      if (!String(body.description || '').trim()) {
        body.description =
          `${String(body.title || 'Product').trim()} from ${String(body.sellerName || 'this Koombo seller').trim()}. Message the seller for more details.`;
      }

      if (
        !body.price ||
        Number(body.price) <= 0
      ) {
        return res.status(400).json({
          error:
            'Valid price required',
        });
      }

      if (!body.category) {
        return res.status(400).json({
          error:
            'Category required',
        });
      }

      const explicitImageUrls = parseMediaInputList(body.imageUrls);
      const explicitVideoUrls = parseMediaInputList(body.videoUrls);
      const mediaArray = sanitizeMediaArray([
        ...uploadedMedia,
        ...sanitizeMediaArray(body.media),
      ]);

      const mediaImageUrls = [
        ...explicitImageUrls,
        ...mediaArray
          .filter((m) => m.resource_type === 'image')
          .map((m) => m.secure_url || m.url),
      ].filter(Boolean);

      const mediaVideoUrls = [
        ...explicitVideoUrls,
        ...mediaArray
          .filter((m) => m.resource_type === 'video')
          .map((m) => m.secure_url || m.url),
      ].filter(Boolean);

      const listingData = {
        sellerName:
          sanitizeInput(
            body.sellerName
          ),

        sellerEmail:
          body.sellerEmail
            .toLowerCase()
            .trim(),

        ...(req.seller ? { sellerId: req.seller._id } : {}),

        sellerPhone:
          body.sellerPhone
            ? sanitizeInput(
                body.sellerPhone
              )
            : undefined,

        businessName:
          body.businessName
            ? sanitizeInput(
                body.businessName
              )
            : undefined,

        location:
          body.location
            ? sanitizeInput(
                body.location
              )
            : undefined,

        userType:
          body.userType ===
          'vendor'
            ? 'vendor'
            : 'student',

        title:
          sanitizeInput(
            body.title
          ),

        description:
          sanitizeInput(
            body.description
          ),

        category:
          normalizeCategory(
            body.category
          ),

        brand:
          body.brand
            ? sanitizeInput(
                body.brand
              )
            : undefined,

        condition:
          body.condition ||
          'Good',

        conditionNotes:
          body.conditionNotes
            ? sanitizeInput(
                body.conditionNotes
              )
            : undefined,

        price:
          Number(body.price),

        discount:
          body.discount
            ? Math.min(
                Math.max(
                  Number(
                    body.discount
                  ),
                  0
                ),
                100
              )
            : 0,

        edition:
          body.edition
            ? sanitizeInput(
                body.edition
              )
            : undefined,

        deliveryType:
          body.deliveryType ===
          'unimart'
            ? 'unimart'
            : 'self',

        paymentMethod:
          body.paymentMethod ||
          'mtn',

        paymentNumber:
          body.paymentNumber
            ? sanitizeInput(
                body.paymentNumber
              )
            : undefined,

        tags:
          Array.isArray(
            body.tags
          )
            ? body.tags
                .slice(0, 12)
            : [],

        imageUrls:
          Array.isArray(
            body.imageUrls
          ) &&
          body.imageUrls.length
            ? body.imageUrls
                .slice(0, 5)
            : mediaImageUrls.slice(
                0,
                5
              ),

        videoUrls:
          Array.isArray(
            body.videoUrls
          ) &&
          body.videoUrls.length
            ? body.videoUrls
                .slice(0, 3)
            : mediaVideoUrls.slice(
                0,
                3
              ),

        media: mediaArray,

        confidence:
          body.confidence ||
          null,

        status:
          'pending',

        isActive:
          false,

        views:
          0,

        sales:
          0,
      };

      const listing =
        new Listing(
          listingData
        );

      await listing.save();

      console.log(
        `✅ Listing created: ${listing.title} (ID: ${listing._id})`
      );

      sendWebhookNotification(
        listingData,
        {
          sellerName:
            listingData.sellerName,

          sellerEmail:
            listingData.sellerEmail,

          sellerPhone:
            listingData.sellerPhone,

          userType:
            listingData.userType,

          location:
            listingData.location,
        }
      ).catch(
        (err) =>
          console.error(
            'Webhook error (non-blocking):',
            err
          )
      );

      return res.status(201).json({
        success: true,
        data: listing,
        listingId: String(listing._id),
        status: listing.status || 'pending',
        message:
          'Listing created successfully',
      });
    } catch (err) {
      console.error(
        '❌ Error creating listing:',
        err
      );

      return res.status(500).json({
        success: false,
        error:
          err.message ||
          'Unable to create listing',
      });
    }
  }
);

// ── Buyer sends message to seller ─────────────────────────────────────────────

const sellerMessageLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: { success: false, error: 'Too many messages. Slow down and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

app.get('/api/conversations/:id/messages', async (req, res) => {
  try {
    const buyerId = String(req.query.buyerId || '');
    const result = await MessageRoutingService.getBuyerConversationMessages(
      buyerId,
      req.params.id,
      { limit: req.query.limit }
    );
    if (!result) return res.status(404).json({ success: false, error: 'Conversation not found' });
    return res.json({
      success: true,
      conversationId: String(result.conversation._id),
      messages: result.messages.map((message) => ({
        senderType: message.senderType,
        text: message.text,
        attachments: message.attachments || [],
        createdAt: message.createdAt,
        readAt: message.readAt,
      })),
    });
  } catch (error) {
    console.error('[messaging] buyer conversation lookup failed:', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to load messages' });
  }
});

// ── Seller inbox (dashboard): same conversations that land in Telegram ───────
// A seller signs in with their seller JWT. All queries are scoped to
// req.seller so a seller can only ever read or answer their own
// conversations — this is the web fallback for missed Telegram messages.

app.get('/api/sellers/conversations', async (req, res) => {
  try {
    const sellerAuth = require('./routes/seller-auth');
    const authSeller = await sellerAuth.authenticate(req);
    if (!authSeller) return res.status(401).json({ success: false, error: 'Seller sign-in required.' });
    const items = await MessageRoutingService.getSellerConversations(authSeller._id, { limit: req.query.limit });
    return res.json({
      success: true,
      data: items.map((item) => ({
        conversation: {
          _id: String(item.conversation._id),
          buyerId: String(item.conversation.buyerId),
          sellerId: String(item.conversation.sellerId),
          listingId: String(item.conversation.listingId),
          status: item.conversation.status,
          lastMessage: item.conversation.lastMessage,
          lastMessageAt: item.conversation.lastMessageAt,
        },
        listingTitle: item.listingTitle,
        lastMessage: item.lastMessage ? {
          senderType: item.lastMessage.senderType,
          text: item.lastMessage.text,
          createdAt: item.lastMessage.createdAt,
        } : null,
      })),
    });
  } catch (error) {
    console.error('[messaging] seller inbox failed:', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to load buyer messages.' });
  }
});

app.get('/api/sellers/conversations/:id/messages', async (req, res) => {
  try {
    const sellerAuth = require('./routes/seller-auth');
    const authSeller = await sellerAuth.authenticate(req);
    if (!authSeller) return res.status(401).json({ success: false, error: 'Seller sign-in required.' });
    const conversation = await MessageRoutingService.getConversation(authSeller._id, req.params.id);
    if (!conversation) return res.status(404).json({ success: false, error: 'Conversation not found.' });
    const { Message } = { Message: require('./models/Message') };
    const messages = await Message.find({ conversationId: conversation._id })
      .sort({ createdAt: 1 })
      .limit(Math.min(100, Math.max(1, Number(req.query.limit) || 50)))
      .lean();
    return res.json({
      success: true,
      conversation: { _id: String(conversation._id), listingId: String(conversation.listingId) },
      messages: messages.map((message) => ({
        senderType: message.senderType,
        text: message.text,
        attachments: message.attachments || [],
        createdAt: message.createdAt,
        readAt: message.readAt,
      })),
    });
  } catch (error) {
    console.error('[messaging] seller conversation lookup failed:', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to load conversation.' });
  }
});

app.post(
  '/api/sellers/conversations/:id/reply',
  sellerMessageLimiter,
  async (req, res) => {
    try {
      const sellerAuth = require('./routes/seller-auth');
      const authSeller = await sellerAuth.authenticate(req);
      if (!authSeller) return res.status(401).json({ success: false, error: 'Seller sign-in required.' });
      const text = String(req.body?.text || '').trim().slice(0, 5000);
      if (!text) return res.status(400).json({ success: false, error: 'Reply text is required.' });
      // replyToBuyer re-checks ownership (getConversation filters by seller)
      // and emits the same socket events as a Telegram reply, so buyers get
      // the answer identically from either channel.
      const { message } = await MessageRoutingService.replyToBuyer(authSeller._id, req.params.id, text);
      return res.status(201).json({
        success: true,
        message: {
          senderType: message.senderType,
          text: message.text,
          createdAt: message.createdAt,
        },
      });
    } catch (error) {
      const status = /not found|not owned/i.test(String(error?.message || '')) ? 404 : 500;
      return res.status(status).json({ success: false, error: error?.message || 'Unable to send reply.' });
    }
  }
);

app.post(
  '/api/listings/:id/message',
  sellerMessageLimiter,
  async (req, res) => {
    try {
      const listingId =
        req.params.id;

      const {
        buyerId,
        text,
        attachments,
        buyerName,
      } =
        req.body || {};

      if (!buyerId || !text) {
        return res.status(400).json({
          success: false,
          error:
            'buyerId and text are required',
        });
      }

      const {
        conversation,
        message,
      } =
        await MessageRoutingService.saveBuyerMessage(
          {
            buyerId,
            listingId,

            text:
              String(text)
                .slice(0, 5000),

            attachments:
              Array.isArray(
                attachments
              )
                ? attachments
                    .slice(0, 5)
                : [],
            buyerName,
          }
        );

      const delivery =
        await MessageRoutingService.deliverToSeller(
          {
            conversation,
            message,
            buyerName,
          }
        );

      return res.status(201).json({
        success: true,
        conversationId:
          conversation._id,
        messageId:
          message._id,
        delivery,
      });
    } catch (err) {
      console.error(
        'Error in buyer->seller message endpoint:',
        err &&
          err.message
      );

      return res.status(500).json({
        success: false,
        error:
          err.message ||
          'Unable to send message',
      });
    }
  }
);

// ── Approve listing (admin only) ──────────────────────────────────────────────

const { requireAdmin: requireAdminAuth, requireAdminOrSellerOwner } = require('./routes/hero');

app.patch(
  '/api/listings/:id/approve',
  requireAdminAuth,
  async (req, res) => {
    try {
      const listing =
        await Listing.findByIdAndUpdate(
          req.params.id,

          {
            status: 'active',
            isActive: true,
            approvedAt:
              new Date(),
          },

          {
            new: true,
          }
        );

      if (!listing) {
        return res.status(404).json({
          error:
            'Listing not found',
        });
      }

      console.log(
        `✅ Listing approved: ${listing.title}`
      );

      return res.json({
        success: true,
        data: listing,
      });
    } catch (err) {
      return res.status(500).json({
        error:
          'Unable to approve listing',
      });
    }
  }
);

// ── Reject listing (admin only) ───────────────────────────────────────────────

app.patch(
  '/api/listings/:id/reject',
  requireAdminAuth,
  async (req, res) => {
    try {
      const {
        reason,
      } =
        req.body || {};

      const listing =
        await Listing.findByIdAndUpdate(
          req.params.id,

          {
            status: 'rejected',
            isActive: false,
            rejectedAt:
              new Date(),

            rejectionReason:
              reason || '',
          },

          {
            new: true,
          }
        );

      if (!listing) {
        return res.status(404).json({
          error:
            'Listing not found',
        });
      }

      console.log(
        `🚫 Listing rejected: ${listing.title}`
      );

      return res.json({
        success: true,
        data: listing,
      });
    } catch (err) {
      return res.status(500).json({
        error:
          'Unable to reject listing',
      });
    }
  }
);

// ── Admin listing edits (admin only; sellers use /api/sellers dashboard) ──────

app.patch(
  '/api/listings/:id',
  requireAdminAuth,
  async (req, res) => {
    try {
      const editableFields = ['title', 'description', 'price', 'category', 'condition', 'location', 'stock'];
      const updates = {};
      for (const field of editableFields) {
        if (req.body && Object.prototype.hasOwnProperty.call(req.body, field)) {
          updates[field] = req.body[field];
        }
      }

      if (!Object.keys(updates).length) {
        return res.status(400).json({ success: false, error: 'No editable listing fields were provided' });
      }

      const listing = await Listing.findByIdAndUpdate(
        req.params.id,
        { $set: updates },
        { new: true, runValidators: true }
      );
      if (!listing) {
        return res.status(404).json({ success: false, error: 'Listing not found' });
      }
      return res.json({ success: true, data: listing });
    } catch (err) {
      console.error('Admin listing edit failed:', err);
      return res.status(400).json({ success: false, error: err.message || 'Unable to update listing' });
    }
  }
);

// ── Generic status update (admin only; sellers change stock/price via dashboard)

app.patch(
  '/api/listings/:id/status',
  requireAdminAuth,
  async (req, res) => {
    try {
      const {
        status,
      } =
        req.body || {};

      const validStatus = [
        'pending',
        'active',
        'sold',
        'archived',
        'rejected',
      ];

      if (
        !validStatus.includes(
          status
        )
      ) {
        return res.status(400).json({
          error:
            'Invalid status',
        });
      }

      let listing;
      if (status === 'sold') {
        listing = await Listing.findById(req.params.id);
        if (listing && listing.status !== 'sold') await listing.markAsSold();
      } else {
        const statusUpdate = {
          status,
          isActive: status === 'active',
        };
        if (status === 'active') statusUpdate.approvedAt = new Date();
        listing = await Listing.findByIdAndUpdate(req.params.id, statusUpdate, { new: true });
      }

      if (!listing) {
        return res.status(404).json({
          error:
            'Listing not found',
        });
      }

      return res.json({
        success: true,
        data: listing,
      });
    } catch (err) {
      return res.status(500).json({
        error:
          'Unable to update listing',
      });
    }
  }
);

// ── Delete listing (admin only, or the owning seller) ─────────────────────────

app.delete(
  '/api/listings/:id',
  requireAdminOrSellerOwner,
  async (req, res) => {
    try {
      const listing = await Listing.findById(req.params.id);
      if (!listing) {
        return res.status(404).json({
          error:
            'Listing not found',
        });
      }
      if (req.sellerId && String(listing.sellerId) !== String(req.sellerId)) {
        return res.status(403).json({ success: false, error: 'You can only delete your own listings.' });
      }
      await Listing.deleteOne({ _id: listing._id });

      return res.json({
        success: true,
        message:
          'Listing deleted',
      });
    } catch (err) {
      return res.status(500).json({
        error:
          'Unable to delete listing',
      });
    }
  }
);

// ── Dashboard KPI ─────────────────────────────────────────────────────────────

app.get(
  '/api/dashboard/kpi',
  async (req, res) => {
    try {
      const [
        total,
        pending,
        active,
        sold,
        rejected,
        totalSellers,
        totalBuyers,
        topCategories,
        recentActivity,
        totalRevenue,
      ] =
        await Promise.all([
          Listing.countDocuments(),

          Listing.countDocuments({
            status: 'pending',
          }),

          Listing.countDocuments({
            status: 'active',
          }),

          Listing.countDocuments({
            status: 'sold',
          }),

          Listing.countDocuments({
            status: 'rejected',
          }),

          Seller.countDocuments(),

          Conversation.distinct('buyerId').then((ids) => ids.filter(Boolean).length),

          Listing.aggregate([
            {
              $group: {
                _id: '$category',
                count: {
                  $sum: 1,
                },
              },
            },

            {
              $sort: {
                count: -1,
              },
            },

            {
              $limit: 5,
            },
          ]),

          Listing.find()
            .sort({
              createdAt: -1,
            })
            .limit(8)
            .select(
              'title sellerName sellerEmail status price category imageUrls videoUrls media createdAt'
            ),

          Listing.aggregate([
            {
              $match: {
                status: 'sold',
              },
            },
            {
              $group: {
                _id: null,
                total: {
                  $sum: '$price',
                },
              },
            },
          ]),
        ]);

      const sevenDaysAgo =
        new Date(
          Date.now() -
            7 *
              24 *
              60 *
              60 *
              1000
        );

      const recentListings =
        await Listing.aggregate([
          {
            $match: {
              createdAt: {
                $gte:
                  sevenDaysAgo,
              },
            },
          },

          {
            $group: {
              _id: {
                $dateToString: {
                  format:
                    '%Y-%m-%d',

                  date:
                    '$createdAt',
                },
              },

              count: {
                $sum: 1,
              },
            },
          },

          {
            $sort: {
              _id: 1,
            },
          },
        ]);

      return res.json({
        success: true,

        data: {
          totalListings:
            total,

          totalRevenue:
            totalRevenue[0]?.total || 0,

          totalSales:
            sold,

          totalSellers,

          totalBuyers,

          pendingListings:
            pending,

          activeListings:
            active,

          soldListings:
            sold,

          rejectedListings:
            rejected,

          topCategories,

          recentListings,

          recentActivity,
        },
      });
    } catch (err) {
      console.error(
        'KPI error:',
        err
      );

      return res.status(500).json({
        success: true,

        data: {
          totalListings: 0,
          pendingListings: 0,
          activeListings: 0,
          soldListings: 0,
          rejectedListings: 0,
          topCategories: [],
          recentListings: [],
          recentActivity: [],
        },
      });
    }
  }
);

// ── Notifications ─────────────────────────────────────────────────────────────

app.get(
  '/api/notifications',
  async (req, res) => {
    try {
      const recent =
        await Listing.find()
          .sort({
            createdAt: -1,
          })
          .limit(20)
          .select(
            'title sellerName sellerEmail status price category createdAt'
          );

      const notifications =
        recent.map(
          (listing) => {
            const minutesAgo =
              Math.floor(
                (
                  Date.now() -
                  new Date(
                    listing.createdAt
                  ).getTime()
                ) /
                  60000
              );

            const timeStr =
              minutesAgo < 1
                ? 'Just now'
                : minutesAgo < 60
                  ? `${minutesAgo}m ago`
                  : minutesAgo < 1440
                    ? `${Math.floor(
                        minutesAgo /
                          60
                      )}h ago`
                    : `${Math.floor(
                        minutesAgo /
                          1440
                      )}d ago`;

            let type =
              'order';

            let message =
              '';

            if (
              listing.status ===
              'pending'
            ) {
              type =
                'order';

              message =
                `New listing submitted: "${listing.title}" by ${listing.sellerName} — GH₵${listing.price}`;
            } else if (
              listing.status ===
              'active'
            ) {
              type =
                'product';

              message =
                `Listing approved and live: "${listing.title}" in ${listing.category}`;
            } else if (
              listing.status ===
              'sold'
            ) {
              type =
                'order';

              message =
                `Sold! "${listing.title}" by ${listing.sellerName}`;
            } else if (
              listing.status ===
              'rejected'
            ) {
              type =
                'product';

              message =
                `Listing rejected: "${listing.title}" by ${listing.sellerName}`;
            }

            return {
              id:
                listing._id.toString(),

              type,

              message,

              time:
                timeStr,

              read:
                listing.status !==
                'pending',

              listing: {
                id:
                  listing._id.toString(),

                title:
                  listing.title,

                price:
                  listing.price,

                category:
                  listing.category,
              },
            };
          }
        );

      return res.json({
        success: true,
        data:
          notifications,
      });
    } catch (err) {
      console.error(
        'Notifications error:',
        err
      );

      return res.status(500).json({
        error:
          'Unable to fetch notifications',
      });
    }
  }
);

app.patch(
  '/api/notifications/:id/read',
  async (req, res) => {
    return res.json({
      success: true,
    });
  }
);

// ── Shuri AI route ─────────────────────────────────────────────────────────────
app.post('/api/shuri', async (req, res) => {
  try {
    const { generateShuriReply, buildCatalogFallback } = require('./services/shuriService');
    const result = await generateShuriReply({
      userMessage: req.body?.userMessage,
      history: req.body?.history,
      customerId: req.body?.customerId || null,
      authorized: Boolean(req.body?.authorized),
      sessionId: String(req.body?.sessionId || 'anonymous').slice(0, 120),
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Shuri could not answer right now.';
    console.error('[Shuri] response generation failed:', message);
    try {
      const fallback = await buildCatalogFallback(req.body?.userMessage || '');
      return res.json({ success: true, ...fallback, degraded: true });
    } catch {
      return res.status(503).json({
        success: false,
        error: 'Shuri is temporarily unavailable. Please try again shortly, or browse live products and sellers on Koombo.',
      });
    }
  }
});

// ── Error handlers ────────────────────────────────────────────────────────────

app.use(
  (req, res) => {
    return res.status(404).json({
      error:
        'Resource not found',
    });
  }
);

app.use(
  (
    err,
    req,
    res,
    next
  ) => {
    console.error(
      'Server error:',
      err &&
        err.stack
        ? err.stack
        : err
    );

    return res.status(500).json({
      error:
        err.message ||
        'An unexpected error occurred',
    });
  }
);

// ── Telegram startup ──────────────────────────────────────────────────────────

async function startTelegramPollerOnce() {
  if (telegramPollerStarted) {
    console.warn(
      '⚠️ Telegram poller already started in this process. Skipping duplicate start.'
    );

    return false;
  }

  const pollerSetting = String(process.env.TELEGRAM_USE_POLLER || '').trim().toLowerCase();
  const pollerEnabled = pollerSetting === 'true';
  const webhookConfigured = Boolean(String(process.env.TELEGRAM_WEBHOOK_URL || '').trim());
  const pythonWebhookEnabled =
    String(process.env.PYTHON_TELEGRAM_BOT_WEBHOOK || '').trim().toLowerCase() === 'true';

  if (pythonWebhookEnabled) {
    console.log('ℹ️ Node Telegram poller disabled; the Python webhook owns Telegram updates.');
    return false;
  }

  if (!pollerEnabled && webhookConfigured) {
    console.log('ℹ️ Telegram webhook is configured; polling remains disabled.');
    return false;
  }

  if (!pollerEnabled && !webhookConfigured) {
    console.log('ℹ️ No Telegram webhook configured. Defaulting to polling so Telegram updates are still received.');
  }

  if (
    mongoose.connection.readyState !==
    1
  ) {
    console.error(
      '❌ Telegram poller NOT started because MongoDB is not connected.'
    );

    return false;
  }

  const botToken =
    process.env.TELEGRAM_BOT_TOKEN ||
    process.env.BOT_TOKEN;

  if (!botToken) {
    console.error(
      '❌ Telegram poller NOT started because TELEGRAM_BOT_TOKEN/BOT_TOKEN is missing.'
    );

    return false;
  }

  try {
    console.log('');
    console.log(
      '────────────────────────────────────────'
    );
    console.log(
      '🤖 KOOMBO TELEGRAM BOT'
    );
    console.log(
      '────────────────────────────────────────'
    );
    console.log(
      'Mode: POLLING'
    );
    console.log(
      'Token configured: true'
    );
    console.log(
      'MongoDB connected: true'
    );
    console.log(
      '🔐 Acquiring Telegram poller lock...'
    );

    /*
     * startPolling() is now called ONLY here.
     *
     * telegramPoller.js must not automatically
     * invoke startPolling() during require/import.
     */
    // startPolling owns a long-running getUpdates loop, so do not await its
    // promise during HTTP startup. Track it immediately and handle only its
    // eventual failure/exit asynchronously; otherwise health stays false and
    // the retry timer repeatedly attempts to start a poller that is active.
    const pollerPromise = startPolling();
    telegramPollerStarted = true;

    pollerPromise
      .then((result) => {
        telegramPollerStarted = false;
        if (result === false) {
          console.error('❌ Telegram poller did not start; check the ownership lock and Telegram API status.');
          scheduleTelegramPollerRetry();
        } else if (!shuttingDown) {
          console.error('⚠️ Telegram polling stopped. Check the preceding Telegram poller logs.');
        }
      })
      .catch((err) => {
        telegramPollerStarted = false;
        console.error('❌ Telegram poller failed:', err?.stack || err);
        scheduleTelegramPollerRetry();
      });

    console.log('✅ Telegram poller startup requested.');

    console.log(
      '────────────────────────────────────────'
    );
    console.log('');

    return true;
  } catch (err) {
    telegramPollerStarted =
      false;

    console.error(
      '❌ Telegram poller failed to start:',
      err &&
        err.stack
        ? err.stack
        : err
    );

    console.error(
      '⚠️ The HTTP API will continue running, but Telegram polling is unavailable.'
    );

    scheduleTelegramPollerRetry();

    return false;
  }
}

function scheduleTelegramPollerRetry() {
  if (shuttingDown || telegramPollerRetryTimer) return;

  telegramPollerRetryTimer = setTimeout(async () => {
    telegramPollerRetryTimer = null;
    if (shuttingDown || telegramPollerStarted) return;
    console.log('[telegramPoller] Retrying poller startup after previous lock/start failure.');
    await startTelegramPollerOnce();
  }, 20000);

  telegramPollerRetryTimer.unref?.();
}

async function configureNodeTelegramWebhook() {
  const pythonWebhookEnabled =
    String(process.env.PYTHON_TELEGRAM_BOT_WEBHOOK || '').trim().toLowerCase() === 'true';
  const pollerSetting = String(process.env.TELEGRAM_USE_POLLER || '').trim().toLowerCase();
  const pollerEnabled = pollerSetting === 'true';

  if (pythonWebhookEnabled || pollerEnabled) return false;

  const webhookUrl = String(process.env.TELEGRAM_WEBHOOK_URL || '').trim();
  if (!webhookUrl) {
    console.warn('⚠️ Telegram webhook mode selected, but TELEGRAM_WEBHOOK_URL is unset; updates will not arrive until a webhook is configured.');
    return false;
  }

  const secret =
    process.env.TELEGRAM_WEBHOOK_SECRET ||
    process.env.BOT_WEBHOOK_SECRET ||
    process.env.WEBHOOK_SECRET ||
    '';

  if (!secret) {
    console.error('[telegramWebhook] TELEGRAM_WEBHOOK_SECRET is required to configure webhook mode.');
    return false;
  }

  const result = await telegramService.setWebhook(webhookUrl, secret);
  if (!result?.success) {
    console.error('[telegramWebhook] Failed to configure webhook:', result?.error || 'unknown error');
    return false;
  }

  console.log('[telegramWebhook] Node webhook configured:', webhookUrl);
  return true;
}

// ── Server startup ────────────────────────────────────────────────────────────

async function startServer() {
  try {
    console.log('');
    console.log(
      '════════════════════════════════════════════════════'
    );
    console.log(
      '🚀 KOOMBO BACKEND STARTING'
    );
    console.log(
      '════════════════════════════════════════════════════'
    );

    console.log(
      `📍 Environment: ${
        process.env.NODE_ENV ||
        'development'
      }`
    );

    console.log(
      `🌐 Port: ${PORT}`
    );

    // Keep HTTP and Socket.IO available when MongoDB is temporarily offline.
    // Database-backed handlers will return their normal errors, while health
    // checks and socket clients can still connect. Telegram remains gated on
    // a successful database connection below.
    let databaseConnected = mongoose.connection.readyState === 1;
    if (!databaseConnected) {
      try {
        await connectDatabase();
        databaseConnected = true;
      } catch (err) {
        console.warn('⚠️ Starting HTTP and Socket.IO without MongoDB:', err.message);
      }
    }

    // Serve HTTP and Socket.IO from the same local port. The frontend opens
    // /socket.io on this origin when running against the local API.
    serverInstance = http.createServer(app);
    serverInstance.on('error', async (err) => {
      if (isPortConflictError(err)) {
        console.error('❌ Server startup failed because the API port is already occupied.');
        try {
          await shutdownPoller('PORT_IN_USE');
        } catch {
          // no-op; shutdown is best-effort during startup failure
        }
        handlePortConflict(err);
        return;
      }

      console.error('❌ HTTP server error:', err && err.stack ? err.stack : err);
      process.exit(1);
    });

    socketServer = new SocketIOServer(serverInstance, {
      cors: {
        origin: uniqueAllowedOrigins,
        credentials: true,
        methods: ['GET', 'POST'],
      },
    });

    global.__koomboSocketServer = socketServer;

    socketServer.on('connection', (socket) => {
      const requestedUserId = socket.handshake.auth?.userId;
      const userId = typeof requestedUserId === 'string' && requestedUserId.trim()
        ? requestedUserId.trim().slice(0, 120)
        : `anon-${Date.now()}`;
      socket.data.userId = userId;
      socket.data.authenticated = false;

      socket.on('health:ping', () => {
        socket.emit('health:pong', {
          timestamp: new Date().toISOString(),
          socketId: socket.id,
          userId: socket.data.userId,
          authenticated: socket.data.authenticated,
        });
      });

      socket.on('conversation:join', ({ userId: targetUserId, conversationId } = {}) => {
        if (typeof targetUserId === 'string' && targetUserId.trim()) {
          socket.join(`buyer:${targetUserId.trim()}`);
          socket.join(`seller:${targetUserId.trim()}`);
        }
        if (conversationId) {
          socket.join(`conversation:${String(conversationId)}`);
        }
      });
    });

    serverInstance.listen(
        PORT,
        () => {
          console.log('');
          console.log(
            '════════════════════════════════════════════════════'
          );

          console.log(
            `🚀 Koombo API running on http://localhost:${PORT}`
          );

          console.log(
            '════════════════════════════════════════════════════'
          );

          console.log('');

          console.log(
            'Available endpoints:'
          );

          console.log(
            '  GET  /'
          );

          console.log(
            '  GET  /api/health'
          );

          console.log(
            '  GET  /api/test'
          );

          console.log(
            '  GET  /api/listings'
          );

          console.log(
            '  GET  /api/listings/pending'
          );

          console.log(
            '  GET  /api/dashboard/kpi'
          );

          console.log(
            '  GET  /api/notifications'
          );

          console.log(
            '  POST /api/listings'
          );

          console.log(
            '  POST /api/telegram/webhook'
          );

          console.log('');

          console.log(
            '🔒 CORS:',
            uniqueAllowedOrigins.join(
              ', '
            )
          );

          console.log('');
        }
      );

    // Telegram requires MongoDB state, so only start it after a successful
    // connection. The HTTP and Socket.IO listeners do not depend on Telegram.
    if (databaseConnected) {
      await startTelegramPollerOnce();
      await configureNodeTelegramWebhook();
    } else {
      console.warn('⚠️ Telegram services were skipped because MongoDB is unavailable.');
    }

    console.log('');
    console.log(
      '════════════════════════════════════════════════════'
    );
    console.log(
      '✅ KOOMBO BACKEND STARTUP COMPLETE'
    );
    console.log(
      '════════════════════════════════════════════════════'
    );

    console.log(
      `🌐 API: http://localhost:${PORT}`
    );

    console.log(
      `🗄️ MongoDB: ${
        mongoose.connection.readyState ===
        1
          ? 'CONNECTED'
          : 'DISCONNECTED'
      }`
    );

    console.log(
      `🤖 Telegram polling: ${
        telegramPollerStarted
          ? 'STARTED'
          : 'DISABLED / NOT STARTED'
      }`
    );

    console.log('');
  } catch (err) {
    console.error('');
    console.error(
      '════════════════════════════════════════════════════'
    );

    console.error(
      '❌ KOOMBO BACKEND STARTUP FAILED'
    );

    console.error(
      '════════════════════════════════════════════════════'
    );

    console.error(
      err &&
        err.stack
        ? err.stack
        : err
    );

    console.error('');

    process.exit(1);
  }
}

// ── Graceful shutdown ─────────────────────────────────────────────────────────

async function shutdown(signal) {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;

  if (telegramPollerRetryTimer) {
    clearTimeout(telegramPollerRetryTimer);
    telegramPollerRetryTimer = null;
  }

  console.log('');
  console.log(
    `🛑 Received ${signal}. Shutting down Koombo backend...`
  );

  try {
    await shutdownPoller(signal);

    if (socketServer) {
      await new Promise((resolve) => {
        socketServer.close(() => {
          console.log('✅ Socket.IO and HTTP server closed');
          resolve();
        });
      });
      socketServer = null;
      serverInstance = null;
    } else if (serverInstance) {
      await new Promise(
        (resolve) => {
          serverInstance.close(
            () => {
              console.log(
                '✅ HTTP server closed'
              );

              resolve();
            }
          );
        }
      );

      serverInstance =
        null;
    }

    if (
      mongoose.connection
        .readyState !== 0
    ) {
      await mongoose.connection.close();

      console.log(
        '✅ MongoDB connection closed'
      );
    }

    console.log(
      '✅ Koombo backend stopped cleanly'
    );

    process.exit(0);
  } catch (err) {
    console.error(
      '❌ Error during shutdown:',
      err &&
        err.message
        ? err.message
        : err
    );

    process.exit(1);
  }
}

// ── Process handlers ──────────────────────────────────────────────────────────

process.once(
  'SIGINT',
  () =>
    shutdown('SIGINT')
);

process.once(
  'SIGTERM',
  () =>
    shutdown('SIGTERM')
);

// Nodemon signals the child with SIGUSR2 when watched source files change.
// Treat it like other graceful shutdowns so MongoDB locks are released before
// the restarted process tries to become the Telegram poller.
process.once(
  'SIGUSR2',
  () =>
    shutdown('SIGUSR2')
);

process.on(
  'unhandledRejection',
  (reason) => {
    console.error(
      '❌ Unhandled promise rejection:',
      reason
    );
  }
);

process.on(
  'uncaughtException',
  (err) => {
    if ( isPortConflictError(err)) {
      handlePortConflict(err);
      return;
    }

    console.error(
      '❌ Uncaught exception:',
     
      err &&
        err.stack
        ? err.stack
        : err
    );

    shutdown(
      'uncaughtException'
    ).catch(
      () =>
        process.exit(1)
    );
  }
);

// ── START ─────────────────────────────────────────────────────────────────────

if (require.main === module) {
  startServer();
}

module.exports = app;







