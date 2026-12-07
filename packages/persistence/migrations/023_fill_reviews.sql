-- Form-fill accuracy (docs/features/fill-accuracy.md). One review per rehearsal: the user looked at the filled form
-- and marked which filled fields were wrong (positions in report_json.fields). Field values are never stored here.
CREATE TABLE IF NOT EXISTS prefill_reviews (
  rehearsal_id TEXT PRIMARY KEY REFERENCES prefill_rehearsals(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  wrong_fields_json TEXT NOT NULL DEFAULT '[]',
  reviewed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS prefill_reviews_owner_idx ON prefill_reviews(user_id, tenant_id, reviewed_at);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (23, CURRENT_TIMESTAMP);
