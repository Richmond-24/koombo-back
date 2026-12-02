const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Seller = require('../models/Seller');
const { buildSellerStoreUrl } = require('../services/sellerStoreService');
const { requireAdmin } = require('./hero');
const { sendSellerWelcomeEmail } = require('../services/emailService');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';
const TOKEN_EXPIRES_IN = '30d';
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/unimart';

function publicSeller(seller) {
  return {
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
    storeSlug: seller.storeSlug || '',
    telegramConnected: Boolean(seller.telegramConnected),
  };
}

async function ensureDbConnected() {
  if (mongoose.connection.readyState === 1) return true;
  try {
    await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    return true;
  } catch (error) {
    console.error('[seller-auth:database]', error?.message || error);
    return false;
  }
}

function createSellerToken(seller) {
  return jwt.sign({ id: seller._id, email: seller.email, role: 'seller' }, JWT_SECRET, { expiresIn: TOKEN_EXPIRES_IN });
}

function sessionPayload(seller) {
  const profile = publicSeller(seller);
  const token = createSellerToken(seller);
  return { success: true, token, sellerToken: token, sellerId: String(seller._id), seller: profile, user: { ...profile, name: profile.fullName, role: 'seller' } };
}

function getConfiguredGoogleClientIds() {
  return Array.from(new Set(
    [process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_ID]
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .filter((value) => !/your_|your-google|your_google_client_id_here|google_client_id_here|example|placeholder/i.test(value)),
  ));
}

async function verifyGoogleCredential(idToken) {
  const configuredClientIds = getConfiguredGoogleClientIds();
  if (!configuredClientIds.length) {
    const error = new Error('Google sign-in is not configured on this app. Please use email and password instead.');
    error.status = 503;
    throw error;
  }
  if (!idToken) {
    const error = new Error('Google credential is required.');
    error.status = 400;
    throw error;
  }

  let response;
  try {
    response = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  } catch {
    const error = new Error('Could not verify your Google account. Please try again.');
    error.status = 502;
    throw error;
  }
  if (!response.ok) {
    const error = new Error('Google sign-in could not verify this account. Please try again.');
    error.status = 401;
    throw error;
  }

  const claims = await response.json();
  const verifiedEmail = claims.email_verified === true || claims.email_verified === 'true';
  const allowedAudiences = new Set(configuredClientIds);
  const validAudience = Boolean(claims.aud && allowedAudiences.has(String(claims.aud)));
  const validIssuer = !claims.iss || ['accounts.google.com', 'https://accounts.google.com'].includes(String(claims.iss));
  const expiresAt = Number(claims.exp || 0);
  const validExpiry = expiresAt > 0 && expiresAt > Math.floor(Date.now() / 1000);
  if (!validAudience || !validIssuer || !validExpiry || !verifiedEmail || !claims.email || !claims.sub) {
    const error = new Error('Google returned an invalid or unverified account. Make sure the OAuth client ID matches the configured origins in Google Cloud Console.');
    error.status = 401;
    throw error;
  }
  return {
    id: String(claims.sub),
    email: String(claims.email).trim().toLowerCase(),
    fullName: String(claims.name || claims.given_name || '').trim(),
  };
}

function hasSellerAuthorization(req) {
  return /^Bearer\s+/i.test(String(req.get('authorization') || ''));
}

async function authenticate(req) {
  const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  try {
    const claims = jwt.verify(token, JWT_SECRET);
    if (claims.role !== 'seller' || !claims.id) return null;
    return await Seller.findById(claims.id).select('+passwordHash');
  } catch {
    return null;
  }
}

async function requireSellerAuth(req, res, next) {
  if (!hasSellerAuthorization(req)) return res.status(401).json({ success: false, error: 'Seller sign-in required.' });
  const seller = await authenticate(req);
  if (!seller) return res.status(401).json({ success: false, error: 'Seller sign-in required.' });
  req.seller = seller;
  return next();
}

async function sendNewSellerWelcomeEmail(seller) {
  if (!seller || seller.welcomeEmailSent) return;
  try {
    seller.welcomeEmailAttempted = true;
    seller.welcomeEmailAttemptedAt = new Date();
    const result = await sendSellerWelcomeEmail(seller.toObject ? seller.toObject() : seller);
    if (result.sent) {
      seller.welcomeEmailSent = true;
      seller.welcomeEmailSentAt = new Date();
      seller.welcomeEmailMessageId = result.id || '';
      seller.welcomeEmailError = '';
    } else {
      seller.welcomeEmailError = result.reason || 'Resend delivery failed';
    }
  } catch (error) {
    seller.welcomeEmailError = error?.message || 'Resend delivery failed';
  }
  await seller.save();
}

