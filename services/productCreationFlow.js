'use strict';

const PROMPTS = {
  WAITING_FOR_MEDIA: '📦 Send a product photo or video first.',
  WAITING_FOR_NAME: 'What is the product name?',
  WAITING_FOR_PRICE: '💰 What is the price in Ghana cedis?',
  WAITING_FOR_STOCK: '📦 How many units are available? Send a whole number, or 0 if there are none right now.',
  WAITING_FOR_DESCRIPTION: '📝 Send a short description, or type Skip.',
};

const SUBCATEGORIES = {
  Electronics: ['Laptop', 'Mobile Phone', 'Tablet', 'Television', 'Audio', 'Camera', 'Accessories', 'Other'],
  'Tech Gadgets': ['Laptop', 'Mobile Phone', 'Tablet', 'Smartwatch', 'Gaming', 'Audio', 'Accessories', 'Other'],
  Fashion: ['Clothing', 'Shoes', 'Bags', 'Jewelry', 'Accessories', 'Other'],
  Books: ['Textbook', 'Novel', 'Course Material', 'Other'],
  Food: ['Prepared Food', 'Groceries', 'Drinks', 'Other'],
  'Home & Furniture': ['Furniture', 'Appliance', 'Home Decor', 'Kitchenware', 'Other'],
  Services: ['Repairs', 'Tutoring', 'Beauty', 'Professional Service', 'Other'],
  Events: ['Concert', 'Workshop', 'Sports', 'Other'],
  'Campus Life': ['Clothing', 'Electronics', 'Books', 'Supplies', 'Other'],
  'Second Hand': ['Laptop', 'Mobile Phone', 'Tablet', 'Clothing', 'Shoes', 'Furniture', 'Books', 'Other'],
  Other: ['Other'],
};

const DETAILS_BY_TYPE = {
  Laptop: [
    ['brand', 'Brand (for example HP, Dell, Lenovo, Apple)'],
    ['model', 'Model or series (or Skip)'],
    ['processor', 'Processor or CPU (or Skip)'],
    ['ram', 'RAM (or Skip)'],
    ['storage', 'Storage size and type, such as 512GB SSD (or Skip)'],
  ],
  'Mobile Phone': [
    ['brand', 'Brand (for example Apple, Samsung, Tecno)'],
    ['model', 'Model (or Skip)'],
    ['storage', 'Storage size, such as 128GB (or Skip)'],
    ['ram', 'RAM, if known (or Skip)'],
  ],
  Tablet: [['brand', 'Brand'], ['model', 'Model (or Skip)'], ['storage', 'Storage size (or Skip)']],
  Television: [['brand', 'Brand'], ['model', 'Model (or Skip)'], ['dimensions', 'Screen size, such as 55 inch (or Skip)']],
  Audio: [['brand', 'Brand (or Skip)'], ['model', 'Model or type (or Skip)']],
  Camera: [['brand', 'Brand'], ['model', 'Model (or Skip)']],
  Smartwatch: [['brand', 'Brand'], ['model', 'Model (or Skip)']],
  Gaming: [['brand', 'Brand or platform'], ['model', 'Model (or Skip)'], ['storage', 'Storage size, if relevant (or Skip)']],
  Clothing: [['brand', 'Brand (or Skip)'], ['size', 'Size'], ['color', 'Color (or Skip)'], ['material', 'Material (or Skip)']],
  Shoes: [['brand', 'Brand (or Skip)'], ['size', 'Shoe size'], ['color', 'Color (or Skip)']],
  Bags: [['brand', 'Brand (or Skip)'], ['material', 'Material (or Skip)'], ['color', 'Color (or Skip)']],
  Jewelry: [['material', 'Material (or Skip)'], ['color', 'Color (or Skip)']],
  Textbook: [['author', 'Author (or Skip)'], ['course', 'Subject or course (or Skip)'], ['edition', 'Edition or year (or Skip)']],
  Novel: [['author', 'Author (or Skip)'], ['edition', 'Edition (or Skip)']],
  'Course Material': [['author', 'Author or institution (or Skip)'], ['course', 'Course or subject'], ['edition', 'Edition or year (or Skip)']],
  Furniture: [['brand', 'Brand or maker (or Skip)'], ['material', 'Material (or Skip)'], ['dimensions', 'Dimensions (or Skip)']],
  Appliance: [['brand', 'Brand'], ['model', 'Model (or Skip)']],
  'Home Decor': [['material', 'Material (or Skip)'], ['dimensions', 'Dimensions (or Skip)']],
  Kitchenware: [['brand', 'Brand or maker (or Skip)'], ['material', 'Material (or Skip)']],
  'Prepared Food': [['portion', 'Portion or serving size (or Skip)'], ['cuisine', 'Cuisine or style (or Skip)']],
  Groceries: [['brand', 'Brand (or Skip)'], ['portion', 'Pack or quantity size (or Skip)']],
  Drinks: [['brand', 'Brand (or Skip)'], ['portion', 'Bottle or pack size (or Skip)']],
  Repairs: [['serviceName', 'What item or repair do you handle?'], ['serviceAvailability', 'Service area or availability (or Skip)']],
  Tutoring: [['course', 'Subject or level taught'], ['serviceAvailability', 'Availability or location (or Skip)']],
  Beauty: [['serviceName', 'Beauty service offered'], ['serviceAvailability', 'Availability or location (or Skip)']],
  'Professional Service': [['serviceName', 'What service do you provide?'], ['serviceAvailability', 'Availability or service area (or Skip)']],
  Concert: [['eventDate', 'Event date (or Skip)'], ['eventLocation', 'Event location (or Skip)']],
  Workshop: [['eventDate', 'Event date (or Skip)'], ['eventLocation', 'Event location (or Skip)']],
  Sports: [['eventDate', 'Event date (or Skip)'], ['eventLocation', 'Event location (or Skip)']],
  Other: [['brand', 'Brand or maker (or Skip)'], ['model', 'Type, model, or identifying detail (or Skip)']],
};

