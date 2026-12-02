# Telegram messaging for sellers — setup and verification

This document covers the buyer → seller → buyer messaging path and the seller
Telegram connection step. It states what is finished in code, and what still
needs credentials or a manual check before you can call it live.

## How the flow works

```
Buyer (Koombo app /shop)
  │  POST /api/listings/:id/message
  ▼
messageRoutingService.saveBuyerMessage
  │  saves Message + updates Conversation, emits socket `conversation:updated`
  ▼
messageRoutingService.deliverToSeller
  │  sends a card to the seller's Telegram chat
  │  maps telegram_message_id → conversation in `telegram_message_mappings`
  ▼
Seller replies to that Telegram card
  │
telegramMessaging.handleReplyToMapping
  │  messageRoutingService.replyToBuyer
  │  saves the seller Message, emits socket `conversation:updated` + `message:new`
  ▼
Buyer sees the reply in the open chat (5 s poll + socket)
```

The seller never has to type a command to answer a buyer: replying to the card
is enough. `/messages` lists open conversations (each one mapped for reply) and
`/reply` answers the most recent conversation.

## Connecting a seller's Telegram account

1. The dashboard or the signup wizard calls
   `POST /api/sellers/telegram/connect` with `sellerId`, `email` and a `nonce`.
   - A signed-in seller is authoritative (bearer token); during signup the
     seller id **and** the email must match, so a link cannot be minted for an
     account the caller does not control.
2. The backend stores a hashed single-use token (15 minutes) on the seller and
   returns `https://t.me/<bot>?start=CONNECT_<token>_<nonce>`.
3. The browser opens `tg://resolve?…` (falls back to `https://t.me/…`).
4. The seller presses **Start**. The bot links the chat to the seller and stamps
   the onboarding row (`telegram_connect_states`).
5. The wizard polls `GET /api/sellers/telegram/status?nonce=…` (or
   `?sellerId=…` after sign-in) every 3 s and flips the step to connected.

Rules enforced by `services/telegramLinkService.js`:

- A Telegram account can drive exactly **one** Koombo seller (no hijacking).
- A seller can re-connect with a fresh link (for example after switching
  Telegram accounts) — the newest link wins.
- Expired or reused links return a specific message instead of failing silently.
- `POST /api/sellers/telegram/disconnect` (signed-in seller) clears the link.

## Where the seller connects in the UI

| Entry point | File | Step |
| --- | --- | --- |
| Seller signup wizard | `app/components/listing/Lister.tsx` (`/lister`) | step 3 of 5: *Connect Telegram* |
| Signup (alternate) | `app/components/SellerSignup.tsx` | *Connect a channel* step |
| Seller dashboard | `app/sellers/[sellerId]/page.tsx` | *Communication → Telegram messaging* |
| Public shop | `app/shop/page.tsx` (`/shop`) | buyer side: browse + message |

The wizard now runs: **details → 7-step product listing → connect Telegram →
how it works → ready**, so a seller finishes with a submitted listing and a
connected chat channel.

## Environment variables

Set these on the backend host (values are never committed):

| Variable | Purpose |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Bot that receives `/start` and sends buyer messages |
| `TELEGRAM_BOT_USERNAME` | Handle used in deep links (also served by `/api/sellers/telegram/config`) |
| `TELEGRAM_USE_POLLER=true` **or** `TELEGRAM_WEBHOOK_URL` + `TELEGRAM_WEBHOOK_SECRET` | Exactly one update owner must be active |
| `MONGODB_URI` | Seller, listing, conversation, mapping and connect-state storage |
| `JWT_SECRET` | Seller session tokens |
| `FRONTEND_URL` | Used in the store link sent after connecting |
| `NEXT_PUBLIC_TELEGRAM_BOT_USERNAME` | Optional client fallback for the bot handle |

## Seller inbox on the web (new)

The same conversations that land in Telegram are readable and answerable from
the seller dashboard, so a missed Telegram message is never lost:

- `GET /api/sellers/conversations` — open conversations for the **signed-in**
  seller only (seller JWT required; queries are scoped to `req.seller`).
