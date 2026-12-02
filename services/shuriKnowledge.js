'use strict';

const KNOWLEDGE_SECTIONS = [
  { id: 'about', title: 'What is Koombo', source: '/about', text: 'Koombo is an agentic commerce platform for discovering and shopping for products in Africa. It connects buyers with sellers, vendors, connectors, and riders. Buyers can discover listings, compare options, communicate with sellers, and arrange purchases.', keywords: ['what','koombo','platform','about','does','agentic','commerce','mission','vision','africa'] },
  { id: 'mission', title: 'Mission', source: '/about', text: 'Koombo mission: make buying and selling in Africa simpler, more social, and more rewarding, with AI that helps every business grow.', keywords: ['mission','goal','purpose','buying','selling','africa','grow'] },
  { id: 'vision', title: 'Vision', source: '/about', text: 'Koombo vision: become Africa’s leading social commerce ecosystem where people, businesses, and AI agents make commerce effortless for everyone.', keywords: ['vision','future','leading','ecosystem','social','commerce','ai'] },
  { id: 'shopping', title: 'Shopping', source: '/shop', text: 'Browse or search active marketplace listings, open a listing to review price and details, compare options, confirm availability and delivery, and use the platform checkout or seller contact flow.', keywords: ['shop','buy','purchase','browse','search','checkout','order','laptop','shoe','product'] },
  { id: 'vendor', title: 'Become a vendor', source: '/seller', text: 'To become a Koombo vendor: sign in or create a seller account, complete your business and location details, add product photos and information, set prices and delivery options, submit listings for review, and manage active listings.', keywords: ['vendor','sell','seller','listing','become','onboard','register','account','upload'] },
  { id: 'rider', title: 'Become a rider', source: '/rider', text: 'The rider page provides delivery-partner signup and lists flexible hours, weekly payouts, and deliveries for local vendors and shoppers. Complete the rider signup form with name, email, phone, city, and vehicle type. Koombo does not currently expose a public rider database or rider-status API, so availability and eligibility should be confirmed through the rider signup and support flows.', keywords: ['rider','delivery','partner','deliver','motorbike','bicycle','car','tricycle','payout','earn'] },
  { id: 'connector', title: 'Connector program', source: '/connectors', text: 'Koombo connectors can refer sellers or buyers and use the connector account, referral, statistics, and payout capabilities. Specific qualification and earning details should come from the current connector dashboard or support team.', keywords: ['connector','partner','refer','referral','commission','earn','payout','network'] },
  { id: 'delivery', title: 'Delivery', source: '/shop', text: 'Delivery and collection are listing-specific. Check the selected listing for its configured delivery type, location, delivery fee when shown, stock, and payment method. Confirm delivery cost and timing with the seller before purchase. Koombo does not currently expose a verified platform-wide delivery coverage policy.', keywords: ['delivery','deliver','shipping','collection','pickup','fee','location','sun yani','sunyania','location','rider','arrive'] },
  { id: 'payments', title: 'Payments', source: '/terms', text: 'Payment options are configured by the listing or checkout flow. Available options may include mobile money or cash on delivery where supported. A payment method must be confirmed in the live listing or checkout before purchase.', keywords: ['payment','pay','money','mobile','cash','card','visa','mastercard','checkout'] },
  { id: 'returns', title: 'Returns and refunds', source: '/terms', text: 'No public, general return or refund policy is currently confirmed. Return and refund terms are seller-listing or transaction-specific. Confirm the terms before purchase or contact Koombo support for help.', keywords: ['return','refund','replace','exchange','cancel','policy','warranty'] },
  { id: 'support', title: 'Contact and support', source: '/contact', text: 'Contact Koombo by email at hello@koombo.app or phone/WhatsApp at +233 53 119 0274. The contact page is open for selling, buying, delivery partnerships, product support, partnerships, and reports.', keywords: ['contact','support','help','email','phone','whatsapp','problem','enquiry','team'] },
  { id: 'policies', title: 'Privacy and terms', source: '/privacy-policy', text: 'Privacy information is available on the privacy policy page and terms are available on the terms page. Cookie choices are described on the cookie policy page. Shuri will not expose passwords, tokens, private account data, or admin-only information.', keywords: ['privacy','terms','cookie','legal','policy','data','security'] },
  { id: 'coverage', title: 'Platform coverage', source: '/about', text: 'Koombo is associated with Ghanaian locations including Accra, Kumasi, Sunyani, Takoradi, Cape Coast, and Tamale. Listing and seller coverage varies, so nearby availability must be checked from live listings or sellers.', keywords: ['where','location','country','ghana','accra','kumasi','sun yani','takoradi','cape coast','tamale','near','available','coverage'] },
];

function tokenize(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(/\s+/).filter((word) => word.length > 1);
}

function retrieveKoomboKnowledge(question, limit = 3) {
  const terms = new Set(tokenize(question));
  const ranked = KNOWLEDGE_SECTIONS.map((section) => {
    const haystack = new Set(tokenize(`${section.title} ${section.text} ${section.keywords.join(' ')}`));
    let score = 0;
    for (const term of terms) {
      if (section.keywords.includes(term) || haystack.has(term)) score += section.keywords.includes(term) ? 3 : 1;
    }
    if (section.id === 'returns' && /refund|return|exchange|cancel|warranty/.test(question)) score += 10;
    if (section.id === 'rider' && /rider|deliver|vehicle|payout/.test(question)) score += 10;
    if (section.id === 'vendor' && /vendor|sell|seller|listing|onboard/.test(question)) score += 10;
    if (section.id === 'delivery' && /delivery|deliver|ship|collection|pickup|sun[y ]*ani/.test(question)) score += 10;
    if (section.id === 'support' && /contact|support|email|phone|whatsapp|help/.test(question)) score += 10;
    return { section, score };
  }).filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);

  return ranked.map(({ section }) => ({
    id: section.id,
    title: section.title,
    source: section.source,
    text: section.text,
  }));
}

module.exports = { KNOWLEDGE_SECTIONS, retrieveKoomboKnowledge };
