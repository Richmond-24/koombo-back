'use strict';

/**
 * Telegram connection routes for sellers.
 *
 * The seller dashboard and the signup wizard both connect a Telegram account
 * through here. There are two ways to obtain a deep link:
 *
 *   POST /api/sellers/telegram/connect            (signed-in seller)
 *   POST /api/sellers/telegram-link/request       (signup, sellerId + email)
 *
 * Both return the same payload, and both are backed by the single-use token
 * flow in telegramLinkService. Status polling is available with or without a
 * session (via a nonce) so the onboarding step can confirm the connection the
 * moment the seller presses Start in Telegram.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const mongoose = require('mongoose');
const Seller = require('../models/Seller');
const { requireSellerAuth, hasSellerAuthorization, authenticate } = require('./seller-auth');
const {
  issueTelegramConnectLink,
  publicTelegramStatus,
  createConnectState,
  getConnectState,
  disconnectTelegramSeller,
  TELEGRAM_CONNECT_TTL_MS,
} = require('../services/telegramLinkService');

const router = express.Router();

const connectLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 20,
  message: { success: false, error: 'Too many Telegram connection attempts. Wait a few minutes and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const statusLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  message: { success: false, error: 'Too many Telegram status checks. Slow down and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NONCE_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;

function databaseUnavailable() {
  return mongoose.connection.readyState !== 1;
}

function failure(res, error, fallback) {
  if (error?.status) return res.status(error.status).json({ success: false, error: error.message });
  if (databaseUnavailable()) {
    return res.status(503).json({ success: false, error: 'Seller database is unavailable. Try again in a moment.' });
  }
  return res.status(500).json({ success: false, error: fallback });
}

/**
 * Resolves the seller for a connect request.
 *
 * A signed-in seller is authoritative. During signup the wizard only has the
 * seller id and the email typed into the form, so that pair must match.
 */
async function resolveSeller(req) {
  const body = req.body || {};
  const sellerId = String(body.sellerId || '').trim();
  const email = String(body.email || '').trim().toLowerCase().slice(0, 254);

  if (hasSellerAuthorization(req)) {
    const sessionSeller = await authenticate(req);
    if (!sessionSeller) {
      const error = new Error('Your seller session has expired. Sign in again to connect Telegram.');
      error.status = 401;
      throw error;
    }
    if (sellerId && String(sessionSeller._id) !== sellerId) {
      const error = new Error('This Telegram connection request does not match your signed-in seller account.');
      error.status = 403;
      throw error;
    }
    return sessionSeller;
  }

  if (!sellerId && !email) {
    const error = new Error('Sign in to connect Telegram, or provide your seller account id.');
    error.status = 400;
    throw error;
  }
  if (email && !EMAIL_PATTERN.test(email)) {
    const error = new Error('Enter a valid seller email address.');
    error.status = 400;
    throw error;
  }

  const seller = sellerId
    ? await Seller.findById(sellerId)
    : await Seller.findOne({ email });

  if (!seller) {
    const error = new Error('Seller account not found for this Telegram connection request.');
    error.status = 404;
    throw error;
  }
  if (sellerId && email && String(seller.email || '').toLowerCase() !== email) {
    const error = new Error('The email does not match this seller account.');
    error.status = 403;
    throw error;
  }
  return seller;
}

async function connectHandler(req, res) {
  try {
    const seller = await resolveSeller(req);
    const nonce = String(req.body?.nonce || '').trim();
    const requestNonce = NONCE_PATTERN.test(nonce) ? nonce : null;
    const stateSellerId = String(seller._id);
    const connectState = requestNonce
      ? await createConnectState({ sellerId: stateSellerId, nonce: requestNonce })
      : null;
    const { telegramLink, expiresAt, sellerId } = await issueTelegramConnectLink(seller, connectState?.nonce || requestNonce || null);

    return res.json({
      success: true,
      sellerId,
      telegramLink,
      expiresAt,
      nonce: connectState?.nonce || requestNonce || null,
      botUsername: publicTelegramStatus(seller).botUsername,
      alreadyConnected: Boolean(seller.telegramConnected),
      status: publicTelegramStatus(seller),
    });
  } catch (error) {
    console.error('[telegramLink] request failed:', error?.stack || error);
    return failure(res, error, 'Unable to open Telegram. Check the backend logs for the request failure.');
  }
}

