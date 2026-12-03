const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const ConnectorProfile = require('../models/ConnectorProfile');
const Seller = require('../models/Seller');
const { buildSellerStoreUrl } = require('../services/sellerStoreService');
const { requireAdmin } = require('./hero');
const { verifyGoogleCredential } = require('../services/googleAuthService');
const { sendGeneralWelcomeEmail, sendSellerWelcomeEmail } = require('../services/emailService');

const JWT_SECRET = process.env.CONNECTOR_JWT_SECRET || process.env.JWT_SECRET || 'dev-connector-secret';
const TOKEN_EXPIRES_IN = '30d';
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/unimart';

function generateToken(connector) {
  return jwt.sign({ id: connector._id, email: connector.email }, JWT_SECRET, { expiresIn: TOKEN_EXPIRES_IN });
}

function setConnectorAuthCookie(res, token) {
  const production = process.env.NODE_ENV === 'production';
  res.cookie('connector_auth', token, {
    httpOnly: true,
    secure: production,
    sameSite: production ? 'none' : 'lax',
    maxAge: 30 * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

function buildPublicUser(connector, seller = null) {
  const id = String(connector._id);
  const profile = seller ? {
    businessName: seller.businessName || '',
    phone: seller.phone || '',
    categories: Array.isArray(seller.categories) ? seller.categories : [],
    sellerType: seller.sellerType || '',
    storeUrl: seller.storeUrl || '',
    storeSlug: seller.storeSlug || '',
  } : {};

  return {
    id,
    _id: id,
    name: connector.fullName || connector.username || connector.email,
    fullName: connector.fullName || '',
    email: connector.email,
    username: connector.username || '',
    role: seller ? 'seller' : 'connector',
    status: seller?.status || connector.status || 'active',
    referralCode: connector.referralCode || '',
    profile,
  };
}

async function ensureDbConnected() {
  if (mongoose.connection && mongoose.connection.readyState === 1) return true;
  try {
    await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    return true;
  } catch (err) {
    console.error('[connectors-auth] failed to connect to MongoDB:', err && err.message ? err.message : err);
    return false;
  }
}

// Google Identity Services handler. The ID token is verified server-side.
router.post('/google', async (req, res) => {
  try {
    const { idToken, id_token, googleIdToken, credential } = req.body || {};
    const tokenStr = idToken || id_token || googleIdToken || credential;
    if (!tokenStr) return res.status(400).json({ success: false, error: 'Google credential is required.' });

    const ok = await ensureDbConnected();
    if (!ok) return res.status(503).json({ success: false, error: 'Database unavailable.' });

    const identity = await verifyGoogleCredential(tokenStr);
    const email = identity.email;
    const fullName = identity.fullName || 'Koombo User';

    let connector = await ConnectorProfile.findOne({ email }).exec();
    const isNewConnector = !connector;
    if (!connector) {
      for (let attempts = 0; attempts < 5; attempts += 1) {
        const referralCode = `KB-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
        try {
          connector = await ConnectorProfile.create({ fullName, email, authProvider: 'google', referralCode });
          break;
        } catch (err) {
          if (err?.code !== 11000) throw err;
          if (attempts === 4) throw err;
        }
      }
    } else {
      if (identity.fullName && !connector.fullName) connector.fullName = identity.fullName;
      connector.authProvider = connector.passwordHash ? connector.authProvider : 'google';
      await connector.save();
    }

    const token = generateToken(connector);
    setConnectorAuthCookie(res, token);

    const seller = await Seller.findOne({ $or: [{ connectorProfileId: connector._id }, { email }] }).lean();
    const user = buildPublicUser(connector, seller);
    if (isNewConnector) await sendAuthWelcomeEmail(connector, seller);
    return res.json({ success: true, token, user, profile: user, connector: { _id: connector._id, fullName: connector.fullName, email: connector.email, referralCode: connector.referralCode } });
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ success: false, error: err.message });
    if (err?.code === 11000) return res.status(409).json({ success: false, error: 'An account already exists for this email.' });
    console.error('[connectors:google] error', err && err.stack ? err.stack : err);
    return res.status(500).json({ success: false, error: 'Google sign-in failed.' });
  }
});

// Public signup (create connector account). `/register` is kept as an alias
// for the general auth client, which uses register/login naming.
router.post(['/signup', '/register'], async (req, res) => {
  try {
    const body = req.body || {};
    const { email, username, password, referralCode, referredByCode, referralVisitorId, businessName, phone, categories, category } = body;
    const fullName = body.fullName || body.name;
    if (!fullName || !email || !password) return res.status(400).json({ success: false, error: 'fullName, email and password are required' });
    if (String(password).length < 8) return res.status(400).json({ success: false, error: 'Password must be at least 8 characters' });

    const dbOk = await ensureDbConnected();
    if (!dbOk) return res.status(500).json({ success: false, error: 'Database unavailable' });

    const normalizedEmail = String(email).trim().toLowerCase();
    const normalizedUsername = username ? String(username).trim() : '';
    const normalizedReferrerCode = referredByCode || referralCode ? String(referredByCode || referralCode).trim() : '';
    let referrer = null;
    if (normalizedReferrerCode) {
      referrer = await ConnectorProfile.findOne({ referralCode: normalizedReferrerCode }).select('_id').lean();
      if (!referrer) return res.status(400).json({ success: false, error: 'Invalid seller invite code' });
    }

    if (businessName && await Seller.exists({ email: normalizedEmail })) {
      return res.status(409).json({ success: false, error: 'A seller account already exists for this email address.' });
    }

    // `username: undefined` in a query matches documents where the field is
    // missing, so only query on username when one was actually provided.
    const orConditions = [{ email: normalizedEmail }];
    if (normalizedUsername) orConditions.push({ username: normalizedUsername });

    const existing = await ConnectorProfile.findOne({ $or: orConditions });
    if (existing) return res.status(409).json({ success: false, error: 'Email or username already exists' });

    // referralCode has a unique index; retry on the (rare) random collision.
    let connector = null;
    let seller = null;
    const passwordHash = await bcrypt.hash(String(password), 10);
    for (let attempt = 0; attempt < 5 && !connector; attempt += 1) {
      try {
        connector = await ConnectorProfile.create({
          fullName: String(fullName).trim(),
          email: normalizedEmail,
          username: normalizedUsername || undefined,
          passwordHash,
          referralCode: 'KB-' + Math.random().toString(36).slice(2, 8).toUpperCase(),
          referredByCode: normalizedReferrerCode || undefined,
        });
      } catch (err) {
        const isDuplicate = err && err.code === 11000;
        if (!isDuplicate || attempt === 4) throw err;
      }
    }

    if (businessName) {
      try {
        seller = await Seller.create({
          fullName: String(fullName).trim(), businessName: String(businessName).trim(),
          phone: phone ? String(phone).trim() : undefined, email: normalizedEmail,
          passwordHash, categories: Array.isArray(categories) ? categories.map(String).slice(0, 10) : category ? [String(category)] : [],
          sellerType: 'vendor', status: 'pending', referredByCode: normalizedReferrerCode || undefined,
          ...(referrer ? { referredByConnector: referrer._id } : {}), connectorProfileId: connector._id,
        });
        seller.storeUrl = buildSellerStoreUrl(seller, process.env.FRONTEND_URL || 'http://localhost:3000').toString();
        seller.storeSlug = String(seller._id);
        await seller.save();
        if (referrer) {
          const Referral = require('../models/Referral');
          const visitorId = String(referralVisitorId || '').trim();
          if (/^[a-zA-Z0-9_-]{12,100}$/.test(visitorId)) {
            await Referral.findOneAndUpdate(
              { referralCode: normalizedReferrerCode, visitorId },
              { $set: { connectorId: referrer._id, businessId: seller._id, convertedAt: new Date() }, $setOnInsert: { clickedAt: new Date(), createdAt: new Date() } },
              { upsert: true, new: true, setDefaultsOnInsert: true },
            );
          } else {
            await Referral.create({ referralCode: normalizedReferrerCode, connectorId: referrer._id, businessId: seller._id, convertedAt: new Date() });
          }
        }
        connector.sellerId = seller._id;
        await connector.save();
      } catch (err) {
        if (seller) await Seller.deleteOne({ _id: seller._id });
        await ConnectorProfile.deleteOne({ _id: connector._id });
        throw err;
      }
    }

    const token = generateToken(connector);
    setConnectorAuthCookie(res, token);
    await sendAuthWelcomeEmail(connector, seller);

    const sellerToken = seller
      ? jwt.sign({ id: seller._id, email: seller.email, role: 'seller' }, process.env.JWT_SECRET || 'dev-secret', { expiresIn: TOKEN_EXPIRES_IN })
      : undefined;
    return res.status(201).json({ success: true, user, profile: user, connector: { _id: connector._id, fullName: connector.fullName, referralCode: connector.referralCode, email: connector.email }, ...(seller ? { sellerId: seller._id.toString(), storeUrl: seller.storeUrl, sellerToken } : {}), token });
  } catch (err) {
    console.error('[connectors:signup] error', err && err.stack ? err.stack : err);
    res.status(500).json({ success: false, error: 'Unable to create account' });
  }
});

// Login
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ success: false, error: 'email and password are required' });

    const dbOk2 = await ensureDbConnected();
    if (!dbOk2) return res.status(500).json({ success: false, error: 'Database unavailable' });

    const connector = await ConnectorProfile.findOne({ email: String(email).trim().toLowerCase() });
    if (!connector || !connector.passwordHash) return res.status(401).json({ success: false, error: 'Invalid credentials' });

    const ok = await bcrypt.compare(String(password), connector.passwordHash);
    if (!ok) return res.status(401).json({ success: false, error: 'Invalid credentials' });

    const token = generateToken(connector);
    setConnectorAuthCookie(res, token);

    const seller = await Seller.findOne({
      $or: [{ connectorProfileId: connector._id }, { email: connector.email }],
    }).lean();
    const user = buildPublicUser(connector, seller);
    return res.json({ success: true, token, user, profile: user, connector: { _id: connector._id, fullName: connector.fullName, email: connector.email, referralCode: connector.referralCode } });
  } catch (err) {
    console.error('[connectors:login] error', err && err.stack ? err.stack : err);
    res.status(500).json({ success: false, error: 'Unable to login' });
  }
});

// Me
router.get('/me', async (req, res) => {
  try {
    const bearer = String(req.header('authorization') || '').replace(/^Bearer\s+/i, '');
    const auth = bearer || String(req.cookies?.connector_auth || '');
    if (!auth) return res.status(401).json({ success: false, error: 'Missing token' });

    const dbOk3 = await ensureDbConnected();
    if (!dbOk3) return res.status(500).json({ success: false, error: 'Database unavailable' });
    let decoded;
    try { decoded = jwt.verify(auth, JWT_SECRET); } catch (e) { return res.status(401).json({ success: false, error: 'Invalid token' }); }
    const connector = await ConnectorProfile.findById(decoded.id).lean();
    if (!connector) return res.status(404).json({ success: false, error: 'Not found' });
    const seller = await Seller.findOne({
      $or: [{ connectorProfileId: connector._id }, { email: connector.email }],
    }).lean();
    const user = buildPublicUser(connector, seller);
    return res.json({ success: true, user, profile: user, connector: { _id: connector._id, fullName: connector.fullName, email: connector.email, referralCode: connector.referralCode, status: connector.status } });
  } catch (err) {
    console.error('[connectors:me] error', err && err.stack ? err.stack : err);
    res.status(500).json({ success: false, error: 'Unable to fetch profile' });
  }
});

// Admin - General user listing
router.get('/admin/users', requireAdmin, async (req, res) => {
  try {
    const dbOk = await ensureDbConnected();
    if (!dbOk) return res.status(500).json({ success: false, error: 'Database unavailable' });

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const search = String(req.query.search || '').trim();

    const filter = {};
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&');
      const pattern = new RegExp(escaped, 'i');
      filter.$or = [{ fullName: pattern }, { username: pattern }, { email: pattern }];
    }

    const [profiles, total, overallTotal] = await Promise.all([
      ConnectorProfile.find(filter)
        .select('-passwordHash')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      ConnectorProfile.countDocuments(filter),
      ConnectorProfile.countDocuments({}),
    ]);

    const sellerProfiles = await Seller.find({
      $or: [
        { connectorProfileId: { $in: profiles.map((profile) => profile._id).filter(Boolean) } },
        { email: { $in: profiles.map((profile) => profile.email).filter(Boolean) } },
      ],
    }).select('_id fullName businessName email connectorProfileId sellerType status').lean();

    const sellerByEmail = new Map(sellerProfiles.map((seller) => [String(seller.email || '').toLowerCase(), seller]));
    const sellerByProfileId = new Map(sellerProfiles.map((seller) => [String(seller.connectorProfileId || ''), seller]).filter(([key]) => key));

    const items = profiles.map((profile) => {
      const seller = sellerByProfileId.get(String(profile._id)) || sellerByEmail.get(String(profile.email || '').toLowerCase()) || null;
      return {
        id: String(profile._id),
        _id: profile._id,
        name: profile.fullName || profile.username || profile.email,
        fullName: profile.fullName || '',
        username: profile.username || '',
        email: profile.email,
        role: seller ? 'seller' : 'buyer',
        status: profile.status || 'active',
        authProvider: profile.authProvider || 'local',
        referralCode: profile.referralCode || '',
        sellerId: seller ? String(seller._id) : '',
        sellerStatus: seller?.status || '',
        businessName: seller?.businessName || '',
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt,
      };
    });

    return res.json({
      success: true,
      data: items,
      items,
      count: overallTotal,
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
      counts: { total: overallTotal, buyers: items.filter((item) => item.role === 'buyer').length, sellers: items.filter((item) => item.role === 'seller').length },
    });
  } catch (error) {
    console.error('[connectors-auth:admin-users]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to load general user records.' });
  }
});

// Logout
router.post('/logout', (req, res) => {
  const production = process.env.NODE_ENV === 'production';
  res.clearCookie('connector_auth', { httpOnly: true, secure: production, sameSite: production ? 'none' : 'lax', path: '/' });
  return res.json({ success: true });
});

async function sendAuthWelcomeEmail(connector, seller = null) {
  try {
    const result = seller
      ? await sendSellerWelcomeEmail(seller)
      : await sendGeneralWelcomeEmail(connector);
    if (!result.sent && !result.skipped) {
      console.warn('[connector-auth:welcome-email]', result.reason || 'Resend delivery failed');
    }
  } catch (error) {
    console.warn('[connector-auth:welcome-email]', error?.message || error);
  }
}

module.exports = router;
