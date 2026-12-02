'use strict';

const os = require('os');
const crypto = require('crypto');

const telegramService = require('./telegramService');

const Seller = require('../models/Seller');
const TelegramUpdate = require('../models/TelegramUpdate');
const Listing = require('../models/Listing');
const { linkTelegramSeller, resolveLinkedTelegramSeller } = require('./telegramLinkService');

/*
|--------------------------------------------------------------------------
| CONSTANTS
|--------------------------------------------------------------------------
*/

const POLLER_GUARD_KEY = '__KOOMBO_TG_POLLER__';

const POLLER_LOCK_ID = 'koombo-telegram-poller';

const POLLER_LOCK_COLLECTION =
  'koombo_telegram_poller_locks';

const POLLER_LOCK_TTL_MS = 90 * 1000;

const POLLER_HEARTBEAT_MS = 20 * 1000;

const TELEGRAM_CONFLICT_CODE = 409;

/*
|--------------------------------------------------------------------------
| PROCESS IDENTITY
|--------------------------------------------------------------------------
*/

const INSTANCE_ID =
  process.env.KOOMBO_TELEGRAM_INSTANCE_ID ||
  `${os.hostname()}-${process.pid}-${crypto
    .randomBytes(6)
    .toString('hex')}`;

/*
|--------------------------------------------------------------------------
| LOCAL PROCESS GUARD
|--------------------------------------------------------------------------
|
| Prevents startPolling() from being started twice inside the
| same Node.js process.
|
*/

const globalGuard =
  globalThis[POLLER_GUARD_KEY] ||
  (globalThis[POLLER_GUARD_KEY] = {
    active: false,
    pid: null,
    instanceId: null,
    stopping: false,
  });

/*
|--------------------------------------------------------------------------
| SHUTDOWN STATE
|--------------------------------------------------------------------------
*/

let shutdownRequested = false;
let heartbeatTimer = null;

/*
|--------------------------------------------------------------------------
| HELPERS
|--------------------------------------------------------------------------
*/

function sleep(ms) {
  return new Promise((resolve) =>
    setTimeout(resolve, ms)
  );
}

function getErrorMessage(error) {
  if (!error) {
    return 'Unknown error';
  }

  if (typeof error === 'string') {
    return error;
  }

  return (
    error.message ||
    error.description ||
    error.name ||
    'Unknown error'
  );
}

function isTelegramConflict(errorOrResponse) {
  if (!errorOrResponse) {
    return false;
  }

  if (
    Number(errorOrResponse.error_code) ===
    TELEGRAM_CONFLICT_CODE
  ) {
    return true;
  }

  if (
    Number(errorOrResponse.code) ===
    TELEGRAM_CONFLICT_CODE
  ) {
    return true;
  }

  const message = getErrorMessage(
    errorOrResponse
  ).toLowerCase();

  return (
    message.includes('409') ||
    message.includes(
      'terminated by other getupdates'
    ) ||
    message.includes(
      'only one bot instance'
    )
  );
}

function normalizeTelegramListingCategory(value) {
  const normalized = (value || '')
    .toString()
    .trim()
    .toLowerCase();

  if (!normalized) {
    return 'Other';
  }

  const categoryMap = {
    'textbooks & education': 'Books',
    books: 'Books',

    electronics: 'Electronics',
    'phones & tablets': 'Electronics',
    'phones & accessories': 'Electronics',
    'computers & laptops': 'Electronics',

    'clothing & apparel': 'Fashion',
    fashion: 'Fashion',

    'furniture & home': 'Home & Furniture',
    'home & furniture': 'Home & Furniture',

    'sports & outdoors': 'Other',
    gaming: 'Other',
    'kitchen & dining': 'Other',

    food: 'Food',
    services: 'Services',
    events: 'Events',

    'second hand': 'Second Hand',
    'second-hand': 'Second Hand',

    'tech gadgets': 'Tech Gadgets',
    'campus life': 'Campus Life',

    other: 'Other',
  };

  return (
    categoryMap[normalized] ||
    'Other'
  );
}

function isCommand(text, command) {
  if (typeof text !== 'string') {
    return false;
  }

  const normalizedCommand = command
    .replace(/^\/+/, '')
    .toLowerCase();

  const firstWord =
    text.trim().split(/\s+/)[0] || '';

  const normalizedFirstWord = firstWord
    .replace(/^\/+/, '')
    .split('@')[0]
    .toLowerCase();

  return (
    normalizedFirstWord ===
    normalizedCommand
  );
}

/*
|--------------------------------------------------------------------------
| AI-FIRST ROUTING
|--------------------------------------------------------------------------
*/

function shouldHandleTelegramMessageWithAgentFirst({
  text,
  aiAgentEnabled,
  productSessions,
  chatId,
}) {
  if (
    String(aiAgentEnabled || 'false').toLowerCase() !==
    'true'
  ) {
    return false;
  }

  /*
   * Active legacy product session always wins.
   */

  if (
    typeof chatId !== 'undefined' &&
    productSessions &&
    productSessions.has(chatId)
  ) {
    return false;
  }

  if (
    typeof text !== 'string' ||
    !text.trim()
  ) {
    return false;
  }

  const normalized = text.trim();

  /*
   * Telegram commands control the bot's explicit flows (for example,
   * /addproduct starts the guided listing flow and /cancel exits it).
   * Keep them on the command handlers; the agent handles natural language.
   */

  if (normalized.startsWith('/')) {
    return false;
  }

  return Boolean(normalized);
}

function logValidationError(error) {
  if (
    !error ||
    error.name !== 'ValidationError'
  ) {
    return;
  }

  Object.entries(
    error.errors || {}
  ).forEach(
    ([field, validationError]) => {
      console.error(
        '[telegramPoller] Listing validation error:',
        {
          field,
          message:
            validationError.message,
          value:
            validationError.value,
          kind:
            validationError.kind,
          path:
            validationError.path,
        }
      );
    }
  );
}

/*
|--------------------------------------------------------------------------
| CLOUDINARY CLEANUP
|--------------------------------------------------------------------------
*/

async function cleanupUploadedMedia(uploaded) {
  if (
    !Array.isArray(uploaded) ||
    uploaded.length === 0
  ) {
    return;
  }

  let cloudinary;

  try {
    cloudinary = require('../config/cloudinary');
  } catch (error) {
    console.warn(
      '[telegramPoller] Could not load Cloudinary configuration during cleanup:',
      getErrorMessage(error)
    );

    return;
  }

  for (const item of uploaded) {
    if (
      !item ||
      !item.public_id
    ) {
      continue;
    }

    try {
      await cloudinary.uploader.destroy(
        item.public_id,
        {
          resource_type:
            item.resource_type ||
            'image',
        }
      );

      console.log(
        '[telegramPoller] Cleaned up Cloudinary asset:',
        item.public_id
      );
    } catch (cleanupError) {
      console.warn(
        '[telegramPoller] Failed to cleanup Cloudinary asset:',
        item.public_id,
        getErrorMessage(cleanupError)
      );
    }
  }
}

/*
|--------------------------------------------------------------------------
| DISTRIBUTED MONGODB POLLER LOCK
|--------------------------------------------------------------------------
|
| IMPORTANT:
|
| The previous implementation attempted to create:
|
|   { _id: 1 }, { unique: true }
|
| MongoDB does NOT allow unique:true on an _id index.
|
| We now use:
|
|   { lockKey: 1 }, { unique: true }
|
| This allows multiple lock documents while guaranteeing that only
| one document can exist for the Koombo Telegram poller lock key.
|
|--------------------------------------------------------------------------
*/

function getMongoConnection() {
  /*
   * Seller.db is the Mongoose connection associated with the
   * existing Seller model.
   *
   * This avoids creating a second MongoDB connection.
   */

  return Seller.db;
}

