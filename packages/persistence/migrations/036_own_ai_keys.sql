-- Bring your own AI key (docs/features/own-ai-key.md): a user's own provider account, used for their AI calls instead of
-- the platform's model. One row per user. The key is encrypted with JOBPILOT_DATA_ENCRYPTION_KEY (enc:v1, AES-256-GCM,
-- bound to the owner) and is never returned by the API, exported or logged; only its last four characters are kept in
-- the clear so the user can recognise it.
CREATE TABLE IF NOT EXISTS own_ai_keys (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- A provider id from the built-in list or the operator's JOBPILOT_OWN_AI_EXTRA_PROVIDERS; never a free-form URL.
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 2 AND 30),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  api_key_enc TEXT NOT NULL CHECK (api_key_enc LIKE 'enc:v1:%'),
  key_last4 TEXT NOT NULL CHECK (length(key_last4) = 4),
  -- ACTIVE: used for this user's calls. REJECTED: the provider refused the key (HTTP 401/403); the platform model is
  -- used again until the user saves a working key.
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REJECTED')),
  rejected_at TEXT,
  -- The user agreed that their facts and job text go to this provider under their own agreement with it.
  data_use_accepted_at TEXT NOT NULL,
  data_use_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS own_ai_keys_tenant_idx ON own_ai_keys(tenant_id, user_id);

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (36,CURRENT_TIMESTAMP);
