const { MongoClient } = require('mongodb');
const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/unimart';

async function run() {
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db();
    const coll = db.collection('sellers');

    console.log('Indexes for sellers:');
    const indexes = await coll.indexes();
    console.log(indexes);

    const target = indexes.find(i => i.name === 'user_1');
    if (target) {
      console.log('Dropping index user_1');
      await coll.dropIndex('user_1');
      console.log('Dropped user_1');
    } else {
      console.log('No user_1 index present');
    }
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    await client.close();
  }
}

run();
