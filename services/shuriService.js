const mongoose = require('mongoose');
const Listing = require('../models/Listing');
const Seller = require('../models/Seller');
const { retrieveKoomboKnowledge } = require('./shuriKnowledge');

const DEFAULT_BACKEND_URL = process.env.BACKEND_URL || process.env.NEXT_PUBLIC_API_BASE || 'http://localhost:5000';

const SHURI_SYSTEM_PROMPT = `You are Shuri, Koombo's intelligent commerce assistant.

Answer the user's actual question directly. Do not introduce yourself or list capabilities unless the user asks.
Use the retrieved Koombo knowledge and live marketplace tool results as the source of truth. Prioritize:
1. Live Koombo database and public API data for current products, prices, stock, sellers, categories, and locations.
2. Retrieved official Koombo knowledge for platform, policy, role, and website information.
3. General knowledge only for questions unrelated to Koombo.

Be concise by default:
- Greetings: 1-5 words.
- Simple questions: one short answer.
- Explanations: 1-3 short sentences unless detail is required.
- Shopping questions: use live catalog results and provide useful options.

Do not invent listings, prices, policies, delivery coverage, rider availability, order details, or platform features. If a fact is not confirmed, say "I don't have that information yet" or ask only for the missing required information.
Never expose private users, passwords, authentication tokens, API keys, database credentials, admin data, or another customer's orders. Never claim to access private or unimplemented data.
Keep conversation context: resolve follow-ups such as "it", "this", "which one", "cheapest", and "similar" against the products retrieved in the active conversation.
Do not automatically append suggested prompts or repeat the user's question.`;

