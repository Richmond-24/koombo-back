const express = require('express');
const mongoose = require('mongoose');
const { Resend } = require('resend');
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const BonanzaWaitlist = require('../models/BonanzaWaitlist');
const { requireAdmin } = require('./hero');

const router = express.Router();
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/unimart';

async function ensureDbConnected() {
  if (mongoose.connection.readyState === 1) return true;
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  return true;
}

function escapeCsv(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function welcomeEmailHtml(name) {
  const firstName = String(name || 'there').trim().split(/\s+/)[0];
  return `<!doctype html><html><body style="margin:0;background:#f7f5fb;font-family:Arial,sans-serif;color:#17102b">
  <div style="max-width:640px;margin:0 auto;background:#fff">
    <img src="https://koomboapp.com/email/koombo-banner.jpg" alt="Koombo Bonanza" style="width:100%;display:block">
    <div style="padding:36px 32px">
      <img src="https://koomboapp.com/email/koombo-logo.png" alt="Koombo" style="height:44px;margin-bottom:24px">
      <h1 style="font-size:28px;margin:0 0 16px">Welcome to Koombo, ${firstName}! 💜</h1>
      <p>Thank you for joining the <strong>Koombo Bonanza</strong>. Your information has been successfully received.</p>
      <p>Koombo is currently preparing for its official launch. Our vision is to become an agentic social commerce ecosystem in Africa—making it easier for people to discover, connect, and shop.</p>
      <p>You are among the early people joining our growing community. We will keep you updated about the upcoming launch and community activities.</p>
      <p>Get ready for an exciting new way to discover, connect, and shop.</p>
      <p><strong>The Koombo Team 💜💜</strong></p>
    </div>
  </div></body></html>`;
}

async function sendWelcome(record) {
  const { sendGeneralWelcomeEmail } = require('../services/emailService');
  const result = await sendGeneralWelcomeEmail(record);
  if (!result.sent && !result.skipped) throw new Error(result.reason || 'Resend delivery failed');
  if (result.skipped) throw new Error(result.reason || 'General welcome email is not configured');
  return result.id || '';
}

router.post('/auth/google', async (req, res) => {
  try {
    await ensureDbConnected();
    const identity = await verifyGoogleCredential(String(req.body?.googleIdToken || req.body?.idToken || req.body?.credential || ''));

    let record = await BonanzaWaitlist.findOne({ googleId: identity.id }).select('+googleId');
    if (!record) record = await BonanzaWaitlist.findOne({ email: identity.email }).select('+googleId');

    if (record && record.googleId && record.googleId !== identity.id) {
      return res.status(401).json({ success: false, error: 'This Google account is not linked to this Koombo buyer account.' });
    }

    if (!record) {
      record = await BonanzaWaitlist.create({
        fullName: identity.fullName || 'Koombo Buyer',
        email: identity.email,
        avatarUrl: identity.avatarUrl,
        authProvider: 'google',
        googleId: identity.id,
        registrationSource: 'bonanza_campaign',
        waitlistStatus: 'Early Community Member',
      });
      record.welcomeEmailAttempts = 1;
      try {
        record.welcomeEmailMessageId = await sendWelcome(record);
        record.welcomeEmailStatus = 'sent';
        record.welcomeEmailSentAt = new Date();
        record.welcomeEmailError = '';
      } catch (error) {
        record.welcomeEmailStatus = 'failed';
        record.welcomeEmailError = error instanceof Error ? error.message : 'Email delivery failed';
      }
      await record.save();
    } else {
      record.authProvider = 'google';
      record.googleId = identity.id;
      if (!record.fullName && identity.fullName) record.fullName = identity.fullName;
      if (identity.avatarUrl) record.avatarUrl = identity.avatarUrl;
      await record.save();
    }

    const secret = process.env.JWT_SECRET || 'dev-secret';
    const token = jwt.sign({ id: String(record._id), email: record.email, role: 'buyer' }, secret, { expiresIn: '30d' });
    return res.json({
      success: true,
      token,
      buyerToken: token,
      buyerId: String(record._id),
      buyer: {
        id: String(record._id),
        fullName: record.fullName,
        email: record.email,
        avatarUrl: record.avatarUrl || '',
        authProvider: 'google',
        googleId: identity.id,
        registrationSource: record.registrationSource,
        waitlistStatus: record.waitlistStatus,
        registeredAt: record.registeredAt,
      },
    });
  } catch (error) {
    if (error?.code === 11000) {
      const existing = await BonanzaWaitlist.findOne({ email: String(req.body?.email || '').trim().toLowerCase() }).select('+googleId');
      if (existing) {
        const secret = process.env.JWT_SECRET || 'dev-secret';
        const token = jwt.sign({ id: String(existing._id), email: existing.email, role: 'buyer' }, secret, { expiresIn: '30d' });
        return res.json({ success: true, token, buyerToken: token, buyerId: String(existing._id), buyer: { id: String(existing._id), fullName: existing.fullName, email: existing.email, authProvider: existing.authProvider, registrationSource: existing.registrationSource } });
      }
    }
    if (error?.status) return res.status(error.status).json({ success: false, error: error.message });
    console.error('[bonanza:google]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Google sign-in failed.' });
  }
});

