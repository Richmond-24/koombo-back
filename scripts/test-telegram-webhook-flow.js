const API_BASE = process.env.BACKEND_URL || 'http://localhost:5000';

async function registerSeller() {
  const res = await fetch(`${API_BASE}/api/sellers/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Webhook Test',
      businessName: 'Webhook Inc',
      phone: '0244000001',
      email: `webhook${Date.now()}@example.com`,
      location: 'Accra',
      categories: ['Other'],
      status: 'pending',
      telegramConnected: false,
    }),
  });

  const data = await res.json();
  if (!res.ok) throw new Error('Register failed: ' + JSON.stringify(data));
  return data;
}

async function sendWebhook(sellerId, token) {
  const url = `${API_BASE}/api/telegram/webhook`;
  const payload = {
    update_id: Date.now(),
    message: {
      message_id: Math.floor(Math.random() * 100000),
      from: {
        id: Math.floor(Math.random() * 1000000),
        is_bot: false,
        first_name: 'WebhookFirst',
        last_name: 'WebhookLast'
        // username intentionally omitted
      },
      entities: [{ offset: 0, length: 6, type: 'bot_command' }],
      chat: { id: Math.floor(Math.random() * 1000000), type: 'private' },
      date: Math.floor(Date.now() / 1000),
      text: `/start ${sellerId}_${token}`,
    },
  };

  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const txt = await res.text();
  return { status: res.status, body: txt };
}

async function checkStatus(sellerId) {
  const res = await fetch(`${API_BASE}/api/sellers/${sellerId}/telegram-status`);
  const data = await res.json();
  return { status: res.status, data };
}

(async () => {
  try {
    console.log('Registering seller...');
    const reg = await registerSeller();
    console.log('Registered:', reg);

    const sellerId = reg.sellerId;
    const token = reg.telegramConnectionToken;

    console.log('Sending webhook connect (no username)...');
    const hook = await sendWebhook(sellerId, token);
    console.log('Webhook response:', hook.status, hook.body);

    console.log('Querying status...');
    // wait a moment for DB write
    await new Promise(r => setTimeout(r, 800));
    const status = await checkStatus(sellerId);
    console.log('Status response:', status.status, JSON.stringify(status.data, null, 2));
  } catch (err) {
    console.error('Test failed:', err);
    process.exit(1);
  }
})();
