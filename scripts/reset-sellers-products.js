'use strict';

require('dotenv').config();
const mongoose = require('mongoose');

async function resetSellersAndProducts() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not configured');

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 10000,
    socketTimeoutMS: 45000,
  });

  const db = mongoose.connection.db;
  const collectionNames = await db.listCollections({}, { nameOnly: true }).toArray();
  const existing = new Set(collectionNames.map((collection) => collection.name));

  const collections = [
    'listings',
    'sellers',
    'conversations',
    'messages',
    'telegram_sessions',
    'telegram_connect_states',
    'telegram_message_mappings',
    'referrals',
    'commissionledgers',
  ];

  const deleted = {};
  for (const name of collections) {
    if (!existing.has(name)) {
      deleted[name] = 0;
      continue;
    }
    const result = await db.collection(name).deleteMany({});
    deleted[name] = result.deletedCount;
  }

  await mongoose.disconnect();
  console.log(`Reset complete for database '${mongoose.connection?.name || 'configured database'}'.`);
  console.log(JSON.stringify(deleted, null, 2));
}

resetSellersAndProducts().catch((error) => {
  console.error(`Seller and product reset failed: ${error.message}`);
  process.exitCode = 1;
});