router.get('/auth/facebook/state', (req, res) => {
  const appId = String(process.env.FACEBOOK_APP_ID || '').trim();
  if (!appId) return res.status(503).json({ success: false, error: 'Facebook sign-in is not configured.' });
  const secret = process.env.JWT_SECRET || 'dev-secret';
  const nonce = crypto.randomBytes(24).toString('base64url');
  const state = jwt.sign({ purpose: 'facebook-oauth', nonce }, secret, { expiresIn: '10m' });
  return res.json({ success: true, appId, state });
});

router.post('/auth/facebook', async (req, res) => {
  try {
    await ensureDbConnected();
    const accessToken = String(req.body?.accessToken || '').trim();
    const state = String(req.body?.state || '').trim();
    if (!accessToken || !state) return res.status(400).json({ success: false, error: 'Facebook credential and state are required.' });

    const secret = process.env.JWT_SECRET || 'dev-secret';
    let stateClaims;
    try {
      stateClaims = jwt.verify(state, secret);
    } catch (_error) {
      return res.status(401).json({ success: false, error: 'Invalid or expired Facebook login state. Please try again.' });
    }
    if (stateClaims?.purpose !== 'facebook-oauth' || !stateClaims.nonce) {
      return res.status(401).json({ success: false, error: 'Invalid Facebook login state.' });
    }

    const appId = String(process.env.FACEBOOK_APP_ID || '').trim();
    const appSecret = String(process.env.FACEBOOK_APP_SECRET || '').trim();
    if (!appSecret) {
      return res.status(503).json({ success: false, error: 'Facebook sign-in is not configured on the server.' });
    }

    const debugUrl = `https://graph.facebook.com/debug_token?input_token=${encodeURIComponent(accessToken)}&access_token=${encodeURIComponent(`${appId}|${appSecret}`)}`;
    const debugResponse = await fetch(debugUrl);
    if (!debugResponse.ok) return res.status(401).json({ success: false, error: 'Facebook sign-in could not verify this account.' });
    const debugPayload = await debugResponse.json();
    const debug = debugPayload?.data;
    if (!debug?.is_valid || String(debug.app_id) !== appId || String(debug.user_id || '') === '') {
      return res.status(401).json({ success: false, error: 'Invalid Facebook account credential.' });
    }

    const profileUrl = `https://graph.facebook.com/v22.0/me?fields=id,name,email,picture.type(large)&access_token=${encodeURIComponent(accessToken)}`;
    const profileResponse = await fetch(profileUrl);
    if (!profileResponse.ok) return res.status(401).json({ success: false, error: 'Facebook account details could not be verified.' });
    const profile = await profileResponse.json();
    if (String(profile.id || '') !== String(debug.user_id)) {
      return res.status(401).json({ success: false, error: 'Facebook account identity mismatch.' });
    }

    const facebookId = String(profile.id);
    const email = String(profile.email || '').trim().toLowerCase();
    const fullName = String(profile.name || '').trim() || 'Koombo Buyer';
    const avatarUrl = String(profile.picture?.data?.url || '').trim();

    let record = await BonanzaWaitlist.findOne({ facebookId }).select('+facebookId');
    if (!record && email) record = await BonanzaWaitlist.findOne({ email }).select('+facebookId');

    if (record?.facebookId && record.facebookId !== facebookId) {
      return res.status(401).json({ success: false, error: 'This Facebook account is not linked to this Koombo buyer account.' });
    }

    if (!record) {
      record = await BonanzaWaitlist.create({
        fullName,
        ...(email ? { email } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        authProvider: 'facebook',
        facebookId,
        registrationSource: 'bonanza_campaign',
        waitlistStatus: 'Early Community Member',
      });
    } else {
      record.authProvider = 'facebook';
      record.facebookId = facebookId;
      if (!record.fullName && fullName) record.fullName = fullName;
      if (avatarUrl) record.avatarUrl = avatarUrl;
      if (!record.email && email) record.email = email;
      await record.save();
    }

    const token = jwt.sign({ id: String(record._id), email: record.email || '', role: 'buyer' }, secret, { expiresIn: '30d' });
    return res.json({
      success: true,
      token,
      buyerToken: token,
      buyerId: String(record._id),
      buyer: {
        id: String(record._id),
        fullName: record.fullName,
        email: record.email || '',
        avatarUrl: record.avatarUrl || '',
        authProvider: 'facebook',
        facebookId,
        registrationSource: record.registrationSource,
        waitlistStatus: record.waitlistStatus,
        registeredAt: record.registeredAt,
      },
    });
  } catch (error) {
    if (error?.code === 11000) {
      const existingEmail = String(req.body?.email || '').trim().toLowerCase();
      if (existingEmail) {
        const existing = await BonanzaWaitlist.findOne({ email: existingEmail }).select('+facebookId');
        if (existing) {
          const token = jwt.sign({ id: String(existing._id), email: existing.email, role: 'buyer' }, process.env.JWT_SECRET || 'dev-secret', { expiresIn: '30d' });
          return res.json({ success: true, token, buyerToken: token, buyerId: String(existing._id), buyer: { id: String(existing._id), fullName: existing.fullName, email: existing.email, avatarUrl: existing.avatarUrl || '', authProvider: 'facebook' } });
        }
      }
    }
    if (error?.status) return res.status(error.status).json({ success: false, error: error.message });
    console.error('[bonanza:facebook]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Facebook sign-in failed.' });
  }
});

