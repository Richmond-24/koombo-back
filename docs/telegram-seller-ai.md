# Koombo Seller AI for Telegram

Telegram is the seller operating interface. Buyers use the Koombo app to discover products, shop, pay, track orders, and message sellers. The existing backend and MongoDB remain the source of truth. This feature does not add a seller dashboard.

## Architecture

The Node webhook, Node poller, and existing Python-to-Node bridge are preserved. Each update reaches the deterministic Telegram seller controller first. The controller resolves the seller through the linked numeric Telegram user ID, handles persisted product conversation state and common intents, and calls the existing seller business service. Only unrecognized text proceeds to `services/ai/provider.js` and `services/ai/openrouterProvider.js`. OpenRouter returns a schema-validated JSON intent; the model has no tools or database access. The backend resolves every product by seller-scoped name and performs the requested business operation.

AI requests pass through `services/ai/usageService.js` before every external request, including retries and fallback attempts. Usage buckets are stored in MongoDB by seller and minute/day/month. Provider cooldown and circuit-breaker state are also persisted. AI has configurable call caps, a primary model, at most one configured fallback model, a bounded timeout, and at most one same-model retry for network/timeout failures. Missing OpenRouter configuration does not prevent startup or deterministic commands.

Product creation is persisted in `AgentSession.draft.state`. The guided flow collects media and a name, suggests a category/subcategory from the name when recognizable, confirms the seller's choice, then collects condition and category-specific identifying details before price, stock, and description. Laptop, phone, tablet, fashion, book, home, food, service, and event listings use different detail prompts. Media is uploaded to the existing Cloudinary account before product submission. Creation, edits, and deletion require confirmation. New listings remain inactive in `pending_review` for Koombo review.

## BotFather setup

1. In Telegram, open `@BotFather`, run `/newbot`, and store the returned token in the backend secret manager.
2. Configure `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME` (without `@`).
3. Use BotFather `/setcommands` to register:

   ```text
   start - Open Koombo Seller AI
   help - Show seller commands
   addproduct - Create a product
   products - View your products
   editproduct - Stage a product edit
   deleteproduct - Stage product deletion
   stock - View or update stock
   messages - View buyer messages
   ai - Enable or disable AI assistance
   confirm - Confirm a pending change
   cancel - Cancel a draft or change
   ```

4. Run only one Telegram update owner per bot: Node webhook, Node poller, or Python webhook relay.

## Environment variables

Core settings:

