# Billing (Paystack)

**Status:** Implemented; off unless configured. With no Paystack settings every account is `SELF_HOSTED` with no limits.
**Code:** `packages/billing/src/paystack.ts`, `packages/billing/src/billing-service.ts`, migration `016_billing_and_account.sql`, `/account` page.

## Plans

| Plan | Form rehearsals / month | Drafts / month | How |
|---|---|---|---|
| `SELF_HOSTED` | unlimited | unlimited | Billing not configured |
| `FREE` | 10 | 15 | Default when billing is on |
| `PRO` | 300 | 500 | Active Paystack subscription, or cancelled but inside the paid period |

Limits are enforced on `POST .../prefill-rehearsals` and every draft route; over the limit returns `402 PLAN_LIMIT`. Usage counts reset on the first of each UTC month. Change the numbers in `PLAN_LIMITS`.

## What JobPilot stores

Only Paystack identifiers and plan state (`billing_accounts`: customer code, subscription code, Paystack's subscription cancel token, plan, status, period end), checkout references, and hashes of processed webhook bodies. Card details stay on Paystack's hosted checkout page.

## Flow

1. `POST /api/v1/billing/checkout` initializes a Paystack transaction with the Pro plan code and returns Paystack's `authorizationUrl` (only an HTTPS `paystack.com`/`paystack.co` address is accepted). The browser goes there.
2. Paystack charges the card, creates the subscription and sends webhooks. **Only verified webhooks change the plan**; returning to `/account?billing=returned` changes nothing.
3. Events handled: `charge.success`, `subscription.create` → Pro/active; `invoice.update` (paid) → active, new period end; `invoice.payment_failed` → past due (Free limits); `subscription.not_renew` → non-renewing; `subscription.disable` → cancelled, Free.
4. `POST /api/v1/billing/cancel` calls Paystack's disable endpoint; Pro stays until the period end.

## Webhook

`POST /api/v1/billing/paystack/webhook` (configure this URL in the Paystack dashboard).

- Accepts the current `Paystack-Signature` (`t=…,v1=whk_…:<hex>`, HMAC-SHA512 over `t.` + raw body with `PAYSTACK_WEBHOOK_SIGNING_SECRET`, ±300 s) and the deprecated `X-Paystack-Signature` (HMAC-SHA512 of the raw body with `PAYSTACK_SECRET_KEY`). Constant-time comparison; `401` on failure.
- Idempotent: each delivery body is processed once (Paystack retries). Unknown customers are recorded and ignored.
- Responds `200` immediately after a short database transaction.

## Configuration

```
PAYSTACK_SECRET_KEY=sk_live_...           # or sk_test_... for test mode
PAYSTACK_PRO_PLAN_CODE=PLN_...            # create the plan in the Paystack dashboard or API
PAYSTACK_PRO_AMOUNT_KOBO=500000           # plan amount in kobo (₦5,000)
PAYSTACK_WEBHOOK_SIGNING_SECRET=whsec_... # when the dashboard provides one
APP_ORIGIN=https://your-domain            # used for the checkout return URL
```

## Not done

- Live test-mode run against Paystack (all tests use a fake client and signed fixtures).
- Invoices/receipts page (Paystack emails receipts).
- More than one paid plan, annual billing, proration, team seats.