router.post('/login', async (req, res) => {
  try {
    await ensureDbConnected();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Enter a valid email address.' });
    }
    const record = await BonanzaWaitlist.findOne({ email }).select('+googleId');
    if (!record) {
      return res.status(404).json({ success: false, error: 'No Koombo account was found for this email. Sign up to join.' });
    }
    const secret = process.env.JWT_SECRET || 'dev-secret';
    const token = jwt.sign({ id: String(record._id), email: record.email, role: 'buyer' }, secret, { expiresIn: '30d' });
    return res.json({ success: true, token, buyerToken: token, buyerId: String(record._id), buyer: {
      id: String(record._id), fullName: record.fullName, email: record.email, avatarUrl: record.avatarUrl || '',
      authProvider: record.authProvider, googleId: record.googleId, registrationSource: record.registrationSource,
      waitlistStatus: record.waitlistStatus, registeredAt: record.registeredAt,
    } });
  } catch (error) {
    console.error('[bonanza:login]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Could not sign you in.' });
  }
});

router.post('/register', async (req, res) => {
  try {
    await ensureDbConnected();
    const body = req.body || {};
    const fullName = String(body.fullName || body.name || '').trim().replace(/\s+/g, ' ');
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || body.phoneNumber || '').trim();
    if (!fullName || fullName.length > 120) return res.status(400).json({ success: false, error: 'Please enter your full name.' });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });

    let record;
    try {
      record = await BonanzaWaitlist.create({
        fullName,
        email,
        phone,
        registrationSource: 'bonanza_campaign',
        existingFields: Object.fromEntries(Object.entries(body).filter(([key]) => !['fullName', 'name', 'email', 'phone', 'phoneNumber'].includes(key)).slice(0, 50)),
      });
    } catch (error) {
      if (error?.code === 11000) return res.status(200).json({ success: true, duplicate: true, message: 'You’re already on the Koombo list! Stay tuned for exciting updates.' });
      throw error;
    }

    record.welcomeEmailAttempts = 1;
    try {
      record.welcomeEmailMessageId = await sendWelcome(record);
      record.welcomeEmailStatus = 'sent';
      record.welcomeEmailSentAt = new Date();
      record.welcomeEmailError = '';
    } catch (error) {
      record.welcomeEmailStatus = 'failed';
      record.welcomeEmailError = error instanceof Error ? error.message : 'Email delivery failed';
    }
    await record.save();

    return res.status(201).json({
      success: true,
      duplicate: false,
      message: 'You’re officially on the Koombo list! 💜\n\nThank you for joining the Koombo Bonanza. Koombo is getting ready to introduce a new way to discover, connect and shop. You’re now part of our growing early community.\n\nKeep an eye on your inbox for updates!',
      emailStatus: record.welcomeEmailStatus,
    });
  } catch (error) {
    console.error('[bonanza:register]', error);
    return res.status(500).json({ success: false, error: 'We could not save your registration. Please try again.' });
  }
});

