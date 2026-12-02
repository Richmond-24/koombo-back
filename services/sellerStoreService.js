'use strict';

function normalizeSellerType(value) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');

  if (!normalized) return 'student';

  const aliases = {
    student: 'student',
    'student seller': 'student',
    'student-seller': 'student',
    'student seller local': 'student',
    local: 'vendor',
    vendor: 'vendor',
    'local business': 'vendor',
    'local-business': 'vendor',
    'local vendor': 'vendor',
    'local-vendor': 'vendor',
    business: 'vendor',
    merchant: 'vendor',
    'local merchant': 'vendor',
    'business seller': 'vendor',
    'local seller': 'vendor',
  };

  return aliases[normalized] || (normalized.includes('student') ? 'student' : 'vendor');
}

function buildSellerStoreUrl(seller, baseUrl = 'http://localhost:3000') {
  const id = seller?._id ? String(seller._id) : seller?.id || seller?.sellerId;
  if (!id) {
    throw new Error('Seller id is required to build a store link.');
  }

  const url = new URL(baseUrl || 'http://localhost:3000');
  url.pathname = `/sellers/${encodeURIComponent(id)}`;
  return url;
}

module.exports = {
  normalizeSellerType,
  buildSellerStoreUrl,
};
