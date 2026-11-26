CREATE TABLE IF NOT EXISTS execution_preferences (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('MANUAL','APPROVAL_REQUIRED','AUTONOMOUS')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, tenant_id)
);
CREATE INDEX IF NOT EXISTS execution_preferences_tenant_idx ON execution_preferences(tenant_id, user_id);

CREATE TABLE IF NOT EXISTS execution_consents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('DRAFT','AUTOFILL','SUBMIT')),
  target TEXT,
  policy_version TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS execution_consents_owner_idx ON execution_consents(user_id, tenant_id, scope, expires_at);
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (4, CURRENT_TIMESTAMP);
