const fetch = require('node-fetch');

async function sendWebhook() {
  const url = process.env.BACKEND_URL || 'http://localhost:5000/api/telegram/webhook';
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET || '';

  const payload = {
    update_id: Date.now(),
    message: {
      message_id: 12345,
      from: {
        id: 99999999,
        is_bot: false,
        first_name: 'DemoFirst',
        last_name: 'DemoLast'
        // note: no username
      },
      chat: { id: 99999999, type: 'private' },
      date: Math.floor(Date.now() / 1000),
      text: '/start SOMESELLERID_dummytoken',
    },
  };

  const headers = { 'Content-Type': 'application/json' };
  if (secret) headers['x-telegram-bot-api-secret-token'] = secret;

  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
  const txt = await res.text();
  console.log('Status:', res.status);
  console.log('Body:', txt);
}

sendWebhook().catch(err => { console.error(err); process.exit(1); });