router.get('/admin/stats', requireAdmin, async (_req, res) => {
  await ensureDbConnected();
  const now = new Date();
  const startToday = new Date(now); startToday.setHours(0, 0, 0, 0);
  const startWeek = new Date(startToday); startWeek.setDate(startWeek.getDate() - 6);
  const [total, today, week, sent, pending, failed] = await Promise.all([
    BonanzaWaitlist.countDocuments({}),
    BonanzaWaitlist.countDocuments({ registeredAt: { $gte: startToday } }),
    BonanzaWaitlist.countDocuments({ registeredAt: { $gte: startWeek } }),
    BonanzaWaitlist.countDocuments({ welcomeEmailStatus: 'sent' }),
    BonanzaWaitlist.countDocuments({ welcomeEmailStatus: 'pending' }),
    BonanzaWaitlist.countDocuments({ welcomeEmailStatus: 'failed' }),
  ]);
  res.json({ success: true, data: { total, today, week, sent, pending, failed } });
});

router.get('/admin/registrations', requireAdmin, async (req, res) => {
  await ensureDbConnected();
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const search = String(req.query.search || '').trim();
  const status = String(req.query.status || '').trim();
  const date = String(req.query.date || '').trim();
  const filter = {};
  if (search) filter.$or = [{ fullName: { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }, { email: { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }];
  if (['pending', 'sent', 'failed'].includes(status)) filter.welcomeEmailStatus = status;
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) { const start = new Date(`${date}T00:00:00.000Z`); const end = new Date(start); end.setUTCDate(end.getUTCDate() + 1); filter.registeredAt = { $gte: start, $lt: end }; }
  const [items, total] = await Promise.all([BonanzaWaitlist.find(filter).sort({ registeredAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), BonanzaWaitlist.countDocuments(filter)]);
  res.json({ success: true, data: items, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
});

router.get('/admin/registrations/:id', requireAdmin, async (req, res) => {
  await ensureDbConnected();
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, error: 'Registration not found.' });
  const record = await BonanzaWaitlist.findById(req.params.id).lean();
  if (!record) return res.status(404).json({ success: false, error: 'Registration not found.' });
  res.json({ success: true, data: record });
});

router.patch('/admin/registrations/:id/status', requireAdmin, async (req, res) => {
  await ensureDbConnected();
  const waitlistStatus = String(req.body?.waitlistStatus || '').trim();
  if (!['New', 'Contacted', 'Early Community Member', 'Launch Notified'].includes(waitlistStatus)) return res.status(400).json({ success: false, error: 'Invalid waitlist status.' });
  const update = { waitlistStatus };
  if (waitlistStatus === 'Contacted') update.lastContactedAt = new Date();
  const record = await BonanzaWaitlist.findByIdAndUpdate(req.params.id, { $set: update }, { new: true, runValidators: true }).lean();
  if (!record) return res.status(404).json({ success: false, error: 'Registration not found.' });
  res.json({ success: true, data: record });
});

router.post('/admin/registrations/:id/retry', requireAdmin, async (req, res) => {
  await ensureDbConnected();
  const record = await BonanzaWaitlist.findById(req.params.id);
  if (!record) return res.status(404).json({ success: false, error: 'Registration not found.' });
  if (record.welcomeEmailStatus === 'sent') return res.json({ success: true, alreadySent: true, data: record });
  record.welcomeEmailAttempts = (record.welcomeEmailAttempts || 0) + 1;
  try {
    record.welcomeEmailMessageId = await sendWelcome(record);
    record.welcomeEmailStatus = 'sent';
    record.welcomeEmailSentAt = new Date();
    record.welcomeEmailError = '';
  } catch (error) {
    record.welcomeEmailStatus = 'failed';
    record.welcomeEmailError = error instanceof Error ? error.message : 'Email delivery failed';
  }
  await record.save();
  res.json({ success: record.welcomeEmailStatus === 'sent', data: record, error: record.welcomeEmailStatus === 'failed' ? record.welcomeEmailError : undefined });
});

router.get('/admin/export', requireAdmin, async (req, res) => {
  await ensureDbConnected();
  const records = await BonanzaWaitlist.find({}).sort({ registeredAt: -1 }).lean();
  const rows = [['Full Name', 'Email Address', 'Phone Number', 'Registration Date', 'Registration Source', 'Welcome Email Status', 'Waitlist Status']];
  records.forEach((r) => rows.push([r.fullName, r.email, r.phone, r.registeredAt?.toISOString(), r.registrationSource, r.welcomeEmailStatus, r.waitlistStatus]));
  const csv = rows.map((row) => row.map(escapeCsv).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="koombo-bonanza-waitlist.csv"');
  res.send(`\ufeff${csv}`);
});

async function verifyGoogleCredential(idToken) {
  const configuredClientIds = getConfiguredGoogleClientIds();
  if (!configuredClientIds.length) {
    const error = new Error('Google sign-in is not configured. Please try again later.');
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
  } catch (_error) {
    const error = new Error('Could not verify your Google account. Please try again.');
    error.status = 502;
    throw error;
  }
  if (!response.ok) {
    const error = new Error('Google sign-in could not verify this account.');
    error.status = 401;
    throw error;
  }

  const claims = await response.json();
  const verifiedEmail = claims.email_verified === true || claims.email_verified === 'true';
  const validAudience = Boolean(claims.aud && configuredClientIds.includes(String(claims.aud)));
  const validIssuer = ['accounts.google.com', 'https://accounts.google.com'].includes(String(claims.iss));
  const expiresAt = Number(claims.exp || 0);
  if (!validAudience || !validIssuer || expiresAt <= Math.floor(Date.now() / 1000) || !verifiedEmail || !claims.email || !claims.sub) {
    const error = new Error('Google returned an invalid or unverified account.');
    error.status = 401;
    throw error;
  }

  return {
    id: String(claims.sub),
    email: String(claims.email).trim().toLowerCase(),
    fullName: String(claims.name || claims.given_name || '').trim(),
    avatarUrl: String(claims.picture || '').trim(),
  };
}

function getConfiguredGoogleClientIds() {
  return Array.from(new Set(
    [process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_ID]
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .filter((value) => !/your_|your-google|your_google_client_id_here|google_client_id_here|example|placeholder/i.test(value)),
 ));
}

module.exports = router;
