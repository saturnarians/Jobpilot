-- Billing (docs/features/billing.md). JobPilot stores Paystack identifiers and plan state only; card details stay
-- with Paystack. One billing account per user.
CREATE TABLE IF NOT EXISTS billing_accounts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'paystack' CHECK (provider = 'paystack'),
  customer_code TEXT,
  subscription_code TEXT,
  -- Paystack's per-subscription token used to cancel; not a credential for the user's account anywhere.
  subscription_email_token TEXT,
  plan TEXT NOT NULL DEFAULT 'FREE' CHECK (plan IN ('FREE','PRO')),
  status TEXT NOT NULL DEFAULT 'INACTIVE' CHECK (status IN ('INACTIVE','ACTIVE','NON_RENEWING','PAST_DUE','CANCELLED')),
  current_period_end TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(user_id,tenant_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_accounts_customer_idx ON billing_accounts(customer_code) WHERE customer_code IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS billing_accounts_subscription_idx ON billing_accounts(subscription_code) WHERE subscription_code IS NOT NULL;

-- Checkout references, so a payment can be tied back to the user who started it.
CREATE TABLE IF NOT EXISTS billing_checkouts (
  reference TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan TEXT NOT NULL CHECK (plan = 'PRO'),
  created_at TEXT NOT NULL
);

-- Webhook deliveries already processed (Paystack retries), keyed by a hash of the raw body.
CREATE TABLE IF NOT EXISTS billing_events (
  event_hash TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  received_at TEXT NOT NULL
);

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (16,CURRENT_TIMESTAMP);
