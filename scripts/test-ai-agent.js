const assert = require('assert');
const AgentSession = require('../models/AgentSession');
const { INTENTS } = require('../services/ai/openrouterProvider');
const { interpretMessage } = require('../services/ai/agentService');

assert.ok(AgentSession);
assert.ok(Array.isArray(INTENTS));
assert.ok(INTENTS.includes('CREATE_PRODUCT'));
assert.ok(INTENTS.includes('UPDATE_PRICE'));
assert.ok(INTENTS.includes('DELETE_PRODUCT'));
assert.equal(typeof interpretMessage, 'function');

console.log(`AI agent smoke test passed: ${INTENTS.length} structured intents registered.`);
