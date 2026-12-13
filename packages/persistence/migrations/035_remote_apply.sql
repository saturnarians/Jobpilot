-- Remote apply (docs/features/remote-apply.md): send a job link from Telegram or an MCP client, review the filled form
-- there, approve the submit there. Every table is scoped by user and tenant, like the rest of JobPilot.

-- One row per job link a user sent. The row is its own work item: the worker advances it (ADR-0002).
CREATE TABLE IF NOT EXISTS remote_apply_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('telegram','mcp')),
  -- Telegram chat to answer in; NULL for MCP (the client polls).
  chat_id TEXT,
  source_url TEXT NOT NULL,
  session_id TEXT REFERENCES instant_apply_sessions(id) ON DELETE SET NULL,
  rehearsal_id TEXT,
  submit_rehearsal_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('RECEIVED','EXTRACTING','FILLING','REVIEW','SUBMITTING','SUBMITTED','SUBMISSION_UNKNOWN',
    'NEEDS_YOU','EMAIL_APPLY','SKIPPED','FAILED')),
  -- User-facing explanation of the current state (no field values).
  message TEXT,
  -- For EMAIL_APPLY: the address the posting asks applications to be sent to.
  apply_email TEXT,
  -- Last state the user was told about, so a restart re-sends at most one message per state.
  notified_state TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  CHECK (channel <> 'telegram' OR chat_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS remote_apply_work_idx ON remote_apply_requests(state, updated_at);
CREATE INDEX IF NOT EXISTS remote_apply_owner_idx ON remote_apply_requests(user_id, tenant_id, created_at DESC);

-- A Telegram chat linked to one JobPilot account. Only the chat id is kept; JobPilot never holds Telegram logins.
CREATE TABLE IF NOT EXISTS telegram_links (
  chat_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  telegram_user_id TEXT NOT NULL,
  -- Screenshots of a filled form show the user's details to Telegram's servers; the user can turn them off.
  send_screenshots INTEGER NOT NULL DEFAULT 1 CHECK (send_screenshots IN (0,1)),
  linked_at TEXT NOT NULL,
  UNIQUE(user_id, tenant_id)
);

-- One-time codes that link a chat (shown in /account, sent as /start <code>). Only the hash is stored.
CREATE TABLE IF NOT EXISTS telegram_link_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS telegram_link_codes_owner_idx ON telegram_link_codes(user_id, tenant_id);

-- Inbox of Telegram updates. The webhook only stores them (fast, idempotent on Telegram's retries: update_id is the
-- key); the worker handles them. Handled rows are deleted after a day, so message text is not kept.
CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id INTEGER PRIMARY KEY,
  payload_json TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);
CREATE INDEX IF NOT EXISTS telegram_updates_pending_idx ON telegram_updates(processed_at, update_id);

-- Personal access tokens for MCP clients and scripts. Only the SHA-256 hash is stored; the token is shown once.
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS api_tokens_owner_idx ON api_tokens(user_id, tenant_id, created_at DESC);

-- Assistants connected with those tokens have the same switches as the built-in agents (docs/features/agents.md).
INSERT OR IGNORE INTO agents(id) VALUES ('assistant');

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (32, CURRENT_TIMESTAMP);

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (35,CURRENT_TIMESTAMP);