async function ensurePollerLockIndex() {
  const db = getMongoConnection();

  if (
    !db ||
    db.readyState !== 1
  ) {
    throw new Error(
      'MongoDB is not connected; cannot create Telegram poller lock.'
    );
  }

  const collection =
    db.collection(
      POLLER_LOCK_COLLECTION
    );

  try {
    /*
     * NEVER create a unique index on _id here.
     *
     * MongoDB automatically makes _id unique.
     */
    await collection.createIndex(
      {
        lockKey: 1,
      },
      {
        unique: true,
        name:
          'koombo_telegram_poller_lock_key',
      }
    );
  } catch (error) {
    const message =
      String(
        error?.message || ''
      ).toLowerCase();

    /*
     * The index already exists.
     *
     * This is safe.
     */
    if (
      !message.includes(
        'already exists'
      ) &&
      !message.includes(
        'index already exists'
      )
    ) {
      throw error;
    }
  }

  return collection;
}

async function acquireDistributedPollerLock() {
  const collection =
    await ensurePollerLockIndex();

  const now = new Date();

  const expiresAt =
    new Date(
      now.getTime() +
        POLLER_LOCK_TTL_MS
    );

  try {
    const result =
      await collection.findOneAndUpdate(
        {
          lockKey:
            POLLER_LOCK_ID,

          $or: [
            {
              ownerId:
                INSTANCE_ID,
            },

            {
              expiresAt: {
                $lte:
                  now,
              },
            },

            {
              expiresAt: {
                $exists:
                  false,
              },
            },
          ],
        },
        {
          $set: {
            lockKey:
              POLLER_LOCK_ID,

            ownerId:
              INSTANCE_ID,

            pid:
              process.pid,

            hostname:
              os.hostname(),

            startedAt:
              now,

            heartbeatAt:
              now,

            expiresAt,
          },
        },
        {
          upsert:
            true,

          returnDocument:
            'after',
        }
      );

    /*
     * Different MongoDB driver versions may return the document
     * directly or inside result.value.
     */
    const document =
      result?.value ||
      result;

    if (
      document &&
      document.ownerId ===
        INSTANCE_ID &&
      document.lockKey ===
        POLLER_LOCK_ID
    ) {
      console.log(
        '[telegramPoller] Distributed MongoDB poller lock acquired:',
        {
          lockKey:
            POLLER_LOCK_ID,

          instanceId:
            INSTANCE_ID,

          pid:
            process.pid,

          hostname:
            os.hostname(),

          expiresAt:
            document.expiresAt,
        }
      );

      return true;
    }

    console.error(
      '[telegramPoller] Telegram poller lock belongs to another instance:',
      document
        ? {
            lockKey:
              document.lockKey,

            ownerId:
              document.ownerId,

            pid:
              document.pid,

            hostname:
              document.hostname,

            expiresAt:
              document.expiresAt,
          }
        : null
    );

    return false;
  } catch (error) {
    /*
     * Two backend instances can attempt the upsert at the same
     * time. The unique lockKey index guarantees that only one
     * can win.
     */
    if (
      error?.code ===
      11000
    ) {
      console.error(
        '[telegramPoller] Another process acquired the Telegram poller lock first.'
      );

      return false;
    }

    throw error;
  }
}

async function renewDistributedPollerLock() {
  try {
    const db =
      getMongoConnection();

    if (
      !db ||
      db.readyState !== 1
    ) {
      return false;
    }

    const collection =
      db.collection(
        POLLER_LOCK_COLLECTION
      );

    const now =
      new Date();

    const expiresAt =
      new Date(
        now.getTime() +
          POLLER_LOCK_TTL_MS
      );

    const result =
      await collection.updateOne(
        {
          lockKey:
            POLLER_LOCK_ID,

          ownerId:
            INSTANCE_ID,
        },
        {
          $set: {
            heartbeatAt:
              now,

            expiresAt,
          },
        }
      );

    if (
      result.matchedCount !== 1 ||
      result.modifiedCount !== 1
    ) {
      console.error(
        '[telegramPoller] Lost distributed poller lock.'
      );

      return false;
    }

    return true;
  } catch (error) {
    console.error(
      '[telegramPoller] Poller lock heartbeat failed:',
      getErrorMessage(error)
    );

    return false;
  }
}

async function releaseDistributedPollerLock() {
  try {
    const db =
      getMongoConnection();

    if (
      !db ||
      db.readyState !== 1
    ) {
      return;
    }

    const collection =
      db.collection(
        POLLER_LOCK_COLLECTION
      );

    const result =
      await collection.deleteOne({
        lockKey:
          POLLER_LOCK_ID,

        ownerId:
          INSTANCE_ID,
      });

    if (
      result.deletedCount === 1
    ) {
      console.log(
        '[telegramPoller] Distributed MongoDB poller lock released.'
      );
    }
  } catch (error) {
    console.warn(
      '[telegramPoller] Failed to release distributed poller lock:',
      getErrorMessage(error)
    );
  }
}

function startPollerHeartbeat() {
  if (heartbeatTimer) {
    return;
  }

  heartbeatTimer =
    setInterval(
      async () => {
        if (
          shutdownRequested ||
          !globalGuard.active
        ) {
          return;
        }

        const stillOwner =
          await renewDistributedPollerLock();

        if (!stillOwner) {
          console.error(
            '[telegramPoller] This instance no longer owns the Telegram poller lock. Stopping polling.'
          );

          shutdownRequested =
            true;
        }
      },
      POLLER_HEARTBEAT_MS
    );

  /*
   * Do not keep Node alive solely because of this timer.
   */

  if (
    typeof heartbeatTimer.unref ===
    'function'
  ) {
    heartbeatTimer.unref();
  }
}

function stopPollerHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(
      heartbeatTimer
    );

    heartbeatTimer = null;
  }
}

/*
|--------------------------------------------------------------------------
| LISTING CREATION
|--------------------------------------------------------------------------
*/

