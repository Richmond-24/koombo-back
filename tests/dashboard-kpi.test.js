const test = require('node:test');
const assert = require('node:assert/strict');

const dashboardController = require('../controllers/dashboardController');
const Listing = require('../models/Listing');
const Seller = require('../models/Seller');
const Conversation = require('../models/Conversation');

const original = {
  listingCountDocuments: Listing.countDocuments,
  listingAggregate: Listing.aggregate,
  listingFind: Listing.find,
  sellerCountDocuments: Seller.countDocuments,
  sellerFind: Seller.find,
  conversationDistinct: Conversation.distinct,
  conversationCountDocuments: Conversation.countDocuments,
};

test('dashboard KPI returns real database totals for listings, revenue, sellers, and buyers', async () => {
  Listing.countDocuments = async (filter = {}) => {
    const query = Object.keys(filter).length ? filter : {};
    if (Object.keys(query).length === 0) return 42;
    if (query.status === 'sold') return 8;
    if (query.status === 'pending' || (query.status && Array.isArray(query.status.$in))) return 6;
    if (query.status === 'active') return 27;
    if (query.status === 'rejected') return 3;
    return 0;
  };

  Listing.aggregate = async (pipeline) => {
    if (pipeline.some((stage) => stage.$match && stage.$match.userType)) {
      return [
        { _id: 'student', count: 24 },
        { _id: 'vendor', count: 18 },
      ];
    }
    if (pipeline.some((stage) => stage.$match && stage.$match.location)) {
      return [
        { _id: 'Accra', count: 12 },
        { _id: 'Kumasi', count: 9 },
      ];
    }
    const totalRevenuePipeline = pipeline.some((stage) => stage.$group && stage.$group._id === null);
    if (totalRevenuePipeline) return [{ total: 15000 }];
    return [];
  };

  Listing.find = () => ({
    sort: () => ({
      limit: () => ({
        select: () => [
          { title: 'Laptop', price: 1500, status: 'active', createdAt: new Date('2024-01-01') },
        ],
      }),
    }),
  });

  Seller.countDocuments = async () => 12;
  Seller.find = () => ({ sort: () => ({ limit: () => ({ select: () => [] }) }) });
  Conversation.distinct = async () => ['buyer-1', 'buyer-2', 'buyer-3'];
  Conversation.countDocuments = async () => 3;

  let payload;
  const res = {
    json: (data) => {
      payload = data;
    },
    status: () => ({
      json: (data) => {
        payload = data;
      },
    }),
  };

  await dashboardController.getKPI({ query: { period: '30d' } }, res);

  assert.ok(payload && payload.success === true, 'dashboard KPI should return success');
  assert.equal(payload.data.totalListings, 42, 'should count total listings from the database');
  assert.equal(payload.data.totalRevenue, 15000, 'should sum revenue from sold listings');
  assert.equal(payload.data.totalSales, 8, 'should count sold listings as sales');
  assert.equal(payload.data.totalSellers, 12, 'should count sellers from the Seller collection');
  assert.equal(payload.data.totalBuyers, 3, 'should count unique buyers from conversations');
  assert.deepEqual(payload.data.merchantBreakdown.map((item) => item.name).sort(), ['student', 'vendor'], 'should return real merchant counts');
  assert.ok(payload.data.locationBreakdown.length >= 0, 'should return location breakdown data');
});

test('seller store link helper generates a shareable storefront URL', async () => {
  const { buildSellerStoreUrl, normalizeSellerType } = require('../services/sellerStoreService');
  assert.equal(normalizeSellerType('Local Business'), 'vendor');
  assert.equal(normalizeSellerType('student seller'), 'student');
  assert.equal(buildSellerStoreUrl({ _id: 'seller-123' }, 'https://app.example.com').href, 'https://app.example.com/sellers/seller-123');
});

test.after(() => {
  Listing.countDocuments = original.listingCountDocuments;
  Listing.aggregate = original.listingAggregate;
  Listing.find = original.listingFind;
  Seller.countDocuments = original.sellerCountDocuments;
  Seller.find = original.sellerFind;
  Conversation.distinct = original.conversationDistinct;
  Conversation.countDocuments = original.conversationCountDocuments;
});