const DETAIL_KEYS = new Set(Object.values(DETAILS_BY_TYPE).flat().map(([key]) => key));
const NO_CONDITION_CATEGORIES = new Set(['Food', 'Services', 'Events']);
const CATEGORY_ALIASES = new Map([
  ['electronics', 'Electronics'], ['electronic', 'Electronics'], ['computer', 'Electronics'],
  ['tech gadgets', 'Tech Gadgets'], ['gadgets', 'Tech Gadgets'], ['technology', 'Tech Gadgets'],
  ['fashion', 'Fashion'], ['clothing', 'Fashion'], ['clothes', 'Fashion'],
  ['books', 'Books'], ['book', 'Books'], ['food', 'Food'], ['groceries', 'Food'],
  ['home', 'Home & Furniture'], ['furniture', 'Home & Furniture'], ['home furniture', 'Home & Furniture'],
  ['services', 'Services'], ['service', 'Services'], ['events', 'Events'], ['event', 'Events'],
  ['campus life', 'Campus Life'], ['campus', 'Campus Life'],
  ['second hand', 'Second Hand'], ['secondhand', 'Second Hand'], ['used', 'Second Hand'],
  ['other', 'Other'],
]);

function normalizeText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function suggestClassification(name) {
  const text = normalizeText(name);
  const rules = [
    [/\b(laptop|notebook|macbook|chromebook|elitebook|thinkpad|latitude|inspiron|pavilion|ideapad|vivobook)\b/, 'Electronics', 'Laptop'],
    [/\b(phone|iphone|smartphone|mobile|tecno|infinix|pixel|redmi|oppo|vivo)\b|\bgalaxy\s*[saz]\d*/, 'Electronics', 'Mobile Phone'],
    [/\b(tablet|ipad)\b/, 'Electronics', 'Tablet'],
    [/\b(tv|television)\b/, 'Electronics', 'Television'],
    [/\b(headphone|earphone|speaker|soundbar)\b/, 'Electronics', 'Audio'],
    [/\b(camera|dslr|mirrorless|canon eos|nikon)\b/, 'Electronics', 'Camera'],
    [/\b(smartwatch|watch)\b/, 'Tech Gadgets', 'Smartwatch'],
    [/\b(shoe|shoes|sneaker|sneakers|boot|boots|heels)\b/, 'Fashion', 'Shoes'],
    [/\b(dress|shirt|jeans|trouser|jacket|clothing|clothes)\b/, 'Fashion', 'Clothing'],
    [/\b(bag|backpack|handbag)\b/, 'Fashion', 'Bags'],
    [/\b(textbook|novel|book|books)\b/, 'Books', /\bnovel\b/.test(text) ? 'Novel' : 'Textbook'],
    [/\b(chair|table|sofa|bed|wardrobe|desk)\b/, 'Home & Furniture', 'Furniture'],
    [/\b(fridge|refrigerator|microwave|blender|fan|washing machine)\b/, 'Home & Furniture', 'Appliance'],
  ];
  for (const [pattern, category, subcategory] of rules) {
    if (pattern.test(text)) return { category, subcategory };
  }
  return null;
}