- `GET /api/sellers/conversations/:id/messages` — history for one owned
  conversation.
- `POST /api/sellers/conversations/:id/reply` — posts a seller reply and emits
  the same socket events as a Telegram reply (`conversation:updated` to both
  rooms + `message:new` to the buyer room), so the buyer sees it identically
  from either channel. Rate-limited to 30/minute.

The dashboard section *Communication → Buyer messages* polls and refreshes
after each send. Telegram stays the push channel; this is the web fallback.

## Security hardening (new)

- `helmet` is now wired up in `server.js` (was installed but unused).
- Inline NoSQL-operator guard rejects `$`-prefixed keys in JSON bodies and
  parsed query strings (`400 Invalid request payload`) — the same attack class
  `express-mongo-sanitize` covers, without the extra dependency. Query parsing
  is explicitly `extended` so nested operators are visible to the guard.
- `express.urlencoded` now sets `parameterLimit: 1000`.
- `CORS_EXTRA_ORIGINS` supports comma-separated staging/preview origins.
- Listing approve / reject / edit / status-change now require the admin JWT
  (`routes/hero.js` `requireAdmin`); delete accepts admin **or** the owning
  seller (`requireAdminOrSellerOwner` with an ownership check in the handler).
  The web `PATCH /api/listings/:id` used by `ProductQuickEdit` is
  admin-guarded — sellers edit via `/api/sellers` flows or re-listing.
- Buyer→seller message posts are rate-limited (30/minute).

## Tests that run without credentials

```bash
cd koombo-backend/backend
node --test tests/*.test.js      # 57 tests, all passing
```

Relevant suites:

- `tests/seller-inbox-admin-auth.test.js` **(new)** — helmet headers present,
  NoSQL payloads rejected, seller inbox scoped to the owner, listing
  approve/reject/edit/status/delete all require auth.
- `tests/telegram-connect-routes.test.js` — connect/status/disconnect contract,
  email mismatch rejection, nonce polling, malformed nonce handling.
- `tests/telegram-message-replies.test.js` — reply mapping, unmatched replies,
  the buyer message card content, bare `CONNECT_` deep-link argument.
- `tests/telegram-security.test.js` — single-use token, no cross-seller access.
- `tests/listing-seller-filter.test.js` — seller-scoped listing queries.

## Still requires credentials or a manual check

These cannot be verified from a development machine without a real bot, a
reachable database and a phone with Telegram:

1. **Bot token + Mongo** — the poller/webhook must be the single owner. Check
   `/api/telegram/check-bot` and `/api/telegram/webhook-info` on the deployed
   backend.
2. **End-to-end connect** — press Connect in `/lister`, press Start in Telegram,
   confirm the card turns green, and confirm the store link message arrives.
3. **End-to-end messaging** — message an approved listing from `/shop`, confirm
   the card arrives in Telegram, reply to it, confirm the reply appears in the
   buyer's chat within ~5 seconds.
4. **Cloudinary** — listing photos are uploaded through the existing
   `uploadFileToCloudinary` helper; without `CLOUDINARY_*` keys the listing is
   saved without media.
5. **Admin approval** — a new listing is `pending` until it is approved, and
   only then appears in `/shop`.

## Known gaps (not changed here)

- The public shop identifies buyers with a local anonymous id
  (`koombo_buyer_id`), and `Conversation.buyerId` is `Mixed` for exactly this
  reason (plus legacy ObjectIds). A signed-in buyer account would give
  cross-device history; that needs a buyer auth flow wired to `/shop`.
- `GET /api/notifications` currently derives admin notifications from recent
  listings; buyer-facing push notifications are not implemented.
- WhatsApp is still presented as "coming soon" in the onboarding cards.
- `app/components/SellerFormTelegram.tsx` is a legacy unused component kept
  for reference. Its Telegram call was fixed to the new
  `/api/sellers/telegram/connect` endpoint with real nonce polling, but it is
  not mounted by any page — the live paths are `/lister`, `/sellers/[id]` and
  `/shop`.
