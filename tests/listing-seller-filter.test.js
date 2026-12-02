const test = require('node:test');
const assert = require('node:assert/strict');
const { buildListingQuery } = require('../services/listingQueryService');
const { hasSellerAuthorization, authenticate } = require('../routes/seller-auth');

test('seller dashboard queries only include listings for the current seller', () => {
  const query = buildListingQuery({
    status: 'active',
    sellerId: '507f1f77bcf86cd799439011',
    category: 'Electronics',
    search: 'laptop',
  });

  assert.deepEqual(query, {
    status: 'active',
    sellerId: '507f1f77bcf86cd799439011',
    category: 'Electronics',
    $or: [
      { title: { $regex: 'laptop', $options: 'i' } },
      { sellerName: { $regex: 'laptop', $options: 'i' } },
      { sellerEmail: { $regex: 'laptop', $options: 'i' } },
    ],
  });
});

test('seller auth is only enforced when a bearer token is present', () => {
  const noTokenReq = { get: () => '' };
  const bearerTokenReq = { get: (header) => header === 'authorization' ? 'Bearer demo-token' : '' };

  assert.equal(hasSellerAuthorization(noTokenReq), false);
  assert.equal(hasSellerAuthorization(bearerTokenReq), true);
});

test('invalid bearer tokens are ignored for listing access and do not trigger seller sign-in errors', async () => {
  const req = { get: (header) => header === 'authorization' ? 'Bearer invalid-token' : '' };
  const seller = await authenticate(req);

  assert.equal(seller, null);
});
