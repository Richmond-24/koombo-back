# Koombo Backend

Existing Express and MongoDB backend for Koombo seller listings and Telegram operations.

## Commission ledger and mobile money withdrawals

The codebase did not previously contain a proper immutable commission ledger. The connector earnings path used a single `earningsBalance` value on the connector profile, which was not auditable or transaction-safe. That model has now been supplemented with a ledger-backed payout flow that records each financial movement as a discrete transaction and keeps balance calculations tied to verified ledger entries.

### Required environment settings

Add the following to your backend environment before running the Paystack withdrawal flow:

- `KOOMBO_MINIMUM_WITHDRAWAL_GHS=100`
- `PAYSTACK_SECRET_KEY=sk_test_xxx` (server-side only; never expose this to the frontend)
- `PAYSTACK_PUBLIC_KEY=pk_test_xxx`
- `PAYSTACK_TEST_MODE=true`
- `ADMIN_SECRET=your-admin-secret`

Use a Paystack test account while validating the complete Ghana mobile money payout flow. In test mode, create a Paystack test recipient and confirm the transfer flow using your test credentials.

## Koombo Seller AI

Telegram is the seller operating interface; buyers continue to shop and message sellers through the Koombo app. A deterministic intent router handles common product and inventory requests before optional OpenRouter structured-intent parsing. AI calls are budgeted and circuit-protected; product changes still use seller-scoped business services and confirmations. Listings remain pending Koombo review and buyer replies use the existing conversation system. This backend has no seller dashboard, order/payment source, or verified revenue data. See [docs/telegram-seller-ai.md](docs/telegram-seller-ai.md) for setup and current limits.
# koombo-back