const MARKETPLACE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'searchProducts',
      description: 'Search the live Koombo catalog by query, category, brand, and price constraints.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Natural-language search phrase such as “wireless headphones under 500 GHS”' },
          category: { type: 'string', description: 'Optional category filter' },
          brand: { type: 'string', description: 'Optional brand filter' },
          maxPrice: { type: 'number', description: 'Maximum price in GHS' },
          limit: { type: 'integer', minimum: 1, maximum: 8, description: 'Result count to return' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getProductDetails',
      description: 'Fetch a specific live product from Koombo by product ID.',
      parameters: {
        type: 'object',
        properties: {
          productId: { type: 'string', description: 'Marketplace listing ID' },
        },
        required: ['productId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getProductCategories',
      description: 'List the currently active product categories available in the Koombo marketplace.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'searchSellers',
      description: 'Find Koombo sellers by business or store name using the marketplace data.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Seller name or business name query' },
          limit: { type: 'integer', minimum: 1, maximum: 5 },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getSellerDetails',
      description: 'Fetch a specific seller profile from the public Koombo marketplace.',
      parameters: {
        type: 'object',
        properties: {
          sellerId: { type: 'string', description: 'Seller ID from the marketplace' },
        },
        required: ['sellerId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'compareProducts',
      description: 'Compare multiple live Koombo products side-by-side on price, category, seller, and availability.',
      parameters: {
        type: 'object',
        properties: {
          productIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Array of product identifiers to compare',
          },
        },
        required: ['productIds'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getProductAvailability',
      description: 'Retrieve live stock, listing status, and seller availability for a Koombo product.',
      parameters: {
        type: 'object',
        properties: {
          productId: { type: 'string', description: 'Marketplace product ID' },
        },
        required: ['productId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getStorePolicies',
      description: 'Retrieve the current Koombo policy summary for transactions, returns, and support.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getDeliveryInformation',
      description: 'Retrieve delivery, shipping, and collection information for a listing or marketplace context.',
      parameters: {
        type: 'object',
        properties: {
          productId: { type: 'string', description: 'Optional product ID to inspect delivery options' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getMarketplaceFAQs',
      description: 'Return the official Koombo marketplace FAQ and help information.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
];

const FAQS = [
  {
    question: 'Hello and welcome',
    answer: 'Hello! I’m Shuri, your Koombo shopping assistant. I can help you discover products, learn how Koombo works, find seller locations, compare options, and explore vendor, connector, or rider opportunities. What would you like help with?',
  },
  {
    question: 'What is Koombo?',
    answer: 'Koombo is a Ghanaian social commerce marketplace that connects buyers with local vendors and sellers. It combines product discovery, live shopping, seller communication, delivery or collection options, and opportunities for vendors, connectors, and riders.',
  },
  {
    question: 'Where does Koombo operate?',
    answer: 'Koombo operates across Ghana, with activity in major cities including Accra, Kumasi, Sunyani, Takoradi, Cape Coast, and Tamale. Availability and delivery coverage vary by seller and listing, so I can check the live marketplace for your area.',
  },
  {
    question: 'How does Koombo work?',
    answer: 'Koombo connects buyers, sellers, and creators in a single marketplace. Buyers can discover products, compare options, and message sellers. Sellers can list products and manage their listings, while creators and connectors can discover opportunities to collaborate and earn.',
  },
  {
    question: 'How do I become a vendor?',
    answer: 'Download the Koombo Vendor app, create an account, enter your business details and location, add product listings and prices, configure delivery or collection options, and start receiving orders.',
  },
  {
    question: 'How do I become a rider?',
    answer: 'Download the Koombo Rider app, create an account, provide your valid identification and vehicle details, complete onboarding, and accept available delivery requests.',
  },
  {
    question: 'How does Koombo compare with other marketplaces?',
    answer: 'Koombo combines traditional marketplace discovery with local community and live shopping features. Its emphasis on local sellers, live product experiences, and direct buyer-seller communication is particularly useful for Ghanaian shoppers. Exact differences depend on the category, location, seller, and features you want to compare.',
  },
  {
    question: 'What payment methods are available?',
    answer: 'Available payment options may include mobile money, bank cards, and cash on delivery where the listing and checkout support them. I cannot confirm a payment option until it is shown by the live listing or checkout flow.',
  },
  {
    question: 'How do I shop on Koombo?',
    answer: 'Browse the marketplace or search for a product, compare listings and seller locations, confirm availability and delivery with the seller, then follow the platform checkout or ordering flow.',
  },
  {
    question: 'How do sellers list products?',
    answer: 'Sellers create a listing with product details, pricing, media, delivery options, and payment details. Listings go through the platform review flow before they become active in the marketplace.',
  },
  {
    question: 'How are deliveries handled?',
    answer: 'Delivery and collection details depend on each listing. Koombo exposes the configured delivery method and seller details, while the seller confirms shipping, collection, or local delivery before purchase.',
  },
  {
    question: 'How do I contact support?',
    answer: 'Use the Koombo support and contact pages or message the seller from the relevant listing. For private order or account actions, sign in and use the authenticated platform flow.',
  },
];

function candidateText(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function sanitizeShuriText(input, maxLength = 2000) {
  if (typeof input !== 'string') return '';
  const withoutHtml = input.replace(/<[^>]*>/g, ' ');
  const normalized = withoutHtml.replace(/\s+/g, ' ').trim();
  return normalized.slice(0, maxLength);
}

function normalizeProduct(raw) {
  const imageUrl = candidateText(
    raw?.imageUrl ||
      raw?.imageUrls?.[0] ||
      raw?.images?.[0]?.url ||
      raw?.media?.find?.((item) => item?.resource_type === 'image')?.secure_url ||
      raw?.media?.find?.((item) => item?.type === 'image')?.secure_url ||
      '/logo.png'
  );

  const title = candidateText(raw?.title || 'Untitled product');
  const price = Number(raw?.price ?? raw?.currentPrice ?? 0);
  const previousPrice = Number(raw?.previousPrice ?? raw?.compareAtPrice ?? 0);

  return {
    id: String(raw?._id || raw?.id || ''),
    title,
    description: candidateText(raw?.description || ''),
    price: Number.isFinite(price) && price > 0 ? price : null,
    previousPrice: Number.isFinite(previousPrice) && previousPrice > 0 ? previousPrice : null,
    sellerName: candidateText(raw?.sellerName || raw?.businessName || 'Koombo seller'),
    sellerId: String(raw?.sellerId || raw?.seller_id || ''),
    businessName: candidateText(raw?.businessName || raw?.sellerName || 'Koombo seller'),
    category: candidateText(raw?.category || 'Other'),
    imageUrl,
    stock: raw?.stock !== undefined && raw?.stock !== null && Number.isFinite(Number(raw.stock)) ? Number(raw.stock) : null,
    availability: candidateText(raw?.availability || (raw?.stock !== undefined && raw?.stock !== null
      ? (Number(raw.stock) > 0 ? 'In stock' : 'Out of stock')
      : 'Stock not specified')),
    rating: Number(raw?.rating) > 0 ? Number(raw?.rating) : null,
    discount: Number(raw?.discount) || 0,
    currency: candidateText(raw?.currency || 'GHS'),
    location: candidateText(raw?.location || ''),
    deliveryType: candidateText(raw?.deliveryType || ''),
    paymentMethod: candidateText(raw?.paymentMethod || ''),
    status: candidateText(raw?.status || (raw?.isActive ? 'active' : 'unavailable')),
    productUrl: candidateText(raw?.productUrl || (raw?._id || raw?.id ? `/shop?listing=${encodeURIComponent(String(raw._id || raw.id))}` : '/shop')),
  };
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options.headers || {}),
    },
  });

  const text = await res.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const message = payload?.error || payload?.message || `Request failed with status ${res.status}`;
    throw new Error(message);
  }

  return payload;
}

async function searchProducts(args = {}) {
  const query = sanitizeShuriText(args.query || '', 200);
  if (!query) return { items: [], error: 'A search query is required.' };
  if (mongoose.connection.readyState !== 1) {
    return { items: [], error: 'The live catalog database is currently unavailable.' };
  }

  const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const filter = { status: { $in: ['active', 'approved'] } };

  if (args.category) {
    filter.category = { $regex: `^${escapeRegex(args.category)}$`, $options: 'i' };
  }
  if (args.brand) {
    filter.brand = { $regex: escapeRegex(args.brand), $options: 'i' };
  }
  const maxPrice = Number(args.maxPrice);
  if (Number.isFinite(maxPrice) && maxPrice > 0) filter.price = { $lte: maxPrice };

  const words = escapeRegex(query).split(/\s+/).filter(Boolean);
  if (words.length) {
    filter.$or = words.flatMap((word) => [
      { title: { $regex: word, $options: 'i' } },
      { description: { $regex: word, $options: 'i' } },
      { brand: { $regex: word, $options: 'i' } },
      { subcategory: { $regex: word, $options: 'i' } },
      { sellerName: { $regex: word, $options: 'i' } },
      { businessName: { $regex: word, $options: 'i' } },
    ]);
  }

  try {
    const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 8);
    const rows = await Listing.find(filter)
      .sort({ featured: -1, approvedAt: -1, createdAt: -1 })
      .limit(limit)
      .lean();
    return { items: rows.map(normalizeProduct).slice(0, 8) };
  } catch (error) {
    console.error('[Shuri] catalog search failed:', error?.message || error);
    return { items: [], error: 'The live catalog query failed.' };
  }
}

async function getProductDetails(args = {}) {
  const productId = sanitizeShuriText(args.productId || '', 100);
  if (!productId) return { item: null, error: 'A product ID is required.' };
  if (!mongoose.isValidObjectId(productId)) return { item: null, error: 'Invalid product ID.' };
  if (mongoose.connection.readyState !== 1) {
    return { item: null, error: 'The live catalog database is currently unavailable.' };
  }

  try {
    const item = await Listing.findOne({
      _id: productId,
      status: { $in: ['active', 'approved'] },
    }).lean();
    return { item: item ? normalizeProduct(item) : null, error: item ? undefined : 'Product not found.' };
  } catch (error) {
    console.error('[Shuri] product lookup failed:', error?.message || error);
    return { item: null, error: 'The live catalog query failed.' };
  }
}

async function getProductCategories() {
  if (mongoose.connection.readyState !== 1) {
    return { categories: [], error: 'The live catalog database is currently unavailable.' };
  }
  const categories = await Listing.distinct('category', { status: { $in: ['active', 'approved'] } });
  return { categories: Array.isArray(categories) ? categories.filter(Boolean) : [] };
}

async function searchSellers(args = {}) {
  const query = sanitizeShuriText(args.query || '', 200);
  if (!query) return { sellers: [], error: 'A seller query is required.' };
  if (mongoose.connection.readyState !== 1) {
    return { sellers: [], error: 'The live catalog database is currently unavailable.' };
  }

  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rows = await Seller.find({
    status: 'active',
    $or: [
      { fullName: { $regex: escaped, $options: 'i' } },
      { businessName: { $regex: escaped, $options: 'i' } },
      { location: { $regex: escaped, $options: 'i' } },
    ],
  }).select('_id fullName businessName location categories').limit(Math.min(Number(args.limit) || 5, 5)).lean();

  return { sellers: rows.map((entry) => ({
    id: String(entry._id),
    sellerName: candidateText(entry.fullName || 'Koombo seller'),
    businessName: candidateText(entry.businessName || entry.fullName || 'Koombo seller'),
    location: candidateText(entry.location || ''),
    category: Array.isArray(entry.categories) && entry.categories.length ? candidateText(entry.categories[0]) : 'Marketplace seller',
  })) };
}

async function getSellerDetails(args = {}) {
  const sellerId = sanitizeShuriText(args.sellerId || '', 100);
  if (!sellerId) return { seller: null, error: 'A seller ID is required.' };
  if (!mongoose.isValidObjectId(sellerId) || mongoose.connection.readyState !== 1) {
    return { seller: null, error: 'The seller could not be retrieved.' };
  }

  const seller = await Seller.findOne({ _id: sellerId, status: 'active' })
    .select('_id fullName businessName location categories storeUrl storeSlug status')
    .lean();
  if (!seller) return { seller: null, error: 'Seller not found.' };

  const listings = await Listing.find({
    sellerId: seller._id,
    status: { $in: ['active', 'approved'] },
  }).select('_id title category price stock imageUrls media currency').sort('-createdAt').limit(12).lean();

  return { seller: {
    id: String(seller._id),
    fullName: candidateText(seller.fullName),
    businessName: candidateText(seller.businessName),
    location: candidateText(seller.location),
    categories: Array.isArray(seller.categories) ? seller.categories : [],
    storeUrl: candidateText(seller.storeUrl || seller.storeSlug || ''),
    listings: listings.map(normalizeProduct),
  } };
}

async function compareProducts(args = {}) {
  const ids = Array.isArray(args.productIds) ? args.productIds.map((value) => sanitizeShuriText(value, 100)).filter(Boolean) : [];
  if (!ids.length) return { products: [], error: 'At least one product ID is required.' };

  const results = [];
  for (const productId of ids.slice(0, 4)) {
    try {
      const details = await getProductDetails({ productId });
      if (details.item) {
        results.push(details.item);
      }
    } catch {
      // skip unavailable products and keep going
    }
  }

  return { products: results };
}

async function getProductAvailability(args = {}) {
  const productId = sanitizeShuriText(args.productId || '', 100);
  if (!productId) return { availability: null, error: 'A product ID is required.' };
  const details = await getProductDetails({ productId });
  if (!details.item) return { availability: null, error: 'Product not found.' };
  return {
    availability: {
      productId,
      title: details.item.title,
      stock: details.item.stock,
      availability: details.item.availability,
      status: 'active',
      sellerName: details.item.sellerName,
    },
  };
}

function getStorePolicies() {
  return {
    policies: {
      payment: 'Payment methods and checkout details are configured per listing and the live marketplace flow. Customers should confirm payment options directly before completing a transaction.',
      delivery: 'Delivery and collection methods depend on each seller listing. The live backend exposes the configured delivery type and seller details for each product.',
      returns: 'Return, refund, and support policies are determined by the marketplace flow and the seller listing. Customers should confirm these details before purchase if a policy is not already visible on the listing.',
      support: 'Koombo support and seller messaging provide the human support path. For private order actions, authentication and explicit confirmation are required before any sensitive operation is executed.',
    },
  };
}

async function getDeliveryInformation(args = {}) {
  const productId = sanitizeShuriText(args.productId || '', 100);
  if (!productId) {
    return {
      delivery: {
        mode: 'Listing-dependent',
        note: 'Delivery and collection details vary by seller and product. Confirm them on the live listing or by messaging the seller before checkout.',
      },
    };
  }

  const details = await getProductDetails({ productId });
  if (!details.item) {
    return { delivery: { mode: 'Unavailable', note: 'This listing could not be retrieved from the live backend.' } };
  }

  return {
    delivery: {
      productId,
      title: details.item.title,
      sellerName: details.item.sellerName,
      stock: details.item.stock,
      availability: details.item.availability,
      note: 'Delivery and collection policies are defined by the listing and should be confirmed with the seller before purchase.',
    },
  };
}

function getMarketplaceFAQs() {
  return { faqs: FAQS };
}

const TOOL_IMPLEMENTATIONS = {
  searchProducts,
  getProductDetails,
  getProductCategories,
  searchSellers,
  getSellerDetails,
  compareProducts,
  getProductAvailability,
  getStorePolicies,
  getDeliveryInformation,
  getMarketplaceFAQs,
};

const conversationContexts = new Map();

function getConversationContext(sessionId) {
  const key = String(sessionId || 'anonymous').slice(0, 120);
  let context = conversationContexts.get(key);
  if (!context) {
    context = { products: [], lastQuery: '', updatedAt: Date.now() };
    conversationContexts.set(key, context);
  }
  context.updatedAt = Date.now();
  return context;
}

function rememberSearchContext(context, products, query) {
  context.products = (Array.isArray(products) ? products : []).slice(0, 8);
  context.lastQuery = sanitizeShuriText(query, 200);
}

function pruneConversationContexts() {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [key, context] of conversationContexts.entries()) {
    if (context.updatedAt < cutoff) conversationContexts.delete(key);
  }
}

function buildMessages({ history = [], userMessage, customerId, authorized, sessionId = 'anonymous' }) {
  const prior = Array.isArray(history) ? history.slice(-8) : [];
  const normalizedHistory = prior
    .map((message) => {
      const role = message?.role === 'user' ? 'user' : 'assistant';
      const text = sanitizeShuriText(message?.text || '', 1200);
      return text ? { role, content: text } : null;
    })
    .filter(Boolean);

  const identityLine = `Customer context: ${customerId ? `customerId=${candidateText(customerId)}` : 'anonymous visitor'} | authenticated=${Boolean(authorized) ? 'yes' : 'no'}`;
  const knowledgeFeed = String(process.env.SHURI_KNOWLEDGE_FEED || '').trim();
  const knowledgeSections = retrieveKoomboKnowledge(userMessage, 4);
  const knowledgeContext = knowledgeSections.length
    ? `\n\nRetrieved official Koombo knowledge:\n${knowledgeSections.map((entry) => `[${entry.id}] ${entry.title} (${entry.source}): ${entry.text}`).join('\n')}`
    : '';
  const feedContext = knowledgeFeed
    ? `\n\nAdditional approved Koombo knowledge feed:\n${knowledgeFeed.slice(0, 30000)}`
    : '';
  const context = getConversationContext(sessionId);
  const recentProducts = context.products.map((product) => `${product.id}|${product.title}|${product.price ?? 'price unavailable'}|${product.availability || 'availability unspecified'}|${product.location || 'location unspecified'}`).join('\n');
  const productContext = recentProducts
    ? `\n\nConversation product context:\n${recentProducts}\nLast search: ${context.lastQuery || 'none'}`
    : '';

  return [
    { role: 'system', content: `${SHURI_SYSTEM_PROMPT}${knowledgeContext}${feedContext}${productContext}\n\n${identityLine}` },
    ...normalizedHistory,
    { role: 'user', content: sanitizeShuriText(userMessage, 2000) },
  ];
}

async function generateShuriReply({ userMessage, history = [], customerId = null, authorized = false, sessionId = 'anonymous' }) {
  const normalizedQuestion = sanitizeShuriText(userMessage, 2000).trim();
  const lowerQuestion = normalizedQuestion.toLowerCase();

  pruneConversationContexts();

  if (/^(hi|hello|hey|hey shuri|good morning|good afternoon|good evening)[! .]*$/i.test(normalizedQuestion)) {
    if (/^hi\b/i.test(lowerQuestion)) return { answer: 'Hey! 👋', products: [], suggestions: [] };
    if (/^hello\b/i.test(lowerQuestion)) return { answer: 'Hello! 💜', products: [], suggestions: [] };
    return { answer: 'Hey! 😊', products: [], suggestions: [] };
  }

  if (/^how are you([?.!]*)$/i.test(normalizedQuestion)) {
    return { answer: "I'm doing great! How about you?", products: [], suggestions: [] };
  }

  const directKnowledgePatterns = [
    /what is koombo|what does koombo do|how does koombo work|koombo mission|koombo vision|who can use koombo|about koombo/i,
    /become (a |an )?vendor|sell on koombo|how do i sell|vendor onboarding/i,
    /\b(become (a )?rider|rider signup|rider partner|delivery partner|rider availability)\b/i,
    /connector|referral|commission/i,
    /\b(delivery work|how does delivery|delivery (fee|cost|coverage|time|to)|shipping|collection|where (do you )?(deliver|ship))\b/i,
    /return policy|refund|return|exchange|cancel policy|warranty/i,
    /payment|mobile money|cash on delivery|checkout/i,
    /contact|support|phone|email|whatsapp/i,
  ];

  if (directKnowledgePatterns.some((pattern) => pattern.test(normalizedQuestion))) {
    const knowledge = retrieveKoomboKnowledge(normalizedQuestion, 3);
    if (knowledge.length) return { answer: knowledge.map((entry) => entry.text).join(' '), products: [], suggestions: [], source: 'koombo-help' };
  }

  const context = getConversationContext(sessionId);
  if (/cheapest|lowest price|least expensive/i.test(normalizedQuestion) && context.products.length) {
    const priced = context.products.filter((product) => Number.isFinite(Number(product.price)) && Number(product.price) > 0);
    if (priced.length) {
      const cheapest = priced.slice().sort((a, b) => Number(a.price) - Number(b.price))[0];
      return { answer: `The cheapest is ${cheapest.title} at ${cheapest.currency || 'GHS'} ${cheapest.price}.`, products: [cheapest], suggestions: [] };
    }
  }

  if (/^(is this|is it|is that|check (this|it)|is .* (available|in stock))/i.test(normalizedQuestion) && context.products.length) {
    const referenced = context.products[0];
    const result = await getProductAvailability({ productId: referenced.id });
    if (result.availability) return { answer: `${referenced.title}: ${result.availability.availability}.`, products: [referenced], suggestions: [] };
  }

  if (/\b(show|find|search|recommend|looking for|do you (have|sell)|available)\b/i.test(normalizedQuestion) && /\b(shoes?|laptops?|phones?|iphone|ipad|shirt|dress|bags?|electronics?|fashion|product|products|items?)\b/i.test(normalizedQuestion)) {
    const result = await searchProducts({ query: normalizedQuestion, limit: 5 });
    const products = Array.isArray(result.items) ? result.items.map(normalizeProduct).slice(0, 4) : [];
    rememberSearchContext(context, products, normalizedQuestion);
    if (products.length) return { answer: `I found ${products.length} live Koombo ${products.length === 1 ? 'listing' : 'listings'} matching “${normalizedQuestion}”.`, products, suggestions: [] };
    return { answer: `I couldn't confirm live listings matching “${normalizedQuestion}” right now.`, products: [], suggestions: [] };
  }

  const apiKey = String(process.env.OPENROUTER_API_KEY || '').trim();
  const model = String(process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini').trim() || 'openai/gpt-4o-mini';

  if (!apiKey) {
    const knowledge = retrieveKoomboKnowledge(normalizedQuestion, 3);
    if (knowledge.length && !/\b(find|show|search|laptop|laptops|shoe|shoes|phone|iphone|product|price|stock|available|sellers?|near me)\b/i.test(normalizedQuestion)) {
      return { answer: knowledge.map((entry) => entry.text).join(' '), products: [], suggestions: [] };
    }
    return buildCatalogFallback(normalizedQuestion);
  }

  let messages = buildMessages({ history, userMessage: normalizedQuestion, customerId, authorized, sessionId });
  const requestBody = {
    model,
    temperature: 0.6,
    max_tokens: 800,
    messages,
    tools: MARKETPLACE_TOOLS,
    tool_choice: 'auto',
  };

  let response;
  try {
    response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey,
        'HTTP-Referer': process.env.KOOMBO_BACKEND_URL || process.env.FRONTEND_URL || 'https://koombo.app',
        'X-Title': 'Koombo SHURI AI',
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(Number(process.env.OPENROUTER_TIMEOUT_MS || 20000)),
    });
  } catch (error) {
    console.error('[Shuri] Primary provider request failed; using live-catalog fallback:', error?.message || error);
    return buildCatalogFallback(normalizedQuestion);
  }

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = payload?.error?.message || payload?.message || `OpenRouter request failed (${response.status}).`;
    console.error('[Shuri] Primary provider returned an error; using live-catalog fallback:', detail);
    return buildCatalogFallback(normalizedQuestion);
  }

  const firstChoice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
  const firstMessage = firstChoice?.message || {};
  const toolCalls = Array.isArray(firstMessage.tool_calls) ? firstMessage.tool_calls : [];

  const toolOutputMessages = [];
  const products = [];

  if (toolCalls.length > 0) {
    for (const call of toolCalls) {
      const name = call?.function?.name;
      const rawArgs = call?.function?.arguments;
      let args = {};
      try {
        args = rawArgs ? JSON.parse(rawArgs) : {};
      } catch {
        args = {};
      }

      if (!name || !TOOL_IMPLEMENTATIONS[name]) {
        toolOutputMessages.push({ role: 'tool', tool_call_id: call.id || name, name: 'unknown', content: JSON.stringify({ ok: false, error: 'Tool not allowed.' }) });
        continue;
      }

      const implementation = TOOL_IMPLEMENTATIONS[name];
      const result = await implementation(args);
      toolOutputMessages.push({
        role: 'tool',
        tool_call_id: call.id || name,
        name,
        content: JSON.stringify({ ok: true, result }),
      });

      if (Array.isArray(result?.items)) {
        products.push(...result.items.map(normalizeProduct));
      } else if (Array.isArray(result?.products)) {
        products.push(...result.products.map(normalizeProduct));
      } else if (result?.item) {
        products.push(normalizeProduct(result.item));
      } else if (result?.seller) {
        products.push({
          id: String(result.seller.id || ''),
          title: `${result.seller.businessName || result.seller.fullName || 'Seller profile'}`,
          description: candidateText(result.seller.location || 'Marketplace seller'),
          price: null,
          previousPrice: null,
          sellerName: candidateText(result.seller.businessName || result.seller.fullName || 'Koombo seller'),
          sellerId: String(result.seller.id || ''),
          businessName: candidateText(result.seller.businessName || result.seller.fullName || 'Koombo seller'),
          category: 'Seller',
          imageUrl: '/logo.png',
          stock: null,
          availability: 'Seller profile',
          rating: null,
          discount: 0,
        });
      }
    }

    const followUp = [
      ...messages,
      { role: 'assistant', content: firstMessage.content || null, tool_calls: toolCalls },
      ...toolOutputMessages,
      {
        role: 'user',
        content: 'Use the tool results above to answer the customer question accurately and only reference data confirmed by the product or seller tools. If the tool result is empty or missing, say so honestly and do not speculate.',
      },
    ];

    let followUpResponse;
    try {
      followUpResponse = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + apiKey,
          'HTTP-Referer': process.env.KOOMBO_BACKEND_URL || process.env.FRONTEND_URL || 'https://koombo.app',
          'X-Title': 'Koombo SHURI AI',
        },
        body: JSON.stringify({
          model,
          temperature: 0.5,
          max_tokens: 800,
          messages: followUp,
        }),
        signal: AbortSignal.timeout(Number(process.env.OPENROUTER_TIMEOUT_MS || 20000)),
      });
    } catch (error) {
      console.error('[Shuri] Marketplace-answer generation failed; using live-catalog fallback:', error?.message || error);
      return buildCatalogFallback(normalizedQuestion);
    }

    const followUpPayload = await followUpResponse.json().catch(() => null);
    if (!followUpResponse.ok) {
      const detail = followUpPayload?.error?.message || `OpenRouter follow-up failed (${followUpResponse.status}).`;
      console.error('[Shuri] Marketplace-answer generation returned an error; using live-catalog fallback:', detail);
      return buildCatalogFallback(normalizedQuestion);
    }

    const finalText = followUpPayload?.choices?.[0]?.message?.content;
    if (typeof finalText !== 'string' || !finalText.trim()) return buildCatalogFallback(normalizedQuestion);
    rememberSearchContext(getConversationContext(sessionId), products, normalizedQuestion);
    return {
      answer: sanitizeShuriText(finalText, 5000),
      products: products.slice(0, 4),
      suggestions: [],
    };
  }

  const answer = firstMessage.content || 'I don\'t have enough information to answer that yet.';
  return {
    answer: sanitizeShuriText(answer, 5000),
    products: [],
    suggestions: [],
  };
}