async function processTelegramMessageAsListing(
  update
) {
  try {
    if (
      !update ||
      typeof update !== 'object'
    ) {
      return {
        ok: false,
        reason:
          'invalid_update',
      };
    }

    const message =
      update.message ||
      update.channel_post ||
      null;

    if (!message) {
      return {
        ok: false,
        reason:
          'no_message',
      };
    }

    const product =
      update.product || {};

    const chatId =
      message.chat &&
      message.chat.id;

    if (
      chatId === undefined ||
      chatId === null
    ) {
      return {
        ok: false,
        reason:
          'missing_chat_id',
      };
    }

    const messageId =
      message.message_id ||
      update.telegramMessageId ||
      null;

    const updateId =
      update.update_id ||
      update.telegramUpdateId ||
      null;

    if (!messageId) {
      return {
        ok: false,
        reason:
          'missing_message_id',
      };
    }

    /*
    |--------------------------------------------------------------------------
    | IDEMPOTENCY
    |--------------------------------------------------------------------------
    */

    const existingListing =
      await Listing.findOne({
        telegramMessageId:
          messageId,
      }).lean();

    if (existingListing) {
      console.warn(
        '[telegramPoller] Listing already exists for telegramMessageId:',
        messageId
      );

      return {
        ok: false,
        reason:
          'duplicate',
        listing:
          existingListing,
      };
    }

    /*
    |--------------------------------------------------------------------------
    | SELLER
    |--------------------------------------------------------------------------
    */

    const from =
      message.from || {};

    const sellerUserId =
      String(
        product.sellerUserId ||
          from.id ||
          chatId ||
          ''
      );

    let seller =
      update.seller ||
      null;

    if (
      !seller &&
      product.sellerId
    ) {
      seller =
        await Seller.findById(
          product.sellerId
        ).catch(
          () => null
        );
    }

    if (!seller) {
      seller =
        await resolveSellerForTelegramChat(
          chatId,
          product,
          from
        );
    }

    if (!seller) {
      console.warn(
        '[processTelegramMessageAsListing] Unable to resolve seller:',
        {
          chatId,
          sellerUserId,
        }
      );

      return {
        ok: false,
        reason:
          'unknown_seller',
        sellerUserId,
      };
    }

    /*
    |--------------------------------------------------------------------------
    | TELEGRAM MEDIA IDS
    |--------------------------------------------------------------------------
    */

    const photoIds =
      Array.isArray(
        message.photo
      )
        ? message.photo
            .map(
              (photo) =>
                photo &&
                photo.file_id
            )
            .filter(Boolean)
        : [];

    const videoIds =
      message.video &&
      message.video.file_id
        ? [
            message.video.file_id,
          ]
        : [];

    if (
      photoIds.length === 0 &&
      videoIds.length === 0
    ) {
      console.warn(
        '[telegramPoller] Listing has no Telegram media:',
        {
          chatId,
          messageId,
        }
      );

      return {
        ok: false,
        reason:
          'no_media',
      };
    }

    const uploaded = [];

    const imageMedia = [];
    const videoMedia = [];

    /*
    |--------------------------------------------------------------------------
    | PHOTOS
    |--------------------------------------------------------------------------
    */

    for (
      const fileId of photoIds
    ) {
      try {
        console.log(
          '[Telegram Media] Downloading photo:',
          fileId
        );

        const tmpPath =
          await telegramService.downloadFileByFileId(
            fileId
          );

        if (!tmpPath) {
          throw new Error(
            'Telegram photo download returned no temporary file'
          );
        }

        const uploadRes =
          await telegramService.uploadFileToCloudinary(
            tmpPath,
            {
              folder:
                'telegram_images',

              resource_type:
                'auto',
            }
          );

        if (!uploadRes) {
          throw new Error(
            'Cloudinary returned an empty response'
          );
        }

        const mediaUrl =
          uploadRes.secure_url ||
          uploadRes.url;

        if (!mediaUrl) {
          throw new Error(
            'Cloudinary upload returned no media URL'
          );
        }

        if (!uploadRes.public_id) {
          throw new Error(
            'Cloudinary upload returned no public_id'
          );
        }

        uploaded.push({
          public_id:
            uploadRes.public_id,

          resource_type:
            uploadRes.resource_type ||
            'image',
        });

        imageMedia.push({
          url:
            uploadRes.url ||
            mediaUrl,

          secure_url:
            uploadRes.secure_url ||
            mediaUrl,

          public_id:
            uploadRes.public_id,

          resource_type:
            uploadRes.resource_type ||
            'image',

          format:
            uploadRes.format ||
            null,

          width:
            uploadRes.width ||
            null,

          height:
            uploadRes.height ||
            null,

          bytes:
            uploadRes.bytes ||
            null,
        });

        console.log(
          '[Telegram Media] Photo uploaded:',
          uploadRes.public_id
        );
      } catch (error) {
        console.error(
          '[Telegram Media] Photo processing failed:',
          getErrorMessage(error)
        );

        await cleanupUploadedMedia(
          uploaded
        );

        return {
          ok: false,
          reason:
            'media_upload_failed',

          mediaType:
            'photo',

          error:
            getErrorMessage(
              error
            ),
        };
      }
    }

    /*
    |--------------------------------------------------------------------------
    | VIDEOS
    |--------------------------------------------------------------------------
    */

    for (
      const fileId of videoIds
    ) {
      try {
        console.log(
          '[Telegram Media] Downloading video:',
          fileId
        );

        const tmpPath =
          await telegramService.downloadFileByFileId(
            fileId
          );

        if (!tmpPath) {
          throw new Error(
            'Telegram video download returned no temporary file'
          );
        }

        const uploadRes =
          await telegramService.uploadFileToCloudinary(
            tmpPath,
            {
              folder:
                'telegram_videos',

              resource_type:
                'auto',
            }
          );

        if (!uploadRes) {
          throw new Error(
            'Cloudinary returned an empty response'
          );
        }

        const mediaUrl =
          uploadRes.secure_url ||
          uploadRes.url;

        if (!mediaUrl) {
          throw new Error(
            'Cloudinary upload returned no media URL'
          );
        }

        if (!uploadRes.public_id) {
          throw new Error(
            'Cloudinary upload returned no public_id'
          );
        }

        uploaded.push({
          public_id:
            uploadRes.public_id,

          resource_type:
            uploadRes.resource_type ||
            'video',
        });

        videoMedia.push({
          url:
            uploadRes.url ||
            mediaUrl,

          secure_url:
            uploadRes.secure_url ||
            mediaUrl,

          public_id:
            uploadRes.public_id,

          resource_type:
            uploadRes.resource_type ||
            'video',

          format:
            uploadRes.format ||
            null,

          width:
            uploadRes.width ||
            null,

          height:
            uploadRes.height ||
            null,

          duration:
            uploadRes.duration ||
            null,

          bytes:
            uploadRes.bytes ||
            null,
        });

        console.log(
          '[Telegram Media] Video uploaded:',
          uploadRes.public_id
        );
      } catch (error) {
        console.error(
          '[Telegram Media] Video processing failed:',
          getErrorMessage(error)
        );

        await cleanupUploadedMedia(
          uploaded
        );

        return {
          ok: false,
          reason:
            'media_upload_failed',

          mediaType:
            'video',

          error:
            getErrorMessage(
              error
            ),
        };
      }
    }

    /*
    |--------------------------------------------------------------------------
    | MEDIA VALIDATION
    |--------------------------------------------------------------------------
    */

    if (
      imageMedia.length === 0 &&
      videoMedia.length === 0
    ) {
      await cleanupUploadedMedia(
        uploaded
      );

      return {
        ok: false,
        reason:
          'no_media_uploaded',
      };
    }

    const imageUrls =
      imageMedia
        .map(
          (media) =>
            media.secure_url ||
            media.url
        )
        .filter(Boolean);

    const videoUrls =
      videoMedia
        .map(
          (media) =>
            media.secure_url ||
            media.url
        )
        .filter(Boolean);

    if (
      imageUrls.length === 0 &&
      videoUrls.length === 0
    ) {
      await cleanupUploadedMedia(
        uploaded
      );

      return {
        ok: false,
        reason:
          'invalid_media_urls',
      };
    }

    /*
    |--------------------------------------------------------------------------
    | PRODUCT DATA
    |--------------------------------------------------------------------------
    */

    const titleFromProduct =
      product.name ||
      (
        message.text &&
        message.text.split('\n')[0]
      ) ||
      (
        message.caption &&
        message.caption.split('\n')[0]
      ) ||
      'Telegram listing';

    const descriptionFromProduct =
      product.description ||
      message.caption ||
      message.text ||
      '';

    const title =
      titleFromProduct ||
      'Telegram listing';

    const description =
      descriptionFromProduct ||
      title;

    const normalizedCategory =
      normalizeTelegramListingCategory(
        product.category ||
          'Other'
      );

    const price =
      Number(
        product.price || 0
      ) || 0;

    const stock =
      Number.isFinite(
        Number(product.stock)
      )
        ? Number(product.stock)
        : 0;

    /*
    |--------------------------------------------------------------------------
    | LISTING
    |--------------------------------------------------------------------------
    */

    const listing =
      new Listing({
        sellerId:
          seller._id,

        sellerName:
          seller.fullName ||
          seller.businessName ||
          'Telegram Seller',

        sellerEmail:
          seller.email || '',

        sellerPhone:
          seller.phone || '',

        businessName:
          seller.businessName ||
          '',

        location:
          seller.location || '',

        title,

        description,

        category:
          normalizedCategory,

        price,

        stock,

        imageUrls,

        videoUrls,

        media: [
          ...imageMedia,
          ...videoMedia,
        ],

        source:
          'telegram',

        telegramUpdateId:
          updateId ||
          undefined,

        telegramMessageId:
          messageId,

        telegramChatId:
          chatId,

        status:
          'pending',

        isActive:
          false,
      });

    /*
    |--------------------------------------------------------------------------
    | SAVE
    |--------------------------------------------------------------------------
    */

    try {
      await listing.save();
    } catch (saveError) {
      console.error(
        '[telegramPoller] Listing save failed:',
        saveError
      );

      logValidationError(
        saveError
      );

      await cleanupUploadedMedia(
        uploaded
      );

      if (
        saveError?.code ===
        11000
      ) {
        return {
          ok: false,
          reason:
            'duplicate',

          error:
            'Duplicate listing detected',
        };
      }

      if (
        saveError?.name ===
        'ValidationError'
      ) {
        return {
          ok: false,
          reason:
            'validation_error',

          error:
            getErrorMessage(
              saveError
            ),
        };
      }

      return {
        ok: false,
        reason:
          'database_error',

        error:
          getErrorMessage(
            saveError
          ),
      };
    }

    console.log(
      '[telegramPoller] Listing created successfully:',
      {
        listingId:
          listing._id,

        title:
          listing.title,

        sellerId:
          seller._id,

        telegramMessageId:
          messageId,
      }
    );

    return {
      ok: true,
      listing,
    };
  } catch (error) {
    console.error(
      '[processTelegramMessageAsListing] Fatal error:',
      error
    );

    logValidationError(
      error
    );

    return {
      ok: false,
      reason:
        'error',

      error:
        getErrorMessage(
          error
        ),
    };
  }
}

