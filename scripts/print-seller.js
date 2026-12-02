const { MongoClient, ObjectId } = require('mongodb');
const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/unimart';
const id = process.argv[2] || process.env.SELLER_ID;
if (!id) { console.error('Usage: node print-seller.js <sellerId>'); process.exit(1); }

async function run() {
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db();
    const coll = db.collection('sellers');
    const doc = await coll.findOne({ _id: new ObjectId(id) });
    console.log(JSON.stringify(doc, null, 2));
  } catch (err) {
    console.error(err);
  } finally {
    await client.close();
  }
}

run();