async function buildCatalogFallback(userMessage) {
  const query = sanitizeShuriText(userMessage, 200);
  if (!query) return null;

  const lowerQuery = query.toLowerCase();
  const shoppingIntent = /\b(find|show|search|recommend|looking for|buy|shop|purchase|order|price|cheapest|stock|available|product|products|listing|listings|laptop|laptops|phone|phones|shoe|shoes|dress|shirt|bag|bags|seller|sellers|category|categories)\b/i.test(query);

  if (!shoppingIntent) {
    const knowledge = retrieveKoomboKnowledge(query, 3);
    if (knowledge.length) {
      return {
        answer: knowledge.map((entry) => entry.text).join(' '),
        products: [],
        suggestions: [],
        source: 'koombo-help',
      };
    }
  }

  try {
    const result = await searchProducts({ query, limit: 5 });
    const products = Array.isArray(result?.items) ? result.items.map(normalizeProduct).slice(0, 4) : [];
    if (result?.error) {
      return {
        answer: `The live Koombo catalog is currently unavailable: ${result.error} Please try again shortly.`,
        products: [],
        suggestions: [],
        source: 'catalog-unavailable',
      };
    }
    if (products.length > 0) {
      return {
        answer: `I found ${products.length} live Koombo ${products.length === 1 ? 'listing' : 'listings'} matching “${query}”.`,
        products,
        suggestions: [],
        source: 'live-catalog',
      };
    }
  } catch (error) {
    // Keep a useful grounded fallback below.
  }

  if (shoppingIntent) {
    return {
      answer: `I couldn't confirm live listings for “${query}” right now. Please try a product name or category, or browse the Shop page.`,
      products: [],
      suggestions: [],
      source: 'catalog-unavailable',
    };
  }

  return {
    answer: "I don't have confirmed information for that question yet. I can help with Koombo shopping, seller listings, delivery, payments, or support.",
    products: [],
    suggestions: [],
    source: 'koombo-help',
  };
}

module.exports = {
  SHURI_SYSTEM_PROMPT,
  MARKETPLACE_TOOLS,
  FAQS,
  generateShuriReply,
  buildCatalogFallback,
  sanitizeShuriText,
};