/*
|--------------------------------------------------------------------------
| SELLER RESOLUTION
|--------------------------------------------------------------------------
*/

async function resolveSellerForTelegramChat(chatId, product = {}, fromUser = {}) {
  const telegramUserId = String(fromUser?.id || '');
  if (!telegramUserId) return null;
  return resolveLinkedTelegramSeller(telegramUserId, chatId);
}

/*
|--------------------------------------------------------------------------
| /START
|--------------------------------------------------------------------------
*/

async function handleTelegramStartCommand(chatId, text, fromUser = {}) {
  clearSession(chatId);
  const startParam = String(text || '').trim().split(/\s+/, 2)[1] || '';
  let seller = null;

  if (startParam) {
    const result = await linkTelegramSeller(startParam, fromUser, chatId);
    seller = result.seller || null;
    if (!seller && result.reason === 'conflict') {
      await telegramService.sendMessage(chatId, '⚠️ This Telegram account is already connected to a different Koombo seller.\n\nEach Telegram account can only manage one Koombo store. Sign in to that seller, disconnect Telegram there, then connect again.');
      return;
    }
    if (!seller && result.reason === 'expired-or-used') {
      await telegramService.sendMessage(chatId, '⌛ That connection link has expired or was already used.\n\nOpen your Koombo seller dashboard and press “Connect Telegram” again for a fresh link.');
      return;
    }
  }

  if (!seller) seller = await resolveLinkedTelegramSeller(fromUser.id, chatId);
  if (!seller) {
    await telegramService.sendMessage(chatId,
      '👋 Welcome to Koombo Seller AI.\n\nThis Telegram account is not connected to a Koombo store yet. Sign in to your seller dashboard and press “Connect Telegram” to link it — buyer messages will then arrive here.');
    return;
  }

  const menu = {
    inline_keyboard: [
      [{ text: '🛍 Products', callback_data: 'telegram_menu_listings' }, { text: '➕ Create product', callback_data: 'telegram_menu_list_product' }],
      [{ text: '📦 Inventory', callback_data: 'telegram_menu_inventory' }, { text: '🤖 Ask AI', callback_data: 'telegram_menu_ask' }],
      [{ text: '📊 Sales & orders', callback_data: 'telegram_menu_sales' }, { text: '⚙️ Settings', callback_data: 'telegram_menu_settings' }],
    ],
  };
  await telegramService.sendMessage(chatId,
    `🤖 Koombo Seller AI\n\nHello, ${seller.fullName || 'Seller'}${seller.businessName ? ` (${seller.businessName})` : ''}.\n\nAsk about your products or choose an action below.`,
    { params: { reply_markup: menu } });
}

/*
|--------------------------------------------------------------------------
| PRODUCT SESSIONS
|--------------------------------------------------------------------------
*/

const productSessions =
  new Map();

function getSession(chatId) {
  if (
    !productSessions.has(
      chatId
    )
  ) {
    productSessions.set(
      chatId,
      {
        step:
          'name',

        product:
          {},

        createdAt:
          new Date(),

        updatedAt:
          new Date(),
      }
    );
  }

  return productSessions.get(
    chatId
  );
}

function clearSession(chatId) {
  productSessions.delete(
    chatId
  );
}

/*
|--------------------------------------------------------------------------
| HELP
|--------------------------------------------------------------------------
*/

async function sendHelp(chatId) {
  await telegramService.sendMessage(
    chatId,
    `🤖 Koombo Seller AI

Ask about your products, stock, and recorded product metrics.

/start — Open the seller menu or connect your account
/addproduct — Create a product listing
/confirm — Confirm a staged listing change
/cancel — Cancel a staged change or listing flow
/help — Show available commands`
  );
}

/*
|--------------------------------------------------------------------------
| START PRODUCT CREATION
|--------------------------------------------------------------------------
*/

async function startProductCreation(
  chatId,
  fromUser = {}
) {
  const seller =
    await resolveSellerForTelegramChat(
      chatId,
      {},
      fromUser
    );

  const sellerUserId =
    String(
      fromUser?.id ||
        chatId
    );

  productSessions.set(
    chatId,
    {
      step:
        'name',

      product: {
        sellerUserId,

        sellerId:
          seller
            ? seller._id
            : undefined,
      },

      fromUser:
        fromUser || {},

      createdAt:
        new Date(),

      updatedAt:
        new Date(),
    }
  );

  await telegramService.sendMessage(
    chatId,
    `🛍️ *Let's add a new product!*

I'll guide you through the listing step by step.

━━━━━━━━━━━━━━━━━━

📌 *STEP 1 OF 6*

What is the name of the product?

Example:

Nike Air Max 270

❌ Send /cancel at any time to cancel.`,
    {
      parse_mode:
        'Markdown',
    }
  );
}

/*
|--------------------------------------------------------------------------
| PRODUCT CONVERSATION
|--------------------------------------------------------------------------
*/

