-- AI wording of the CV points sent with one application (docs/features/tailored-applications.md). Kept so that what the
-- user reviews is exactly what is sent: the first result for a CV and job is used every time, also when it is "no change".
CREATE TABLE IF NOT EXISTS cv_rewordings (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- SHA-256 of the user's own points and the job text; either changing makes a new row.
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  points_json TEXT NOT NULL,
  -- NULL when the model gave nothing usable and the user's own wording was kept.
  model TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, content_hash)
);
CREATE INDEX IF NOT EXISTS cv_rewordings_tenant_idx ON cv_rewordings(tenant_id, user_id);

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (44,CURRENT_TIMESTAMP);
