-- One structured resume per user, in the JSON Resume format (packages/resume). The document is the user's own
-- statement of their history; it never holds external logins. `version` supports optimistic concurrency.
CREATE TABLE IF NOT EXISTS resume_profiles (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  resume_json TEXT NOT NULL CHECK (length(resume_json) <= 200000),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(user_id,tenant_id)
);

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (15,CURRENT_TIMESTAMP);