function detailFields(flow) {
  return DETAILS_BY_TYPE[flow.data.subcategory] || DETAILS_BY_TYPE.Other;
}

function normalizeFlow(flow) {
  const normalized = flow && typeof flow === 'object' ? flow : {};
  if (!normalized.data || typeof normalized.data !== 'object' || Array.isArray(normalized.data)) normalized.data = {};
  if (typeof normalized.mediaAttached !== 'boolean') normalized.mediaAttached = false;
  if (!Number.isInteger(normalized.detailIndex) || normalized.detailIndex < 0) normalized.detailIndex = 0;
  if (!normalized.data.productDetails || typeof normalized.data.productDetails !== 'object' || Array.isArray(normalized.data.productDetails)) normalized.data.productDetails = {};
  return normalized;
}

function createFlow(data = {}) {
  const flow = {
    state: 'CREATE_PRODUCT',
    data: { ...(data && typeof data === 'object' ? data : {}) },
    mediaAttached: false,
    detailIndex: 0,
    updatedAt: new Date(),
  };
  if (!flow.data.category) flow.suggestion = suggestClassification(flow.data.name || flow.data.title || '');
  return flow;
}

function advance(flow) {
  flow = normalizeFlow(flow);
  const data = flow.data;
  if (!flow.mediaAttached) flow.state = 'WAITING_FOR_MEDIA';
  else if (!String(data.name || data.title || '').trim()) flow.state = 'WAITING_FOR_NAME';
  else if (!data.category) {
    flow.suggestion = flow.suggestion || suggestClassification(data.name || data.title || '');
    flow.state = 'WAITING_FOR_CATEGORY';
  } else if (!String(data.subcategory || '').trim()) flow.state = 'WAITING_FOR_SUBCATEGORY';
  else if (!NO_CONDITION_CATEGORIES.has(data.category) && !data.condition) flow.state = 'WAITING_FOR_CONDITION';
  else if (flow.detailIndex < detailFields(flow).length) flow.state = 'WAITING_FOR_DETAIL';
  else if (!(Number(data.price) > 0)) flow.state = 'WAITING_FOR_PRICE';
  else if (!Number.isInteger(Number(data.stock))) flow.state = 'WAITING_FOR_STOCK';
  else if (data.description === undefined) flow.state = 'WAITING_FOR_DESCRIPTION';
  else flow.state = 'WAITING_FOR_CONFIRMATION';
  flow.updatedAt = new Date();
  return flow;
}

function promptFor(flow) {
  flow = normalizeFlow(flow);
  if (flow.state === 'CREATE_PRODUCT') advance(flow);
  const data = flow.data;
  if (flow.state === 'WAITING_FOR_CATEGORY') {
    const suggestion = flow.suggestion;
    const intro = suggestion
      ? `I think “${data.name || data.title}” belongs in ${suggestion.category} → ${suggestion.subcategory}. Reply Yes to use that, or type another category.\n\n`
      : 'What category best fits this product?\n\n';
    return `${intro}Choose: Electronics, Tech Gadgets, Fashion, Books, Food, Home & Furniture, Services, Events, Campus Life, Second Hand, or Other.`;
  }
  if (flow.state === 'WAITING_FOR_SUBCATEGORY') {
    return `Which type of ${data.category} is it?\n\nChoose: ${(SUBCATEGORIES[data.category] || ['Other']).join(', ')}.`;
  }
  if (flow.state === 'WAITING_FOR_CONDITION') {
    return 'What is its condition? Reply Brand New, Like New, Used, or Heavily Used.';
  }
  if (flow.state === 'WAITING_FOR_DETAIL') {
    const field = detailFields(flow)[flow.detailIndex];
    return `For ${data.subcategory}, what is the ${field[1]}?`;
  }
  if (flow.state === 'WAITING_FOR_CONFIRMATION') {
    const details = Object.entries(data.productDetails || {})
      .filter(([key, value]) => value && !['brand', 'model'].includes(key))
      .map(([key, value]) => `${key}: ${value}`);
    const identifying = [data.brand && `Brand: ${data.brand}`, data.model && `Model: ${data.model}`, ...details].filter(Boolean);
    return `Review your product:\n\n${data.name || data.title}\nCategory: ${data.category} → ${data.subcategory}\nCondition: ${data.condition || 'Not applicable'}${identifying.length ? `\n${identifying.join('\n')}` : ''}\nPrice: GH₵${data.price}\nStock: ${data.stock}\n\nDescription:\n${data.description || '—'}\n\nReply Yes or /confirm to submit for Koombo review. Reply No or /cancel to discard.`;
  }
  return PROMPTS[flow.state] || PROMPTS.WAITING_FOR_MEDIA;
}

