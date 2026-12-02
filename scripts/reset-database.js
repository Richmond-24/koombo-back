'use strict';

require('dotenv').config();
const mongoose = require('mongoose');

async function resetDatabase() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not configured');

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 10000,
    socketTimeoutMS: 45000,
  });

  const databaseName = mongoose.connection.name;
  const collectionsBefore = await mongoose.connection.db.listCollections().toArray();

  console.log(`Dropping database: ${databaseName}`);
  console.log(`Collections: ${collectionsBefore.map((collection) => collection.name).join(', ') || 'none'}`);

  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();

  console.log(`Database '${databaseName}' reset successfully.`);
}

resetDatabase().catch((error) => {
  console.error(`Database reset failed: ${error.message}`);
  process.exitCode = 1;
});