async function statusHandler(req, res) {
  try {
    const nonce = String(req.query.nonce || req.params.nonce || '').trim();
    const sellerId = String(req.query.sellerId || req.params.sellerId || '').trim();

    // A nonce belongs to the onboarding step and is the only credential the
    // wizard has right after signup. It reveals nothing beyond the Telegram
    // handle the seller is about to connect.
    if (nonce && NONCE_PATTERN.test(nonce)) {
      const state = await getConnectState(nonce);
      const expired = state && state.status === 'pending' && state.expiresAt && new Date(state.expiresAt).getTime() < Date.now();
      // An unknown nonce (or an unreachable database) is reported as pending:
      // the wizard keeps polling instead of flashing a scary error, and a real
      // connection still flips it to connected on the next attempt.
      return res.json({
        success: true,
        connected: state?.status === 'connected',
        status: expired ? 'expired' : state?.status || 'pending',
        sellerId: state?.sellerId ? String(state.sellerId) : null,
        telegramUsername: state?.telegramUsername || null,
        telegramUserId: state?.telegramUserId || null,
        botUsername: publicTelegramStatus(null).botUsername,
      });
    }

    // A malformed nonce is a client bug, not "missing credentials" — say so
    // clearly so the wizard can show the right message.
    if (nonce && !NONCE_PATTERN.test(nonce)) {
      return res.status(400).json({ success: false, error: 'The connection reference is invalid. Press Connect Telegram again.' });
    }
    if (!sellerId) {
      return res.status(400).json({ success: false, error: 'A sellerId or nonce is required.' });
    }

    let seller = null;
    if (hasSellerAuthorization(req)) {
      const sessionSeller = await authenticate(req);
      if (sessionSeller && String(sessionSeller._id) === sellerId) seller = sessionSeller;
    }
    if (!seller && mongoose.Types.ObjectId.isValid(sellerId)) {
      seller = await Seller.findById(sellerId);
    }
    if (!seller) return res.status(404).json({ success: false, error: 'Seller not found.' });

    return res.json({ success: true, ...publicTelegramStatus(seller) });
  } catch (error) {
    console.error('[telegramStatus] failed:', error?.stack || error);
    return failure(res, error, 'Unable to fetch Telegram connection status.');
  }
}

// Signup wizard entry point (kept for backwards compatibility with older
// clients that only know this URL).
router.post('/telegram-link/request', connectLimiter, connectHandler);

// Dashboard + wizard entry point.
router.post('/telegram/connect', connectLimiter, connectHandler);

// Status by seller id.
router.get('/:sellerId/telegram-status', statusLimiter, statusHandler);

// Status by onboarding nonce.
router.get('/telegram/status', statusLimiter, statusHandler);

// Signed-in seller can disconnect Telegram (for example before switching to
// another Telegram account).
router.post('/telegram/disconnect', connectLimiter, requireSellerAuth, async (req, res) => {
  try {
    await disconnectTelegramSeller(req.seller);
    return res.json({ success: true, ...publicTelegramStatus(req.seller) });
  } catch (error) {
    console.error('[telegramDisconnect] failed:', error?.stack || error);
    return failure(res, error, 'Unable to disconnect Telegram right now.');
  }
});

router.get('/telegram/config', (req, res) => res.json({
  success: true,
  botUsername: publicTelegramStatus(null).botUsername,
  connectTtlMs: TELEGRAM_CONNECT_TTL_MS,
}));

module.exports = router;
