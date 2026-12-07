-- Warm intro (docs/features/warm-intro.md). Contacts and the draft belong to one application (Instant Apply session)
-- and are deleted with it. Professional facts only: name, job title, a work email published in the source, and the
-- link the suggestion came from. Nothing here is shared across applications or users.
CREATE TABLE IF NOT EXISTS outreach_contacts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT CHECK (name IS NULL OR length(name) <= 120),
  title TEXT CHECK (title IS NULL OR length(title) <= 120),
  email TEXT CHECK (email IS NULL OR length(email) <= 254),
  source TEXT NOT NULL CHECK (source IN ('POSTING', 'PAGE', 'SEARCH', 'USER')),
  source_url TEXT,
  evidence TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  CHECK (name IS NOT NULL OR email IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS outreach_contacts_session_idx ON outreach_contacts(session_id, user_id, tenant_id);

-- One draft per application. contact_id is the person it is addressed to (NULL: "[name]" placeholder).
CREATE TABLE IF NOT EXISTS outreach_drafts (
  session_id TEXT PRIMARY KEY REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contact_id TEXT REFERENCES outreach_contacts(id) ON DELETE SET NULL,
  body TEXT NOT NULL CHECK (length(body) <= 3000),
  method TEXT NOT NULL CHECK (method IN ('AI', 'TEMPLATE', 'EDITED')),
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (25, CURRENT_TIMESTAMP);