router.post('/register', async (req, res) => {
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
    const body = req.body || {};
    const googleIdentity = body.googleIdToken ? await verifyGoogleCredential(String(body.googleIdToken)) : null;
    // When Google is used, its verified claim is the account identity. The
    // browser may still submit an older/manual form email; never let that
    // override (or block) the verified identity.
    const email = googleIdentity?.email || String(body.email || '').trim().toLowerCase();
    const fullName = String(body.fullName || body.name || googleIdentity?.fullName || '').trim();
    const businessName = String(body.businessName || '').trim();
    const password = String(body.password || '');
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ success: false, error: 'Enter a valid email address.' });
    if (!fullName || !businessName) return res.status(400).json({ success: false, error: 'Your name and business name are required.' });
    if (!googleIdentity && password.length < 8) return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' });
    const existingSeller = await Seller.findOne({ email }).select('_id').lean();
    if (existingSeller) return res.status(409).json({ success: false, error: 'A seller account already exists for this email. Sign in to open your dashboard.' });

    const referredByCode = String(body.referredByCode || '').trim();
    let referrer = null;
    if (referredByCode) {
      const ConnectorProfile = require('../models/ConnectorProfile');
      referrer = await ConnectorProfile.findOne({ referralCode: referredByCode }).select('_id').lean();
      if (!referrer) return res.status(400).json({ success: false, error: 'This seller invitation is no longer valid.' });
    }

    const sellerData = {
      fullName,
      businessName,
      phone: String(body.phone || '').trim() || undefined,
      email,
      location: String(body.location || '').trim() || undefined,
      categories: Array.isArray(body.categories) ? body.categories.map((value) => String(value).trim()).filter(Boolean).slice(0, 10) : body.category ? [String(body.category).trim()] : [],
      sellerType: body.sellerType || 'vendor',
      status: 'pending',
      telegramConnected: false,
      authProvider: googleIdentity ? 'google' : 'local',
      ...(googleIdentity ? { googleId: googleIdentity.id } : { passwordHash: await bcrypt.hash(password, 10) }),
      ...(referrer ? { referredByConnector: referrer._id, referredByCode } : {}),
    };
    const seller = await Seller.create(sellerData);
    seller.storeUrl = buildSellerStoreUrl(seller, process.env.FRONTEND_URL || 'http://localhost:3000').toString();
    seller.storeSlug = String(seller._id);
    await seller.save();

    await sendNewSellerWelcomeEmail(seller);

    if (referrer) {
      try {
        const Referral = require('../models/Referral');
        const visitorId = String(body.referralVisitorId || '').trim();
        if (/^[a-zA-Z0-9_-]{12,100}$/.test(visitorId)) {
          await Referral.findOneAndUpdate(
            { referralCode: referredByCode, visitorId },
            { $set: { connectorId: referrer._id, businessId: seller._id, convertedAt: new Date() }, $setOnInsert: { clickedAt: new Date(), createdAt: new Date() } },
            { upsert: true, new: true, setDefaultsOnInsert: true },
          );
        } else {
          await Referral.create({ referralCode: referredByCode, connectorId: referrer._id, businessId: seller._id, convertedAt: new Date() });
        }
      } catch (error) {
        console.warn('[seller-auth:referral]', error?.message || error);
      }
    }
    return res.status(201).json(sessionPayload(seller));
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ success: false, error: 'A seller account already exists for this email.' });
    if (error?.status) return res.status(error.status).json({ success: false, error: error.message });
    console.error('[seller-auth:register]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to create your seller account.' });
  }
});

router.post('/login', async (req, res) => {
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) return res.status(400).json({ success: false, error: 'Email and password are required.' });
    const seller = await Seller.findOne({ email }).select('+passwordHash');
    if (seller?.passwordHash && await bcrypt.compare(password, seller.passwordHash)) {
      return res.json(sessionPayload(seller));
    }

    // Older seller signups created a ConnectorProfile and a Seller profile.
    // Some existing records have the valid password hash only on the linked
    // connector. Accept that verified password and copy its hash onto Seller
    // so subsequent sign-ins use the seller record directly.
    const ConnectorProfile = require('../models/ConnectorProfile');
    const connector = await ConnectorProfile.findOne({ email }).select('+passwordHash');
    if (connector?.passwordHash && await bcrypt.compare(password, connector.passwordHash)) {
      const linkedSeller = seller || await Seller.findOne({
        $or: [{ connectorProfileId: connector._id }, { _id: connector.sellerId }, { email }],
      }).select('+passwordHash');
      if (linkedSeller) {
        linkedSeller.passwordHash = connector.passwordHash;
        await linkedSeller.save();
        return res.json(sessionPayload(linkedSeller));
      }
      return res.status(403).json({ success: false, error: 'This email belongs to a connector account without a seller profile. Create a seller account to continue.' });
    }

    if (seller && !seller.passwordHash && (seller.authProvider === 'google' || connector?.authProvider === 'google')) {
      return res.status(401).json({ success: false, error: 'This account uses Google sign-in. Choose “Continue with Google” to sign in.' });
    }
    return res.status(401).json({ success: false, error: 'Invalid email or password.' });
  } catch (error) {
    console.error('[seller-auth:login]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to sign in.' });
  }
});