async function handleProductConversation(
  chatId,
  text,
  fromUser = {},
  messageMeta = {}
) {
  const session =
    productSessions.get(
      chatId
    );

  if (!session) {
    return false;
  }

  session.updatedAt =
    new Date();

  if (
    fromUser &&
    Object.keys(fromUser)
      .length
  ) {
    session.fromUser =
      Object.assign(
        session.fromUser ||
          {},
        fromUser
      );
  }

  if (
    isCommand(
      text,
      '/cancel'
    )
  ) {
    clearSession(
      chatId
    );

    await telegramService.sendMessage(
      chatId,
      '❌ Product creation cancelled.\n\nYou can send /addproduct whenever you want to create a new listing.'
    );

    return true;
  }

  switch (
    session.step
  ) {
    case 'name': {
      session.product.name =
        text;

      session.step =
        'price';

      await telegramService.sendMessage(
        chatId,
        `✅ Product name saved.

📌 STEP 2 OF 6

What is the selling price?

Example:

850

I'll save this as GH₵850.`
      );

      return true;
    }

    case 'price': {
      const cleanedPrice =
        text
          .replace(
            /gh₵/gi,
            ''
          )
          .replace(
            /ghs/gi,
            ''
          )
          .replace(
            /,/g,
            ''
          )
          .trim();

      const price =
        Number(
          cleanedPrice
        );

      if (
        !Number.isFinite(
          price
        ) ||
        price <= 0
      ) {
        await telegramService.sendMessage(
          chatId,
          `❌ That doesn't look like a valid price.

Please enter the price as a number.

Example:

850`
        );

        return true;
      }

      session.product.price =
        price;

      session.step =
        'stock';

      await telegramService.sendMessage(
        chatId,
        `✅ Price saved: GH₵${price.toFixed(2)}

📌 STEP 3 OF 6

How many units are currently available?

Example:

10`
      );

      return true;
    }

    case 'stock': {
      const stock =
        Number(
          text.trim()
        );

      if (
        !Number.isInteger(
          stock
        ) ||
        stock < 0
      ) {
        await telegramService.sendMessage(
          chatId,
          `❌ Please enter a valid whole number.

Example:

10`
        );

        return true;
      }

      session.product.stock =
        stock;

      session.step =
        'category';

      await telegramService.sendMessage(
        chatId,
        `✅ Stock saved: ${stock} units

📌 STEP 4 OF 6

What category does this product belong to?

Example:

Shoes

You can use:

• Fashion
• Electronics
• Shoes
• Beauty
• Food
• Home
• Other`
      );

      return true;
    }

    case 'category': {
      session.product.category =
        text;

      session.step =
        'description';

      await telegramService.sendMessage(
        chatId,
        `✅ Category saved: ${text}

📌 STEP 5 OF 6

Describe the product.

Tell customers the important things they should know.

Example:

"Lightweight running shoes with breathable mesh, suitable for everyday use and sports."`
      );

      return true;
    }

    case 'description': {
      session.product.description =
        text;

      session.step =
        'media';

      await telegramService.sendMessage(
        chatId,
        `✅ Description saved.

📌 STEP 6 OF 6

Now send the product photo or video.

📸 You can send a photo

🎥 Or send a product video

This will be used for your Koombo listing.`
      );

      return true;
    }

    case 'media': {
      const product =
        session.product;

      const hasPhoto =
        Array.isArray(
          product.imageFileIds
        ) &&
        product.imageFileIds
          .length > 0;

      const hasVideo =
        Array.isArray(
          product.videoFileIds
        ) &&
        product.videoFileIds
          .length > 0;

      if (
        !hasPhoto &&
        !hasVideo
      ) {
        await telegramService.sendMessage(
          chatId,
          `⚠️ I didn't receive a valid product photo or video.

Please send the product media again.`
        );

        return true;
      }

      session.product.mediaReceived =
        true;

      await telegramService.sendMessage(
        chatId,
        `🎉 Product information collected!

━━━━━━━━━━━━━━━━━━

📦 *PRODUCT PREVIEW*

━━━━━━━━━━━━━━━━━━

🛍️ *Name:*
${product.name}

💰 *Price:*
GH₵${Number(
          product.price || 0
        ).toFixed(2)}

📦 *Stock:*
${product.stock}

🏷️ *Category:*
${product.category}

📝 *Description:*
${product.description}

🎥 *Media:*
Received

━━━━━━━━━━━━━━━━━━

Does everything look correct?

Reply:

YES — publish the product

NO — cancel and start again`,
        {
          parse_mode:
            'Markdown',
        }
      );

      session.step =
        'confirmation';

      return true;
    }

    case 'confirmation': {
      const answer =
        (text || '')
          .toString()
          .toLowerCase()
          .trim();

      const product =
        session.product ||
        {};

      const user =
        session.fromUser ||
        fromUser ||
        {};

      if (
        answer === 'yes' ||
        answer === 'y' ||
        answer === 'publish' ||
        answer === 'confirm'
      ) {
        const sellerRecord =
          await resolveSellerForTelegramChat(
            chatId,
            product,
            user
          );

        if (!sellerRecord) {
          await telegramService.sendMessage(
            chatId,
            '⚠️ Failed to create listing. Please send /start to reconnect and try again.'
          );

          clearSession(
            chatId
          );

          return true;
        }

        const confirmationMessageId =
          messageMeta.messageId ||
          null;

        const mediaMessageId =
          product.mediaMessageId ||
          null;

        const listingMessageId =
          confirmationMessageId ||
          mediaMessageId ||
          null;

        if (
          !listingMessageId
        ) {
          await telegramService.sendMessage(
            chatId,
            '⚠️ I could not safely identify this listing request. Please send /addproduct and try again.'
          );

          clearSession(
            chatId
          );

          return true;
        }

        const fakeUpdate = {
          update_id:
            messageMeta.updateId ||
            product.mediaUpdateId ||
            undefined,

          seller:
            sellerRecord,

          product: {
            ...product,

            sellerId:
              sellerRecord._id,

            sellerUserId:
              String(
                sellerRecord.telegramUserId ||
                  product.sellerUserId ||
                  chatId
              ),
          },

          message: {
            message_id:
              listingMessageId,

            chat: {
              id:
                chatId,
            },

            from: {
              id:
                String(
                  sellerRecord.telegramUserId ||
                    user.id ||
                    chatId
                ),

              first_name:
                sellerRecord.telegramFirstName ||
                user.first_name ||
                null,

              username:
                sellerRecord.telegramUsername ||
                user.username ||
                null,
            },

            caption:
              product.description ||
              product.name ||
              '',

            text:
              product.name ||
              product.description ||
              '',

            photo:
              (
                product.imageFileIds ||
                []
              ).map(
                (id) => ({
                  file_id:
                    id,
                })
              ),

            video:
              product.videoFileIds &&
              product.videoFileIds
                .length
                ? {
                    file_id:
                      product.videoFileIds[0],
                  }
                : undefined,
          },
        };

        const result =
          await processTelegramMessageAsListing(
            fakeUpdate
          );

        if (
          result?.ok &&
          result.listing
        ) {
          await telegramService.sendMessage(
            chatId,
            `✅ Listing created successfully!

Your product “${result.listing.title}” has been submitted to the admin dashboard for approval.

📦 Status: Pending review`
          );

          clearSession(
            chatId
          );

          return true;
        }

        console.warn(
          '[telegramPoller] Listing creation failed:',
          {
            reason:
              result?.reason,

            error:
              result?.error,
          }
        );

        let failureMessage =
          '⚠️ Failed to create listing. No listing was created. Please try again.';

        if (
          result?.reason ===
          'media_upload_failed'
        ) {
          failureMessage =
            `⚠️ I couldn't upload your product ${
              result.mediaType ||
              'media'
            }.

No listing was created.

Please send the product photo/video again and try publishing.`;
        }

        if (
          result?.reason ===
          'no_media'
        ) {
          failureMessage =
            `⚠️ Your listing needs at least one product photo or video.

No listing was created.`;
        }

        if (
          result?.reason ===
          'no_media_uploaded'
        ) {
          failureMessage =
            `⚠️ Your product media could not be uploaded.

No listing was created. Please try again.`;
        }

        if (
          result?.reason ===
          'invalid_media_urls'
        ) {
          failureMessage =
            `⚠️ The product media was uploaded incorrectly.

No listing was created. Please try again.`;
        }

        if (
          result?.reason ===
          'validation_error'
        ) {
          failureMessage =
            `⚠️ Your product information could not be saved because some required listing information is invalid.

No listing was created. Please start again with /addproduct.`;
        }

        if (
          result?.reason ===
          'database_error'
        ) {
          failureMessage =
            `⚠️ Koombo could not save your product right now.

No listing was created. Please try again in a moment.`;
        }

        if (
          result?.reason ===
          'duplicate'
        ) {
          failureMessage =
            `⚠️ This listing has already been processed.

No duplicate listing was created.`;
        }

        await telegramService.sendMessage(
          chatId,
          failureMessage
        );

        if (
          result?.reason ===
            'media_upload_failed' ||
          result?.reason ===
            'no_media_uploaded' ||
          result?.reason ===
            'invalid_media_urls'
        ) {
          session.step =
            'media';

          session.product.mediaReceived =
            false;

          session.updatedAt =
            new Date();

          await telegramService.sendMessage(
            chatId,
            `📸 Please send the product photo/video again.

You can then confirm the product once more.

Send /cancel if you want to stop.`
          );

          return true;
        }

        clearSession(
          chatId
        );

        return true;
      }

      if (
        answer === 'no' ||
        answer === 'n' ||
        answer === 'cancel'
      ) {
        clearSession(
          chatId
        );

        await telegramService.sendMessage(
          chatId,
          `❌ Product creation cancelled.

Send /addproduct to start again.`
        );

        return true;
      }

      await telegramService.sendMessage(
        chatId,
        `Please reply with:

✅ YES — publish

❌ NO — cancel`
      );

      return true;
    }

    default: {
      clearSession(
        chatId
      );

      await telegramService.sendMessage(
        chatId,
        'Something went wrong with the product creation session. Please send /addproduct to start again.'
      );

      return true;
    }
  }
}

