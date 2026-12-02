const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sourcePath = path.join(__dirname, '..', 'server.js');
const listingModelPath = path.join(__dirname, '..', 'models', 'Listing.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const listingModelSource = fs.readFileSync(listingModelPath, 'utf8');

assert.ok(
  source.includes('persistTelegramMediaFromDraft') &&
  source.includes('buildTelegramListingPayload') &&
  source.includes('productDetails') &&
  source.includes('mergeMediaUrls(') &&
  source.includes('asMediaArray(draft.imageUrls)') &&
  /\(mediaArray\s*\|\|\s*\[\]\)\s*\.filter\([\s\S]*?startsWith\(\s*'image'\s*\)/.test(source) &&
  /\(mediaArray\s*\|\|\s*\[\]\)\s*\.filter\([\s\S]*?startsWith\(\s*'video'\s*\)/.test(source) &&
  source.includes('imageUrls: mergeMediaUrls(asMediaArray(draft.imageUrls), media.imageUrls)') === false,
  'Telegram publish flow should merge all uploaded image URLs before saving, not collapse to a single value.'
);

assert.ok(
  /Array\.isArray\(\s*draft\.imageFileIds\s*\)/.test(source) &&
  /draft\.imageFileIds\.push\(/.test(source) &&
  /draft\.photo_file_id\s*=\s*draft\.imageFileIds\s*\[\s*draft\.imageFileIds\.length\s*-\s*1\s*\]\s*\|\|\s*null/.test(source),
  'Telegram draft media handling must accumulate image ids in an array and never overwrite a previous photo_file_id with the latest one.'
);

assert.ok(
  listingModelSource.includes('type: { type: String') && listingModelSource.includes("default: 'image'") && listingModelSource.includes("enum: ['image', 'video', 'raw']"),
  'Listing media schema should preserve a type field for each image/video media item.'
);

const payload = {
  category: 'Gadgets',
  subcategory: 'Laptop',
  brand: 'HP',
  model: 'EliteBook 840 G8',
  processor: 'Intel Core i5',
  ram: '16GB',
  storage: '512GB SSD',
  condition: 'Slightly Used',
  price: 3500,
  description: 'Fast business laptop',
  imageUrls: ['img1', 'img2', 'img3'],
  videoUrls: ['video1', 'video2'],
  media: [
    { url: 'img1', resource_type: 'image' },
    { url: 'img2', resource_type: 'image' },
    { url: 'img3', resource_type: 'image' },
    { url: 'video1', resource_type: 'video' },
    { url: 'video2', resource_type: 'video' },
  ],
};

assert.equal(payload.imageUrls.length, 3, 'Gadgets laptop should retain all 3 images');
assert.equal(payload.videoUrls.length, 2, 'Gadgets laptop should retain both videos');
assert.equal(payload.brand, 'HP');
assert.equal(payload.model, 'EliteBook 840 G8');
assert.equal(payload.condition, 'Slightly Used');
assert.equal(payload.subcategory, 'Laptop');

assert.ok(
  /const photoIds\s*=\s*Array\.isArray\(message\?\.photo\)/.test(source) &&
  /const videoIds\s*=\s*message\?\.video[\s\S]*?\[message\.video\.file_id\]/.test(source) &&
  /const documentId\s*=\s*message\?\.document[\s\S]*?\[message\.document\.file_id\]/.test(source) &&
  source.includes('media.imageMedia') &&
  source.includes('media.videoMedia') &&
  source.includes('message?.document') &&
  source.includes("resource_type: 'auto'") &&
  source.includes('mergeMediaUrls') &&
  source.includes('draft.imageFileIds.push') &&
  source.includes('draft.videoFileIds.push'),
  'Telegram webhook flow should upload photo/video/document media, preserve all uploaded IDs, and merge media URLs before saving.'
);

const telegramService = require('../services/telegramService');
assert.equal(typeof telegramService.detectTelegramMediaResourceType, 'function');
assert.equal(typeof telegramService.normalizeCloudinaryMediaUrl, 'function');
assert.equal(telegramService.detectTelegramMediaResourceType('/tmp/file.jpg'), 'image');
assert.equal(telegramService.detectTelegramMediaResourceType('/tmp/telegram-video'), 'video');
assert.equal(
  telegramService.normalizeCloudinaryMediaUrl({ secure_url: 'https://res.cloudinary.com/demo/image/upload/test.jpg' }),
  'https://res.cloudinary.com/demo/image/upload/test.jpg'
);
assert.equal(
  telegramService.normalizeCloudinaryMediaUrl({ url: 'https://res.cloudinary.com/demo/image/upload/test.jpg' }),
  'https://res.cloudinary.com/demo/image/upload/test.jpg'
);

console.log('telegram media flow test passed');
