#!/usr/bin/env node
/* Migration script: map legacy listing statuses to new lifecycle and optionally run tests.

Usage:
  node scripts/migrate-statuses.js --dry-run    # show changes without saving
  node scripts/migrate-statuses.js --confirm    # perform the update
  node scripts/migrate-statuses.js --test       # run internal tests (no DB needed)

This script uses MONGODB_URI from env or the default in .env (load with dotenv).
*/

const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const confirm = args.includes('--confirm');
const testMode = args.includes('--test');

if (testMode) {
  runTests();
  process.exit(0);
}

// load env if present
try { require('dotenv').config({ path: path.join(__dirname, '..', '.env') }); } catch (e) {}

const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.MONGO || process.env.MONGO_URL;
if (!MONGO_URI) {
  console.error('MONGO connection string not found in env (MONGODB_URI). Set it or run with --test.');
  process.exit(1);
}

const Listing = require(path.join(__dirname, '..', 'models', 'Listing'));

const STATUS_MAP = {
  pending: 'pending_review',
  active: 'approved'
};

async function migrate() {
  await mongoose.connect(MONGO_URI, { useNewUrlParser: true, useUnifiedTopology: true });
  console.log('Connected to MongoDB');

  const query = { status: { $in: Object.keys(STATUS_MAP) } };
  const listings = await Listing.find(query).lean();
  console.log(`Found ${listings.length} listings with legacy statuses`);

  for (const l of listings) {
    const newStatus = STATUS_MAP[l.status];
    if (!newStatus) continue;

    // check for duplicates by telegramMessageId if present
    if (l.telegramMessageId) {
      const dup = await Listing.findOne({ telegramMessageId: l.telegramMessageId, _id: { $ne: l._id } }).lean();
      if (dup) {
        console.warn(`Duplicate telegramMessageId detected for listing ${l._id} -> skipping update. Duplicate id: ${dup._id}`);
        continue;
      }
    }

    if (dryRun) {
      console.log(`[dry-run] ${l._id}: ${l.status} -> ${newStatus}`);
      continue;
    }

    if (!confirm) {
      console.log(`Run with --confirm to apply updates. Would update ${l._id}: ${l.status} -> ${newStatus}`);
      continue;
    }

    try {
      await Listing.updateOne({ _id: l._id }, { $set: { status: newStatus, updatedAt: new Date() } });
      console.log(`Updated ${l._id}: ${l.status} -> ${newStatus}`);
    } catch (e) {
      console.error(`Failed to update ${l._id}:`, e.message || e);
    }
  }

  await mongoose.disconnect();
  console.log('Migration complete');
}

function runTests() {
  const assert = require('assert');
  console.log('Running migrate-statuses unit tests (in-memory)');

  const sample = [
    { _id: '1', status: 'pending' },
    { _id: '2', status: 'active' },
    { _id: '3', status: 'approved' },
    { _id: '4', status: 'pending' }
  ];

  const transformed = sample.map(s => ({ ...s, status: STATUS_MAP[s.status] || s.status }));
  assert.strictEqual(transformed[0].status, 'pending_review');
  assert.strictEqual(transformed[1].status, 'approved');
  assert.strictEqual(transformed[2].status, 'approved');
  assert.strictEqual(transformed[3].status, 'pending_review');

  console.log('All tests passed');
}

// main
(async () => {
  try {
    await migrate();
  } catch (err) {
    console.error('Migration failed:', err);
    process.exit(1);
  }
})();
