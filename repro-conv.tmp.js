require('dotenv').config();
const mongoose = require('mongoose');
const svc = require('./services/messageRoutingService');
const Conversation = require('./models/Conversation');
(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const ids = await Conversation.distinct('sellerId', { status: 'open' });
  console.log('sellers with open conversations:', ids.length);
  for (const id of ids.slice(0, 5)) {
    try {
      const r = await svc.getSellerConversations(id, { limit: 20 });
      console.log('OK', id, 'items=', r.length);
    } catch (e) {
      console.log('FAIL', id, e.message);
      console.log(e.stack);
    }
  }
  await mongoose.disconnect();
})().catch(e => { console.error('FATAL', e); process.exit(1); });
