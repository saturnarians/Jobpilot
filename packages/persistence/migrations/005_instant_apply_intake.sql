CREATE TABLE IF NOT EXISTS instant_apply_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_url TEXT NOT NULL,
  source_host TEXT NOT NULL,
  consent_policy_version TEXT NOT NULL,
  process_consent_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','PROCESSING','EXTRACTED','FAILED','CANCELLED')),
  job_json TEXT,
  content_hash TEXT,
  extraction_method TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS instant_apply_sessions_owner_idx
  ON instant_apply_sessions(user_id, tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS instant_apply_sessions_status_idx
  ON instant_apply_sessions(status, updated_at);

CREATE TABLE IF NOT EXISTS instant_apply_idempotency (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY(user_id, tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS instant_apply_outbox (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('PENDING','PROCESSING','COMPLETED','FAILED','CANCELLED')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TEXT NOT NULL,
  lease_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS instant_apply_outbox_ready_idx
  ON instant_apply_outbox(status, available_at, lease_until);
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (5, CURRENT_TIMESTAMP);