- `MONGODB_URI`
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_LINK_OTP_SECRET` (random secret; legacy `BACKEND_SECRET` is accepted by the linking service)
- `RESEND_API_KEY` and `RESEND_FROM_EMAIL` for seller email verification codes
- `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET`
- `AI_PROVIDER=openrouter` (optional; deterministic handling remains available without a key)
- `AI_ENABLED=true` and `AI_AGENT_ENABLED=true` to permit AI requests
- `OPENROUTER_API_KEY`
- `OPENROUTER_PRIMARY_MODEL` (OpenRouter model slug)
- `OPENROUTER_FALLBACK_MODEL` (optional; one alternate model only)

Usage and request controls:

- `AI_LIMIT_PER_MINUTE=8`, `AI_LIMIT_PER_DAY=100`, `AI_LIMIT_PER_MONTH=2000` (per linked seller)
- `OPENROUTER_TIMEOUT_MS=12000`, `OPENROUTER_MAX_RETRIES=1`
- `AI_BILLING_COOLDOWN_MS=21600000`
- `AI_CIRCUIT_FAILURES=3`, `AI_CIRCUIT_COOLDOWN_MS=120000`
- Optional `OPENROUTER_API_URL` for a compatible endpoint and `KOOMBO_BACKEND_URL` for the optional OpenRouter referrer header.

Optional Telegram deployment settings include `TELEGRAM_BOT_USERNAME`, `TELEGRAM_USE_POLLER`, `TELEGRAM_WEBHOOK_URL`, `TELEGRAM_WEBHOOK_SECRET`, `PYTHON_TELEGRAM_BOT_WEBHOOK`, and `BACKEND_SECRET` for the Python-to-Node bridge. `.env.example` contains placeholders only. Never commit `.env` or expose Telegram, OpenRouter, Cloudinary, email, or database secrets to a client.

OpenRouter uses its documented OpenAI-compatible Chat Completions endpoint with a JSON Schema response format. The provider adapter is the only module that knows this detail; the provider facade and Telegram business services do not depend on OpenRouter-specific request/response formats. [OpenRouter Chat Completions API](https://openrouter.ai/docs/api/api-reference/chat/send-chat-completion-request)

## Secure seller linking

Seller identity is the Telegram numeric user ID linked to an existing Koombo Seller. Usernames and `/start SELLER_ID` are not identity proofs.

1. Request a direct Telegram connect link with `POST /api/sellers/telegram-link/request` and `{ "email": "seller@example.com" }`.
2. Open the returned one-time Telegram link within ten minutes and press Start.

The backend contains no seller dashboard or dedicated account-linking screen, so an authenticated Koombo account surface or trusted support flow must call this endpoint. The retired seller-ID-only link endpoint must remain disabled.

## Commands and deterministic requests

Commands: `/start`, `/help`, `/addproduct`, `/products`, `/editproduct NAME | FIELD | VALUE`, `/deleteproduct NAME`, `/stock [NAME | QUANTITY]`, `/messages`, `/confirm`, `/cancel`, and `/ai on|off`.

Common English requests handled without OpenRouter include “show my products”, “show my stock”, “check inventory”, “what is running low”, “add a product”, “change the Air Max price to 750”, “set hoodie stock to 12”, “remove the red sneakers”, “yes”, “no”, “skip”, and “help”. Deterministic product matching uses a seller-scoped exact title or a single unambiguous name match. Multiple matches are presented as choices; no match is reported without guessing.

Product creation asks for media and name, suggests a category and subcategory when the product name is recognizable, and lets the seller accept or correct that suggestion. It then asks the condition for physical goods and relevant category-specific details (for example laptop brand, model, processor, RAM, and storage; phone brand, model, and storage). It asks price, stock, and description (or `Skip`) and previews all collected details before submission. Typed `Yes`/`Confirm` and `No`/`Cancel` are handled by application logic. Media accepts Telegram photo/video uploads only, has a 20 MB download limit, and is uploaded to Cloudinary; Telegram file IDs are not used as permanent product media.

## AI escalation and failure behavior

Only requests the deterministic router does not recognize may reach OpenRouter. The provider must return one of the supported intents and allowlisted arguments. Seller IDs and database record IDs are forbidden and rejected. The backend executes recognized intents through seller-scoped business services. Product changes/deletion are staged and require confirmation.

Per-seller AI controls can be changed in Telegram with `/ai off` and `/ai on`. Global `AI_ENABLED=false` or `AI_AGENT_ENABLED=false` disables all natural-language provider calls. AI usage limits, provider cooldown, circuit breaker, billing/quota handling, bounded timeout/retry, and one configured fallback prevent repeated unbounded calls. If AI is unavailable, deterministic commands continue to work. The fallback is not called for billing exhaustion. Product facts are always read from backend services; unsupported data is reported as unavailable.

## Buyer messages and replies

The buyer app posts messages to the existing listing-message route. The backend verifies the listing can receive messages, stores `Conversation`/`Message` records, sends the linked seller a Telegram notification, and stores the Telegram message mapping. A seller reply to that notification is checked against the linked seller and saved to the mapped buyer conversation. `/messages` sends replyable notifications for active conversations. The buyer app can read replies from `GET /api/conversations/:id/messages` and poll or connect its own realtime layer.

There is no buyer push/realtime service in this backend. The buyer message routes currently accept a `buyerId` from request data, and this repository has no shared buyer authentication middleware. The Koombo buyer API must enforce ownership before using private conversation reads in production.

## Existing backend limitations

This repository has Seller and Listing models, stored Listing `views`/`sales` counters, and Conversation/Message models. It does not have authoritative Order, Payment, or payout models. Order changes, shipping status, earnings, refunds, payouts, and verified revenue are unavailable. Listing views are not revenue. Admin review remains required for new listings.

## Local development and deployment

1. Install dependencies, copy `.env.example` to `.env`, and configure MongoDB, Telegram, email, Cloudinary, and (optionally) OpenRouter settings.
2. Use one local update owner. Polling uses `TELEGRAM_USE_POLLER=true` with webhook modes disabled.
3. Run `npm run dev`, complete seller email verification/linking, and try `/products`, “what is running low”, `/addproduct`, and a confirmed price update.
4. For a production webhook, serve HTTPS, set `TELEGRAM_USE_POLLER=false`, disable the Python webhook, set `TELEGRAM_WEBHOOK_URL=https://<host>/api/telegram/webhook` and a random `TELEGRAM_WEBHOOK_SECRET`, and verify Telegram's webhook status. Do not run multiple update owners.

## Tests and troubleshooting

- `npm test`
- `npm run test:ai-agent`
- Syntax checks: `find . -type f -name '*.js' -not -path './node_modules/*' -print0 | xargs -0 -n1 node --check`
- No backend lint or production build script is configured. Tests stub OpenRouter and Telegram; they do not send live requests.

If the seller is unlinked, request a new email code and open its one-time link before expiry. If Telegram sends no updates, check the single update owner and webhook status. If AI assistance is unavailable, check `AI_ENABLED`, `AI_AGENT_ENABLED`, OpenRouter credentials/model slugs, the MongoDB usage state, and account quota. Deterministic commands are independent of OpenRouter. For media errors, check Cloudinary configuration, file type, and the 20 MB cap.