router.post('/google', async (req, res) => {
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
    const body = req.body || {};
    const identity = await verifyGoogleCredential(String(body.googleIdToken || body.idToken || body.id_token || body.credential || ''));
    let seller = await Seller.findOne({ email: identity.email }).select('+passwordHash +googleId');

    if (!seller) {
      const fullName = String(body.fullName || body.name || identity.fullName || '').trim();
      const businessName = String(body.businessName || '').trim();
      if (!fullName || !businessName) {
        return res.status(400).json({ success: false, error: 'Your name and business name are required to create the seller account.' });
      }

      seller = await Seller.create({
        fullName,
        businessName,
        phone: String(body.phone || '').trim() || undefined,
        email: identity.email,
        location: String(body.location || '').trim() || undefined,
        categories: Array.isArray(body.categories) ? body.categories.map((value) => String(value).trim()).filter(Boolean).slice(0, 10) : [],
        sellerType: body.sellerType || 'vendor',
        status: 'pending',
        telegramConnected: false,
        authProvider: 'google',
        googleId: identity.id,
        aiEnabled: true,
      });
      seller.storeUrl = buildSellerStoreUrl(seller, process.env.FRONTEND_URL || 'http://localhost:3000').toString();
      seller.storeSlug = String(seller._id);
      await seller.save();
      await sendNewSellerWelcomeEmail(seller);
      return res.status(201).json(sessionPayload(seller));
    }

    if (seller.googleId && seller.googleId !== identity.id) return res.status(401).json({ success: false, error: 'This Google account is not linked to the seller account.' });
    if (!seller.googleId) seller.googleId = identity.id;
    if (!seller.passwordHash) seller.authProvider = 'google';
    await seller.save();
    return res.json(sessionPayload(seller));
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ success: false, error: 'A seller account already exists for this Google email.' });
    if (error?.status) return res.status(error.status).json({ success: false, error: error.message });
    console.error('[seller-auth:google]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Google sign-in failed.' });
  }
});

router.get('/admin/sellers', requireAdmin, async (req, res) => {
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim().toLowerCase();

    const filter = {};
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = new RegExp(escaped, 'i');
      filter.$or = [{ fullName: pattern }, { businessName: pattern }, { email: pattern }, { phone: pattern }, { location: pattern }];
    }
    if (status && ['pending', 'active', 'rejected'].includes(status)) filter.status = status;

    const [items, total, statusCounts, overallTotal] = await Promise.all([
      Seller.find(filter).select('+googleId').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Seller.countDocuments(filter),
      Seller.aggregate([{ $group: { _id: { $ifNull: ['$status', 'pending'] }, count: { $sum: 1 } } }]),
      Seller.countDocuments({}),
    ]);

    const counts = { total: overallTotal, active: 0, pending: 0, rejected: 0 };
    statusCounts.forEach((row) => {
      const key = String(row._id || '').toLowerCase();
      if (key === 'active') counts.active = row.count;
      if (key === 'pending') counts.pending = row.count;
      if (key === 'rejected') counts.rejected = row.count;
    });

    return res.json({ success: true, data: items, items, total, count: overallTotal, page, limit, pages: Math.ceil(total / limit), counts });
  } catch (error) {
    console.error('[seller-auth:admin-sellers]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to load seller records.' });
  }
});

router.get('/admin/sellers/:id', requireAdmin, async (req, res) => {
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
    const seller = await Seller.findById(req.params.id).select('+googleId').lean();
    if (!seller) return res.status(404).json({ success: false, error: 'Seller not found.' });
    return res.json({ success: true, data: seller, seller });
  } catch (error) {
    if (error?.name === 'CastError') return res.status(404).json({ success: false, error: 'Seller not found.' });
    console.error('[seller-auth:admin-seller]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to load seller details.' });
  }
});

router.get('/dashboard', requireSellerAuth, (req, res) => {
  const seller = req.seller;
  return res.json({
    success: true,
    seller: publicSeller(seller),
    dashboard: {
      sellerId: String(seller._id),
      listingsUrl: `/api/listings?sellerId=${encodeURIComponent(String(seller._id))}`,
      profileUrl: `/api/sellers/${encodeURIComponent(String(seller._id))}`,
    },
  });
});

router.get('/me', requireSellerAuth, (req, res) => res.json({ success: true, seller: publicSeller(req.seller) }));

module.exports = router;
module.exports.authenticate = authenticate;
module.exports.requireSellerAuth = requireSellerAuth;
module.exports.hasSellerAuthorization = hasSellerAuthorization;
