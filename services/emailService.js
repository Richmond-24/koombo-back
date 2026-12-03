const { Resend } = require('resend');

function buildSellerWelcomeTemplateVariables(seller) {
  const fullName = seller?.fullName || 'Seller';
  const businessName = seller?.businessName || 'Your business';
  const categories = Array.isArray(seller?.categories) && seller.categories.length > 0
    ? seller.categories.join(', ')
    : 'General';

  const sellerId = seller?._id ? seller._id.toString() : seller?.id || 'unknown';

  return {
    FIRST_NAME: fullName.split(' ')[0] || 'Seller',
    FULL_NAME: fullName,
    BUSINESS_NAME: businessName,
    EMAIL: seller?.email || '',
    PHONE: seller?.phone || 'Not provided',
    LOCATION: seller?.location || 'Not provided',
    CATEGORY: categories,
    SELLER_ID: sellerId,
    DASHBOARD_URL: process.env.SELLER_DASHBOARD_URL || 'https://koomboapp.com/sellers',
    BRAND_NAME: 'Koombo',
  };
}

async function sendSellerWelcomeEmail(seller) {
  const fromAddress = process.env.RESEND_FROM_EMAIL || 'Koombo Team <support@koomboapp.com>';
  const apiKey = process.env.RESEND_API_KEY;
  const templateId = process.env.RESEND_SELLER_WELCOME_TEMPLATE_ID || 'd747f598-2539-4b12-b700-e939b1e13b6c';

  if (!apiKey) {
    return { sent: false, skipped: true, reason: 'Missing RESEND_API_KEY' };
  }

  if (!templateId) {
    return { sent: false, skipped: true, reason: 'Missing RESEND_SELLER_WELCOME_TEMPLATE_ID' };
  }

  if (!seller?.email) {
    return { sent: false, skipped: true, reason: 'Seller email missing' };
  }

  try {
    const resend = new Resend(apiKey);
    const variables = buildSellerWelcomeTemplateVariables(seller);

    const result = await resend.emails.send({
      from: fromAddress,
      to: [seller.email],
      template: {
        id: templateId,
        variables,
      },
      headers: {
        'Idempotency-Key': `seller-welcome-${seller._id || seller.id || seller.email}`,
      },
    });

    if (result?.error) {
      console.error('Resend welcome email failed:', result.error);
      return { sent: false, skipped: false, reason: result.error.message || 'Resend send error' };
    }

    return { sent: true, skipped: false, id: result?.data?.id || null };
  } catch (error) {
    console.error('Resend welcome email exception:', error && error.message ? error.message : error);
    return { sent: false, skipped: false, reason: error && error.message ? error.message : 'Unknown Resend error' };
  }
}

async function sendTelegramLinkCode(email, code) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { sent: false, reason: 'Email service is not configured' };
  const from = process.env.RESEND_FROM_EMAIL || 'Koombo <no-reply@koombo.app>';
  const resend = new Resend(apiKey);
  const result = await resend.emails.send({
    from,
    to: [email],
    subject: 'Your Koombo Telegram connection code',
    text: `Your Koombo Telegram connection code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`,
  });
  if (result?.error) throw new Error(result.error.message || 'Email send failed');
  return { sent: true };
}

function buildGeneralWelcomeTemplateVariables(user) {
  const fullName = String(user?.fullName || user?.name || 'Koombo User').trim();
  const email = String(user?.email || '').trim().toLowerCase();
  const firstName = fullName.split(/\s+/)[0] || 'there';

  return {
    FIRST_NAME: firstName,
    FULL_NAME: fullName,
    EMAIL: email,
  };
}

async function sendGeneralWelcomeEmail(user) {
  const apiKey = process.env.RESEND_API_KEY;
  const templateId = process.env.RESEND_WELCOME_TEMPLATE_ID
    || process.env.RESEND_GENERAL_WELCOME_TEMPLATE_ID
    || '11d2465b-3492-4f26-8d84-aea0a8704f65';
  const fromAddress = process.env.RESEND_FROM_EMAIL || 'Koombo Team <support@koomboapp.com>';
  const email = String(user?.email || '').trim().toLowerCase();

  if (!apiKey) return { sent: false, skipped: true, reason: 'Missing RESEND_API_KEY' };
  if (!templateId) return { sent: false, skipped: true, reason: 'Missing RESEND_GENERAL_WELCOME_TEMPLATE_ID' };
  if (!email) return { sent: false, skipped: true, reason: 'General-user email missing' };

  try {
    const resend = new Resend(apiKey);
    const result = await resend.emails.send({
      from: fromAddress,
      to: [email],
      template: {
        id: templateId,
        variables: buildGeneralWelcomeTemplateVariables({ ...user, email }),
      },
      headers: {
        'Idempotency-Key': `general-welcome-${user._id || user.id || email}`,
      },
    });

    if (result?.error) {
      console.error('[general-welcome-email]', result.error);
      return { sent: false, skipped: false, reason: result.error.message || 'Resend send error' };
    }

    return { sent: true, skipped: false, id: result?.data?.id || null };
  } catch (error) {
    console.error('[general-welcome-email]', error?.message || error);
    return { sent: false, skipped: false, reason: error?.message || 'Unknown Resend error' };
  }
}

module.exports = {
  buildSellerWelcomeTemplateVariables,
  sendSellerWelcomeEmail,
  buildGeneralWelcomeTemplateVariables,
  sendGeneralWelcomeEmail,
  sendTelegramLinkCode,
};
