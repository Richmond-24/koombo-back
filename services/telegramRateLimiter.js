'use strict';

const buckets = new Map();

function allow(key, { limit = 30, windowMs = 60_000 } = {}) {
  const now = Date.now();
  const current = buckets.get(key) || { count: 0, expiresAt: now + windowMs };
  if (current.expiresAt <= now) { current.count = 0; current.expiresAt = now + windowMs; }
  if (current.count >= limit) return false;
  current.count += 1;
  buckets.set(key, current);
  return true;
}

module.exports = { allow };
