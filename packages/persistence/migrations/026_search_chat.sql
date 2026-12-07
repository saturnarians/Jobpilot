-- Search chat (docs/features/search-chat.md).

-- Saved searches can carry a pay floor and words to avoid (set from the chat or the form).
ALTER TABLE saved_searches ADD COLUMN min_pay REAL CHECK (min_pay IS NULL OR min_pay > 0);
ALTER TABLE saved_searches ADD COLUMN pay_currency TEXT CHECK (pay_currency IS NULL OR length(pay_currency) = 3);
ALTER TABLE saved_searches ADD COLUMN include_unstated_pay INTEGER NOT NULL DEFAULT 1 CHECK (include_unstated_pay IN (0, 1));
ALTER TABLE saved_searches ADD COLUMN exclude_json TEXT NOT NULL DEFAULT '[]';

-- Chat history: kept until expires_at (30 days after the last message by default), then deleted.
CREATE TABLE IF NOT EXISTS search_chats (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'New search' CHECK (length(title) <= 120),
  proposal_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS search_chats_owner_idx ON search_chats(user_id, tenant_id, updated_at);
CREATE INDEX IF NOT EXISTS search_chats_expiry_idx ON search_chats(expires_at);

CREATE TABLE IF NOT EXISTS search_chat_messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES search_chats(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('USER', 'ASSISTANT')),
  content TEXT NOT NULL CHECK (length(content) <= 4000),
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS search_chat_messages_order_idx ON search_chat_messages(chat_id, seq);

-- What JobPilot knows about the user's search: visible, editable, and only added after the user says yes.
-- Kinds are a fixed list of job-search preferences; sensitive details are never stored here.
CREATE TABLE IF NOT EXISTS search_memory (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('ROLE', 'SKILL', 'LOCATION', 'WORK_MODE', 'MIN_PAY', 'SENIORITY', 'INDUSTRY', 'AVOID')),
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 120),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, tenant_id, kind, value)
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (26, CURRENT_TIMESTAMP);