function consumeText(flow, text) {
  flow = normalizeFlow(flow);
  if (flow.state === 'CREATE_PRODUCT') advance(flow);
  const value = String(text || '').trim();
  const data = flow.data;
  if (flow.state === 'WAITING_FOR_NAME') {
    if (!value || value.startsWith('/')) return { ok: false, error: 'Please send a product name.' };
    data.name = value.slice(0, 160);
    flow.suggestion = suggestClassification(data.name);
  } else if (flow.state === 'WAITING_FOR_CATEGORY') {
    const normalized = normalizeText(value);
    if (/^(yes|y|correct|right|okay|ok)$/.test(normalized) && flow.suggestion) {
      data.category = flow.suggestion.category;
      data.subcategory = flow.suggestion.subcategory;
    } else {
      const category = CATEGORY_ALIASES.get(normalized);
      if (!category) return { ok: false, error: 'Choose one of the product categories in the list, or reply Yes to accept my suggestion.' };
      data.category = category;
      flow.suggestion = null;
    }
    flow.detailIndex = 0;
  } else if (flow.state === 'WAITING_FOR_SUBCATEGORY') {
    const options = SUBCATEGORIES[data.category] || ['Other'];
    const selected = options.find((item) => normalizeText(item) === normalizeText(value));
    if (!selected) return { ok: false, error: `Choose a subcategory from this list: ${options.join(', ')}.` };
    data.subcategory = selected;
    flow.detailIndex = 0;
  } else if (flow.state === 'WAITING_FOR_CONDITION') {
    const normalized = normalizeText(value);
    const conditions = new Map([
      ['brand new', 'Brand New'], ['new', 'Brand New'], ['sealed', 'Brand New'],
      ['like new', 'Like New'], ['excellent', 'Like New'],
      ['used', 'Used'], ['pre owned', 'Used'], ['preowned', 'Used'],
      ['slightly used', 'Slightly Used'], ['lightly used', 'Slightly Used'],
      ['heavily used', 'Heavily Used'], ['good', 'Good'], ['fair', 'Fair'], ['poor', 'Poor'],
    ]);
    if (!conditions.has(normalized)) return { ok: false, error: 'Reply Brand New, Like New, Used, or Heavily Used.' };
    data.condition = conditions.get(normalized);
  } else if (flow.state === 'WAITING_FOR_DETAIL') {
    const [key] = detailFields(flow)[flow.detailIndex];
    const answer = /^skip$/i.test(value) ? '' : value.slice(0, 300);
    if (!answer && !/\(or Skip\)/i.test(detailFields(flow)[flow.detailIndex][1])) {
      return { ok: false, error: 'Please provide this detail, or type the answer requested.' };
    }
    if (answer) {
      data.productDetails[key] = answer;
      if (DETAIL_KEYS.has(key)) data[key] = answer;
    }
    flow.detailIndex += 1;
  } else if (flow.state === 'WAITING_FOR_PRICE') {
    const match = value.replace(/,/g, '').match(/(?:GH₵|GHS?\s*)?([0-9]+(?:\.\d{1,2})?)(?:\s*(?:cedis?|GHS?))?/i);
    const price = match ? Number(match[1]) : NaN;
    if (!Number.isFinite(price) || price <= 0) return { ok: false, error: 'Send a price greater than zero.' };
    data.price = price;
  } else if (flow.state === 'WAITING_FOR_STOCK') {
    if (!/^\d+$/.test(value)) return { ok: false, error: 'Send a whole number of units, zero or more.' };
    data.stock = Number(value);
  } else if (flow.state === 'WAITING_FOR_DESCRIPTION') {
    data.description = /^skip$/i.test(value) ? '' : value.slice(0, 3000);
  } else {
    return { ok: false, error: 'Send the requested product information.' };
  }
  advance(flow);
  return { ok: true, state: flow.state, prompt: promptFor(flow) };
}

function attachMedia(flow) {
  flow = normalizeFlow(flow);
  flow.mediaAttached = true;
  advance(flow);
  return { state: flow.state, prompt: promptFor(flow) };
}

module.exports = { createFlow, advance, promptFor, consumeText, attachMedia, normalizeFlow, suggestClassification, SUBCATEGORIES };
