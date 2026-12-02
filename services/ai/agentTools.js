'use strict';

// Compatibility export for any old imports. The model receives no callable
// business tools; only the structured intent schema is exposed to the provider.
const { INTENTS, intentSchema } = require('./openrouterProvider');

module.exports = { supportedIntents: INTENTS, intentSchema };
