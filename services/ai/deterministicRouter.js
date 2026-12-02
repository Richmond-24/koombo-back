'use strict';

const MAX_TEXT = 1000;

function clean(text) {
  return String(text || '').trim().slice(0, MAX_TEXT).replace(/\s+/g, ' ');
}

function moneyValue(value) {
  const amount = Number(String(value || '').replace(/,/g, ''));
  return Number.isFinite(amount) && amount > 0 ? amount : undefined;
}

function result(intent, args = {}) { return { handled: true, intent, arguments: args, confidence: 1 }; }

function routeDeterministically(input) {
  const text = clean(input);
  if (!text) return { handled: false };
  const value = text.toLowerCase().replace(/[!?.,]+$/g, '').trim();

  if (/^(yes|yes please|yeah|yeah please|yep|confirm|confirm it|confirmed|do it|go ahead|okay|ok)$/.test(value)) return result('CONFIRM');
  if (/^(no|no thanks|nope|don't|don't do it|do not|cancel|stop|never mind|nevermind)$/.test(value)) return result('CANCEL');
  if (/^(skip|pass)$/.test(value)) return result('SKIP');
  if (/^(help|what can you do|show help)$/.test(value)) return result('HELP');

  if (/\b(how much (did i|have i) (make|earn)|revenue|earnings|payments?|orders?)\b/.test(value)) return result('UNAVAILABLE_BUSINESS_DATA');
  if (/\b(low stock|running low|almost out|out of stock|low on stock)\b/.test(value)) {
    const match = value.match(/(?:at|below|under)\s+(\d+)\b/);
    return result('GET_LOW_STOCK', match ? { lowStockThreshold: Number(match[1]) } : {});
  }
  if (/\b(show|list|display|view|what are)\b.*\b(my )?(products|listings|items)\b|\bmy products\b/.test(value)) return result('GET_PRODUCTS');
  if (/\b(show|check|view|what is|how much|how many)\b.*\b(my )?(stock|inventory|units)\b|\b(check inventory|show my stock)\b/.test(value)) return result('GET_INVENTORY');
  if (/\b(show|view|check|read)\b.*\b(my )?(buyer )?messages\b|\bnew buyer message\b/.test(value)) return result('GET_MESSAGES');

  const productCreate = /\b(add|create|list|sell)\b(?:\s+(?:a|an|new|this|my))?\s+(?:product|listing)\b|\b(i want to list|i want to add|list a product|add a product)\b|^(?:add|create|list)\s+(?:my\s+)?(?:new\s+)?[a-z0-9]/.test(value);
  if (productCreate) {
    const args = {};
    const priceMatch = value.match(/(?:gh₵|ghs?\s*)?([0-9][0-9,]*(?:\.\d{1,2})?)\s*(?:cedis?|ghs?)\b|\b(?:for|at)\s+(?:gh₵\s*)?([0-9][0-9,]*(?:\.\d{1,2})?)/);
    const stockMatch = value.match(/\b(?:stock|available|units?|quantity)\s*(?:is|of|:)?\s*(\d+)\b|\b(\d+)\s+(?:units?|available)\b/);
    if (priceMatch) args.price = moneyValue(priceMatch[1]);
    if (priceMatch && !args.price) args.price = moneyValue(priceMatch[2]);
    if (stockMatch) args.stock = Number(stockMatch[1] || stockMatch[2]);
    const named = text.match(/\b(?:called|named)\s+(.+?)(?=\s+(?:for|at|with)\s+|$)/i);
    let rawName = named?.[1] || text.replace(/^(?:i\s+want\s+to\s+)?(?:add|create|list|sell)\s+(?:(?:my|a|an)\s+)?(?:new\s+)?/i, '');
    rawName = rawName.replace(/\s+(?:for|at|with)\s+.+$/i, '');
    const fieldStart = rawName.search(/[,;]\s*(?:gh₵\s*)?\d|\b(?:price|stock|quantity)\s*(?:is|of|:)?\s*\d/i);
    if (fieldStart >= 0) rawName = rawName.slice(0, fieldStart);
    rawName = rawName.replace(/[.,;\s]+$/g, '');
    if (rawName && !/^(?:a )?(?:product|listing)$/i.test(rawName)) args.name = rawName.trim().slice(0, 160);
    return result('CREATE_PRODUCT', args);
  }

  const priceMatch = value.match(/\b(?:change|update|set|make)\s+(?:the\s+)?price\s+(?:of\s+)?(.+?)\s+(?:to|at)\s+(?:gh₵\s*)?([0-9][0-9,]*(?:\.\d{1,2})?)(?:\s*(?:cedis?|ghs?))?$/)
    || value.match(/\b(?:change|update|set|make)\s+(?:the\s+)?(.+?)\s+price\s+(?:to|at)\s+(?:gh₵\s*)?([0-9][0-9,]*(?:\.\d{1,2})?)(?:\s*(?:cedis?|ghs?))?$/);
  if (priceMatch) {
    const price = moneyValue(priceMatch[2]);
    if (price) return result('UPDATE_PRICE', { productName: priceMatch[1].replace(/^(?:the|my)\s+/i, '').trim(), price });
  }

  const stockMatch = value.match(/\b(?:set|update|change)\s+(?:the\s+)?(?:stock|quantity|inventory)\s+(?:of\s+)?(.+?)\s+(?:to|at)\s+(\d+)\b/)
    || value.match(/\b(?:set|update|change)\s+(?:the\s+)?(.+?)\s+(?:stock|quantity|inventory)\s+(?:to|at)\s+(\d+)\b/)
    || value.match(/\bi have\s+(\d+)\s+(.+?)\s+in stock\b/);
  if (stockMatch) {
    const reverse = value.startsWith('i have');
    return result('UPDATE_STOCK', { productName: (reverse ? stockMatch[2] : stockMatch[1]).replace(/^(?:the|my)\s+/i, '').trim(), stock: Number(reverse ? stockMatch[1] : stockMatch[2]) });
  }

  const deletion = value.match(/\b(?:delete|remove|discard)\s+(?:the\s+)?(.+?)(?:\s+product|\s+listing)?$/);
  if (deletion && !/\b(delete|remove) (?:my )?(?:message|chat|conversation)\b/.test(value)) return result('DELETE_PRODUCT', { productName: deletion[1].trim() });

  const productLookup = value.match(/\b(?:how many|how much|stock of|inventory of|details for|show me|show)\s+(?:units of\s+)?(?:the\s+)?(.+?)(?:\s+do i have|\s+in stock|\s+inventory)?$/);
  if (productLookup && productLookup[1] && !['products', 'listings', 'inventory', 'stock'].includes(productLookup[1])) {
    return result('GET_PRODUCT', { productName: productLookup[1].trim() });
  }
  return { handled: false };
}

module.exports = { routeDeterministically };
