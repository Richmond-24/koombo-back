const { OAuth2Client } = require('google-auth-library');

function getConfiguredGoogleClientIds() {
  return Array.from(new Set([
    process.env.GOOGLE_CLIENT_ID,
    process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID,
  ].map((value) => String(value || '').trim()).filter((value) => value && !/^(?:your_|example|placeholder)/i.test(value))));
}

async function verifyGoogleCredential(idToken) {
  const token = String(idToken || '').trim();
  if (!token) {
    const error = new Error('Google credential is required.');
    error.status = 400;
    throw error;
  }

  const clientIds = getConfiguredGoogleClientIds();
  if (!clientIds.length) {
    const error = new Error('Google sign-in is not configured on this app.');
    error.status = 503;
    throw error;
  }

  try {
    const ticket = await new OAuth2Client().verifyIdToken({ idToken: token, audience: clientIds });
    const claims = ticket.getPayload();
    if (!claims) throw new Error('Google returned no verified claims.');

    if (!['accounts.google.com', 'https://accounts.google.com'].includes(String(claims.iss))) {
      const error = new Error('Google token issuer is invalid.');
      error.status = 401;
      throw error;
    }
    if (!clientIds.includes(String(claims.aud))) {
      const error = new Error('Google token audience mismatch.');
      error.status = 401;
      throw error;
    }
    if (claims.email_verified !== true) {
      const error = new Error('Google account email is not verified.');
      error.status = 401;
      throw error;
    }

    const email = String(claims.email || '').trim().toLowerCase();
    if (!email || !claims.sub) {
      const error = new Error('Google account is missing a verified email or subject.');
      error.status = 401;
      throw error;
    }

    return {
      id: String(claims.sub),
      email,
      fullName: String(claims.name || claims.given_name || '').trim(),
      avatarUrl: String(claims.picture || '').trim(),
    };
  } catch (cause) {
    if (cause?.status) throw cause;
    const error = new Error('Google sign-in could not verify this account.');
    error.status = 401;
    error.cause = cause;
    throw error;
  }
}

module.exports = { getConfiguredGoogleClientIds, verifyGoogleCredential };