/*
|--------------------------------------------------------------------------
| MARK UPDATE PROCESSED
|--------------------------------------------------------------------------
*/

async function markUpdateProcessed(
  updateId
) {
  if (
    typeof updateId !==
    'number'
  ) {
    return;
  }

  await TelegramUpdate.updateOne(
    {
      updateId,
    },
    {
      $set: {
        processed:
          true,

        processedAt:
          new Date(),
      },
    }
  )
    .exec()
    .catch(
      (error) => {
        console.warn(
          '[telegramPoller] Failed to mark update processed:',
          getErrorMessage(
            error
          )
        );
      }
    );
}

/*
|--------------------------------------------------------------------------
| TELEGRAM POLLER
|--------------------------------------------------------------------------
*/

async function startPolling() {
  /*
  |--------------------------------------------------------------------------
  | LOCAL PROCESS GUARD
  |--------------------------------------------------------------------------
  */

  if (
    globalGuard.active
  ) {
    console.warn(
      '[telegramPoller] Poller already active in this process. Refusing duplicate start.'
    );

    return false;
  }

  if (
    globalGuard.stopping
  ) {
    console.warn(
      '[telegramPoller] Poller is shutting down. Refusing new start.'
    );

    return false;
  }

  const token =
    process.env.TELEGRAM_BOT_TOKEN ||
    process.env.BOT_TOKEN ||
    '';

  console.log(
    '[KOOMBO TELEGRAM BOT] CURRENT BACKEND STARTED'
  );

  console.log(
    '[KOOMBO TELEGRAM BOT] BOT INSTANCE ID:',
    INSTANCE_ID
  );

  console.log(
    '[KOOMBO TELEGRAM BOT] MODE: POLLING'
  );

  console.log(
    '[KOOMBO TELEGRAM BOT] TOKEN CONFIGURED:',
    Boolean(token)
  );

  if (!token) {
    console.warn(
      '[telegramPoller] TELEGRAM_BOT_TOKEN not configured — poller disabled'
    );

    return false;
  }

  const enablePoller =
    String(
      process.env.TELEGRAM_USE_POLLER ||
        ''
    ).toLowerCase() ===
    'true';

  if (!enablePoller) {
    console.log(
      '[telegramPoller] disabled because TELEGRAM_USE_POLLER is not true'
    );

    return false;
  }

  /*
  |--------------------------------------------------------------------------
  | DATABASE LOCK
  |--------------------------------------------------------------------------
  */

  try {
    console.log(
      '[telegramPoller] Acquiring distributed MongoDB poller lock...'
    );

    const acquired =
      await acquireDistributedPollerLock();

    if (!acquired) {
      console.error(
        '[telegramPoller] Another Koombo backend owns Telegram polling.'
      );

      console.error(
        '[telegramPoller] THIS INSTANCE WILL NOT CALL getUpdates.'
      );

      return false;
    }
  } catch (error) {
    console.error(
      '[telegramPoller] Could not acquire distributed poller lock:',
      getErrorMessage(error)
    );

    console.error(
      '[telegramPoller] Polling will NOT start.'
    );

    return false;
  }

  /*
  |--------------------------------------------------------------------------
  | MARK PROCESS ACTIVE ONLY AFTER LOCK ACQUISITION
  |--------------------------------------------------------------------------
  */

  globalGuard.active =
    true;

  globalGuard.pid =
    process.pid;

  globalGuard.instanceId =
    INSTANCE_ID;

  shutdownRequested =
    false;

  startPollerHeartbeat();

  console.log(
    '[telegramPoller] Poller lock acquired. This backend is now the active Telegram polling instance.'
  );

  /*
  |--------------------------------------------------------------------------
  | WEBHOOK CLEANUP
  |--------------------------------------------------------------------------
  */

  try {
    const deleteResult =
      await telegramService.deleteWebhook(
        false
      );

    console.log(
      '[telegramPoller] Webhook cleanup on startup:',
      deleteResult &&
        deleteResult.ok !== false
    );
  } catch (error) {
    console.warn(
      '[telegramPoller] Webhook cleanup error:',
      getErrorMessage(error)
    );
  }

  console.log(
    '[telegramPoller] Starting long polling for Telegram updates'
  );

  /*
  |--------------------------------------------------------------------------
  | OFFSET
  |--------------------------------------------------------------------------
  */

  let offset = 0;

  try {
    while (
      !shutdownRequested
    ) {
      try {
        const response =
          await telegramService.getUpdates(
            offset,
            30
          );

        /*
        |--------------------------------------------------------------------------
        | TELEGRAM 409
        |--------------------------------------------------------------------------
        |
        | NEVER retry a 409 forever.
        |
        */

        if (
          isTelegramConflict(
            response
          )
        ) {
          console.error(
            '[telegramPoller] FATAL TELEGRAM 409: another process is polling this bot.'
          );

          console.error(
            '[telegramPoller] Stopping this poller instead of retrying.'
          );

          shutdownRequested =
            true;

          break;
        }

        if (
          !response ||
          !response.ok
        ) {
          console.warn(
            '[telegramPoller] getUpdates error:',
            response?.error ||
              response
          );

          await sleep(
            2000
          );

          continue;
        }

        const updates =
          Array.isArray(
            response.data
          )
            ? response.data
            : [];

        for (
          const update of updates
        ) {
          if (
            shutdownRequested
          ) {
            break;
          }

          try {
            if (
              typeof update.update_id !==
              'number'
            ) {
              continue;
            }

            const updateId =
              update.update_id;

            /*
            |--------------------------------------------------------------------------
            | DUPLICATE UPDATE
            |--------------------------------------------------------------------------
            */

            const existingUpdate =
              await TelegramUpdate.findOne(
                {
                  updateId,
                }
              ).lean();

            if (
              existingUpdate &&
              existingUpdate.processed ===
                true
            ) {
              offset =
                updateId + 1;

              continue;
            }

            /*
            |--------------------------------------------------------------------------
            | TRACK UPDATE
            |--------------------------------------------------------------------------
            */

            try {
              await TelegramUpdate.updateOne(
                {
                  updateId,
                },
                {
                  $setOnInsert: {
                    updateId,

                    createdAt:
                      new Date(),
                  },
                },
                {
                  upsert:
                    true,
                }
              ).exec();
            } catch (trackingError) {
              if (
                trackingError?.code !==
                11000
              ) {
                console.warn(
                  '[telegramPoller] Failed to create update tracking record:',
                  getErrorMessage(
                    trackingError
                  )
                );
              }
            }

            /*
            |--------------------------------------------------------------------------
            | MESSAGE
            |--------------------------------------------------------------------------
            */

            if (update.callback_query) {
              const deterministic = await require('./telegramSellerController').handleTelegramSellerUpdate(update);
              if (deterministic.handled) {
                await markUpdateProcessed(updateId);
                offset = updateId + 1;
                continue;
              }
              const callback = update.callback_query;
              const callbackChatId = callback.message?.chat?.id;
              const callbackUserId = callback.from?.id;
              await telegramService.answerCallbackQuery(callback.id).catch(() => null);
              if (callbackChatId && callbackUserId) {
                const seller = await resolveLinkedTelegramSeller(callbackUserId, callbackChatId);
                if (!seller) {
                  await telegramService.sendMessage(callbackChatId, 'Please connect your Koombo seller account first with /start.');
                } else if (callback.data === 'telegram_menu_listings') {
                  const listings = await Listing.find({ sellerId: seller._id }).sort({ createdAt: -1 }).limit(10).lean();
                  const body = listings.length
                    ? listings.map((item, i) => `${i + 1}. ${item.title} — GH₵${item.price} · stock ${item.stock} · ${item.status}`).join('\n')
                    : 'You have no products yet.';
                  await telegramService.sendMessage(callbackChatId, `🛍 Your products\n\n${body}`);
                } else if (callback.data === 'telegram_menu_inventory') {
                  const lowStock = await Listing.find({ sellerId: seller._id, status: { $nin: ['archived', 'sold'] }, stock: { $lte: 5 } }).sort({ stock: 1 }).limit(10).lean();
                  const body = lowStock.length
                    ? lowStock.map((item) => `${item.title} — ${item.stock} left`).join('\n')
                    : 'No products have 5 or fewer units recorded.';
                  await telegramService.sendMessage(callbackChatId, `📦 Inventory\n\n${body}`);
                } else if (callback.data === 'telegram_menu_list_product') {
                  await startProductCreation(callbackChatId, callback.from);
                } else if (callback.data === 'telegram_menu_ask') {
                  await telegramService.sendMessage(callbackChatId, 'Ask me a question about your products, stock, or the stored product views and sales counters.');
                } else if (callback.data === 'telegram_menu_sales') {
                  await telegramService.sendMessage(callbackChatId, 'I can show the listing sales counters, but this backend has no verified order, payment, or revenue records yet.');
                } else if (callback.data === 'telegram_menu_settings') {
                  await telegramService.sendMessage(callbackChatId, '⚙️ Your Telegram account is connected to your Koombo seller profile. Use /start to reopen this menu.');
                }
              }
              await markUpdateProcessed(updateId);
              offset = updateId + 1;
              continue;
            }

            const message =
              update.message ||
              update.channel_post ||
              null;

            if (!message) {
              await markUpdateProcessed(
                updateId
              );

              offset =
                updateId + 1;

              continue;
            }

            const chatId =
              message.chat &&
              message.chat.id;

            if (
              chatId ===
                undefined ||
              chatId ===
                null
            ) {
              await markUpdateProcessed(
                updateId
              );

              offset =
                updateId + 1;

              continue;
            }

            const text =
              (
                message.text ||
                message.caption ||
                ''
              )
                .toString()
                .trim();

            const deterministic = await require('./telegramSellerController').handleTelegramSellerUpdate(update);
            if (deterministic.handled) {
              await markUpdateProcessed(updateId);
              offset = updateId + 1;
              continue;
            }

            /*
            |--------------------------------------------------------------------------
            | TRACE
            |--------------------------------------------------------------------------
            */

            console.log(
              '[TELEGRAM TRACE] UPDATE RECEIVED'
            );

            console.log(
              '[TELEGRAM TRACE] updateId:',
              updateId
            );

            console.log(
              '[TELEGRAM TRACE] chatId:',
              chatId
            );

            console.log(
              '[TELEGRAM TRACE] text:',
              text ||
                '(empty)'
            );

            console.log(
              '[TELEGRAM TRACE] backend file:',
              __filename
            );

            console.log(
              '[TELEGRAM TRACE] instance:',
              INSTANCE_ID
            );

            const aiAgentEnabled =
              String(
                process.env.AI_AGENT_ENABLED ||
                  'false'
              ).toLowerCase() ===
              'true';

            console.log(
              '[TELEGRAM TRACE] AI_AGENT_ENABLED:',
              aiAgentEnabled
            );

            console.log(
              '[TELEGRAM TRACE] productSession:',
              productSessions.has(
                chatId
              )
            );

            /*
            |--------------------------------------------------------------------------
            | ACTIVE LEGACY SESSION
            |--------------------------------------------------------------------------
            */

            const activeSession =
              productSessions.get(
                chatId
              );

            if (
              activeSession
            ) {
              activeSession.product =
                activeSession.product ||
                {};

              activeSession.product.sellerUserId =
                activeSession
                  .product
                  .sellerUserId ||
                String(
                  message.from?.id ||
                    chatId
                );

              if (
                message.from
              ) {
                activeSession.fromUser =
                  message.from;
              }

              activeSession.updatedAt =
                new Date();
            }

            /*
            |--------------------------------------------------------------------------
            | MEDIA FOR LEGACY SESSION
            |--------------------------------------------------------------------------
            */

            if (
              activeSession &&
              activeSession.step ===
                'media' &&
              (
                message.photo ||
                message.video
              )
            ) {
              activeSession.product.imageFileIds =
                activeSession
                  .product
                  .imageFileIds ||
                [];

              activeSession.product.videoFileIds =
                activeSession
                  .product
                  .videoFileIds ||
                [];

              activeSession.product.sellerUserId =
                activeSession
                  .product
                  .sellerUserId ||
                String(
                  message.from?.id ||
                    chatId
                );

              if (
                message.from
              ) {
                activeSession.fromUser =
                  message.from;
              }

              activeSession.product.mediaMessageId =
                message.message_id;

              activeSession.product.mediaUpdateId =
                updateId;

              if (
                Array.isArray(
                  message.photo
                ) &&
                message.photo.length
              ) {
                const photo =
                  message.photo[
                    message.photo.length -
                      1
                  ];

                if (
                  photo.file_id
                ) {
                  activeSession.product.imageFileIds.push(
                    photo.file_id
                  );
                }
              }

              if (
                message.video &&
                message.video.file_id
              ) {
                activeSession.product.videoFileIds.push(
                  message.video.file_id
                );
              }

              await handleProductConversation(
                chatId,
                '[product media received]',
                message.from,
                {
                  messageId:
                    message.message_id,

                  updateId,
                }
              );

              await markUpdateProcessed(
                updateId
              );

              offset =
                updateId + 1;

              continue;
            }

            // Keep Telegram's explicit commands on predictable handlers.
            // In particular, /addproduct must create the guided session
            // before the seller sends the first product detail.
            if (text.startsWith('/')) {
              if (isCommand(text, '/start')) {
                await handleTelegramStartCommand(chatId, text, message.from || {});
              } else if (isCommand(text, '/help')) {
                await sendHelp(chatId);
              } else if (isCommand(text, '/addproduct')) {
                await startProductCreation(chatId, message.from || {});
              } else if (isCommand(text, '/confirm')) {
                const seller = await resolveLinkedTelegramSeller(message.from?.id, chatId);
                if (!seller) {
                  await telegramService.sendMessage(chatId, 'Please link your Koombo seller account first with /start.');
                } else {
                  try {
                    const { confirmPendingAction } = require('./ai/agentService');
                    const result = await confirmPendingAction({ seller, telegramUserId: message.from.id, telegramChatId: chatId });
                    await telegramService.sendMessage(chatId, result.confirmed ? '✅ Confirmed. Your listing change is saved.' : result.message);
                  } catch (error) {
                    console.error('[agent] confirmed action failed:', error?.stack || error);
                    await telegramService.sendMessage(chatId, 'I could not complete that change. Please try again.');
                  }
                }
              } else if (isCommand(text, '/cancel')) {
                const seller = await resolveLinkedTelegramSeller(message.from?.id, chatId);
                if (seller) {
                  const { cancelPendingAction } = require('./ai/agentService');
                  await cancelPendingAction({ seller, telegramUserId: message.from.id });
                }
                if (productSessions.has(chatId)) {
                  clearSession(chatId);
                  await telegramService.sendMessage(
                    chatId,
                    '❌ Product creation cancelled. Send /addproduct whenever you want to start again.'
                  );
                } else {
                  await telegramService.sendMessage(chatId, 'There is no active operation to cancel.');
                }
              } else {
                await telegramService.sendMessage(
                  chatId,
                  '❓ Unknown command. Send /help to see the available commands.'
                );
              }

              await markUpdateProcessed(updateId);
              offset = updateId + 1;
              continue;
            }

            // Buyer notifications are sent as Telegram messages with a
            // persisted message-to-conversation mapping. Handle replies to
            // those notifications before the general AI route so seller
            // replies reach the buyer conversation instead of the assistant.
            if (message.reply_to_message?.message_id && text) {
              try {
                const TelegramMessageMapping = require('../models/TelegramMessageMapping');
                const mapping = await TelegramMessageMapping.findOne({
                  telegramChatId: String(chatId),
                  telegramMessageId: Number(message.reply_to_message.message_id),
                }).lean();

                if (mapping) {
                  const seller = await Seller.findById(mapping.sellerId);
                  if (
                    !seller ||
                    String(seller.telegramChatId || '') !== String(chatId) ||
                    (seller.telegramUserId && String(seller.telegramUserId) !== String(message.from?.id || ''))
                  ) {
                    await telegramService.sendMessage(chatId, '⚠️ This Telegram account is not authorized for that conversation.');
                    await markUpdateProcessed(updateId);
                    offset = updateId + 1;
                    continue;
                  }

                  const Message = require('../models/Message');
                  await Message.create({
                    conversationId: mapping.conversationId,
                    senderType: 'seller',
                    senderId: seller._id,
                    text: text.slice(0, 5000),
                    channel: 'telegram',
                    externalId: String(message.message_id),
                  });

                  await telegramService.sendMessage(chatId, '✅ Your reply was sent to the buyer.');
                  await markUpdateProcessed(updateId);
                  offset = updateId + 1;
                  continue;
                }
              } catch (replyError) {
                console.error('[telegramPoller] Could not route seller reply:', getErrorMessage(replyError));
                await telegramService.sendMessage(chatId, '⚠️ I could not send that reply. Please try again.');
                await markUpdateProcessed(updateId);
                offset = updateId + 1;
                continue;
              }
            }

            /*
            |--------------------------------------------------------------------------
            | AI AGENT FIRST
            |--------------------------------------------------------------------------
            */

            if (
              shouldHandleTelegramMessageWithAgentFirst(
                {
                  text,

                  aiAgentEnabled,

                  productSessions,

                  chatId,
                }
              )
            ) {
              console.log(
                '[TELEGRAM TRACE] attempting AI agent'
              );

              try {
                const {
                  handleTelegramAgentMessage,
                } =
                  require(
                    './ai/telegramAgentAdapter'
                  );

                const agentResult =
                  await handleTelegramAgentMessage(
                    {
                      message,

                      update,
                    }
                  );

                console.log(
                  '[TELEGRAM TRACE] AI agent result:',
                  agentResult
                );

                console.log(
                  '[TELEGRAM TRACE] handled:',
                  Boolean(
                    agentResult?.handled
                  )
                );

                if (
                  agentResult?.handled
                ) {
                  await markUpdateProcessed(
                    updateId
                  );

                  console.log(
                    '[TELEGRAM TRACE] RESPONSE PATH: AI_AGENT'
                  );

                  offset =
                    updateId + 1;

                  continue;
                }

                console.log(
                  '[TELEGRAM TRACE] falling back to legacy: AI agent did not claim the message'
                );
              } catch (agentError) {
                console.error(
                  '[telegramPoller] AI agent routing failed:',
                  agentError?.stack ||
                    agentError
                );

                await telegramService.sendMessage(
                  chatId,
                  '⚠️ I could not process that request right now. Please try again.'
                );

                await markUpdateProcessed(
                  updateId
                );

                offset =
                  updateId + 1;

                continue;
              }
            }

            /*
            |--------------------------------------------------------------------------
            | NATURAL LANGUAGE FALLBACK
            |--------------------------------------------------------------------------
            |
            | Commands have already been dispatched above. This path is only for
            | non-command text when the AI agent is disabled or does not claim it.
            |
            |--------------------------------------------------------------------------
            */

            /*
            |--------------------------------------------------------------------------
            | PRODUCT SESSION CONVERSATION
            |--------------------------------------------------------------------------
            */

            if (
              productSessions.has(
                chatId
              )
            ) {
              const handled =
                await handleProductConversation(
                  chatId,
                  text,
                  message.from,
                  {
                    messageId:
                      message.message_id,

                    updateId,
                  }
                );

              if (
                handled
              ) {
                await markUpdateProcessed(
                  updateId
                );

                offset =
                  updateId + 1;

                continue;
              }
            }

            /*
            |--------------------------------------------------------------------------
            | GENERIC AI-FIRST FALLBACK
            |--------------------------------------------------------------------------
            */

            await telegramService.sendMessage(
              chatId,
              '🤖 Koombo AI Seller Assistant\n\nI can help manage listings, sellers, and product requests. Tell me what you want to do.'
            );

            await markUpdateProcessed(
              updateId
            );

            offset =
              updateId + 1;
          } catch (updateError) {
            console.error(
              '[telegramPoller] Error processing Telegram update:',
              updateError?.stack ||
                updateError
            );

            /*
             * Do not mark failed updates as processed.
             *
             * We still advance the in-memory offset so one bad
             * update does not freeze the current polling batch.
             */

            if (
              typeof update.update_id ===
              'number'
            ) {
              offset =
                update.update_id +
                1;
            }
          }
        }
      } catch (pollError) {
        /*
        |--------------------------------------------------------------------------
        | 409 MUST STOP
        |--------------------------------------------------------------------------
        */

        if (
          isTelegramConflict(
            pollError
          )
        ) {
          console.error(
            '[telegramPoller] FATAL 409 CONFLICT: another process is polling this Telegram bot.'
          );

          console.error(
            '[telegramPoller] Poller will stop. It will NOT retry the 409.'
          );

          shutdownRequested =
            true;

          break;
        }

        if (
          shutdownRequested
        ) {
          break;
        }

        console.error(
          '[telegramPoller] Polling loop error:',
          pollError?.stack ||
            pollError
        );

        await sleep(
          2000
        );
      }
    }
  } finally {
    /*
    |--------------------------------------------------------------------------
    | CLEANUP
    |--------------------------------------------------------------------------
    */

    stopPollerHeartbeat();

    globalGuard.active =
      false;

    globalGuard.pid =
      null;

    globalGuard.instanceId =
      null;

    /*
     * Prevent accidental second polling startup in this same process.
     */
    globalGuard.stopping =
      true;

    await releaseDistributedPollerLock();

    console.warn(
      '[telegramPoller] Poller loop exited.'
    );
  }
}

/*
|--------------------------------------------------------------------------
| GRACEFUL SHUTDOWN
|--------------------------------------------------------------------------
*/

async function shutdownPoller(
  signal
) {
  if (
    shutdownRequested
  ) {
    return;
  }

  console.log(
    `[telegramPoller] ${signal} received. Stopping Telegram polling...`
  );

  shutdownRequested =
    true;

  stopPollerHeartbeat();

  await releaseDistributedPollerLock();
}

/*
|--------------------------------------------------------------------------
| PROCESS SIGNALS
|--------------------------------------------------------------------------
|
| IMPORTANT:
|
| This module does not own process-level shutdown handlers.
| The server entrypoint is the sole owner of SIGINT/SIGTERM so that
| stop/start coordination is centralized and not duplicated across
| modules.
|
|--------------------------------------------------------------------------
*/

/*
|--------------------------------------------------------------------------
| EXPORTS
|--------------------------------------------------------------------------
*/

module.exports = {
  normalizeTelegramListingCategory,

  startPolling,

  shutdownPoller,

  resolveSellerForTelegramChat,

  handleTelegramStartCommand,

  processTelegramMessageAsListing,

  startProductCreation,

  handleProductConversation,

  shouldHandleTelegramMessageWithAgentFirst,
};
