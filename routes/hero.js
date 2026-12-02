const express = require('express');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const HeroContent = require('../models/HeroContent');
const upload = require('../middleware/upload');
const cloudinary = require('../config/cloudinary');

const router = express.Router();
const JWT_SECRET = process.env.ADMIN_JWT_SECRET || process.env.JWT_SECRET || process.env.BACKEND_SECRET;

function getAdminUsers() {
  try {
    const rows = JSON.parse(process.env.ADMIN_USERS_JSON || '[]');
    return Object.fromEntries(rows.filter((row) => row && /^[a-z0-9_-]{2,80}$/i.test(row.username || '') && /^[a-f0-9]{64}$/i.test(row.passwordHash || '')).map((row) => [row.username.toLowerCase(), row]));
  } catch (_error) {
    return {};
  }
}

router.post('/login', (req, res) => {
  const username = String(req.body?.username || '').trim().toLowerCase();
  const user = getAdminUsers()[username];
  const hash = crypto.createHash('sha256').update(String(req.body?.password || '').trim()).digest('hex');
  const valid = user && crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.passwordHash));
  if (!valid || !JWT_SECRET) return res.status(valid ? 503 : 401).json({ success: false, error: valid ? 'Admin authentication is not configured' : 'Invalid username or password.' });
  const token = jwt.sign({ username, role: user.role, admin: true }, JWT_SECRET, { expiresIn: '12h' });
  return res.json({ success: true, token, user: { username, displayName: user.displayName, role: user.role } });
});

function requireAdmin(req, res, next) {
  if (!JWT_SECRET) return res.status(503).json({ success: false, error: 'Admin authentication is not configured' });
  try {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) throw new Error('Missing admin token');
    const claims = jwt.verify(token, JWT_SECRET);
    if (!claims.admin) throw new Error('Not an admin');
    req.admin = claims;
    return next();
  } catch (_error) {
    return res.status(401).json({ success: false, error: 'Admin sign-in required' });
  }
}

function requireAdminOrSellerOwner(req, res, next) {
  if (!JWT_SECRET) return res.status(503).json({ success: false, error: 'Admin authentication is not configured' });
  try {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) throw new Error('Missing token');
    const claims = jwt.verify(token, JWT_SECRET);
    if (claims.admin) {
      req.admin = claims;
      return next();
    }
    // Seller JWTs (routes/seller-auth) are signed with the same JWT secret
    // and carry role:'seller'; listing ownership is checked in the handler.
    if (claims.role === 'seller' && claims.id) {
      req.sellerId = String(claims.id);
      return next();
    }
    throw new Error('Not authorized');
  } catch (_error) {
    return res.status(401).json({ success: false, error: 'Admin or seller sign-in required' });
  }
}

router.get('/content', async (_req, res) => {
  try {
    const content = await HeroContent.findOne().sort({ updatedAt: -1 }).lean();
    return res.json({ success: true, data: content || new HeroContent().toObject() });
  } catch (error) {
    console.error('[hero:get]', error);
    return res.status(500).json({ success: false, error: 'Unable to load hero content' });
  }
});

router.put('/content', requireAdmin, async (req, res) => {
  const fields = ['eyebrow', 'title', 'description', 'primaryCtaText', 'primaryCtaUrl', 'secondaryCtaText', 'secondaryCtaUrl', 'imageUrl'];
  const data = {};
  for (const field of fields) {
    if (req.body?.[field] !== undefined) {
      if (typeof req.body[field] !== 'string' || req.body[field].length > (field === 'description' ? 600 : field === 'title' ? 180 : 300)) {
        return res.status(400).json({ success: false, error: `Invalid ${field}` });
      }
      data[field] = req.body[field].trim();
    }
  }
  try {
    const content = await HeroContent.findOneAndUpdate({}, { $set: { ...data, updatedAt: new Date() } }, { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true });
    return res.json({ success: true, data: content });
  } catch (error) {
    console.error('[hero:update]', error);
    return res.status(500).json({ success: false, error: 'Unable to save hero content' });
  }
});

router.post('/image', requireAdmin, upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, error: 'Choose an image to upload' });
  if (!req.file.mimetype || !req.file.mimetype.startsWith('image/')) return res.status(400).json({ success: false, error: 'Only image files can be uploaded here' });
  try {
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({ folder: 'koombo/hero', resource_type: 'image', transformation: [{ width: 1800, crop: 'limit' }] }, (error, uploaded) => error ? reject(error) : resolve(uploaded));
      stream.end(req.file.buffer);
    });
    return res.json({ success: true, imageUrl: result.secure_url });
  } catch (error) {
    console.error('[hero:image]', error);
    return res.status(500).json({ success: false, error: 'Image upload failed. Check Cloudinary configuration.' });
  }
});

module.exports = router;
module.exports.requireAdmin = requireAdmin;
module.exports.requireAdminOrSellerOwner = requireAdminOrSellerOwner;
