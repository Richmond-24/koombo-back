const crypto = require('crypto');
const https = require('node:https');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const cloudinary = require('../config/cloudinary');

// ============================================================================
// TELEGRAM CONFIGURATION
// ============================================================================

const TOKEN =
  process.env.TELEGRAM_BOT_TOKEN ||
  process.env.BOT_TOKEN ||
  '';

const BOT_USERNAME =
  process.env.TELEGRAM_BOT_USERNAME ||
  process.env.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME ||
  process.env.BOT_USERNAME ||
  '';

/*
 * Your machine can connect to Telegram over IPv4 using:
 *
 *   149.154.166.110
 *
 * The normal Node DNS/HTTPS path was timing out, so this service connects
 * directly to the IPv4 address while preserving the Telegram hostname for
 * TLS SNI and the HTTP Host header.
 */
const TELEGRAM_IPV4 = '149.154.166.110';

let lastError = null;

// ============================================================================
// BASIC HELPERS
// ============================================================================

function ensureToken() {
  if (!TOKEN) {
    console.warn(
      '[telegramService] TELEGRAM_BOT_TOKEN is not set'
    );
  }

  return TOKEN;
}

function hashToken(token) {
  return crypto
    .createHash('sha256')
    .update(String(token))
    .digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// ============================================================================
// TELEGRAM HTTPS REQUEST
// ============================================================================

/**
 * Makes an HTTPS request directly to Telegram's IPv4 address.
 *
 * TCP connection:
 *   149.154.166.110:443
 *
 * TLS SNI:
 *   api.telegram.org
 *
 * HTTP Host:
 *   api.telegram.org
 */
function telegramHttpsRequest(
  url,
  options = {},
  body = null
) {
  return new Promise((resolve, reject) => {
    let parsedUrl;

    try {
      parsedUrl = new URL(url);
    } catch (error) {
      reject(error);
      return;
    }

    const timeout =
      Number(options.timeout) > 0
        ? Number(options.timeout)
        : 30000;

    const requestOptions = {
      method:
        options.method || 'POST',

      hostname:
        TELEGRAM_IPV4,

      port:
        443,

      path:
        parsedUrl.pathname +
        parsedUrl.search,

      /*
       * TLS SNI.
       *
       * Even though the TCP connection goes to the IPv4 address,
       * TLS identifies the server as api.telegram.org.
       */
      servername:
        parsedUrl.hostname,

      headers: {
        ...(options.headers || {}),

        /*
         * HTTP Host header.
         */
        Host:
          parsedUrl.hostname,
      },

      timeout,
    };

    console.log(
      '[telegramService] HTTPS request:',
      {
        hostname:
          requestOptions.hostname,

        servername:
          requestOptions.servername,

        path:
          requestOptions.path.replace(/\/bot[^/]+\//, '/bot[REDACTED]/'),

        method:
          requestOptions.method,
      }
    );

    const req =
      https.request(
        requestOptions,
        (res) => {
          const chunks = [];

          res.on(
            'data',
            (chunk) => {
              chunks.push(chunk);
            }
          );

          res.on(
            'end',
            () => {
              const buffer =
                Buffer.concat(chunks);

              resolve({
                status:
                  res.statusCode || 0,

                headers:
                  res.headers,

                body:
                  buffer.toString('utf8'),

                buffer,
              });
            }
          );

          res.on(
            'error',
            (error) => {
              reject(error);
            }
          );
        }
      );

    req.setTimeout(
      timeout,
      () => {
        req.destroy(
          new Error(
            `Telegram HTTPS request timed out after ${timeout}ms`
          )
        );
      }
    );

    req.on(
      'error',
      (error) => {
        reject(error);
      }
    );

    if (body) {
      req.write(body);
    }

    req.end();
  });
}

// ============================================================================
// TELEGRAM API CALL
// ============================================================================

async function callApi(
  method,
  params = {},
  opts = {}
) {
  const token =
    ensureToken();

  if (!token) {
    return {
      ok: false,
      error:
        'TELEGRAM_BOT_TOKEN not configured',
    };
  }

  const base =
    `https://api.telegram.org/bot${token}/${method}`;

  const maxAttempts =
    Number(opts.maxAttempts) > 0
      ? Number(opts.maxAttempts)
      : 4;

  const baseDelay =
    Number(opts.baseDelay) >= 0
      ? Number(opts.baseDelay)
      : 250;

  let lastErr = null;

  for (
    let attempt = 1;
    attempt <= maxAttempts;
    attempt += 1
  ) {
    try {
      const requestBody =
        Object.keys(params).length > 0
          ? JSON.stringify(params)
          : null;

      /*
       * getUpdates uses Telegram long polling.
       *
       * Give the HTTPS request an additional 10 seconds.
       */
      const requestTimeout =
        method === 'getUpdates'
          ? (
              Number(
                params.timeout || 20
              ) + 10
            ) * 1000
          : 30000;

      const response =
        await telegramHttpsRequest(
          base,
          {
            method:
              'POST',

            headers: {
              'Content-Type':
                'application/json',

              ...(requestBody
                ? {
                    'Content-Length':
                      Buffer.byteLength(
                        requestBody
                      ),
                  }
                : {}),
            },

            timeout:
              requestTimeout,
          },

          requestBody
        );

      let data = null;

      if (response.body) {
        try {
          data =
            JSON.parse(
              response.body
            );
        } catch (parseError) {
          console.error(
            `[telegramService] ${method} returned invalid JSON:`,
            parseError.message
          );
        }
      }

      // ======================================================================
      // SUCCESS
      // ======================================================================

      if (
        data &&
        data.ok
      ) {
        if (
          attempt > 1
        ) {
          console.log(
            `[telegramService] ${method} succeeded on attempt ${attempt}`
          );
        }

        lastError = null;

        return {
          ok: true,
          data,
        };
      }

      // ======================================================================
      // API ERROR
      // ======================================================================

      lastErr =
        data || {
          status:
            response.status,

          body:
            response.body ||
            null,
        };

      const status =
        response.status ||
        (
          data &&
          data.error_code
        ) ||
        0;

      /*
       * Retry:
       *
       * - HTTP 5xx
       * - Empty response
       * - Invalid response
       */
      if (
        status >= 500 ||
        !data
      ) {
        const backoff =
          baseDelay *
            Math.pow(
              2,
              attempt - 1
            ) +
          Math.floor(
            Math.random() * 100
          );

        console.warn(
          `[telegramService] ${method} attempt ${attempt} failed ` +
          `(status=${status}). Retrying in ${backoff}ms.`,
          lastErr
        );

        if (
          attempt < maxAttempts
        ) {
          await sleep(
            backoff
          );
        }

        continue;
      }

      /*
       * Client/API errors are normally not retryable.
       *
       * Examples:
       * - 400
       * - 401
       * - invalid token
       * - invalid parameters
       */
      console.error(
        `[telegramService] ${method} failed (non-retriable):`,
        lastErr
      );

      lastError =
        lastErr;

      return {
        ok: false,
        error:
          lastErr,
      };

    } catch (error) {
      lastErr =
        error;

      const backoff =
        baseDelay *
          Math.pow(
            2,
            attempt - 1
          ) +
        Math.floor(
          Math.random() * 100
        );

      console.warn(
        `[telegramService] ${method} exception on attempt ${attempt}:`,
        error?.message ||
          error,

        `Retrying in ${backoff}ms`
      );

      if (
        attempt < maxAttempts
      ) {
        await sleep(
          backoff
        );
      }
    }
  }

  console.error(
    `[telegramService] ${method} failed after ${maxAttempts} attempts:`,
    lastErr
  );

  lastError =
    lastErr;

  return {
    ok: false,
    error:
      lastErr,
  };
}

// ============================================================================
// SEND MESSAGE
// ============================================================================

async function sendMessage(
  chatId,
  text,
  options = {}
) {
  const payload =
    Object.assign(
      {
        chat_id:
          chatId,

        text:
          String(
            text || ''
          ),
      },

      options.params || {}
    );

  if (
    options.parse_mode
  ) {
    payload.parse_mode =
      options.parse_mode;
  }

  if (
    options.disable_web_page_preview !==
    undefined
  ) {
    payload.disable_web_page_preview =
      !!options.disable_web_page_preview;
  }

  console.log(
    '[telegramService] sendMessage payload:',
    {
      chat_id:
        payload.chat_id,

      text:
        payload.text?.slice(
          0,
          200
        ),
    }
  );

  const result =
    await callApi(
      'sendMessage',
      payload,
      {
        maxAttempts:
          options.maxAttempts ||
          4,
      }
    );

  if (!result.ok) {
    console.error(
      '[telegramService] sendMessage failed:',
      result.error
    );

    return result;
  }

  return result.data;
}

async function answerCallbackQuery(callbackQueryId, text = '') {
  return callApi('answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {}),
  }, { maxAttempts: 1 });
}

// ============================================================================
// SET WEBHOOK
// ============================================================================

async function setWebhook(
  url,
  secret = ''
) {
  if (!url) {
    return {
      success: false,
      error:
        'Webhook URL is required',
    };
  }

  const params = {
    url,
  };

  if (secret) {
    params.secret_token =
      secret;
  }

  console.log(
    '[telegramService] setWebhook called with url:',
    url,
    'secret_present:',
    !!secret
  );

  const result =
    await callApi(
      'setWebhook',
      params,
      {
        maxAttempts: 3,
      }
    );

  if (!result.ok) {
    return {
      success: false,
      error:
        result.error,
    };
  }

  return {
    success: true,
    result:
      result.data.result,
  };
}

// ============================================================================
// GET ME
// ============================================================================

async function getMe() {
  const result =
    await callApi(
      'getMe',
      {},
      {
        maxAttempts: 3,
      }
    );

  if (!result.ok) {
    return {
      ok: false,
      error:
        result.error,
    };
  }

  return {
    ok: true,

    data:
      result.data.result,

    configuredBotUsername:
      BOT_USERNAME ||
      null,
  };
}

// ============================================================================
// GET WEBHOOK INFO
// ============================================================================

async function getWebhookInfo() {
  const result =
    await callApi(
      'getWebhookInfo',
      {},
      {
        maxAttempts: 3,
      }
    );

  if (!result.ok) {
    return {
      ok: false,
      error:
        result.error,
    };
  }

  return {
    ok: true,
    data:
      result.data.result,
  };
}

// ============================================================================
// GET UPDATES
// ============================================================================

async function getUpdates(
  offset = 0,
  timeout = 20
) {
  const params = {};

  if (offset) {
    params.offset =
      offset;
  }

  if (timeout) {
    params.timeout =
      timeout;
  }

  const result =
    await callApi(
      'getUpdates',
      params,
      {
        maxAttempts: 3,
      }
    );

  if (!result.ok) {
    return {
      ok: false,
      error:
        result.error,
    };
  }

  return {
    ok: true,
    data:
      result.data.result,
  };
}

// ============================================================================
// DELETE WEBHOOK
// ============================================================================

async function deleteWebhook(
  drop_pending_updates = true
) {
  const result =
    await callApi(
      'deleteWebhook',
      {
        drop_pending_updates:
          !!drop_pending_updates,
      },
      {
        maxAttempts: 3,
      }
    );

  if (!result.ok) {
    return {
      ok: false,
      error:
        result.error,
    };
  }

  return {
    ok: true,
    data:
      result.data.result,
  };
}

// ============================================================================
// MEDIA TYPE DETECTION
// ============================================================================

function detectTelegramMediaResourceType(
  filePathOrName,
  mimeType = ''
) {
  const value =
    String(
      filePathOrName || ''
    ).toLowerCase();

  const mime =
    String(
      mimeType || ''
    ).toLowerCase();

  const basename =
    value
      .split(/[\\/]/)
      .pop() || value;

  if (
    mime.startsWith(
      'video/'
    )
  ) {
    return 'video';
  }

  if (
    mime.startsWith(
      'image/'
    )
  ) {
    return 'image';
  }

  if (
    /\.(mp4|mov|avi|mkv|webm|3gp|m4v)$/i.test(
      value
    ) ||
    /(?:^|[\-_])(video|animation|clip|movie)(?:$|[\-_])/i.test(
      basename
    )
  ) {
    return 'video';
  }

  if (
    /\.(jpe?g|png|webp|gif|bmp|heic|heif|tif|tiff)$/i.test(
      value
    ) ||
    /(?:^|[\-_])(photo|image|picture|img)(?:$|[\-_])/i.test(
      basename
    )
  ) {
    return 'image';
  }

  return null;
}

// ============================================================================
// CLOUDINARY URL NORMALIZATION
// ============================================================================

function normalizeCloudinaryMediaUrl(
  uploadResult
) {
  if (
    !uploadResult ||
    typeof uploadResult !==
      'object'
  ) {
    return null;
  }

  const urlCandidate =
    uploadResult.secure_url ||
    uploadResult.url ||
    uploadResult?.response?.secure_url ||
    uploadResult?.response?.url ||
    null;

  if (
    typeof urlCandidate !==
      'string' ||
    !urlCandidate.trim()
  ) {
    return null;
  }

  return urlCandidate.trim();
}

// ============================================================================
// DOWNLOAD TELEGRAM FILE
// ============================================================================

/**
 * Downloads a Telegram file using the direct IPv4 connection.
 */
function downloadTelegramFile(
  url,
  timeout = 60000
) {
  return new Promise(
    (resolve, reject) => {
      let parsedUrl;

      try {
        parsedUrl =
          new URL(url);
      } catch (error) {
        reject(error);
        return;
      }

      const requestOptions = {
        method:
          'GET',

        hostname:
          TELEGRAM_IPV4,

        port:
          443,

        path:
          parsedUrl.pathname +
          parsedUrl.search,

        servername:
          parsedUrl.hostname,

        headers: {
          Host:
            parsedUrl.hostname,
        },

        timeout,
      };

      console.log(
        '[Telegram Media] HTTPS request:',
        {
          hostname:
            requestOptions.hostname,

          servername:
            requestOptions.servername,

          path:
            requestOptions.path.replace(/\/bot[^/]+\//, '/bot[REDACTED]/'),

          method:
            requestOptions.method,
        }
      );

      const req =
        https.request(
          requestOptions,
          (res) => {
            if (
              res.statusCode < 200 ||
              res.statusCode >= 300
            ) {
              const status =
                res.statusCode;

              res.resume();

              reject(
                new Error(
                  `Telegram file download returned HTTP ${status}`
                )
              );

              return;
            }

            const chunks = [];

            res.on(
              'data',
              (chunk) => {
                chunks.push(
                  chunk
                );
              }
            );

            res.on(
              'end',
              () => {
                resolve({
                  status:
                    res.statusCode,

                  headers:
                    res.headers,

                  buffer:
                    Buffer.concat(
                      chunks
                    ),
                });
              }
            );

            res.on(
              'error',
              reject
            );
          }
        );

      req.setTimeout(
        timeout,
        () => {
          req.destroy(
            new Error(
              `Telegram file download timed out after ${timeout}ms`
            )
          );
        }
      );

      req.on(
        'error',
        reject
      );

      req.end();
    }
  );
}

// ============================================================================
// DOWNLOAD TELEGRAM FILE BY FILE ID
// ============================================================================

async function downloadFileByFileId(
  fileId
) {
  const token =
    ensureToken();

  if (!token) {
    throw new Error(
      'TELEGRAM_BOT_TOKEN not configured'
    );
  }

  if (!fileId) {
    throw new Error(
      'Telegram file_id is required'
    );
  }

  console.log(
    '[Telegram Media] Received file_id:',
    String(
      fileId
    ).slice(
      0,
      12
    )
  );

  // --------------------------------------------------------------------------
  // GET FILE INFORMATION
  // --------------------------------------------------------------------------

  console.log(
    '[Telegram Media] Calling getFile...'
  );

  const getFileRes =
    await callApi(
      'getFile',
      {
        file_id:
          fileId,
      },
      {
        maxAttempts: 3,
      }
    );

  if (!getFileRes.ok) {
    console.error(
      '[Telegram Media] getFile failed:',
      getFileRes.error
    );

    throw new Error(
      'Failed to get Telegram file info: ' +
        JSON.stringify(
          getFileRes.error
        )
    );
  }

  console.log(
    '[Telegram Media] getFile succeeded'
  );

  const fileResult =
    getFileRes.data?.result;

  if (!fileResult) {
    throw new Error(
      'Telegram getFile returned no result'
    );
  }

  const filePath =
    fileResult.file_path;

  const mime =
    fileResult.mime_type ||
    '';

  if (!filePath) {
    throw new Error(
      'Telegram getFile did not return file_path'
    );
  }

  const extension = path.extname(filePath).toLowerCase();
  if (!['.jpg', '.jpeg', '.png', '.webp', '.mp4', '.mov'].includes(extension)) {
    throw new Error('Only image and video product media are supported.');
  }

  console.log(
    '[Telegram Media] file_path received:',
    path.basename(
      filePath
    ),
    'mime:',
    mime
  );

  const resourceType =
    detectTelegramMediaResourceType(
      filePath,
      mime
    );

  // --------------------------------------------------------------------------
  // TELEGRAM FILE URL
  // --------------------------------------------------------------------------

  const url =
    `https://api.telegram.org/file/bot${token}/${filePath}`;

  // --------------------------------------------------------------------------
  // TEMPORARY FILE
  // --------------------------------------------------------------------------

  const tmpDir =
    os.tmpdir();

  const fileName =
    path.basename(
      filePath
    ) ||
    `telegram-media-${Date.now()}`;

  let tmpPath =
    path.join(
      tmpDir,
      `${Date.now()}_${fileName}`
    );

  if (
    !path.extname(
      tmpPath
    )
  ) {
    const fallbackExt =
      resourceType ===
      'video'
        ? '.mp4'
        : '.jpg';

    tmpPath =
      `${tmpPath}${fallbackExt}`;
  }

  // --------------------------------------------------------------------------
  // DOWNLOAD
  // --------------------------------------------------------------------------

  console.log(
    '[Telegram Media] Downloading file...'
  );

  let fileResponse;

  try {
    fileResponse =
      await downloadTelegramFile(
        url,
        60000
      );
  } catch (error) {
    console.error(
      '[Telegram Media] Download request failed:',
      error?.message ||
        error
    );

    throw new Error(
      'Telegram download request failed: ' +
        (
          error?.message ||
          'unknown error'
        )
    );
  }

  console.log(
    '[Telegram Media] Download response status:',
    fileResponse.status
  );

  const fileBuffer =
    fileResponse.buffer;

  if (
    !fileBuffer ||
    fileBuffer.length === 0
  ) {
    throw new Error(
      'Telegram file response was empty'
    );
  }

  if (fileBuffer.length > 20 * 1024 * 1024) {
    throw new Error('Product media must be 20 MB or smaller.');
  }

  console.log(
    '[Telegram Media] Download succeeded, bytes:',
    fileBuffer.length
  );

  // --------------------------------------------------------------------------
  // WRITE TEMPORARY FILE
  // --------------------------------------------------------------------------

  try {
    await new Promise(
      (resolve, reject) => {
        const stream =
          fs.createWriteStream(
            tmpPath
          );

        stream.on(
          'error',
          reject
        );

        stream.on(
          'finish',
          resolve
        );

        stream.end(
          fileBuffer
        );
      }
    );
  } catch (error) {
    try {
      if (
        fs.existsSync(
          tmpPath
        )
      ) {
        fs.unlinkSync(
          tmpPath
        );
      }
    } catch {
      // Ignore cleanup failure.
    }

    throw new Error(
      'Downloaded Telegram file could not be saved: ' +
        (
          error?.message ||
          error
        )
    );
  }

  // --------------------------------------------------------------------------
  // VERIFY FILE
  // --------------------------------------------------------------------------

  let stat;

  try {
    stat =
      fs.statSync(
        tmpPath
      );
  } catch (error) {
    try {
      if (
        fs.existsSync(
          tmpPath
        )
      ) {
        fs.unlinkSync(
          tmpPath
        );
      }
    } catch {
      // Ignore cleanup failure.
    }

    throw new Error(
      'Downloaded Telegram file could not be verified: ' +
        error.message
    );
  }

  if (
    !stat.isFile() ||
    stat.size <= 0
  ) {
    try {
      fs.unlinkSync(
        tmpPath
      );
    } catch {
      // Ignore cleanup failure.
    }

    throw new Error(
      'Downloaded Telegram file is empty'
    );
  }

  console.log(
    '[Telegram Media] Temporary file verified:',
    {
      path:
        tmpPath,

      bytes:
        stat.size,

      resourceType,
    }
  );

  return tmpPath;
}

// ============================================================================
// CLOUDINARY UPLOAD
// ============================================================================

async function uploadFileToCloudinary(
  localPath,
  options = {}
) {
  if (!localPath) {
    throw new Error(
      'Cloudinary upload requires a local file path'
    );
  }

  if (
    !fs.existsSync(
      localPath
    )
  ) {
    throw new Error(
      `Cloudinary upload file does not exist: ${localPath}`
    );
  }

  const detectedType =
    detectTelegramMediaResourceType(
      localPath,
      options.mime_type ||
        ''
    );

  const resourceType =
    options.resource_type ||
    detectedType ||
    'auto';

  console.log(
    '[Telegram Media] Uploading to Cloudinary:',
    {
      localPath,
      resourceType,
    }
  );

  try {
    const result =
      await cloudinary.uploader.upload(
        localPath,
        {
          resource_type:
            resourceType,

          folder:
            options.folder ||
            'telegram_uploads',

          use_filename:
            true,

          unique_filename:
            true,

          overwrite:
            false,
        }
      );

    const normalizedUrl =
      normalizeCloudinaryMediaUrl(
        result
      );

    if (!normalizedUrl) {
      throw new Error(
        'Cloudinary upload succeeded but no media URL was returned'
      );
    }

    console.log(
      '[Telegram Media] Cloudinary upload succeeded:',
      {
        url:
          normalizedUrl,

        public_id:
          result.public_id,

        resource_type:
          result.resource_type,
      }
    );

    return {
      ...result,
      url:
        normalizedUrl,
    };

  } catch (error) {
    console.error(
      '[Telegram Media] Cloudinary upload failed:',
      error
    );

    throw new Error(
      'Cloudinary upload failed: ' +
        (
          error?.message ||
          error
        )
    );

  } finally {
    /*
     * Always delete the temporary Telegram file.
     */
    try {
      if (
        fs.existsSync(
          localPath
        )
      ) {
        fs.unlinkSync(
          localPath
        );

        console.log(
          '[Telegram Media] Temporary file deleted:',
          localPath
        );
      }
    } catch (error) {
      console.warn(
        '[Telegram Media] Could not delete temporary file:',
        error?.message ||
          error
      );
    }
  }
}

// ============================================================================
// DOWNLOAD + CLOUDINARY UPLOAD
// ============================================================================

/**
 * Telegram:
 *
 * file_id
 *   ↓
 * getFile()
 *   ↓
 * Telegram file download
 *   ↓
 * temporary file
 *   ↓
 * Cloudinary
 *   ↓
 * Cloudinary URL
 */
async function downloadAndUploadTelegramMedia(
  fileId,
  options = {}
) {
  let localPath = null;

  try {
    localPath =
      await downloadFileByFileId(
        fileId
      );

    const uploadResult =
      await uploadFileToCloudinary(
        localPath,
        options
      );

    /*
     * uploadFileToCloudinary already deletes
     * the temporary file.
     */
    localPath = null;

    return {
      success:
        true,

      url:
        uploadResult.url ||
        uploadResult.secure_url,

      secure_url:
        uploadResult.secure_url ||
        uploadResult.url,

      public_id:
        uploadResult.public_id,

      resource_type:
        uploadResult.resource_type,
    };

  } catch (error) {
    /*
     * If Cloudinary was never reached,
     * clean up the temporary file here.
     */
    if (
      localPath &&
      fs.existsSync(
        localPath
      )
    ) {
      try {
        fs.unlinkSync(
          localPath
        );
      } catch {
        // Ignore cleanup failure.
      }
    }

    console.error(
      '[Telegram Media] Download/upload failed:',
      error?.message ||
        error
    );

    throw error;
  }
}

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
  hashToken,

  sendMessage,
  answerCallbackQuery,

  setWebhook,

  getMe,

  getWebhookInfo,

  getUpdates,

  deleteWebhook,

  downloadFileByFileId,

  uploadFileToCloudinary,

  downloadAndUploadTelegramMedia,

  detectTelegramMediaResourceType,

  normalizeCloudinaryMediaUrl,

  getLastError: () =>
    lastError,
};
