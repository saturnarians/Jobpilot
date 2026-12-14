-- A user's own key for the decision model that picks the next button on a form (docs/features/step-chooser.md).
-- sealed_key is encrypted with JOBPILOT_DATA_ENCRYPTION_KEY and bound to its owner.
CREATE TABLE IF NOT EXISTS decision_keys (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  service TEXT NOT NULL,
  model TEXT NOT NULL,
  sealed_key TEXT NOT NULL,
  key_last4 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO agents(id) VALUES ('navigator');

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (36,CURRENT_TIMESTAMP);
