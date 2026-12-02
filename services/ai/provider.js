'use strict';

const PROVIDER = String(process.env.AI_PROVIDER || 'openrouter').trim().toLowerCase();

function getProvider() {
  if (PROVIDER === 'openrouter') return require('./openrouterProvider');
  throw Object.assign(new Error(`Unsupported AI provider: ${PROVIDER}`), { code: 'AI_PROVIDER_UNSUPPORTED' });
}

async function generateIntent(input) {
  return getProvider().generateIntent(input);
}

module.exports = { generateIntent };
